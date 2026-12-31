import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * Load handleStripeEvent without importing services/payments/stripePayments.js.
 * That module opens SQLite at import time through database/db.js.
 */
function handleStripeEventLoader(db) {
  const src = fs.readFileSync(path.join(here, '../services/payments/stripePayments.js'), 'utf8');

  const centsSig = 'function cents(n) {';
  const centsStart = src.indexOf(centsSig);
  if (centsStart < 0) throw new Error(`missing ${centsSig}`);
  const centsBody = src.slice(centsStart, endOfBrace(src, centsStart + centsSig.length - 1));

  const handleSig = 'export async function handleStripeEvent(event) {';
  const handleStart = src.indexOf(handleSig);
  if (handleStart < 0) throw new Error(`missing ${handleSig}`);
  const handleBody = src
    .slice(handleStart, endOfBrace(src, handleStart + handleSig.length - 1))
    .replace(/^export /m, '');

  if (
    !handleBody.includes('payment_intent.succeeded') ||
    !handleBody.includes('payment_intent.payment_failed') ||
    !handleBody.includes('crm_invoice_payments') ||
    !handleBody.includes('crm_invoices')
  ) {
    throw new Error('slice missed the payment-intent webhook updates');
  }
  if (
    handleBody.includes('createStripePaymentIntentForInvoice') ||
    handleBody.includes('verifyStripeWebhookEvent') ||
    handleBody.includes('getOrCreateStripeCustomerForCrmCustomer')
  ) {
    throw new Error('slice pulled in neighboring Stripe payment helpers');
  }

  return new Function('db', `${centsBody}\n${handleBody}\nreturn handleStripeEvent;\n`)(db);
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

function normalizeSql(sql) {
  return String(sql).replace(/\s+/g, ' ').trim();
}

function boundInvoiceId(sql, params) {
  const normalized = normalizeSql(sql);
  if (/\bcrm_invoice_id\s*=\s*\?/i.test(normalized) || /\bid\s*=\s*\?/i.test(normalized)) {
    return params[0];
  }
  const literal = normalized.match(/\b(?:crm_invoice_id|id)\s*=\s*(\d+)/i);
  return literal ? Number(literal[1]) : null;
}

function statusAllowList(sql) {
  const normalized = normalizeSql(sql);
  const inMatch = normalized.match(/status\s+IN\s*\(([^)]+)\)/i);
  if (inMatch) {
    return inMatch[1]
      .split(',')
      .map((part) => part.trim().replace(/^['"]|['"]$/g, ''))
      .filter(Boolean);
  }
  const eqMatch = normalized.match(/status\s*=\s*['"]([^'"]+)['"]/i);
  return eqMatch ? [eqMatch[1]] : null;
}

function createHarness({ invoices = [], payments = [] } = {}) {
  const invoiceRows = invoices.map((row) => ({ ...row }));
  const paymentRows = payments.map((row) => ({ ...row }));
  const writes = [];

  const db = {
    async runAsync(sql, params = []) {
      const normalized = normalizeSql(sql);
      writes.push({ sql: normalized, params: [...params] });

      if (/UPDATE\s+crm_invoice_payments/i.test(normalized)) {
        const status = params[0];
        const chargeId = params[1];
        const rawJson = params[2];
        const intentId = params[3];
        const requireStripe = /provider\s*=\s*'stripe'/i.test(normalized);
        const requireIntent = /provider_payment_intent_id\s*=\s*\?/i.test(normalized);
        for (const row of paymentRows) {
          if (requireStripe && row.provider !== 'stripe') continue;
          if (requireIntent && row.provider_payment_intent_id !== intentId) continue;
          if (!requireIntent && !requireStripe) continue;
          row.status = status;
          if (row.provider_charge_id == null) row.provider_charge_id = chargeId;
          row.raw_json = rawJson;
        }
        return { changes: 1 };
      }

      if (/UPDATE\s+crm_invoices/i.test(normalized)) {
        const paymentStatus = params[0];
        const paidFlag = params[1];
        const invoiceId = /\bid\s*=\s*\?/i.test(normalized) ? params[2] : null;
        const invoice = invoiceRows.find((row) => row.id === invoiceId);
        if (invoice) {
          invoice.payment_status = paymentStatus;
          if (paidFlag === 'paid' && invoice.paid_at == null) {
            invoice.paid_at = 'set';
          }
        }
        return { changes: 1 };
      }

      throw new Error(`unexpected write: ${normalized}`);
    },

    async getAsync(sql, params = []) {
      const normalized = normalizeSql(sql);

      if (/FROM\s+crm_invoices/i.test(normalized) && /total_cents/i.test(normalized)) {
        const invoiceId = boundInvoiceId(normalized, params);
        return invoiceRows.find((row) => row.id === invoiceId);
      }

      if (/SUM\s*\(\s*amount_cents\s*\)/i.test(normalized) && /FROM\s+crm_invoice_payments/i.test(normalized)) {
        const invoiceId = boundInvoiceId(normalized, params);
        const allow = statusAllowList(normalized);
        let sum = 0;
        let matched = 0;
        for (const row of paymentRows) {
          if (invoiceId != null && row.crm_invoice_id !== invoiceId) continue;
          if (allow && !allow.includes(row.status)) continue;
          sum += Number(row.amount_cents) || 0;
          matched += 1;
        }
        return { paid: matched === 0 ? null : sum };
      }

      throw new Error(`unexpected read: ${normalized}`);
    },
  };

  return {
    handleStripeEvent: handleStripeEventLoader(db),
    invoice(id) {
      return invoiceRows.find((row) => row.id === id);
    },
    payment(intentId, provider = 'stripe') {
      return paymentRows.find(
        (row) => row.provider_payment_intent_id === intentId && row.provider === provider
      );
    },
    get writes() {
      return writes;
    },
  };
}

function paymentIntentEvent({ type, id, status, invoiceId, chargeId, amount }) {
  return {
    type,
    data: {
      object: {
        id,
        status,
        latest_charge: chargeId,
        amount,
        metadata: invoiceId == null ? {} : { crm_invoice_id: String(invoiceId) },
      },
    },
  };
}

describe('handleStripeEvent', () => {
  it('marks the invoice paid when succeeded payments cover the total', async () => {
    const harness = createHarness({
      invoices: [
        { id: 42, total_cents: 10000, payment_status: 'unpaid', paid_at: null },
        { id: 99, total_cents: 5000, payment_status: 'unpaid', paid_at: null },
      ],
      payments: [
        {
          crm_invoice_id: 42,
          provider: 'stripe',
          provider_payment_intent_id: 'pi_cover',
          provider_charge_id: null,
          amount_cents: 6000,
          status: 'created',
        },
        {
          crm_invoice_id: 42,
          provider: 'manual',
          provider_payment_intent_id: null,
          provider_charge_id: null,
          amount_cents: 4000,
          status: 'paid',
        },
        {
          crm_invoice_id: 42,
          provider: 'stripe',
          provider_payment_intent_id: 'pi_failed',
          provider_charge_id: null,
          amount_cents: 7000,
          status: 'failed',
        },
        {
          crm_invoice_id: 42,
          provider: 'paypal',
          provider_payment_intent_id: 'pi_cover',
          provider_charge_id: null,
          amount_cents: 10000,
          status: 'created',
        },
        {
          crm_invoice_id: 99,
          provider: 'stripe',
          provider_payment_intent_id: 'pi_other',
          provider_charge_id: null,
          amount_cents: 99999,
          status: 'succeeded',
        },
      ],
    });

    const result = await harness.handleStripeEvent(
      paymentIntentEvent({
        type: 'payment_intent.succeeded',
        id: 'pi_cover',
        status: 'succeeded',
        invoiceId: 42,
        chargeId: 'ch_cover',
        amount: 6000,
      })
    );

    assert.deepEqual(result, { ok: true });
    assert.equal(harness.payment('pi_cover').status, 'succeeded');
    assert.equal(harness.payment('pi_cover').provider_charge_id, 'ch_cover');
    assert.equal(harness.payment('pi_cover', 'paypal').status, 'created');
    assert.equal(harness.invoice(42).payment_status, 'paid');
    assert.equal(harness.invoice(42).paid_at, 'set');
    assert.equal(harness.invoice(99).payment_status, 'unpaid');
  });

  it('marks the invoice partial when succeeded payments do not cover the total', async () => {
    const harness = createHarness({
      invoices: [{ id: 42, total_cents: 10000, payment_status: 'unpaid', paid_at: null }],
      payments: [
        {
          crm_invoice_id: 42,
          provider: 'stripe',
          provider_payment_intent_id: 'pi_partial',
          provider_charge_id: null,
          amount_cents: 4000,
          status: 'created',
        },
        {
          crm_invoice_id: 42,
          provider: 'stripe',
          provider_payment_intent_id: 'pi_failed',
          provider_charge_id: null,
          amount_cents: 7000,
          status: 'failed',
        },
        {
          crm_invoice_id: 99,
          provider: 'stripe',
          provider_payment_intent_id: 'pi_other',
          provider_charge_id: null,
          amount_cents: 99999,
          status: 'succeeded',
        },
      ],
    });

    await harness.handleStripeEvent(
      paymentIntentEvent({
        type: 'payment_intent.succeeded',
        id: 'pi_partial',
        invoiceId: 42,
        chargeId: 'ch_partial',
        amount: 4000,
      })
    );

    assert.equal(harness.payment('pi_partial').status, 'succeeded');
    assert.equal(harness.invoice(42).payment_status, 'partial');
    assert.equal(harness.invoice(42).paid_at, null);
  });

  it('records a failed intent and leaves the invoice unpaid when nothing succeeded', async () => {
    const harness = createHarness({
      invoices: [{ id: 42, total_cents: 10000, payment_status: 'unpaid', paid_at: null }],
      payments: [
        {
          crm_invoice_id: 42,
          provider: 'stripe',
          provider_payment_intent_id: 'pi_fail',
          provider_charge_id: null,
          amount_cents: 10000,
          status: 'created',
        },
      ],
    });

    await harness.handleStripeEvent(
      paymentIntentEvent({
        type: 'payment_intent.payment_failed',
        id: 'pi_fail',
        status: 'failed',
        invoiceId: 42,
        chargeId: 'ch_fail',
        amount: 10000,
      })
    );

    assert.equal(harness.payment('pi_fail').status, 'failed');
    assert.equal(harness.invoice(42).payment_status, 'unpaid');
    assert.equal(harness.invoice(42).paid_at, null);
  });

  it('does not write when the payment intent has no usable invoice id', async () => {
    const harness = createHarness({
      invoices: [{ id: 42, total_cents: 10000, payment_status: 'unpaid', paid_at: null }],
      payments: [
        {
          crm_invoice_id: 42,
          provider: 'stripe',
          provider_payment_intent_id: 'pi_orphan',
          provider_charge_id: null,
          amount_cents: 10000,
          status: 'created',
        },
      ],
    });

    const missing = await harness.handleStripeEvent(
      paymentIntentEvent({
        type: 'payment_intent.succeeded',
        id: 'pi_orphan',
        status: 'succeeded',
        invoiceId: null,
        chargeId: 'ch_orphan',
        amount: 10000,
      })
    );
    const invalid = await harness.handleStripeEvent({
      type: 'payment_intent.succeeded',
      data: {
        object: {
          id: 'pi_orphan',
          status: 'succeeded',
          metadata: { crm_invoice_id: 'not-a-number' },
        },
      },
    });

    assert.deepEqual(missing, { ok: true });
    assert.deepEqual(invalid, { ok: true });
    assert.equal(harness.writes.length, 0);
    assert.equal(harness.payment('pi_orphan').status, 'created');
    assert.equal(harness.invoice(42).payment_status, 'unpaid');
  });

  it('ignores unrelated Stripe events', async () => {
    const harness = createHarness({
      invoices: [{ id: 42, total_cents: 10000, payment_status: 'unpaid', paid_at: null }],
      payments: [
        {
          crm_invoice_id: 42,
          provider: 'stripe',
          provider_payment_intent_id: 'pi_cover',
          provider_charge_id: null,
          amount_cents: 10000,
          status: 'created',
        },
      ],
    });

    const result = await harness.handleStripeEvent({
      type: 'setup_intent.succeeded',
      data: { object: { id: 'seti_1', metadata: { crm_invoice_id: '42' } } },
    });

    assert.deepEqual(result, { ok: true });
    assert.equal(harness.writes.length, 0);
    assert.equal(harness.payment('pi_cover').status, 'created');
    assert.equal(harness.invoice(42).payment_status, 'unpaid');
  });
});
