import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * Load the sync AI gate without importing aiService.js.
 * That module loads backend/.env and can construct a live Anthropic client.
 * initializeAnthropic and isAIEnabledSync are not adjacent, so slice each
 * function and concatenate. Neither body contains `${`.
 */
function loadAiEnabledSync(Anthropic) {
  const src = fs.readFileSync(path.join(here, '../utils/aiService.js'), 'utf8');
  const initBody = sliceFn(src, 'function initializeAnthropic() {');
  const syncBody = sliceFn(src, 'export function isAIEnabledSync() {').replace(/^export /, '');

  if (initBody.includes('isAIEnabled') || initBody.includes('fetch(') || initBody.includes('${')) {
    throw new Error('initializeAnthropic slice pulled in neighboring AI code');
  }
  if (!initBody.includes('your_api_key_here') || !initBody.includes('new Anthropic')) {
    throw new Error('initializeAnthropic slice missed the key gate');
  }
  if (
    syncBody.includes('checkLocalAI') ||
    syncBody.includes('async function isAIEnabled') ||
    syncBody.includes('fetch(') ||
    syncBody.includes('${')
  ) {
    throw new Error('isAIEnabledSync slice pulled in the async Ollama probe');
  }
  if (!syncBody.includes('isAIEnabledSync') || !syncBody.includes("USE_LOCAL_AI === 'true'")) {
    throw new Error('isAIEnabledSync slice missed the local-AI flag');
  }

  return new Function(
    'Anthropic',
    'let anthropic = null;\n' +
      initBody +
      '\n' +
      syncBody +
      '\nreturn isAIEnabledSync;\n'
  )(Anthropic);
}

function sliceFn(src, signature) {
  const start = src.indexOf(signature);
  if (start < 0) throw new Error(`missing ${signature}`);
  const open = signature.lastIndexOf('{');
  if (open < 0) throw new Error(`signature has no brace: ${signature}`);
  return src.slice(start, endOfBrace(src, start + open));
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
      if (quote === '`' && ch === '$' && src[i + 1] === '{') {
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

const ENV_KEYS = ['AI_ENABLED', 'ANTHROPIC_API_KEY', 'ANTHROPIC_MODEL', 'USE_LOCAL_AI'];

function withEnv(patch, fn) {
  const saved = {};
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  for (const key of ENV_KEYS) delete process.env[key];
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    return fn();
  } finally {
    console.warn = originalWarn;
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

function recordingAnthropic(onConstruct) {
  return function Anthropic(opts) {
    onConstruct(opts);
    return { constructed: true };
  };
}

describe('isAIEnabledSync', () => {
  it('treats a real key as on when AI_ENABLED is unset, and keeps that client', () => {
    const keys = [];
    let constructs = 0;
    const Anthropic = function Anthropic(opts) {
      constructs += 1;
      if (constructs > 1) throw new Error('second construct');
      keys.push(opts && opts.apiKey);
      return { constructed: true };
    };

    withEnv({ ANTHROPIC_API_KEY: 'sk-ant-test-key' }, () => {
      const isAIEnabledSync = loadAiEnabledSync(Anthropic);
      assert.equal(isAIEnabledSync(), true);
      assert.equal(isAIEnabledSync(), true);
    });

    assert.deepEqual(keys, ['sk-ant-test-key']);
  });

  it('stays off when AI_ENABLED is false, even with a real key and local AI', () => {
    const Anthropic = recordingAnthropic(() => {});

    withEnv(
      {
        AI_ENABLED: 'false',
        ANTHROPIC_API_KEY: 'sk-ant-test-key',
        USE_LOCAL_AI: 'true',
      },
      () => {
        assert.equal(loadAiEnabledSync(Anthropic)(), false);
      }
    );
  });

  it('rejects a placeholder, blank, or whitespace key and does not treat auto as local AI', () => {
    const cases = [
      { ANTHROPIC_API_KEY: 'your_api_key_here', enabled: false },
      { ANTHROPIC_API_KEY: '', enabled: false },
      { ANTHROPIC_API_KEY: '   ', enabled: false },
      { ANTHROPIC_API_KEY: 'your_api_key_here', USE_LOCAL_AI: 'true', enabled: true },
      { USE_LOCAL_AI: 'true', enabled: true },
      { USE_LOCAL_AI: 'auto', enabled: false },
      { ANTHROPIC_API_KEY: 'sk-ant-test-key', USE_LOCAL_AI: 'auto', enabled: true },
    ];

    for (const { enabled, ...env } of cases) {
      let constructs = 0;
      const Anthropic = recordingAnthropic(() => {
        constructs += 1;
      });
      withEnv(env, () => {
        assert.equal(loadAiEnabledSync(Anthropic)(), enabled, JSON.stringify(env));
      });
      const key = env.ANTHROPIC_API_KEY;
      const expectsClient = typeof key === 'string' && key.trim() !== '' && key !== 'your_api_key_here';
      assert.equal(constructs, expectsClient ? 1 : 0, JSON.stringify(env));
    }
  });

  it('swallows a constructor failure and still honors an explicit local AI flag', () => {
    const Anthropic = function Anthropic() {
      throw new Error('anthropic sdk missing');
    };

    withEnv({ ANTHROPIC_API_KEY: 'sk-ant-test-key' }, () => {
      assert.equal(loadAiEnabledSync(Anthropic)(), false);
    });
    withEnv({ ANTHROPIC_API_KEY: 'sk-ant-test-key', USE_LOCAL_AI: 'true' }, () => {
      assert.equal(loadAiEnabledSync(Anthropic)(), true);
    });
  });
});
