# Stripe embedded Checkout setup

This integration uses a standalone Checkout Studio form at `/checkout`. It is ready for configuration and testing with a Stripe sandbox product. Before collecting invoice payments, connect the invoice ID and amount to Checkout and implement payment reconciliation.

## Values to replace

**Files containing placeholder values**

- [Checkout Session endpoint](src/app/api/create-checkout-session/route.ts)
- [Checkout page](src/app/checkout/page.tsx)

| Field | Current value | What to set |
| --- | --- | --- |
| `mode` | `payment` | Keep for one-time cleaning payments. Set to subscription only if implementing recurring Stripe billing, including `payment_method_collection: 'always'`. |
| `return_url` | `http://localhost:3000/return?session_id={CHECKOUT_SESSION_ID}` | Set `DOMAIN` to the actual origin, e.g. `https://glassandblast.com.au` in production. Keep the Session ID template. |
| `line_items[0].price` | `price_...` | Set `STRIPE_PRICE_ID` to a real one-time AUD Price ID in the corresponding Stripe environment. For variable invoice totals, replace the fixed Price with server-derived invoice pricing before launch. |

## Configured parameters

**Files containing Checkout Studio parameters**

- [Checkout Session endpoint](src/app/api/create-checkout-session/route.ts)
- [Checkout form](src/app/checkout/StripeCheckoutForm.tsx)
- [Root layout](src/app/layout.tsx)

| Parameter | Value |
| --- | --- |
| `ui_mode` | `form` |
| `billing_address_collection` | `auto` |
| `phone_number_collection` | `{ enabled: false }` |
| `automatic_tax` | `{ enabled: false }` |
| `payment_method_collection` | `always` for subscription mode only; omitted for payment mode |
| `submit_type` | `auto` |
| `integration_identifier` | `custom_embedded_web_0001` |
| Stripe API version | `2026-07-29.dahlia` |
| Stripe.js | `https://js.stripe.com/dahlia/stripe.js` |
| Form layout | `expanded` |
| Appearance | Stripe theme, auto labels, spaced inputs, with the Checkout Studio colour, font, spacing and radius values |

## Setup

1. Install dependencies with `npm install`. The Stripe Node SDK is already declared in the project.
2. Open your [Stripe sandbox API keys](https://dashboard.stripe.com/test/apikeys) and [Prices](https://dashboard.stripe.com/test/products). Create a one-time AUD test Price.
3. Add the following values to the existing gitignored `.env.local`. Replace the example keys with the matching sandbox credentials.

   ```dotenv
   STRIPE_PUBLISHABLE_KEY=pk_test_...
   STRIPE_SECRET_KEY=sk_test_...
   STRIPE_PRICE_ID=price_...
   DOMAIN=http://localhost:3000
   ```

   A restricted server key (`rk_test_...`) with Checkout Session write and read permissions can also be used. Keep the server key private. The publishable key is supplied to the browser by the checkout page.
4. Run `npm run dev` and open `http://localhost:3000/checkout`.
5. If deploying, configure the same environment variables in Vercel for the appropriate environment and set the correct `DOMAIN`.

## Project structure and flow

- [Checkout page](src/app/checkout/page.tsx) renders the payment form.
- [Checkout form](src/app/checkout/StripeCheckoutForm.tsx) initializes the Stripe Form SDK, mounts the iframe and forwards its confirm event to Stripe.
- [Checkout Session API](src/app/api/create-checkout-session/route.ts) creates a one-time Session with server-side pricing and returns its client secret as JSON.
- [Return page](src/app/return/page.tsx) retrieves the Session from Stripe and shows the verified status.
- [Root layout](src/app/layout.tsx) loads Stripe.js from Stripe's CDN before hydration.

## Testing

With matching test keys and a test Price, use Stripe's [test card numbers](https://docs.stripe.com/testing).

| Test | Card number |
| --- | --- |
| Successful payment | `4242 4242 4242 4242` |
| Decline | `4000 0000 0000 0002` |
| 3D Secure authentication | `4000 0025 0000 3155` |

Use any future expiry and a three-digit CVC. Verify the Checkout Session status in the Stripe sandbox Dashboard and check the return page after confirmation.

## Before going live

- Link Checkout to the CRM invoice using its existing public token. Calculate the payable AUD amount on the server from that invoice and store the Stripe Session/PaymentIntent identifiers against the invoice.
- Add a Stripe-specific signed webhook handler. Configure `STRIPE_WEBHOOK_SECRET=whsec_...` in the server environment when the handler is implemented. Listen for `checkout.session.completed`, `checkout.session.async_payment_succeeded` and `checkout.session.async_payment_failed`. Verify the signature against the raw request, confirm the amount, currency and invoice association, and reconcile successful payments idempotently through the existing CRM paid-status workflow.
- Test payment reconciliation, expired sessions, repeated callbacks and async payments. The return page currently reports the Stripe status only.
- Connect the invoice payment action to the embedded form when reconciliation is ready. The existing manual payment link and Square flows remain available.
- Confirm your product pricing and payment methods, then use matching live keys and live Prices for production.

## Resources

- [Stripe support](https://support.stripe.com)
- [Stripe MCP](https://docs.stripe.com/mcp)
- [Checkout fulfillment](https://docs.stripe.com/checkout/fulfillment)
- [API key best practices](https://docs.stripe.com/keys-best-practices)
