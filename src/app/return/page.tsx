import type { Metadata } from 'next';
import Stripe from 'stripe';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Payment status | Glass & Blast', robots: { index: false } };

export default async function PaymentReturn({ searchParams }: { searchParams: Promise<{ session_id?: string }> }) {
  const { session_id: sessionId } = await searchParams;
  const secretKey = process.env.STRIPE_SECRET_KEY;
  let message = 'Payment status could not be verified.';
  if (secretKey && typeof sessionId === 'string' && sessionId.startsWith('cs_')) {
    try {
      const stripe = new Stripe(secretKey, { apiVersion: '2026-07-29.dahlia' });
      const session = await stripe.checkout.sessions.retrieve(sessionId);
      if (session.payment_status === 'paid') message = 'Payment received. Thank you.';
      else if (session.status === 'complete') message = 'Your payment is being processed.';
      else message = 'Payment has not been completed.';
    } catch { /* Display the verification error without exposing Stripe details. */ }
  }
  return (
    <main className="mx-auto min-h-screen max-w-xl px-5 py-12">
      <h1 className="mb-4 text-2xl font-semibold text-slate-900">Payment status</h1>
      <p className="text-slate-600">{message}</p>
    </main>
  );
}
