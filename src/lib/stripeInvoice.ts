import Stripe from 'stripe';
import { getInvoiceById, saveStripeInvoiceSession, settleStripeInvoice } from './db';
import type { Invoice } from './invoice';

export function stripeInvoiceConfigured() {
  return !!(process.env.STRIPE_SECRET_KEY && process.env.STRIPE_PUBLISHABLE_KEY &&
    process.env.STRIPE_WEBHOOK_SECRET && process.env.STRIPE_INVOICE_PAYMENTS_ENABLED === 'true');
}

export function stripeClient() {
  return new Stripe(process.env.STRIPE_SECRET_KEY!, { apiVersion: '2026-07-29.dahlia' });
}

export async function createStripeInvoiceCheckout(invoice: Invoice) {
  const stripe = stripeClient();
  const cents = Math.round(invoice.total * 100);
  const existingId = invoice.stripeCheckoutSessionId;
  if (existingId) {
    const existing = await stripe.checkout.sessions.retrieve(existingId);
    if (existing.status === 'complete') return null;
    if (existing.status === 'open') {
      if (existing.amount_total === cents && existing.currency === 'aud' && existing.client_secret) return existing;
      await stripe.checkout.sessions.expire(existingId);
    }
  }
  const origin = (process.env.NEXT_PUBLIC_URL || process.env.DOMAIN || 'http://localhost:3000').replace(/\/$/, '');
  const session = await stripe.checkout.sessions.create({
    ui_mode: 'form',
    mode: 'payment',
    billing_address_collection: 'auto',
    phone_number_collection: { enabled: false },
    automatic_tax: { enabled: false },
    submit_type: 'auto',
    integration_identifier: 'custom_embedded_web_0001',
    return_url: `${origin}/return?session_id={CHECKOUT_SESSION_ID}`,
    client_reference_id: invoice.id,
    metadata: { crm_invoice_id: invoice.id, crm_invoice_number: invoice.number },
    line_items: [{ price_data: { currency: 'aud', product_data: { name: `Invoice ${invoice.number}` }, unit_amount: cents }, quantity: 1 }],
  }, { idempotencyKey: `gb-invoice-${invoice.id}-${cents}-${existingId ?? 'first'}` });
  if (!await saveStripeInvoiceSession(invoice, session.id, cents)) {
    const latest = await getInvoiceById(invoice.id);
    if (latest?.stripeCheckoutSessionId === session.id && ['draft', 'sent'].includes(latest.status) &&
        Math.round(latest.total * 100) === cents) return session;
    await stripe.checkout.sessions.expire(session.id).catch(() => {});
    return null;
  }
  return session;
}

export async function reconcileStripeInvoice(session: Stripe.Checkout.Session) {
  const invoiceId = session.metadata?.crm_invoice_id;
  const paymentId = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id;
  if (!invoiceId || !paymentId || session.payment_status !== 'paid' || session.currency !== 'aud' ||
      !session.amount_total || session.client_reference_id !== invoiceId) return false;
  return settleStripeInvoice(invoiceId, session.id, paymentId, session.amount_total);
}
