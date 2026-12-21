import type { Metadata } from 'next';
import StripeCheckoutForm from './StripeCheckoutForm';
import { getInvoiceByToken } from '@/lib/db';
import { money } from '@/lib/invoice';
import { stripeInvoiceConfigured } from '@/lib/stripeInvoice';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Checkout | Glass & Blast', robots: { index: false } };

export default async function CheckoutPage({ searchParams }: { searchParams: Promise<{ invoice?: string }> }) {
  const { invoice: token } = await searchParams;
  const invoice = typeof token === 'string' ? await getInvoiceByToken(token) : null;
  const payable = invoice && ['draft', 'sent'].includes(invoice.status) && invoice.total >= 0.50 && stripeInvoiceConfigured();
  const publishableKey = process.env.STRIPE_PUBLISHABLE_KEY ?? '';
  return (
    <main className="mx-auto min-h-screen max-w-xl px-5 py-12">
      <h1 className="mb-6 text-2xl font-semibold text-slate-900">Checkout</h1>
      {payable && invoice && <p className="mb-4 text-slate-600">Invoice {invoice.number} · {money(invoice.total)} AUD</p>}
      {(payable || (!token && publishableKey.startsWith('pk_test_'))) && publishableKey.startsWith('pk_')
        ? <StripeCheckoutForm publishableKey={publishableKey} invoiceToken={payable ? token : undefined} />
        : <p className="text-slate-600">Stripe checkout is not configured yet.</p>}
    </main>
  );
}
