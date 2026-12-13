export type QuoteWindow = { id: string; start: string; end: string };
export type QuoteOffer = { bookingId: string; phone: string; start: string; end: string; expiresAt: string };

export const QUOTE_SLOT_MS = 60 * 60_000;
