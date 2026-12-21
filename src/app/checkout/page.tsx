import type { Metadata } from 'next';
import StripeCheckoutForm from './StripeCheckoutForm';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Checkout | Glass & Blast', robots: { index: false } };

export default function CheckoutPage() {
  const publishableKey = process.env.STRIPE_PUBLISHABLE_KEY ?? '';
  return (
    <main className="mx-auto min-h-screen max-w-xl px-5 py-12">
      <h1 className="mb-6 text-2xl font-semibold text-slate-900">Checkout</h1>
      {publishableKey.startsWith('pk_')
        ? <StripeCheckoutForm publishableKey={publishableKey} />
        : <p className="text-slate-600">Stripe checkout is not configured yet.</p>}
    </main>
  );
}
