import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const originalError = console.error;

/**
 * Load checkVPNAndNotify without importing security.js.
 * That module opens SQLite and the geoip database on import.
 * checkVPN is stubbed, so these tests never dial getipintel.net.
 */
function loadCheckVPNAndNotify() {
  const src = fs.readFileSync(path.join(here, '../utils/security.js'), 'utf8');
  const signature = 'export async function checkVPNAndNotify(app, eventId, ip, username, fullName, userId)';
  const start = src.indexOf(signature);
  if (start < 0) throw new Error(`missing ${signature}`);
  const body = src.slice(start, endOfBrace(src, src.indexOf('{', start))).replace(/^export /m, '');

  if (!body.includes('is_vpn = 1') || !body.includes("io.to('admin')") || !body.includes("'admin_board'")) {
    throw new Error('slice missed the VPN flag or the admin-board alert');
  }
  if (!body.includes('await checkVPN(ip)')) {
    throw new Error('slice missed the VPN lookup call');
  }
  if (body.includes('function checkVPN(') || body.includes('getipintel') || body.includes('score >= 0.99')) {
    throw new Error('slice pulled in the VPN score lookup');
  }
  if (body.includes('recordLogoutEvent') || body.includes('recordLoginEvent') || body.includes('geoip')) {
    throw new Error('slice pulled in neighboring security helpers');
  }

  return new Function('checkVPN', 'db', `${body}\nreturn checkVPNAndNotify;`);
}

function endOfBrace(src, open) {
  let depth = 0;
  let quote = null;
  for (let i = open; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i);
      i = nl === -1 ? src.length : nl;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  throw new Error('unterminated function');
}

const createCheckVPNAndNotify = loadCheckVPNAndNotify();

function vpnLookup(result, { throwError = null } = {}) {
  const calls = [];
  const checkVPN = async (ip) => {
    calls.push(ip);
    if (throwError) throw throwError;
    return result;
  };
  return { calls, checkVPN };
}

function notifyDb({ updateError = null, insertResult = { lastID: 77 }, row = null } = {}) {
  const calls = [];
  const stored = row ?? {
    id: 77,
    message: 'stored',
    sender_name: 'Alex Admin',
    board_type: 'admin_board',
  };
  const db = {
    async runAsync(sql, params) {
      calls.push({ sql, params });
      if (sql.includes('UPDATE') && sql.includes('is_vpn')) {
        if (updateError) throw updateError;
        return { changes: 1 };
      }
      if (sql.includes('INSERT') && sql.includes('admin_board')) return insertResult;
      throw new Error(`unexpected write: ${sql}`);
    },
    async getAsync(sql, params) {
      calls.push({ sql, params });
      if (!sql.includes('FROM messages') || !sql.includes('sender_name')) {
        throw new Error(`unexpected read: ${sql}`);
      }
      return stored;
    },
  };
  return { calls, db };
}

function appWith(io) {
  const keys = [];
  return {
    keys,
    get(name) {
      keys.push(name);
      return io;
    },
  };
}

function ioSpy() {
  const emits = [];
  return {
    emits,
    to(room) {
      return {
        emit(event, payload) {
          emits.push({ room, event, payload });
        },
      };
    },
  };
}

const logged = [];

afterEach(() => {
  console.error = originalError;
  logged.length = 0;
});

function captureErrors() {
  console.error = (...args) => {
    logged.push(args);
  };
}

describe('checkVPNAndNotify', () => {
  it('does not look up an IP when the login event or app is missing', async () => {
    const lookup = vpnLookup(true);
    const store = notifyDb();
    const notify = createCheckVPNAndNotify(lookup.checkVPN, store.db);
    const app = appWith(ioSpy());

    await notify(app, null, '203.0.113.8', 'pat', 'Pat Example', 4);
    await notify(null, 15, '203.0.113.8', 'pat', 'Pat Example', 4);

    assert.deepEqual(lookup.calls, []);
    assert.deepEqual(store.calls, []);
    assert.deepEqual(app.keys, []);
  });

  it('does not flag the login or notify admins when the IP is not a VPN', async () => {
    // The stub is async. Dropping the await would treat the promise as a VPN.
    const lookup = vpnLookup(false);
    const store = notifyDb();
    const io = ioSpy();
    const notify = createCheckVPNAndNotify(lookup.checkVPN, store.db);

    await notify(appWith(io), 15, '203.0.113.8', 'pat', 'Pat Example', 4);

    assert.deepEqual(lookup.calls, ['203.0.113.8']);
    assert.deepEqual(store.calls, []);
    assert.deepEqual(io.emits, []);
  });

  it('marks the login and emits an admin-board alert naming the user and IP', async () => {
    const lookup = vpnLookup(true);
    const store = notifyDb();
    const io = ioSpy();
    const app = appWith(io);
    const notify = createCheckVPNAndNotify(lookup.checkVPN, store.db);

    await notify(app, 15, '203.0.113.8', 'pat', 'Pat Example', 4);

    assert.deepEqual(lookup.calls, ['203.0.113.8']);
    const update = store.calls.find((call) => call.sql.includes('UPDATE') && call.sql.includes('is_vpn'));
    const insert = store.calls.find((call) => call.sql.includes('INSERT') && call.sql.includes('admin_board'));
    const read = store.calls.find((call) => call.sql.includes('sender_name'));
    assert.ok(update && insert && read);
    assert.ok(store.calls.indexOf(update) < store.calls.indexOf(insert));
    assert.ok(store.calls.indexOf(insert) < store.calls.indexOf(read));
    assert.match(update.sql, /login_events/);
    assert.match(update.sql, /is_vpn\s*=\s*1/);
    assert.deepEqual(update.params, [15]);
    assert.match(insert.sql, /is_team_message/);
    assert.equal(insert.params[0], 4);
    assert.match(insert.params[1], /Pat Example/);
    assert.match(insert.params[1], /@pat/);
    assert.match(insert.params[1], /203\.0\.113\.8/);
    assert.deepEqual(read.params, [77]);
    assert.deepEqual(app.keys, ['io']);
    assert.deepEqual(io.emits, [{
      room: 'admin',
      event: 'new_message',
      payload: {
        id: 77,
        message: 'stored',
        sender_name: 'Alex Admin',
        board_type: 'admin_board',
        type: 'admin_board',
      },
    }]);
  });

  it('still records the flag when sockets are down and the login has no name', async () => {
    captureErrors();
    const lookup = vpnLookup(true);
    const store = notifyDb();
    const app = appWith(undefined);
    const notify = createCheckVPNAndNotify(lookup.checkVPN, store.db);

    await notify(app, 16, '198.51.100.7', null, null, null);

    assert.deepEqual(app.keys, ['io']);
    const update = store.calls.find((call) => call.sql.includes('is_vpn'));
    const insert = store.calls.find((call) => call.sql.includes('INSERT'));
    assert.ok(update && insert);
    assert.deepEqual(update.params, [16]);
    assert.equal(insert.params[0], 1);
    assert.match(insert.params[1], /Unknown/);
    assert.match(insert.params[1], /@\?/);
    assert.match(insert.params[1], /198\.51\.100\.7/);
    assert.deepEqual(logged, []);
  });

  it('swallows lookup and database failures', async () => {
    captureErrors();
    const lookup = vpnLookup(true, { throwError: new Error('lookup down') });
    const store = notifyDb();
    const notify = createCheckVPNAndNotify(lookup.checkVPN, store.db);

    await notify(appWith(ioSpy()), 15, '203.0.113.8', 'pat', 'Pat Example', 4);

    assert.deepEqual(store.calls, []);
    assert.equal(logged.length, 1);

    const failedStore = notifyDb({ updateError: new Error('disk full') });
    const failedLookup = vpnLookup(true);
    const failedNotify = createCheckVPNAndNotify(failedLookup.checkVPN, failedStore.db);
    await failedNotify(appWith(ioSpy()), 15, '203.0.113.9', 'pat', 'Pat Example', 4);

    assert.equal(failedStore.calls.some((call) => call.sql.includes('UPDATE')), true);
    assert.equal(failedStore.calls.some((call) => call.sql.includes('INSERT')), false);
    assert.equal(logged.length, 2);
  });
});
