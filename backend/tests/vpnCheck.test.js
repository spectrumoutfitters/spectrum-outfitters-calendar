import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const originalContact = process.env.GETIPINTEL_CONTACT;

/**
 * Load checkVPN without importing security.js.
 * That module opens SQLite and the geoip database on import.
 * The lookup itself is stubbed; these tests never dial getipintel.net.
 */
function loadCheckVPN() {
  const src = fs.readFileSync(path.join(here, '../utils/security.js'), 'utf8');
  const signature = 'export function checkVPN(ip)';
  const start = src.indexOf(signature);
  if (start < 0) throw new Error(`missing ${signature}`);
  const body = src.slice(start, endOfBrace(src, src.indexOf('{', start))).replace(/^export /m, '');

  if (!body.includes('score >= 0.99')) {
    throw new Error('slice missed the VPN score threshold');
  }
  if (!body.includes("ip.replace(/^::ffff:/, '')")) {
    throw new Error('slice missed the IPv4-mapped prefix strip');
  }
  if (!body.includes("ip === '127.0.0.1'") || !body.includes("ip === '::1'") || !body.includes("ip === 'unknown'")) {
    throw new Error('slice missed the local-address skip');
  }
  if (body.includes('db.') || body.includes('checkVPNAndNotify') || body.includes('geoip')) {
    throw new Error('slice pulled in login recording or geoip');
  }

  return new Function('require', `${body}\nreturn checkVPN;`);
}

function endOfBrace(src, open) {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const ch = src[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  throw new Error('unterminated function');
}

const createCheckVPN = loadCheckVPN();

function runCheck(ip, requireImpl) {
  return createCheckVPN(requireImpl)(ip);
}

function httpLookup(body, { error = null, fireTimeout = false } = {}) {
  const calls = [];
  let destroyed = false;
  const http = {
    get(url, options, cb) {
      calls.push({ url, options });
      const req = {
        on(event, handler) {
          if (event === 'error' && error) queueMicrotask(() => handler(error));
          return req;
        },
        setTimeout(_ms, handler) {
          if (fireTimeout) handler();
          return req;
        },
        destroy() {
          destroyed = true;
        },
      };
      if (!error && !fireTimeout && body != null) {
        const res = {
          on(event, handler) {
            if (event === 'data') handler(Buffer.from(body));
            if (event === 'end') handler();
            return res;
          },
        };
        cb(res);
      }
      return req;
    },
  };
  return {
    calls,
    wasDestroyed: () => destroyed,
    require(name) {
      if (name !== 'http') throw new Error(`unexpected module ${name}`);
      return http;
    },
  };
}

afterEach(() => {
  if (originalContact === undefined) delete process.env.GETIPINTEL_CONTACT;
  else process.env.GETIPINTEL_CONTACT = originalContact;
});

describe('checkVPN', () => {
  it('skips the lookup when no contact is configured', async () => {
    delete process.env.GETIPINTEL_CONTACT;
    const stub = httpLookup('{"result":"1"}');
    assert.equal(await runCheck('203.0.113.8', stub.require), false);
    assert.equal(stub.calls.length, 0);

    process.env.GETIPINTEL_CONTACT = '   ';
    assert.equal(await runCheck('203.0.113.8', stub.require), false);
    assert.equal(stub.calls.length, 0);
  });

  it('skips loopback and unknown addresses', async () => {
    process.env.GETIPINTEL_CONTACT = 'ops@example.com';
    const stub = httpLookup('{"result":"1"}');
    for (const ip of ['127.0.0.1', '::1', 'unknown', '']) {
      assert.equal(await runCheck(ip, stub.require), false);
    }
    assert.equal(await runCheck(undefined, stub.require), false);
    assert.equal(stub.calls.length, 0);
  });

  it('looks up an IPv4-mapped address without the prefix and encodes the contact', async () => {
    process.env.GETIPINTEL_CONTACT = 'a+b@example.com';
    const stub = httpLookup('{"result":"0.99"}');
    assert.equal(await runCheck('::ffff:203.0.113.8', stub.require), true);
    assert.equal(stub.calls.length, 1);
    const { url, options } = stub.calls[0];
    assert.equal(options.timeout, 5000);
    assert.equal(url.startsWith('http://getipintel.net/check.php?'), true);
    assert.equal(url.includes('ip=203.0.113.8'), true);
    assert.equal(url.includes('::ffff:'), false);
    assert.equal(url.includes('contact=a%2Bb%40example.com'), true);
    assert.equal(url.includes('format=json'), true);
  });

  it('flags only scores at or above 0.99 and fails open otherwise', async () => {
    process.env.GETIPINTEL_CONTACT = 'ops@example.com';

    assert.equal(await runCheck('203.0.113.9', httpLookup('{"result":"0.99"}').require), true);
    assert.equal(await runCheck('203.0.113.9', httpLookup('{"result":"1"}').require), true);
    assert.equal(await runCheck('203.0.113.9', httpLookup('{"result":"0.989"}').require), false);
    assert.equal(await runCheck('203.0.113.9', httpLookup('{"result":"nope"}').require), false);
    assert.equal(await runCheck('203.0.113.9', httpLookup('{"status":"ok"}').require), false);
    assert.equal(await runCheck('203.0.113.9', httpLookup('not-json').require), false);
  });

  it('fails open when the lookup errors or times out', async () => {
    process.env.GETIPINTEL_CONTACT = 'ops@example.com';
    const errored = httpLookup(null, { error: new Error('down') });
    assert.equal(await runCheck('203.0.113.10', errored.require), false);
    assert.equal(errored.calls.length, 1);

    const timedOut = httpLookup('{"result":"1"}', { fireTimeout: true });
    assert.equal(await runCheck('203.0.113.10', timedOut.require), false);
    assert.equal(timedOut.wasDestroyed(), true);
  });
});
