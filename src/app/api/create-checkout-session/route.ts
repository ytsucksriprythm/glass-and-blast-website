import Stripe from 'stripe';
import { NextResponse } from 'next/server';
import { getInvoiceByToken } from '@/lib/db';
import { createStripeInvoiceCheckout, stripeInvoiceConfigured } from '@/lib/stripeInvoice';

export async function POST(req: Request) {
  const body = await req.json().catch(() => ({}));
  if (typeof body?.invoiceToken === 'string') {
    if (!stripeInvoiceConfigured()) return NextResponse.json({ error: 'Card payment is unavailable.' }, { status: 503 });
    const invoice = await getInvoiceByToken(body.invoiceToken);
    if (!invoice || !['draft', 'sent'].includes(invoice.status) || !Number.isFinite(invoice.total) || invoice.total < 0.50) {
      return NextResponse.json({ error: 'This invoice is not payable.' }, { status: 409 });
    }
    try {
      const session = await createStripeInvoiceCheckout(invoice);
      if (!session?.client_secret) return NextResponse.json({ error: 'Payment is already processing or the invoice changed. Refresh the invoice.' }, { status: 409 });
      return NextResponse.json({ client_secret: session.client_secret }, { headers: { 'Cache-Control': 'no-store' } });
    } catch (error) {
      console.error('Invoice Checkout failed:', error instanceof Stripe.errors.StripeError ? error.code : 'internal');
      return NextResponse.json({ error: 'Could not start Stripe checkout. Please try again.' }, { status: 502 });
    }
  }
  const secretKey = process.env.STRIPE_SECRET_KEY;
  const price = process.env.STRIPE_PRICE_ID ?? 'price_...';
  const domain = process.env.DOMAIN ?? 'http://localhost:3000';
  if (!secretKey || !/^[sr]k_test_/.test(secretKey) || price === 'price_...') {
    return NextResponse.json({ error: 'Stripe checkout is not configured yet.' }, { status: 503 });
  }

  try {
    const stripe = new Stripe(secretKey, { apiVersion: '2026-07-29.dahlia' });
    const session = await stripe.checkout.sessions.create({
      ui_mode: 'form',
      mode: 'payment',
      billing_address_collection: 'auto',
      phone_number_collection: { enabled: false },
      automatic_tax: { enabled: false },
      submit_type: 'auto',
      integration_identifier: 'custom_embedded_web_0001',
      return_url: `${domain.replace(/\/$/, '')}/return?session_id={CHECKOUT_SESSION_ID}`,
      line_items: [{ price, quantity: 1 }],
    });
    if (!session.client_secret) throw new Error('Missing Checkout client secret');
    return NextResponse.json({ client_secret: session.client_secret }, {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch {
    return NextResponse.json({ error: 'Could not start Stripe checkout. Please try again.' }, { status: 502 });
  }
}
