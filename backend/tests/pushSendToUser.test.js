import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

const USER_ID = 7;
const OTHER_USER_ID = 9;
const PAYLOAD = { title: 'New Task Assigned', body: 'You have been assigned: Oil change' };

/**
 * Load sendPushToUser without importing utils/pushNotifications.js.
 * That module opens SQLite and calls webpush.setVapidDetails at load.
 * The SQL strings have no `${`.
 */
function loadSendPushToUser(db, webpush) {
  const src = fs.readFileSync(path.join(here, '../utils/pushNotifications.js'), 'utf8');
  const signature = 'export async function sendPushToUser(userId, payload) {';
  const start = src.indexOf(signature);
  if (start < 0) throw new Error(`missing ${signature}`);
  const body = src
    .slice(start, endOfBrace(src, start + signature.length - 1))
    .replace(/^export /m, '');

  if (!body.includes('push_subscriptions') || !body.includes('sendNotification')) {
    throw new Error('slice missed the subscription lookup or the send');
  }
  if (
    body.includes('sendPushToAdmins') ||
    body.includes('sendPushToAll') ||
    body.includes('setVapidDetails')
  ) {
    throw new Error('slice pulled in neighboring push helpers');
  }

  return new Function('db', 'webpush', body + '\nreturn sendPushToUser;\n')(db, webpush);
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

function wherePredicates(sql) {
  const where = compact(sql).split(/\bWHERE\b/i)[1];
  if (!where) return [];
  return where
    .split(/\bAND\b/i)
    .map((part) => part.trim())
    .filter(Boolean);
}

function boundUserId(sql, params) {
  let paramIndex = 0;
  let id;
  let constrained = false;
  for (const pred of wherePredicates(sql)) {
    const param = pred.match(/^(?:\w+\.)?user_id\s*=\s*\?$/i);
    if (param) {
      id = params[paramIndex++];
      constrained = true;
      continue;
    }
    const literal = pred.match(/^(?:\w+\.)?user_id\s*=\s*(\d+)$/i);
    if (literal) {
      id = Number(literal[1]);
      constrained = true;
      continue;
    }
    const marks = pred.match(/\?/g);
    if (marks) paramIndex += marks.length;
  }
  return constrained ? id : undefined;
}

function boundEndpoint(sql, params) {
  let paramIndex = 0;
  let endpoint;
  let constrained = false;
  for (const pred of wherePredicates(sql)) {
    const param = pred.match(/^(?:\w+\.)?endpoint\s*=\s*\?$/i);
    if (param) {
      endpoint = params[paramIndex++];
      constrained = true;
      continue;
    }
    const literal = pred.match(/^(?:\w+\.)?endpoint\s*=\s*'([^']*)'$/i);
    if (literal) {
      endpoint = literal[1];
      constrained = true;
      continue;
    }
    const marks = pred.match(/\?/g);
    if (marks) paramIndex += marks.length;
  }
  return constrained ? endpoint : undefined;
}

function fixtureSubs() {
  return [
    {
      user_id: USER_ID,
      endpoint: 'https://push.example/user-7-phone',
      p256dh: 'phone-p256dh',
      auth: 'phone-auth',
    },
    {
      user_id: USER_ID,
      endpoint: 'https://push.example/user-7-tablet',
      p256dh: 'tablet-p256dh',
      auth: 'tablet-auth',
    },
    {
      user_id: OTHER_USER_ID,
      endpoint: 'https://push.example/user-9-phone',
      p256dh: 'other-p256dh',
      auth: 'other-auth',
    },
  ];
}

function makeHarness({
  rows = fixtureSubs(),
  queryError = null,
  sendErrors = {},
  deleteError = null,
} = {}) {
  const stored = rows.map((row) => ({ ...row }));
  const queries = [];
  const deletes = [];
  const sends = [];

  const db = {
    async allAsync(sql, params = []) {
      queries.push({ sql, params });
      if (queryError) throw queryError;
      if (!/push_subscriptions/i.test(sql)) {
        throw new Error(`unexpected query: ${sql}`);
      }
      const userId = boundUserId(sql, params);
      if (userId === undefined) return stored.map((row) => ({ ...row }));
      return stored.filter((row) => row.user_id === userId).map((row) => ({ ...row }));
    },
    async runAsync(sql, params = []) {
      deletes.push({ sql, params });
      if (deleteError) throw deleteError;
      if (!/DELETE\s+FROM\s+push_subscriptions/i.test(compact(sql))) {
        throw new Error(`unexpected write: ${sql}`);
      }
      const endpoint = boundEndpoint(sql, params);
      if (endpoint === undefined) {
        stored.splice(0, stored.length);
        return { changes: rows.length };
      }
      const before = stored.length;
      for (let i = stored.length - 1; i >= 0; i -= 1) {
        if (stored[i].endpoint === endpoint) stored.splice(i, 1);
      }
      return { changes: before - stored.length };
    },
  };

  const webpush = {
    async sendNotification(subscription, payloadStr) {
      sends.push({ subscription, payloadStr });
      const err = sendErrors[subscription.endpoint];
      if (err) throw err;
    },
  };

  return {
    stored,
    queries,
    deletes,
    sends,
    sendPushToUser: loadSendPushToUser(db, webpush),
  };
}

describe('sendPushToUser', () => {
  it('sends the payload to every subscription for that user and leaves other users alone', async () => {
    const harness = makeHarness();
    await harness.sendPushToUser(USER_ID, PAYLOAD);

    assert.equal(harness.queries.length, 1);
    assert.equal(boundUserId(harness.queries[0].sql, harness.queries[0].params), USER_ID);
    assert.equal(harness.queries[0].params.includes(OTHER_USER_ID), false);

    assert.equal(harness.sends.length, 2);
    const endpoints = harness.sends.map((send) => send.subscription.endpoint).sort();
    assert.deepEqual(endpoints, [
      'https://push.example/user-7-phone',
      'https://push.example/user-7-tablet',
    ]);
    for (const send of harness.sends) {
      assert.deepEqual(JSON.parse(send.payloadStr), PAYLOAD);
    }
    const phone = harness.sends.find(
      (send) => send.subscription.endpoint === 'https://push.example/user-7-phone',
    );
    assert.deepEqual(phone.subscription.keys, { p256dh: 'phone-p256dh', auth: 'phone-auth' });
    assert.equal(harness.deletes.length, 0);
    assert.equal(
      harness.stored.some((row) => row.endpoint === 'https://push.example/user-9-phone'),
      true,
    );
  });

  it('does not send when the user has no subscriptions', async () => {
    const harness = makeHarness({
      rows: [
        {
          user_id: OTHER_USER_ID,
          endpoint: 'https://push.example/user-9-phone',
          p256dh: 'other-p256dh',
          auth: 'other-auth',
        },
      ],
    });
    await harness.sendPushToUser(USER_ID, PAYLOAD);
    assert.equal(harness.sends.length, 0);
    assert.equal(harness.deletes.length, 0);
  });

  it('returns without sending when the subscription query throws', async () => {
    const harness = makeHarness({ queryError: new Error('sqlite busy') });
    await harness.sendPushToUser(USER_ID, PAYLOAD);
    assert.equal(harness.sends.length, 0);
    assert.equal(harness.deletes.length, 0);
  });

  it('deletes a 410 subscription and still sends the remaining device', async () => {
    const gone = Object.assign(new Error('gone'), { statusCode: 410 });
    const harness = makeHarness({
      sendErrors: { 'https://push.example/user-7-phone': gone },
    });
    await harness.sendPushToUser(USER_ID, PAYLOAD);

    assert.equal(harness.sends.length, 2);
    assert.equal(harness.deletes.length, 1);
    assert.equal(
      boundEndpoint(harness.deletes[0].sql, harness.deletes[0].params),
      'https://push.example/user-7-phone',
    );
    assert.equal(
      harness.stored.some((row) => row.endpoint === 'https://push.example/user-7-phone'),
      false,
    );
    assert.equal(
      harness.stored.some((row) => row.endpoint === 'https://push.example/user-7-tablet'),
      true,
    );
    assert.equal(
      harness.stored.some((row) => row.endpoint === 'https://push.example/user-9-phone'),
      true,
    );
  });

  it('keeps the subscription and continues after a non-410 send failure', async () => {
    const failed = Object.assign(new Error('push failed'), { statusCode: 500 });
    const harness = makeHarness({
      sendErrors: { 'https://push.example/user-7-phone': failed },
    });
    await harness.sendPushToUser(USER_ID, PAYLOAD);

    assert.equal(harness.sends.length, 2);
    assert.equal(harness.deletes.length, 0);
    assert.equal(
      harness.stored.some((row) => row.endpoint === 'https://push.example/user-7-phone'),
      true,
    );
  });

  it('still sends the remaining device when a 410 delete throws', async () => {
    const gone = Object.assign(new Error('gone'), { statusCode: 410 });
    const harness = makeHarness({
      sendErrors: { 'https://push.example/user-7-phone': gone },
      deleteError: new Error('delete busy'),
    });
    await harness.sendPushToUser(USER_ID, PAYLOAD);
    assert.equal(harness.sends.length, 2);
    assert.equal(
      harness.sends.some((send) => send.subscription.endpoint === 'https://push.example/user-7-tablet'),
      true,
    );
  });
});
