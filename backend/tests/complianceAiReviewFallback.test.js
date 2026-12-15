import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const routeSrc = fs.readFileSync(path.join(here, '../routes/compliance.js'), 'utf8');
const uiSrc = fs.readFileSync(
  path.join(here, '../../frontend/src/components/Admin/ComplianceCenter.jsx'),
  'utf8'
);

function blockBetween(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker);
  assert.ok(start >= 0, `missing ${startMarker}`);
  const end = src.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, `missing ${endMarker}`);
  return src.slice(start, end);
}

describe('compliance AI review fallback', () => {
  it('awaits the rule-based checklist when AI is not configured', () => {
    const disabled = blockBetween(routeSrc, 'if (!aiEnabled)', 'Gather compliance data');
    assert.match(disabled, /const fallback = await generateRuleBasedReview\(\)/);
    assert.equal(disabled.includes('generateRuleBasedReview(req)'), false);
    assert.equal(/fallback:\s*generateRuleBasedReview\(/.test(disabled), false);
  });

  it('renders only a string checklist in the admin page', () => {
    const handler = blockBetween(uiSrc, 'const handleAiReview', 'const handleExportPacket');
    assert.match(handler, /typeof fallback === 'string'/);
    assert.match(handler, /setAiReview\(\{\s*review:\s*fallback,\s*isRuleBased:\s*true\s*\}/);
  });

  it('keeps an awaited checklist and drops a bare promise', () => {
    const checklist = '## Compliance Checklist\n\n- **Sales tax** (2026-Q1) - Was due 2026-04-20';
    const awaited = JSON.parse(JSON.stringify({
      error: 'AI is not configured. Set up Claude API key or local Ollama.',
      fallback: checklist,
    }));
    assert.equal(awaited.fallback, checklist);
    assert.equal(typeof awaited.fallback, 'string');

    const bare = JSON.parse(JSON.stringify({
      error: 'AI is not configured. Set up Claude API key or local Ollama.',
      fallback: Promise.resolve(checklist),
    }));
    assert.deepEqual(bare.fallback, {});
    assert.equal(typeof bare.fallback, 'object');
    assert.equal(Boolean(bare.fallback), true);
  });
});
