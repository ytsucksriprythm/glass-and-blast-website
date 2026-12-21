import Stripe from 'stripe';
import { NextResponse } from 'next/server';

export async function POST() {
  const secretKey = process.env.STRIPE_SECRET_KEY;
  const price = process.env.STRIPE_PRICE_ID ?? 'price_...';
  const domain = process.env.DOMAIN ?? 'http://localhost:3000';
  if (!secretKey || price === 'price_...') {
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
