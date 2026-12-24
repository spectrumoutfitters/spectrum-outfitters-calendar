import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

const USER_WITH_TWO_DEVICES = 7;
const USER_WITH_ONE_DEVICE = 9;
const USER_WITHOUT_SUBSCRIPTION = 11;
const PAYLOAD = { title: 'Shop closed', body: 'The shop is closed for the holiday' };

const SUBSCRIPTIONS = [
  { user_id: USER_WITH_TWO_DEVICES, endpoint: 'https://push.example/user-7-phone' },
  { user_id: USER_WITH_TWO_DEVICES, endpoint: 'https://push.example/user-7-tablet' },
  { user_id: USER_WITH_ONE_DEVICE, endpoint: 'https://push.example/user-9-phone' },
];

/**
 * Load sendPushToAll without importing utils/pushNotifications.js.
 * That module opens SQLite and calls webpush.setVapidDetails at load.
 * The SQL string has no `${`.
 */
function loadSendPushToAll(db, sendPushToUser) {
  const src = fs.readFileSync(path.join(here, '../utils/pushNotifications.js'), 'utf8');
  const signature = 'export async function sendPushToAll(payload) {';
  const start = src.indexOf(signature);
  if (start < 0) throw new Error(`missing ${signature}`);
  const body = src
    .slice(start, endOfBrace(src, start + signature.length - 1))
    .replace(/^export /m, '');

  if (!body.includes('push_subscriptions') || !body.includes('sendPushToUser')) {
    throw new Error('slice missed the subscription lookup or the per-user send');
  }
  if (
    body.includes('sendPushToAdmins') ||
    body.includes('sendPushToUser(userId') ||
    body.includes('setVapidDetails') ||
    body.includes("role = 'admin'")
  ) {
    throw new Error('slice pulled in neighboring push helpers');
  }

  return new Function('db', 'sendPushToUser', body + '\nreturn sendPushToAll;\n')(
    db,
    sendPushToUser
  );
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

function compact(sql) {
  return String(sql).replace(/\s+/g, ' ').trim();
}

function uniqueUserRows(sql) {
  const text = compact(sql);
  return /\bDISTINCT\b/i.test(text) || /\bGROUP\s+BY\b/i.test(text);
}

function makeDb({ subscriptions = SUBSCRIPTIONS, throwOnQuery = false, nullResult = false } = {}) {
  const queries = [];
  return {
    queries,
    async allAsync(sql, params = []) {
      queries.push({ sql, params: [...params] });
      if (throwOnQuery) {
        throw new Error('sqlite busy');
      }
      if (nullResult) {
        return null;
      }
      if (!/\bpush_subscriptions\b/i.test(sql)) {
        throw new Error(`unexpected table in ${sql}`);
      }
      const rows = subscriptions.map((row) => ({ user_id: row.user_id }));
      if (!uniqueUserRows(sql)) {
        return rows;
      }
      const seen = new Set();
      return rows.filter((row) => {
        if (seen.has(row.user_id)) return false;
        seen.add(row.user_id);
        return true;
      });
    },
  };
}

function makeSendPushToUser() {
  const calls = [];
  return {
    calls,
    async sendPushToUser(userId, payload) {
      calls.push({ userId, payload });
    },
  };
}

describe('sendPushToAll', () => {
  it('notifies each subscribed user once and skips users with no subscription', async () => {
    const db = makeDb();
    const push = makeSendPushToUser();
    const sendPushToAll = loadSendPushToAll(db, push.sendPushToUser);

    await sendPushToAll(PAYLOAD);

    const notified = push.calls.map((call) => call.userId).sort((a, b) => a - b);
    assert.deepEqual(notified, [USER_WITH_TWO_DEVICES, USER_WITH_ONE_DEVICE]);
    assert.equal(
      push.calls.every((call) => call.payload === PAYLOAD),
      true
    );
    assert.equal(
      push.calls.filter((call) => call.userId === USER_WITH_TWO_DEVICES).length,
      1
    );
    assert.equal(
      push.calls.some((call) => call.userId === USER_WITHOUT_SUBSCRIPTION),
      false
    );
    assert.equal(db.queries.length, 1);
    assert.match(db.queries[0].sql, /\bpush_subscriptions\b/i);
  });

  it('sends nothing when no subscriptions are stored', async () => {
    const db = makeDb({ subscriptions: [] });
    const push = makeSendPushToUser();
    const sendPushToAll = loadSendPushToAll(db, push.sendPushToUser);

    await sendPushToAll(PAYLOAD);

    assert.deepEqual(push.calls, []);
  });

  it('sends nothing when the subscription query returns null', async () => {
    const db = makeDb({ nullResult: true });
    const push = makeSendPushToUser();
    const sendPushToAll = loadSendPushToAll(db, push.sendPushToUser);

    await sendPushToAll(PAYLOAD);

    assert.deepEqual(push.calls, []);
  });

  it('returns without sending when the subscription query throws', async () => {
    const db = makeDb({ throwOnQuery: true });
    const push = makeSendPushToUser();
    const sendPushToAll = loadSendPushToAll(db, push.sendPushToUser);

    await sendPushToAll(PAYLOAD);

    assert.deepEqual(push.calls, []);
    assert.equal(db.queries.length, 1);
  });
});
