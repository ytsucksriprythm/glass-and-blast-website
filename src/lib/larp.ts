// LARP mode — a joke button (Settings, top-left of "Save changes") that fills
// the CRM with fake bookings so the dashboard looks busy and booked out.
// Every fake row's id starts with LARP_PREFIX, which is the only thing that
// makes it fake — no separate "isLarp" column needed. Turning LARP mode off
// deletes exactly the rows with that prefix (see deleteBookingsByIdPrefix in
// db.ts) and can never touch a real booking (real ids are always
// `BK-<timestamp>`).
//
// Design notes:
// - Every stat/chart on the dashboard (revenue by month, top suburbs, status
//   counts, the internal calendar) reads straight from the bookings table, so
//   seeding realistic rows here is the ONLY code needed to make "the numbers
//   add up" everywhere else — no other read-path changes required.
// - At very high revenue targets, job COUNT scales up rather than individual
//   job prices — a two-person window cleaning business doing $1M/yr from
//   $150-2600 jobs means a lot of jobs, not a few enormous ones. That's the
//   realistic (if extreme) version of "make us look rich."
// - Price is driven by SERVICE first, suburb tier second (see jobValue) —
//   window cleaning is the bulk of the volume and usually $400-800 (a $1000+
//   job is a genuine outlier); flyscreen repairs are few and far between and
//   low-ticket ($150-350); pressure washing is uncommon but high-ticket,
//   starting around $1000. Tier/commercial only nudge the price within a
//   service's own realistic band, never override it.

import crypto from 'crypto';
import { LARP_CONTACT_PHONES, LARP_SMS_PHONES } from './larpPhones';
import type { SmsMessage } from './smsTypes';
import type { Booking, BookingStatus, LeadSource, RecurringJob, RecurringFrequency, PageView } from './db';
import { type Invoice, type InvoiceLineItem, type InvoiceStatus, type PaymentMethod, BUSINESS_DEFAULTS, PAYMENT_DEFAULTS } from './invoice';

// Which categories of fake data to generate — mirrors AppSettings'
// larpFake* toggles. All default true so an empty options object still
// behaves like the original "generate everything" LARP mode.
export interface LarpOptions {
  fakeColdLeads?: boolean;
  fakeCalendar?: boolean;
}

export const LARP_ID_PREFIX = 'LARP-';
export const LARP_MIN_REVENUE = 10000;
export const LARP_MAX_REVENUE = 1000000;

export function seedLarpFeatureExamples(bookings: Booking[], fakeColdLeads = true): SmsMessage[] {
  const [active, inactive, cold, overdue] = bookings;
  if (!active || !inactive || !cold || !overdue) return [];
  const now = Date.now();
  const at = (days: number) => new Date(now - days * 86_400_000).toISOString();
  for (const [index, job] of [active, inactive, cold, overdue].entries()) {
    Object.assign(job, {
      phone: LARP_SMS_PHONES[index], email: '', scheduledAt: null, scheduledEnd: null,
      paid: false, paidAt: null, completedAt: null, autoMoved: false, autoMovedAt: null, autoMovedFrom: null,
      createdAt: at(50), updatedAt: at(50), statusChangedAt: at(50), adminNotes: '',
    });
  }
  active.status = 'contacted';
  inactive.status = 'uncontacted';
  cold.status = fakeColdLeads ? 'uncontacted' : 'quoted';
  overdue.status = 'completed';
  overdue.completedAt = at(44);
  overdue.quoteAmount = 480;
  const more = bookings.slice(4, LARP_SMS_PHONES.length);
  more.forEach((job, index) => {
    job.phone = LARP_SMS_PHONES[index + 4];
    job.email = '';
  });
  const sample = (job: Booking, direction: SmsMessage['direction'], body: string, age: number): SmsMessage => {
    const id = job.id + '-sms-' + direction + '-' + age;
    return { id, sid: id, recordId: job.id, phone: job.phone,
      kind: direction === 'inbound' ? 'reply' : 'manual', direction, body,
      status: direction === 'inbound' ? 'received' : 'delivered', actor: 'LARP',
      createdAt: at(age), updatedAt: at(age) };
  };
  const threads = [
    [active, 'Could I get a quote for the windows?', 'Sure. Are the flyscreens included?', 'Yes please, and the upstairs windows too.', 0.2],
    [cold, 'How long is the quote valid for?', 'You have two weeks to decide. Happy to answer any questions.', 'Thanks, I will check with my partner.', 16],
    [overdue, 'The job looks great, thanks!', 'Glad you are happy with it. The invoice is ready.', 'Could you resend the invoice link?', 0.1],
    [more[0], 'Do you have any times this week?', 'I can do tomorrow at 10 am or 2 pm.', 'The 2 pm slot tomorrow works for me.', 0.05],
    [more[1], 'Can you clean solar panels too?', 'Yes, how many panels are on the roof?', 'There are 14 panels, on a single-storey roof.', 0.3],
    [more[2], 'Can I move my appointment?', 'Sure, what day would suit you better?', 'Could we move it to next Tuesday morning?', 0.4],
    [more[3], 'Can I pay by card?', 'We can send a card payment link with your invoice.', 'Perfect, could you send it over?', 0.5],
  ] as const;
  return [sample(inactive, 'outbound', 'Are you still interested in a driveway and front path clean?', 3), ...threads.flatMap(([job, question, reply, followUp, age]) => job ? [
    sample(job, 'inbound', question, age + 0.02),
    sample(job, 'outbound', reply, age + 0.01),
    sample(job, 'inbound', followUp, age),
  ] : [])];
}

type Tier = 'premium' | 'upper' | 'mid' | 'value';

const SUBURBS: { name: string; tier: Tier; weight: number }[] = [
  // Premium — low weight, high ticket
  { name: 'Forrest', tier: 'premium', weight: 1 },
  { name: 'Griffith', tier: 'premium', weight: 2 },
  { name: 'Red Hill', tier: 'premium', weight: 2 },
  { name: 'Yarralumla', tier: 'premium', weight: 2 },
  { name: 'Deakin', tier: 'premium', weight: 2 },
  { name: 'Garran', tier: 'premium', weight: 2 },
  { name: 'Campbell', tier: 'premium', weight: 2 },
  { name: "O'Malley", tier: 'premium', weight: 1 },
  // Upper-mid
  { name: 'Aranda', tier: 'upper', weight: 3 },
  { name: 'Hughes', tier: 'upper', weight: 3 },
  { name: 'Curtin', tier: 'upper', weight: 3 },
  { name: 'Chifley', tier: 'upper', weight: 3 },
  { name: 'Farrer', tier: 'upper', weight: 3 },
  { name: 'Cook', tier: 'upper', weight: 3 },
  { name: 'Ainslie', tier: 'upper', weight: 4 },
  { name: 'Watson', tier: 'upper', weight: 3 },
  { name: 'Downer', tier: 'upper', weight: 3 },
  { name: 'Weston', tier: 'upper', weight: 3 },
  { name: 'Reid', tier: 'upper', weight: 2 },
  // Mid — the bulk of the volume
  { name: 'Belconnen', tier: 'mid', weight: 5 },
  { name: 'Bruce', tier: 'mid', weight: 4 },
  { name: 'Kaleen', tier: 'mid', weight: 5 },
  { name: 'Page', tier: 'mid', weight: 4 },
  { name: 'Dickson', tier: 'mid', weight: 4 },
  { name: 'Lyneham', tier: 'mid', weight: 4 },
  { name: 'Turner', tier: 'mid', weight: 3 },
  { name: 'Braddon', tier: 'mid', weight: 4 },
  { name: 'Gungahlin', tier: 'mid', weight: 6 },
  { name: 'Franklin', tier: 'mid', weight: 4 },
  { name: 'Harrison', tier: 'mid', weight: 4 },
  { name: 'Casey', tier: 'mid', weight: 4 },
  { name: 'Ngunnawal', tier: 'mid', weight: 4 },
  { name: 'Crace', tier: 'mid', weight: 3 },
  { name: 'Forde', tier: 'mid', weight: 3 },
  { name: 'Nicholls', tier: 'mid', weight: 3 },
  { name: 'Wright', tier: 'mid', weight: 3 },
  { name: 'Coombs', tier: 'mid', weight: 3 },
  // Value — lower ticket, still decent volume
  { name: 'Charnwood', tier: 'value', weight: 3 },
  { name: 'Latham', tier: 'value', weight: 3 },
  { name: 'Macgregor', tier: 'value', weight: 3 },
  { name: 'Melba', tier: 'value', weight: 3 },
  { name: 'Higgins', tier: 'value', weight: 3 },
  { name: 'Holt', tier: 'value', weight: 3 },
  { name: 'Kambah', tier: 'value', weight: 4 },
  { name: 'Wanniassa', tier: 'value', weight: 3 },
  { name: 'Gowrie', tier: 'value', weight: 2 },
  { name: 'Monash', tier: 'value', weight: 3 },
  { name: 'Chisholm', tier: 'value', weight: 2 },
  { name: 'Richardson', tier: 'value', weight: 2 },
  { name: 'Theodore', tier: 'value', weight: 2 },
];

// No longer an absolute $ range — the SERVICE sets that now (see jobValue).
// This is just a multiplier on top of a service's own price band: bigger,
// pricier homes in premium suburbs mean more glass or more paving, so they
// nudge the price up within that band rather than replacing it.
const TIER_MULTIPLIER: Record<Tier, [number, number]> = {
  premium: [1.1, 1.3],
  upper: [1.0, 1.15],
  mid: [0.9, 1.05],
  value: [0.8, 0.95],
};

// Deliberately not a mono-culture list — mixes Anglo, Indian, Vietnamese,
// Chinese, Italian and Greek Australian names, roughly matching a real
// Canberra customer base.
const FIRST_NAMES = [
  'James', 'Sarah', 'Michael', 'Emma', 'David', 'Olivia', 'Chris', 'Sophie', 'Daniel', 'Emily',
  'Priya', 'Raj', 'Anjali', 'Vikram', 'Aisha', 'Arjun', 'Deepika', 'Rohan', 'Neha', 'Sanjay',
  'Minh', 'Linh', 'Duc', 'Trang', 'Hoa',
  'Marco', 'Giulia', 'Nikolas', 'Elena', 'Antonio',
  'Wei', 'Mei', 'Jason', 'Grace', 'Liam', 'Chloe', 'Ben', 'Hannah', 'Josh', 'Natalie',
  'Tony', 'Anna', 'George', 'Maria', 'Peter', 'Kate', 'Andrew', 'Rachel', 'Simon', 'Laura',
];
const LAST_NAMES = [
  'Smith', 'Johnson', 'Williams', 'Brown', 'Taylor', 'Wilson', 'Anderson', 'Thomas', 'Jackson', 'White',
  'Patel', 'Sharma', 'Kumar', 'Singh', 'Reddy', 'Gupta', 'Chopra', 'Iyer',
  'Nguyen', 'Tran', 'Le', 'Pham', 'Vo',
  'Rossi', 'Bianchi', 'Papadopoulos', 'Costa', 'Moretti',
  'Chen', 'Wang', 'Liu', 'Zhang',
  'Martin', 'Clark', 'Lewis', 'Walker', 'Young', 'King', 'Scott', 'Green', 'Baker', 'Hall',
];
const BUSINESS_KINDS = [
  'Cafe', 'Dental', 'Medical Centre', 'Realty', 'Physio', 'Accounting', 'Legal', 'Vet Clinic',
  'Childcare', 'Hair Studio', 'Fitness', 'Bakery', 'Pharmacy', 'Motors',
];

const ADMIN_NOTES = [
  'Stingy customer', 'Nice bloke, tips well', '45 windows', 'Big place, bring extra water',
  'Dog in yard, watch out', 'Gate code 1234', 'Paid cash, no worries', 'Fussy about streaks',
  'Ladder needed for upstairs', 'Elderly couple, lovely', 'Ring doorbell twice', 'Park on street, no driveway',
  'Tenants, landlord pays', 'Wants quarterly', 'Screens were filthy', 'Quick job, in and out',
  'Bit of a chat, ran long', 'Access via side gate', 'Referred by neighbour', 'Watch the sensor light',
];
const CUSTOMER_NOTES = [
  'Please call before arriving', 'Dog is friendly but loud', 'Access from the back',
  'Happy to leave a key with neighbour', "We're usually home after 2pm", 'No need to knock, just get started',
];
const STREET_NAMES = [
  'Cooyong', 'Antill', 'Redfern', 'Wattle', 'Currong', 'Bunda', 'Elouera', 'Blackall', 'Marcus Clarke',
  'Limestone', 'Mouat', 'Wisdom', 'Cameron', 'Templeton', 'Hindmarsh', 'Kitchener', 'Dryandra', 'Weedon',
  'Hodgson', 'Erindale', 'Sulwood', 'Athllon', 'Heard', 'Kett', 'Wybalena', 'Boolimba', 'Bugden', 'Namatjira',
];
const STREET_TYPES = ['St', 'Ave', 'Cres', 'Pl', 'Cct', 'Dr', 'Way', 'Cl'];
const EMAIL_PROVIDERS = ['gmail.com', 'outlook.com', 'hotmail.com', 'bigpond.com', 'yahoo.com'];

function weightedPick<T extends { weight: number }>(items: T[]): T {
  const total = items.reduce((s, i) => s + i.weight, 0);
  let r = Math.random() * total;
  for (const it of items) { r -= it.weight; if (r <= 0) return it; }
  return items[items.length - 1];
}
const pick = <T,>(arr: T[]): T => arr[Math.floor(Math.random() * arr.length)];
// Average of two uniform draws — cheap triangular distribution, clusters
// toward the middle of the range instead of flat-uniform.
const triangular = (min: number, max: number) => min + ((Math.random() + Math.random()) / 2) * (max - min);
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * 86400000);
function addDaysStr(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00`);
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
}
const INVOICE_SERVICE_LABEL: Record<string, string> = {
  'window-washing': 'Window Cleaning',
  'pressure-washing': 'Pressure Washing',
  'flyscreen-repair': 'Flyscreen Repair',
  'solar-panel-cleaning': 'Solar Panel Cleaning',
  'other': 'Cleaning Service',
};
function invoiceServiceLabel(service: string): string {
  return service.split(',').map(s => INVOICE_SERVICE_LABEL[s] ?? s).join(' + ') || 'Cleaning Service';
}

// Per-service pricing — this is what actually sets the ticket size now.
// Tier/commercial apply as a multiplier on top of a service's own band, then
// each service clamps to its own realistic floor/ceiling so a premium-suburb
// commercial multiplier can never push a flyscreen repair into window-cleaning
// money (or vice versa).
function jobValue(service: string, tier: Tier, commercial: boolean): number {
  const [mLo, mHi] = TIER_MULTIPLIER[tier];
  const mult = mLo + Math.random() * (mHi - mLo);
  const commercialMult = commercial ? 1.1 + Math.random() * 0.2 : 1;

  switch (service) {
    case 'flyscreen-repair': {
      // Priced per screen, not per suburb — no tier scaling. A commercial
      // job might just have a few more screens, hence the small bump.
      const v = triangular(150, 350) * (commercial ? 1 + Math.random() * 0.2 : 1);
      return Math.round(Math.min(350, Math.max(150, v)) / 5) * 5;
    }
    case 'pressure-washing': {
      // Uncommon, high-ticket — driveways/big paved areas start around $1000.
      const v = triangular(1000, 2600) * mult * commercialMult;
      return Math.round(Math.min(3200, Math.max(1000, v)) / 5) * 5;
    }
    case 'window-washing,pressure-washing': {
      // Bundled job: a window clean plus a (slightly bundle-discounted) pressure wash.
      const v = (triangular(300, 800) + triangular(1000, 2400) * 0.85) * mult * commercialMult;
      return Math.round(Math.min(4000, Math.max(1000, v)) / 5) * 5;
    }
    case 'solar-panel-cleaning': {
      // Not specced by the business owner — kept modest, near a smaller window job.
      const v = triangular(150, 450) * mult * commercialMult;
      return Math.round(Math.min(700, Math.max(120, v)) / 5) * 5;
    }
    default: { // window-washing — the bulk of the business.
      // Usually $400-800 (triangular clusters toward the middle of its range);
      // a $1000+ job is a genuine outlier — a big or multi-storey place.
      const base = Math.random() < 0.92 ? triangular(250, 800) : triangular(900, 2000);
      const v = base * mult * commercialMult;
      return Math.round(Math.min(2000, Math.max(200, v)) / 5) * 5;
    }
  }
}

function fakeAddress(): string {
  const num = 1 + Math.floor(Math.random() * 180);
  return `${num} ${pick(STREET_NAMES)} ${pick(STREET_TYPES)}`;
}
function fakePhone(): string {
  return LARP_CONTACT_PHONES[Math.floor(Math.random() * LARP_CONTACT_PHONES.length)];
}
function fakeEmail(first: string, last: string): string {
  const suffix = Math.random() < 0.3 ? String(Math.floor(Math.random() * 99)) : '';
  return `${first.toLowerCase()}.${last.toLowerCase()}${suffix}@${pick(EMAIL_PROVIDERS)}`;
}
// Window cleaning is the bulk of the business; pressure washing is uncommon
// (high-ticket when it happens); flyscreen repairs are few and far between.
function pickService(): string {
  const r = Math.random();
  if (r < 0.66) return 'window-washing';
  if (r < 0.76) return 'pressure-washing';
  if (r < 0.83) return 'window-washing,pressure-washing';
  if (r < 0.95) return 'solar-panel-cleaning';
  return 'flyscreen-repair';
}
function businessHour(day: Date): Date {
  const hour = 8 + Math.floor(Math.random() * 8); // 8am - 3pm starts
  const minute = pick([0, 15, 30, 45]);
  const dt = new Date(day);
  dt.setHours(hour, minute, 0, 0);
  return dt;
}
const LEAD_SOURCES: LeadSource[] = ['called-us', 'we-called', 'door-to-door', 'in-person', 'real-estate', 'other'];

let nameSeq = 0;
function makeName(usedNames: Set<string>, commercial: boolean, suburb: string): string {
  if (commercial) {
    return `${suburb} ${pick(BUSINESS_KINDS)}`;
  }
  for (let tries = 0; tries < 20; tries++) {
    const full = `${pick(FIRST_NAMES)} ${pick(LAST_NAMES)}`;
    if (!usedNames.has(full)) { usedNames.add(full); return full; }
  }
  nameSeq += 1;
  return `${pick(FIRST_NAMES)} ${pick(LAST_NAMES)} ${nameSeq}`;
}

// Shared day-by-day density curve — bookings and (fake) page views both ride
// this same story arc so they stay consistent with each other: sparse
// weekend-only from ~5 months back, ramping up from ~10 weeks ago, peaking
// ~8 weeks ago and holding high since, then a future pipeline that tapers
// off the further out it goes. All offsets are relative to "now", so this
// stays coherent no matter when it's actually run.
function buildDayWeights() {
  const now = new Date();
  const today0 = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const peakStart = addDays(today0, -55);
  const rampStart = addDays(today0, -72);
  const histStart = addDays(rampStart, -70);
  const futureEnd = addDays(today0, 42);

  const density = (d: Date): number => {
    const isWeekend = d.getDay() === 0 || d.getDay() === 6;
    if (d.getTime() < histStart.getTime()) return 0;
    if (d.getTime() < rampStart.getTime()) return isWeekend ? 0.15 : 0;
    if (d.getTime() < peakStart.getTime()) {
      const frac = (d.getTime() - rampStart.getTime()) / (peakStart.getTime() - rampStart.getTime());
      return 0.2 + frac * 0.8;
    }
    if (d.getTime() <= today0.getTime()) return 0.9 + Math.random() * 0.3;
    const daysOut = (d.getTime() - today0.getTime()) / 86400000;
    return Math.max(0, 1 - daysOut / 42) * 0.7;
  };

  const days: Date[] = [];
  for (let d = histStart; d.getTime() <= futureEnd.getTime(); d = addDays(d, 1)) days.push(d);
  const weights = days.map(density);
  const totalWeight = weights.reduce((s, w) => s + w, 0) || 1;
  return { days, weights, totalWeight, today0, histStart };
}

function makeLarpBooking(
  day: Date, today0: Date, histStart: Date, usedNames: Set<string>, index: number,
  fakeColdLeads: boolean, fakeCalendar: boolean,
): Booking {
  const now = new Date().toISOString();
  const suburbInfo = weightedPick(SUBURBS);
  const commercial = Math.random() < 0.12;
  const isFuture = day.getTime() > today0.getTime();
  const service = pickService();
  const value = jobValue(service, suburbInfo.tier, commercial);
  const name = makeName(usedNames, commercial, suburbInfo.name);
  const [first, last] = commercial ? ['', ''] : name.split(' ');
  const fromWebsite = Math.random() < 0.72;

  let status: BookingStatus;
  let paid = false;
  let scheduledAt: string | null = null;
  let scheduledEnd: string | null = null;
  let completedAt: string | null = null;
  let paidAt: string | null = null;
  let autoMoved = false;
  let autoMovedAt: string | null = null;
  let autoMovedFrom: BookingStatus | null = null;
  let createdAtDate: Date;

  if (isFuture) {
    // Never "uncontacted"/"contacted" — see file header. Mostly booked in, a few still just quoted.
    status = Math.random() < 0.88 ? 'confirmed' : 'quoted';
    if (status === 'confirmed' && fakeCalendar) {
      const start = businessHour(day);
      scheduledAt = start.toISOString();
      scheduledEnd = new Date(start.getTime() + (60 + Math.floor(Math.random() * 120)) * 60000).toISOString();
    }
    const bookedDaysAgo = Math.floor(Math.random() * 20);
    createdAtDate = new Date(Math.max(addDays(today0, -bookedDaysAgo).getTime(), histStart.getTime()));
  } else {
    const leadDays = 1 + Math.floor(Math.random() * 6);
    createdAtDate = new Date(Math.max(addDays(day, -leadDays).getTime(), histStart.getTime()));

    // A small slice of past leads went cold instead of ever being worked —
    // tagged exactly like a real 14-day auto-move so it behaves identically
    // (shows in the Cold Leads section with the same "Auto" badge).
    const coldChance = fakeColdLeads ? 0.05 : 0;
    const r = Math.random();
    if (r < coldChance) {
      status = 'cold';
      autoMoved = true;
      autoMovedFrom = 'uncontacted';
      autoMovedAt = new Date(Math.min(addDays(createdAtDate, 14).getTime(), today0.getTime())).toISOString();
    } else if (r < coldChance + 0.80) { status = 'completed'; paid = true; }
    else if (r < coldChance + 0.80 + 0.12) { status = 'completed'; paid = false; }
    else { status = 'cancelled'; }

    if (status === 'completed' || status === 'cancelled') {
      if (fakeCalendar) {
        const start = businessHour(day);
        scheduledAt = start.toISOString();
        scheduledEnd = new Date(start.getTime() + (60 + Math.floor(Math.random() * 120)) * 60000).toISOString();
      }
    }
    if (status === 'completed') {
      const base = scheduledAt ? new Date(scheduledAt) : businessHour(day);
      completedAt = new Date(base.getTime() + (2 + Math.random() * 4) * 3600000).toISOString();
      if (paid) {
        const paidDelayDays = Math.floor(Math.random() * 8);
        paidAt = new Date(Math.min(addDays(new Date(completedAt), paidDelayDays).getTime(), today0.getTime())).toISOString();
      }
    }
  }

  const manual = !fromWebsite;
  return {
    id: `${LARP_ID_PREFIX}${Date.now()}-${index}`,
    name,
    email: commercial ? '' : fakeEmail(first, last),
    phone: fakePhone(),
    service: service as Booking['service'],
    propertyType: commercial ? 'commercial' : 'residential',
    address: fakeAddress(),
    suburb: suburbInfo.name,
    preferredDate: '',
    preferredTime: '',
    notes: !commercial && Math.random() < 0.15 ? pick(CUSTOMER_NOTES) : '',
    status,
    quoteAmount: value,
    adminNotes: Math.random() < 0.35 ? pick(ADMIN_NOTES) : '',
    paid,
    source: manual ? 'manual' : 'website',
    paidAt,
    customerMarkedPaidAt: null,
    completedAt,
    assignedGuestId: null,
    assignedAt: null,
    scheduledAt,
    scheduledEnd,
    recurringId: null,
    leadSource: manual ? pick(LEAD_SOURCES) : null,
    groupId: null,
    publicToken: `bk_${crypto.randomBytes(12).toString('hex')}`,
    feedbackStars: null,
    feedbackText: null,
    feedbackAt: null,
    contactedAt: null,
    sortOrder: null,
    autoMoved,
    autoMovedAt,
    autoMovedFrom,
    createdAt: createdAtDate.toISOString(),
    updatedAt: now,
  };
}

// Builds the full fake booking set for a given revenue target.
export function buildLarpBookings(revenueTarget: number, opts: LarpOptions = {}): Booking[] {
  const fakeColdLeads = opts.fakeColdLeads ?? true;
  const fakeCalendar = opts.fakeCalendar ?? true;
  const { days, weights, totalWeight, today0, histStart } = buildDayWeights();

  // Divisor tuned empirically against the actual generated mix (most jobs paid,
  // some future/cancelled/unpaid diluting it) so the slider lands close to its
  // target revenue rather than a token fraction of it.
  const target = Math.max(LARP_MIN_REVENUE, Math.min(LARP_MAX_REVENUE, revenueTarget));
  const totalJobs = Math.max(30, Math.min(1700, Math.round(target / 650)));

  const bookings: Booking[] = [];
  const usedNames = new Set<string>();
  let seq = 0;
  days.forEach((day, i) => {
    const expected = (weights[i] / totalWeight) * totalJobs;
    const count = Math.floor(expected) + (Math.random() < expected - Math.floor(expected) ? 1 : 0);
    for (let j = 0; j < count; j++) bookings.push(makeLarpBooking(day, today0, histStart, usedNames, seq++, fakeColdLeads, fakeCalendar));
  });

  return bookings;
}

// One invoice per fake booking (skipping cancelled jobs — you don't invoice
// work that didn't happen). Numbers start at GB9000+, deliberately far above
// where the real sequence will realistically be, and are inserted via
// insertRawInvoice() which bypasses the atomic invoice_counter entirely — so
// this can never collide with, or disturb, real invoice numbering.
export function buildLarpInvoices(bookings: Booking[]): Invoice[] {
  const now = new Date().toISOString();
  const invoices: Invoice[] = [];
  let i = 0;
  for (const b of bookings) {
    if (b.status === 'cancelled') continue;
    if (typeof b.quoteAmount !== 'number' || b.quoteAmount <= 0) continue;
    i += 1;
    const seq = 9000 + i;
    const amount = b.quoteAmount;
    const items: InvoiceLineItem[] = [{
      description: invoiceServiceLabel(b.service),
      detail: '',
      serviceAddress: [b.address, b.suburb].filter(Boolean).join(', '),
      date: (b.completedAt ?? b.scheduledAt ?? b.createdAt).slice(0, 10),
      amount,
    }];

    let status: InvoiceStatus;
    let sentAt: string | null = null;
    let paidAt: string | null = null;
    let paymentMethod: PaymentMethod | null = null;
    let invoiceDate: string;
    let dueDate: string;

    if (b.status === 'completed' && b.paid) {
      status = 'paid';
      invoiceDate = (b.completedAt ?? b.createdAt).slice(0, 10);
      sentAt = b.completedAt ?? b.createdAt;
      dueDate = addDaysStr(invoiceDate, 14);
      paidAt = b.paidAt ?? sentAt;
      paymentMethod = pick<PaymentMethod>(['bank_transfer', 'bank_transfer', 'bank_transfer', 'cash', 'card']);
    } else if (b.status === 'completed' && !b.paid) {
      status = 'sent';
      invoiceDate = (b.completedAt ?? b.createdAt).slice(0, 10);
      sentAt = b.completedAt ?? b.createdAt;
      dueDate = addDaysStr(invoiceDate, 14);
    } else {
      // Confirmed/quoted future work — prepped ahead of time, not sent yet.
      status = 'draft';
      invoiceDate = b.createdAt.slice(0, 10);
      dueDate = addDaysStr(invoiceDate, 14);
    }

    const viewed = status !== 'draft' && Math.random() < 0.6;

    invoices.push({
      id: `${LARP_ID_PREFIX}INV-${Date.now()}-${i}`,
      number: `GB${seq}`,
      seq,
      isTaxInvoice: false,
      status,
      paymentMethod,
      ...BUSINESS_DEFAULTS,
      showFromAddress: true,
      billToName: b.name,
      billToLines: '',
      client: { show: false, clientName: '', trn: '', fileNo: '', claimRef: '' },
      invoiceDate, serviceDate: invoiceDate, dueDate,
      items, subtotal: amount, total: amount,
      notes: '',
      ...PAYMENT_DEFAULTS,
      token: `inv_${crypto.randomBytes(12).toString('hex')}`,
      bookingId: b.id,
      bookingIds: [b.id],
      ownerGuestId: null,
      createdAt: now, updatedAt: now, sentAt, paidAt,
      viewCount: viewed ? 1 + Math.floor(Math.random() * 3) : 0,
      firstViewedAt: viewed ? sentAt : null,
      lastViewedAt: viewed ? sentAt : null,
      squarePaymentLinkUrl: null, squareOrderId: null, squarePaymentId: null, squareLinkAmount: null, squarePaidAt: null,
    });
  }
  return invoices;
}

// A handful of recurring customers so /admin/recurring looks lived-in too.
// nextDate is kept 60-90 days out on purpose — belt and braces alongside the
// id-prefix skip in runRecurringDue() (db.ts) so these can never get
// auto-booked into a real, untagged booking by the daily cron.
export function buildLarpRecurringPlans(count = 8): RecurringJob[] {
  const now = new Date().toISOString();
  const frequencies: RecurringFrequency[] = ['monthly', 'monthly', 'monthly', 'quarterly', 'quarterly', 'biannual'];
  const usedNames = new Set<string>();
  const plans: RecurringJob[] = [];
  for (let i = 0; i < count; i++) {
    const suburbInfo = weightedPick(SUBURBS);
    const commercial = Math.random() < 0.15;
    const name = makeName(usedNames, commercial, suburbInfo.name);
    const [first, last] = commercial ? ['', ''] : name.split(' ');
    const nextDate = addDaysStr(new Date().toISOString().slice(0, 10), 60 + Math.floor(Math.random() * 30));
    plans.push({
      id: `${LARP_ID_PREFIX}RJ-${Date.now()}-${i}`,
      name,
      phone: fakePhone(),
      email: commercial ? '' : fakeEmail(first, last),
      address: fakeAddress(),
      suburb: suburbInfo.name,
      service: pickService(),
      propertyType: commercial ? 'commercial' : 'residential',
      frequency: pick(frequencies),
      customInterval: null,
      customIntervalUnit: 'weeks',
      discount: null,
      nextDate,
      preferredTime: pick(['Morning', 'Afternoon', '9am', '1pm']),
      notes: Math.random() < 0.3 ? pick(ADMIN_NOTES) : '',
      visitPrice: pick([120, 150, 180, 200, 250]),
      billingCycle: pick(['per_visit', 'per_visit', 'monthly']),
      customBillingCycle: null,
      active: true,
      lastBookingId: null,
      portal: null,
      createdAt: now,
      updatedAt: now,
    });
  }
  return plans;
}

// "Fake numbers" — site traffic for the Site Stats tab. Independent of the
// bookings above (pageviews is its own table), but rides the same day-weight
// curve so the story stays consistent: a traffic bump lines up with the
// booking bump. Visitor ids are prefixed `larp_` — pageviews.id is a bigserial
// (no text id to tag), so that prefix is what deleteLarpPageViews cleans up by.
export const LARP_VISITOR_PREFIX = 'larp_';
const PATH_POOL = [
  '/', '/', '/', '/', '/faq', '/blog', '/privacy', '/terms',
  '/blog/window-cleaning-cost-canberra', '/blog/how-often-should-you-clean-windows',
  '/blog/pressure-washing-driveway-canberra', '/blog/professional-window-cleaning-vs-diy',
  '/areas/gungahlin', '/areas/belconnen', '/areas/dickson', '/areas/ainslie',
  '/services/commercial-window-cleaning-canberra', '/services/pressure-washing-canberra',
];
const REFERRER_POOL = ['google.com', 'google.com', 'facebook.com', 'instagram.com', 'bing.com', 'm.facebook.com'];

export function buildLarpPageViews(revenueTarget: number): PageView[] {
  const { days, weights, totalWeight, today0 } = buildDayWeights();
  const target = Math.max(LARP_MIN_REVENUE, Math.min(LARP_MAX_REVENUE, revenueTarget));
  const totalSessions = Math.max(40, Math.min(2500, Math.round(target / 300)));

  const views: PageView[] = [];
  days.forEach((day, i) => {
    if (day.getTime() > today0.getTime()) return; // no future traffic
    const expected = (weights[i] / totalWeight) * totalSessions;
    const sessions = Math.floor(expected) + (Math.random() < expected - Math.floor(expected) ? 1 : 0);
    for (let s = 0; s < sessions; s++) {
      const visitor = `${LARP_VISITOR_PREFIX}${crypto.randomBytes(6).toString('hex')}`;
      const referrer = Math.random() < 0.45 ? pick(REFERRER_POOL) : '';
      const pagesInSession = 1 + Math.floor(Math.random() * 3);
      const baseHour = 7 + Math.floor(Math.random() * 15);
      const baseMinute = Math.floor(Math.random() * 60);
      for (let p = 0; p < pagesInSession; p++) {
        const dt = new Date(day);
        dt.setHours(baseHour, baseMinute + p * 3, 0, 0);
        views.push({
          path: p === 0 ? pick(PATH_POOL) : pick(PATH_POOL),
          referrer: p === 0 ? referrer : '',
          visitor,
          createdAt: dt.toISOString(),
        });
      }
    }
  });
  return views;
}
