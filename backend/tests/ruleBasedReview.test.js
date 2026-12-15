import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * Load generateRuleBasedReview without importing compliance.js.
 * That module opens SQLite on import. The signature has no parameters,
 * so the body brace is the `{` at the end of the signature.
 * The line templates contain `${...}`. Concatenate the slice; do not
 * wrap it in a template literal.
 */
function loadGenerateRuleBasedReview(db) {
  const src = fs.readFileSync(path.join(here, '../routes/compliance.js'), 'utf8');
  const signature = 'async function generateRuleBasedReview() {';
  const start = src.indexOf(signature);
  if (start < 0) throw new Error(`missing ${signature}`);
  const body = src.slice(start, endOfBrace(src, start + signature.length - 1));

  if (
    body.includes('import ') ||
    body.includes('database/db.js') ||
    body.includes('router.') ||
    body.includes('function updateInstanceStatuses') ||
    body.includes('function calculateDueDate')
  ) {
    throw new Error('slice pulled in neighboring compliance code');
  }
  if (!body.includes('generateRuleBasedReview')) {
    throw new Error('slice missed generateRuleBasedReview');
  }

  return new Function(
    'db',
    body + '\nreturn generateRuleBasedReview;\n'
  )(db);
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

function compact(sql) {
  return String(sql).replace(/\s+/g, ' ').trim();
}

function statusFilter(sql) {
  const text = compact(sql);
  const match = text.match(/\bstatus\s*=\s*(['"])(overdue|due_soon)\1/i);
  return match ? match[2].toLowerCase() : null;
}

function createDb({ overdue = [], dueSoon = [], fail = null } = {}) {
  const calls = [];
  return {
    calls,
    async allAsync(sql) {
      const text = compact(sql);
      calls.push(text);
      if (fail) throw new Error(fail);
      if (!/compliance_instances\b/i.test(text) || !/compliance_obligations\b/i.test(text)) {
        throw new Error(`review must join instances to obligations: ${text}`);
      }
      const status = statusFilter(text);
      if (status === 'overdue') return overdue.map((row) => ({ ...row }));
      if (status === 'due_soon') return dueSoon.map((row) => ({ ...row }));
      throw new Error(`review query must filter status overdue or due_soon: ${text}`);
    },
  };
}

function review(db) {
  return loadGenerateRuleBasedReview(db)();
}

function queriedStatuses(calls) {
  return calls.map((sql) => statusFilter(sql));
}

const salesTax = {
  name: 'Sales tax',
  period_label: '2026-Q1',
  due_date: '2026-04-20',
};
const franchise = {
  name: 'Franchise tax',
  period_label: '2025',
  due_date: '2026-05-15',
};
const nextSalesTax = {
  name: 'Sales tax',
  period_label: '2026-Q2',
  due_date: '2026-07-20',
};

function listsObligation(text, row) {
  assert.equal(typeof text, 'string');
  assert.ok(text.includes(row.name), `missing obligation name ${row.name}`);
  assert.ok(text.includes(row.period_label), `missing period ${row.period_label}`);
  assert.ok(text.includes(row.due_date), `missing due date ${row.due_date}`);
}

describe('generateRuleBasedReview', () => {
  it('lists every overdue and due-soon obligation and does not call them current', async () => {
    const db = createDb({
      overdue: [salesTax, franchise],
      dueSoon: [nextSalesTax],
    });
    const text = await review(db);

    listsObligation(text, salesTax);
    listsObligation(text, franchise);
    listsObligation(text, nextSalesTax);
    assert.equal(/obligations are current/i.test(text), false);
    assert.deepEqual(queriedStatuses(db.calls).sort(), ['due_soon', 'overdue']);
  });

  it('keeps a one-sided checklist from taking the all-clear branch', async () => {
    const overdueOnly = createDb({ overdue: [franchise] });
    const overdueText = await review(overdueOnly);
    listsObligation(overdueText, franchise);
    assert.equal(overdueText.includes(nextSalesTax.due_date), false);
    assert.equal(/obligations are current/i.test(overdueText), false);
    assert.deepEqual(queriedStatuses(overdueOnly.calls).sort(), ['due_soon', 'overdue']);

    const dueSoonOnly = createDb({ dueSoon: [nextSalesTax] });
    const dueSoonText = await review(dueSoonOnly);
    listsObligation(dueSoonText, nextSalesTax);
    assert.equal(dueSoonText.includes(franchise.due_date), false);
    assert.equal(/obligations are current/i.test(dueSoonText), false);
    assert.deepEqual(queriedStatuses(dueSoonOnly.calls).sort(), ['due_soon', 'overdue']);
  });

  it('returns an all-clear review when both queries are empty', async () => {
    const db = createDb();
    const text = await review(db);

    assert.equal(typeof text, 'string');
    assert.match(text, /obligations are current/i);
    assert.equal(text.includes(salesTax.due_date), false);
    assert.deepEqual(queriedStatuses(db.calls).sort(), ['due_soon', 'overdue']);
  });

  it('rejects when the checklist query fails instead of reporting all clear', async () => {
    const db = createDb({ fail: 'compliance db busy' });
    await assert.rejects(review(db), /compliance db busy/);
  });
});
