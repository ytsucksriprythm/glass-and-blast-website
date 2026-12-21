import Stripe from 'stripe';
import { NextResponse } from 'next/server';
import { reconcileStripeInvoice, stripeClient } from '@/lib/stripeInvoice';

export async function POST(req: Request) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  const signature = req.headers.get('stripe-signature');
  if (!secret || !process.env.STRIPE_SECRET_KEY) return NextResponse.json({ error: 'Not configured' }, { status: 503 });
  if (!signature) return NextResponse.json({ error: 'Missing signature' }, { status: 400 });
  let event: Stripe.Event;
  try {
    event = stripeClient().webhooks.constructEvent(await req.text(), signature, secret);
  } catch {
    return NextResponse.json({ error: 'Invalid signature' }, { status: 400 });
  }
  if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
    const session = event.data.object;
    if (session.metadata?.crm_invoice_id && session.payment_status === 'paid') {
      try {
        if (!await reconcileStripeInvoice(session)) {
          console.error('Stripe invoice payment requires reconciliation', session.id);
          return NextResponse.json({ error: 'Invoice reconciliation failed' }, { status: 409 });
        }
      } catch {
        return NextResponse.json({ error: 'Invoice reconciliation unavailable' }, { status: 503 });
      }
    }
  }
  return NextResponse.json({ received: true });
}
