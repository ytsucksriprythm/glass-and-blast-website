'use client';

import { useEffect, useRef, useState } from 'react';

const appearance = {
  theme: 'stripe',
  labels: 'auto',
  inputs: 'spaced',
  variables: {
    borderRadius: '4px',
    colorBackground: '#ffffff',
    colorDanger: '#df1b41',
    colorPrimary: '#0570de',
    colorSuccess: '#00c853',
    colorText: '#30313d',
    fontFamily: 'default',
    fontSizeBase: '16px',
    spacingUnit: '4px',
  },
};

type ConfirmResult = { type: 'error'; error: { message: string } } | { type: 'success' };
type CheckoutForm = {
  mount: (selector: string) => void;
  destroy: () => void;
  on: (event: 'confirm', callback: (event: unknown) => void) => void;
};
type StripeFactory = (key: string) => {
  initCheckoutFormSdk: (options: { clientSecret: Promise<string>; appearance: typeof appearance }) => {
    createForm: (options: { layout: 'expanded' }) => CheckoutForm;
    loadActions: () => Promise<
      { type: 'success'; actions: { confirm: (options: { formConfirmEvent: unknown }) => Promise<ConfirmResult> } }
      | { type: 'error'; error: { message: string } }
    >;
  };
};

export default function StripeCheckoutForm({ publishableKey, invoiceToken }: { publishableKey: string; invoiceToken?: string }) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const confirming = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    let form: CheckoutForm | undefined;

    async function initialize() {
      try {
        const Stripe = (window as Window & { Stripe?: StripeFactory }).Stripe;
        if (!Stripe) throw new Error('Stripe could not be loaded.');
        // Start loading the Checkout Session before mounting the iframe.
        const clientSecret = fetch('/api/create-checkout-session', {
          method: 'POST', signal: controller.signal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ invoiceToken }),
        }).then(async response => {
          const data = await response.json();
          if (!response.ok || typeof data.client_secret !== 'string') {
            throw new Error(data.error ?? 'Could not start checkout.');
          }
          return data.client_secret as string;
        });
        // Observe rejection even if Stripe fails before loadActions consumes it.
        void clientSecret.catch(() => {});
        const checkout = Stripe(publishableKey).initCheckoutFormSdk({ clientSecret, appearance });
        form = checkout.createForm({ layout: 'expanded' });
        form.mount('#checkout-form');
        const result = await checkout.loadActions();
        if (controller.signal.aborted) return;
        if (result.type === 'error') throw new Error(result.error.message);
        form.on('confirm', async event => {
          if (confirming.current) return;
          confirming.current = true;
          setError('');
          try {
            const confirmation = await result.actions.confirm({ formConfirmEvent: event });
            if (confirmation?.type === 'error') setError(confirmation.error.message);
          } catch {
            setError('Payment confirmation failed. Please try again.');
          } finally {
            confirming.current = false;
          }
        });
      } catch (failure) {
        if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : 'Could not load checkout.');
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }

    void initialize();
    return () => {
      controller.abort();
      form?.destroy?.();
    };
  }, [publishableKey, invoiceToken]);

  return (
    <>
      {loading && <p role="status" className="mb-4 text-slate-600">Loading secure checkout…</p>}
      <div id="checkout-form" />
      {error && <p role="alert" className="mt-4 text-red-700">{error}</p>}
    </>
  );
}
