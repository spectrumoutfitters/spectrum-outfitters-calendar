import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

const OPEN_INVOICE_ID = 42;
const UNPAID_INVOICE_ID = 12;
const OVERPAID_INVOICE_ID = 55;
const OTHER_INVOICE_ID = 99;
const MISSING_INVOICE_ID = 7;

/**
 * Load amountDueCents without importing routes/publicInvoices.js.
 * That module opens SQLite and pulls in Stripe payment intents.
 * cents is a sibling helper. The SQL templates have no `${`.
 */
function loadAmountDueCents(db) {
  const src = fs.readFileSync(path.join(here, '../routes/publicInvoices.js'), 'utf8');
  const centsSig = 'function cents(n) {';
  const dueSig = 'async function amountDueCents(invoiceId) {';
  const centsStart = src.indexOf(centsSig);
  const dueStart = src.indexOf(dueSig);
  if (centsStart < 0) throw new Error(`missing ${centsSig}`);
  if (dueStart < 0) throw new Error(`missing ${dueSig}`);

  const centsBody = src.slice(centsStart, endOfBrace(src, centsStart + centsSig.length - 1));
  const dueBody = src.slice(dueStart, endOfBrace(src, dueStart + dueSig.length - 1));

  if (!dueBody.includes('crm_invoices') || !dueBody.includes('crm_invoice_payments')) {
    throw new Error('slice missed the invoice or payment lookup');
  }
  if (
    dueBody.includes('router.get') ||
    dueBody.includes('getInvoiceByToken') ||
    dueBody.includes('createStripePaymentIntentForInvoice')
  ) {
    throw new Error('slice pulled in neighboring invoice routes');
  }

  return new Function(
    'db',
    centsBody + '\n' + dueBody + '\nreturn amountDueCents;\n',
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

function wherePredicates(sql) {
  const where = compact(sql).split(/\bWHERE\b/i)[1];
  if (!where) return [];
  const clause = where.split(/\b(?:LIMIT|GROUP BY|ORDER BY)\b/i)[0];
  return clause.split(/\bAND\b/i).map((part) => part.trim()).filter(Boolean);
}

function boundInvoiceId(sql, params) {
  let paramIndex = 0;
  let id;
  let constrained = false;
  for (const pred of wherePredicates(sql)) {
    const param = pred.match(/^(?:i\.)?(?:crm_invoice_)?id\s*=\s*\?$/i);
    if (param) {
      id = params[paramIndex++];
      constrained = true;
      continue;
    }
    const literal = pred.match(/^(?:i\.)?(?:crm_invoice_)?id\s*=\s*(\d+)$/i);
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

function statusAllowList(sql) {
  const text = compact(sql);
  const inList = text.match(/\bstatus\s+IN\s*\(([^)]*)\)/i);
  if (inList) {
    return [...inList[1].matchAll(/'([^']*)'|"([^"]*)"/g)].map((match) => match[1] ?? match[2]);
  }
  const equals = [...text.matchAll(/\bstatus\s*=\s*'([^']*)'|\bstatus\s*=\s*"([^"]*)"/gi)]
    .map((match) => match[1] ?? match[2]);
  if (equals.length > 0) return equals;
  return null;
}

function sumPaid(sql, params, payments) {
  const invoiceId = boundInvoiceId(sql, params);
  const allowed = statusAllowList(sql);
  let total = 0;
  let matched = 0;
  for (const row of payments) {
    if (invoiceId != null && row.crm_invoice_id !== invoiceId) continue;
    if (allowed && !allowed.includes(row.status)) continue;
    total += row.amount_cents;
    matched += 1;
  }
  if (matched === 0) return { paid: null };
  const selectBody = compact(sql).replace(/^SELECT\s+/i, '').split(/\bFROM\b/i)[0];
  const aliased = selectBody.match(/\bAS\s+([a-z_]+)\s*$/i);
  const alias = aliased ? aliased[1] : 'paid';
  return { [alias]: total };
}

function createDb() {
  const invoices = new Map([
    [OPEN_INVOICE_ID, { id: OPEN_INVOICE_ID, total_cents: 15000 }],
    [UNPAID_INVOICE_ID, { id: UNPAID_INVOICE_ID, total_cents: 2500 }],
    [OVERPAID_INVOICE_ID, { id: OVERPAID_INVOICE_ID, total_cents: 1000 }],
    [OTHER_INVOICE_ID, { id: OTHER_INVOICE_ID, total_cents: 500 }],
  ]);
  const payments = [
    { crm_invoice_id: OPEN_INVOICE_ID, amount_cents: 4000, status: 'succeeded' },
    { crm_invoice_id: OPEN_INVOICE_ID, amount_cents: 1500, status: 'paid' },
    { crm_invoice_id: OPEN_INVOICE_ID, amount_cents: 15000, status: 'requires_payment_method' },
    { crm_invoice_id: OPEN_INVOICE_ID, amount_cents: 2000, status: 'failed' },
    { crm_invoice_id: OPEN_INVOICE_ID, amount_cents: 8000, status: 'created' },
    { crm_invoice_id: OTHER_INVOICE_ID, amount_cents: 99999, status: 'succeeded' },
    { crm_invoice_id: OVERPAID_INVOICE_ID, amount_cents: 1500, status: 'succeeded' },
  ];
  const calls = [];
  const db = {
    calls,
    async getAsync(sql, params = []) {
      const text = compact(sql);
      const bound = [...params];
      calls.push({ sql: text, params: bound });
      if (/\bcrm_invoice_payments\b/i.test(text)) {
        return sumPaid(text, bound, payments);
      }
      if (/\bcrm_invoices\b/i.test(text)) {
        const id = boundInvoiceId(text, bound);
        if (id == null || !invoices.has(id)) return undefined;
        const invoice = invoices.get(id);
        const selectBody = text.replace(/^SELECT\s+/i, '').split(/\bFROM\b/i)[0];
        if (/\btotal_cents\b/i.test(selectBody) || selectBody.trim() === '*') {
          return { total_cents: invoice.total_cents, id: invoice.id };
        }
        return { id: invoice.id };
      }
      return undefined;
    },
  };
  return db;
}

function paymentQueries(db) {
  return db.calls.filter((call) => /\bcrm_invoice_payments\b/i.test(call.sql));
}

describe('amountDueCents', () => {
  it('returns nothing for a missing invoice and does not sum payments', async () => {
    const db = createDb();
    const amountDueCents = loadAmountDueCents(db);

    const due = await amountDueCents(MISSING_INVOICE_ID);

    assert.equal(due == null, true);
    assert.equal(paymentQueries(db).length, 0);
    assert.ok(db.calls.some((call) => (
      /\bcrm_invoices\b/i.test(call.sql) && call.params.includes(MISSING_INVOICE_ID)
    )));
  });

  it('returns the full total when no settled payment exists', async () => {
    const db = createDb();
    const amountDueCents = loadAmountDueCents(db);

    const due = await amountDueCents(UNPAID_INVOICE_ID);

    assert.equal(due, 2500);
  });

  it('subtracts only succeeded and paid rows for that invoice', async () => {
    const db = createDb();
    const amountDueCents = loadAmountDueCents(db);

    const due = await amountDueCents(OPEN_INVOICE_ID);

    assert.equal(due, 9500);
    assert.ok(paymentQueries(db).some((call) => call.params.includes(OPEN_INVOICE_ID)));
    assert.equal(paymentQueries(db).some((call) => call.params.includes(OTHER_INVOICE_ID)), false);
  });

  it('clamps an overpaid invoice to zero', async () => {
    const db = createDb();
    const amountDueCents = loadAmountDueCents(db);

    const due = await amountDueCents(OVERPAID_INVOICE_ID);

    assert.equal(due, 0);
  });
});
