import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

const LIVE_TOKEN = 'pay-live-7f3a';
const REVOKED_TOKEN = 'pay-revoked-7f3a';
const OTHER_TOKEN = 'pay-other-99aa';
const UNKNOWN_TOKEN = 'pay-missing-7f3a';

/**
 * Load getInvoiceByToken without importing routes/publicInvoices.js.
 * That module opens SQLite and pulls in Stripe payment intents.
 * The signature's first `{` is the function body. The SQL has no `${`.
 */
function loadGetInvoiceByToken(db) {
  const src = fs.readFileSync(path.join(here, '../routes/publicInvoices.js'), 'utf8');
  const signature = 'async function getInvoiceByToken(token) {';
  const start = src.indexOf(signature);
  if (start < 0) throw new Error(`missing ${signature}`);
  const body = src.slice(start, endOfBrace(src, start + signature.length - 1));

  if (!body.includes('crm_invoice_payment_links') || !body.includes('crm_invoices')) {
    throw new Error('slice missed the payment-link lookup');
  }
  if (
    body.includes('router.get') ||
    body.includes('amountDueCents') ||
    body.includes('createStripePaymentIntentForInvoice') ||
    body.includes('function cents')
  ) {
    throw new Error('slice pulled in neighboring invoice routes');
  }

  return new Function(
    'db',
    body + '\nreturn getInvoiceByToken;\n',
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

function splitCsv(inner) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    else if (ch === ',' && depth === 0) {
      parts.push(inner.slice(start, i).trim());
      start = i + 1;
    }
  }
  const last = inner.slice(start).trim();
  if (last) parts.push(last);
  return parts;
}

function wherePredicates(sql) {
  const where = compact(sql).split(/\bWHERE\b/i)[1];
  if (!where) return [];
  const clause = where.split(/\bLIMIT\b/i)[0];
  return clause.split(/\bAND\b/i).map((part) => part.trim()).filter(Boolean);
}

function linkMatches(sql, params, link) {
  const preds = wherePredicates(sql);
  if (!preds.some((pred) => /\btoken\b/i.test(pred))) return false;
  let paramIndex = 0;
  for (const pred of preds) {
    const tokenParam = pred.match(/^(?:l\.)?token\s*=\s*\?$/i);
    if (tokenParam) {
      if (params[paramIndex++] !== link.token) return false;
      continue;
    }
    const activeLit = pred.match(/^(?:l\.)?is_active\s*=\s*1$/i);
    if (activeLit) {
      if (link.is_active !== 1) return false;
      continue;
    }
    const activeParam = pred.match(/^(?:l\.)?is_active\s*=\s*\?$/i);
    if (activeParam) {
      if (params[paramIndex++] !== link.is_active) return false;
      continue;
    }
    const activeOpen = pred.match(/^(?:l\.)?is_active\s*(?:<>|!=|>)\s*0$/i);
    if (activeOpen) {
      if (!(Number(link.is_active) > 0)) return false;
      continue;
    }
    const marks = pred.match(/\?/g);
    if (marks) paramIndex += marks.length;
  }
  return true;
}

function projectLink(sql, link) {
  const selectBody = compact(sql).replace(/^SELECT\s+/i, '').split(/\bFROM\b/i)[0];
  const row = {};
  for (const field of splitCsv(selectBody)) {
    const aliased = field.match(/^(.*)\s+AS\s+([a-z_]+)$/i);
    const expr = (aliased ? aliased[1] : field).trim();
    const alias = (aliased ? aliased[2] : expr.split('.').pop()).toLowerCase();
    if (/crm_invoice_id$/i.test(expr)) row[alias] = link.crm_invoice_id;
  }
  return row;
}

function boundInvoiceId(sql, params) {
  let paramIndex = 0;
  let id;
  let constrained = false;
  for (const pred of wherePredicates(sql)) {
    const param = pred.match(/^(?:i\.)?id\s*=\s*\?$/i);
    if (param) {
      id = params[paramIndex++];
      constrained = true;
      continue;
    }
    const literal = pred.match(/^(?:i\.)?id\s*=\s*(\d+)$/i);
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

function joinedRows(sql, invoice, customers, vehicles) {
  const text = compact(sql);
  const joins = {};
  const re = /\bJOIN\s+(crm_customers|crm_vehicles)\s+(\w+)\s+ON\s+(.+?)(?=\b(?:LEFT\s+)?JOIN\b|\bWHERE\b|$)/gi;
  let match;
  while ((match = re.exec(text))) {
    const table = match[1].toLowerCase();
    const alias = match[2].toLowerCase();
    const on = match[3].trim();
    const rows = table === 'crm_customers' ? customers : vehicles;
    joins[alias] = rows.find((row) => onMatch(on, alias, row, invoice)) || null;
  }
  return joins;
}

function onMatch(on, alias, row, invoice) {
  const parts = on.split(/\bAND\b/i).map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) return false;
  return parts.every((part) => {
    const eq = part.match(/^(\w+)\.(\w+)\s*=\s*(\w+)\.(\w+)$/i);
    if (!eq) return false;
    const left = readQual(eq[1], eq[2], alias, row, invoice);
    const right = readQual(eq[3], eq[4], alias, row, invoice);
    return left != null && left === right;
  });
}

function readQual(qual, column, alias, row, invoice) {
  const name = column.toLowerCase();
  if (qual.toLowerCase() === 'i') return invoice[name] ?? null;
  if (qual.toLowerCase() === alias.toLowerCase()) return row[name] ?? null;
  return null;
}

function evalExpr(expr, invoice, joins) {
  const text = expr.trim();
  const coalesced = text.match(/^COALESCE\s*\((.*)\)$/i);
  if (coalesced) {
    for (const arg of splitCsv(coalesced[1])) {
      const value = evalExpr(arg, invoice, joins);
      if (value != null) return value;
    }
    return null;
  }
  const column = text.match(/^(\w+)\.(\w+)$/i);
  if (!column) return null;
  return readQual(column[1], column[2], '', null, invoice) ?? joinedValue(column[1], column[2], joins);
}

function joinedValue(qual, column, joins) {
  const row = joins[qual.toLowerCase()];
  if (!row) return null;
  return row[column.toLowerCase()] ?? null;
}

function projectInvoice(sql, invoice, customers, vehicles) {
  const selectBody = compact(sql).replace(/^SELECT\s+/i, '').split(/\bFROM\b/i)[0];
  const joins = joinedRows(sql, invoice, customers, vehicles);
  const row = {};
  for (const field of splitCsv(selectBody)) {
    const aliased = field.match(/^(.*)\s+AS\s+([a-z_]+)$/i);
    const expr = (aliased ? aliased[1] : field).trim();
    const alias = (aliased ? aliased[2] : expr.split('.').pop()).toLowerCase();
    row[alias] = evalExpr(expr, invoice, joins);
  }
  return row;
}

function createDb({ missingInvoiceIds = [] } = {}) {
  const links = [
    { token: OTHER_TOKEN, crm_invoice_id: 99, is_active: 1 },
    { token: REVOKED_TOKEN, crm_invoice_id: 42, is_active: 0 },
    { token: LIVE_TOKEN, crm_invoice_id: 42, is_active: 1 },
  ];
  const customers = [
    { id: 7, shopmonkey_customer_id: null, display_name: 'Ada Native' },
    { id: 8, shopmonkey_customer_id: 'sm-cust-1', display_name: 'Shop Buyer' },
  ];
  const vehicles = [
    { id: 3, shopmonkey_vehicle_id: null, year: null, make: 'Toyota', model: 'Camry', vin: null, license_plate: null },
    {
      id: 4,
      shopmonkey_vehicle_id: 'sm-veh-1',
      year: 2014,
      make: 'Ford',
      model: 'Focus',
      vin: '1HGCM82633A004352',
      license_plate: 'ABC123',
    },
  ];
  const invoices = new Map([
    [42, {
      id: 42,
      invoice_number: 'INV-1042',
      invoice_date: '2026-04-16',
      status: 'sent',
      total_cents: 15000,
      tax_cents: 1200,
      crm_customer_id: 7,
      shopmonkey_customer_id: 'sm-cust-1',
      crm_vehicle_id: 3,
      shopmonkey_vehicle_id: 'sm-veh-1',
    }],
    [99, {
      id: 99,
      invoice_number: 'INV-0099',
      invoice_date: '2026-01-02',
      status: 'sent',
      total_cents: 500,
      tax_cents: 40,
      crm_customer_id: 8,
      shopmonkey_customer_id: null,
      crm_vehicle_id: 4,
      shopmonkey_vehicle_id: null,
    }],
  ]);
  const calls = [];
  const db = {
    calls,
    async getAsync(sql, params = []) {
      const text = compact(sql);
      const bound = [...params];
      calls.push({ sql: text, params: bound });
      if (/crm_invoice_payment_links/i.test(text)) {
        const link = links.find((row) => linkMatches(text, bound, row));
        return link ? projectLink(text, link) : undefined;
      }
      if (/\bcrm_invoices\b/i.test(text)) {
        const id = boundInvoiceId(text, bound);
        if (id == null || !invoices.has(id) || missingInvoiceIds.includes(id)) return undefined;
        return projectInvoice(text, invoices.get(id), customers, vehicles);
      }
      return undefined;
    },
  };
  return db;
}

function invoiceQueries(db) {
  return db.calls.filter((call) => /\bcrm_invoices\b/i.test(call.sql));
}

describe('getInvoiceByToken', () => {
  it('does not load an invoice for an unknown payment link', async () => {
    const db = createDb();
    const getInvoiceByToken = loadGetInvoiceByToken(db);

    const result = await getInvoiceByToken(UNKNOWN_TOKEN);

    assert.equal(result == null, true);
    assert.equal(invoiceQueries(db).length, 0);
    assert.ok(db.calls.some((call) => (
      /crm_invoice_payment_links/i.test(call.sql) && call.params.includes(UNKNOWN_TOKEN)
    )));
    assert.equal(db.calls.some((call) => call.sql.includes(UNKNOWN_TOKEN)), false);
  });

  it('does not load an invoice for an inactive payment link', async () => {
    const db = createDb();
    const getInvoiceByToken = loadGetInvoiceByToken(db);

    const result = await getInvoiceByToken(REVOKED_TOKEN);

    assert.equal(result == null, true);
    assert.equal(invoiceQueries(db).length, 0);
    assert.ok(db.calls.some((call) => (
      /crm_invoice_payment_links/i.test(call.sql) && call.params.includes(REVOKED_TOKEN)
    )));
  });

  it('returns the linked invoice shown on the public pay page', async () => {
    const db = createDb();
    const getInvoiceByToken = loadGetInvoiceByToken(db);

    const result = await getInvoiceByToken(LIVE_TOKEN);

    assert.equal(result.id, 42);
    assert.equal(result.invoice_number, 'INV-1042');
    assert.equal(result.total_cents, 15000);
    assert.equal(result.customer_name, 'Ada Native');
    assert.equal(result.year, 2014);
    assert.equal(result.make, 'Toyota');
    assert.equal(result.model, 'Camry');
    assert.equal(result.vin, '1HGCM82633A004352');
    assert.equal(result.license_plate, 'ABC123');
    assert.notEqual(result.invoice_number, 'INV-0099');
    const invoiceCalls = invoiceQueries(db);
    assert.equal(invoiceCalls.length, 1);
    assert.ok(invoiceCalls[0].params.includes(42));
    assert.equal(invoiceCalls[0].params.includes(99), false);
    assert.equal(db.calls.some((call) => call.sql.includes(LIVE_TOKEN)), false);
  });

  it('returns nothing when the active link points at a missing invoice', async () => {
    const db = createDb({ missingInvoiceIds: [42] });
    const getInvoiceByToken = loadGetInvoiceByToken(db);

    const result = await getInvoiceByToken(LIVE_TOKEN);

    assert.equal(result == null, true);
    assert.equal(invoiceQueries(db).length, 1);
  });
});
