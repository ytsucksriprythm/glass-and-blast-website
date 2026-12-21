import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { blankInvoiceInput, emptyLineItem } from '../../src/lib/invoice';

test('Stripe reconciliation matches the saved session and exact invoice amount', async () => {
  const cwd = process.cwd();
  process.chdir(mkdtempSync(join(tmpdir(), 'gb-stripe-invoice-')));
  for (const key of ['DATABASE_URL', 'DATABASE_URL_UNPOOLED', 'POSTGRES_URL', 'POSTGRES_URL_NON_POOLING']) delete process.env[key];
  try {
    const db = await import('../../src/lib/db');
    const invoice = await db.createInvoice({
      ...blankInvoiceInput('2026-12-21'),
      items: [{ ...emptyLineItem(), description: 'Cleaning', amount: 15 }],
    });
    assert.equal(await db.saveStripeInvoiceSession(invoice, 'cs_test_invoice', 1501), false);
    assert.equal(await db.saveStripeInvoiceSession(invoice, 'cs_test_invoice', 1500), true);
    assert.equal(await db.saveStripeInvoiceSession(invoice, 'cs_test_duplicate', 1500), false);
    assert.equal(await db.settleStripeInvoice(invoice.id, 'cs_test_wrong', 'pi_test_invoice', 1500), false);
    assert.equal(await db.settleStripeInvoice(invoice.id, 'cs_test_invoice', 'pi_test_invoice', 1400), false);
    assert.equal(await db.settleStripeInvoice(invoice.id, 'cs_test_invoice', 'pi_test_invoice', 1500), true);
    assert.equal(await db.settleStripeInvoice(invoice.id, 'cs_test_invoice', 'pi_test_invoice', 1500), true);
    const paid = await db.getInvoiceById(invoice.id);
    assert.equal(paid?.status, 'paid');
    assert.equal(paid?.paymentMethod, 'card');
    assert.equal(paid?.stripePaymentIntentId, 'pi_test_invoice');
  } finally {
    process.chdir(cwd);
  }
});
