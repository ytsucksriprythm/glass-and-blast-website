import { createHash } from 'node:crypto';
import { claimQuoteOffer, getBookings, getBookingById, getQuoteOffer, getSettings, getSmsPreference, listActiveQuoteOffers, listSms, type Booking } from './db';
import { isLarpPhone } from './larpPhones';
import { australianMobile, type SmsMessage } from './smsTypes';
import { overlapsBooking } from './smartActionRules';
import { QUOTE_SLOT_MS, type QuoteOffer } from './quoteOutreachTypes';
import type { AppSettings } from './settings';
import { orderQuoteSlots, type QuoteRouteStop } from './quoteRoute';

const day = 24 * 60 * 60_000;
const displayTime = new Intl.DateTimeFormat('en-AU', {
  timeZone: 'Australia/Sydney', weekday: 'long', day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit',
});
const activeMessage = (row: SmsMessage) => !['failed', 'canceled', 'undelivered'].includes(row.status);
const eligible = (job: Booking, enabledAt: number, now: number) => {
  const created = Date.parse(job.createdAt);
  const delay = 180_000 + createHash('sha256').update(job.id).digest().readUInt32BE(0) % 720_001;
  return job.source === 'facebook-lead-ad' && job.status === 'uncontacted' && !job.deletedAt &&
    !job.scheduledAt && !job.id.startsWith('LARP-') && created >= enabledAt &&
    now >= created + delay && now - created < day;
};

function alreadyInTouch(history: SmsMessage[], job: Booking) {
  return history.some(row => !row.quoteOffer && !['welcome', 'staff-alert'].includes(row.kind) &&
    activeMessage(row) && Date.parse(row.createdAt) >= Date.parse(job.createdAt));
}

export function quoteOfferText(name: string, start: string) {
  const first = name.trim().split(/\s+/)[0] || 'there';
  return `Hi ${first}, Liam here from Glass & Blast. Thanks for filling out our Facebook form. Would ${displayTime.format(new Date(start))} work for your free quote?`;
}

export async function quoteOfferStillAvailable(offer: QuoteOffer) {
  const [settings, job, history, jobs] = await Promise.all([
    getSettings(), getBookingById(offer.bookingId), listSms(offer.phone), getBookings(),
  ]);
  return !!job && settings.quoteOutreachEnabledAt !== null && !settings.larpModeActive &&
    eligible(job, settings.quoteOutreachEnabledAt, Date.now()) && australianMobile(job.phone) === offer.phone &&
    Date.parse(offer.expiresAt) > Date.now() && !alreadyInTouch(history, job) &&
    settings.quoteWindows.some(window => window.start <= offer.start && window.end >= offer.end) &&
    !overlapsBooking(jobs, job.id, offer.start, offer.end);
}

type SubmitOffer = (offer: QuoteOffer, text: string) => Promise<unknown>;

export async function runQuoteOutreach(settings: AppSettings, submit: SubmitOffer) {
  if (settings.quoteOutreachEnabledAt === null || settings.larpModeActive || !settings.quoteWindows.length) return 0;
  const now = Date.now();
  const jobs = await getBookings();
  const due = jobs.filter(job => eligible(job, settings.quoteOutreachEnabledAt!, now))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  if (!due.length) return 0;
  const activeOffers = await listActiveQuoteOffers(new Date(now).toISOString());
  const jobsById = new Map(jobs.map(job => [job.id, job]));
  const stops: QuoteRouteStop[] = [];
  for (const booking of jobs) {
    const start = Date.parse(booking.scheduledAt ?? '');
    if (!Number.isFinite(start) || booking.deletedAt || booking.status === 'cancelled') continue;
    const end = Date.parse(booking.scheduledEnd ?? '');
    stops.push({
      start: new Date(start).toISOString(),
      end: new Date(Number.isFinite(end) ? end : start + 120 * 60_000).toISOString(),
      suburb: booking.suburb,
    });
  }
  for (const offer of activeOffers) {
    const booking = jobsById.get(offer.bookingId);
    if (booking && !booking.deletedAt && !booking.scheduledAt && booking.status === 'uncontacted') {
      stops.push({ ...offer, suburb: booking.suburb });
    }
  }
  let submitted = 0;
  let attempts = 0;
  for (const job of due) {
    if (attempts >= 4) break;
    const phone = australianMobile(job.phone);
    if (!phone || isLarpPhone(phone)) continue;
    const [history, preference, claimed] = await Promise.all([
      listSms(phone), getSmsPreference(phone), getQuoteOffer(job.id),
    ]);
    if (preference === 'opted-out' || alreadyInTouch(history, job) ||
        history.some(row => row.quoteOffer?.bookingId === job.id)) continue;
    let offer = claimed;
    if (!offer) {
      const candidates: QuoteOffer[] = [];
      for (const window of settings.quoteWindows) {
        for (let time = Date.parse(window.start); time + QUOTE_SLOT_MS <= Date.parse(window.end); time += QUOTE_SLOT_MS) {
          if (time < now + QUOTE_SLOT_MS) continue;
          const start = new Date(time).toISOString();
          const end = new Date(time + QUOTE_SLOT_MS).toISOString();
          if (overlapsBooking(jobs, job.id, start, end)) continue;
          if (activeOffers.some(row => row.start < end && row.end > start)) continue;
          candidates.push({ bookingId: job.id, phone, start, end, expiresAt: new Date(Math.min(time, now + day)).toISOString() });
        }
      }
      for (const candidate of orderQuoteSlots(candidates, job.suburb, stops)) {
        if (await claimQuoteOffer(candidate)) {
          offer = candidate;
          activeOffers.push(offer);
          stops.push({ ...offer, suburb: job.suburb });
          break;
        }
      }
    }
    if (!offer || offer.phone !== phone || Date.parse(offer.expiresAt) <= now) continue;
    attempts++;
    try {
      await submit(offer, quoteOfferText(job.name, offer.start));
      submitted++;
    } catch { /* The next scheduled run can resume the same offer with the same outbox key. */ }
  }
  return submitted;
}
