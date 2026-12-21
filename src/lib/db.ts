import { overlapsBooking } from './smartActionRules';
import type { QuoteOffer } from './quoteOutreachTypes';
import type { SmartActionRecord } from './smartActionTypes';
import { BOOKING_SMS_REMINDERS, COLD_ACTIVITY_MS, hasReadSms, smsMessageTime, smsPhone, type SmsMessage, type SmsPreference, type SmsReadState, type SmsRoute } from './smsTypes';
import { callState, sydneyDay, type CallState } from './callingTypes';
import type { StaffProfile } from './staff';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { neon } from '@neondatabase/serverless';
import {
  type Invoice, type InvoiceInput, type InvoiceLineItem, type InvoiceStatus,
  type PaymentProfile, type BusinessProfile, INVOICE_PREFIX, INVOICE_START_SEQ,
  SEED_PAYMENT_PROFILES, SEED_BUSINESS_PROFILES, computeTotals, isInvoiceOverdue, debtorDays,
} from './invoice';
import { type AppSettings, DEFAULT_SETTINGS } from './settings';
import { type VaultItem } from './vault';
import { type Quote, type QuoteInput, type QuoteStatus, type QuoteOtherLine, type PackagePricesCents, type PackageKey, QUOTE_PREFIX, QUOTE_START_SEQ, isPackageKey, isPackageQuote, packageTotal, PACKAGE_INFO, activeQuoteIdsForBooking, summarizeActiveQuotes } from './quote';
import { type PaymentDueTerms, DEFAULT_PAYMENT_DUE_TERMS, isPaymentDueTerms } from './invoice';
import { type ActivityEntry, type InvoiceViewSession } from './activity';
import { discountFor } from './recurring';
import type { ContractTerms } from './contract';
import { computePageEngagement, computeScrollBuckets, computeSiteWideTimeStats, computeBookingFunnel } from './analytics';

const DB_PATH = path.join(process.cwd(), 'data', 'bookings.json');
const PV_PATH = path.join(process.cwd(), 'data', 'pageviews.json');
const FUNNEL_PATH = path.join(process.cwd(), 'data', 'booking-funnel.json');
const PHOTO_PATH = path.join(process.cwd(), 'data', 'photos.json');
const RECURRING_PATH = path.join(process.cwd(), 'data', 'recurring.json');
const INVOICE_PATH = path.join(process.cwd(), 'data', 'invoices.json');
const PAYMENT_PROFILE_PATH = path.join(process.cwd(), 'data', 'payment-profiles.json');
const BUSINESS_PROFILE_PATH = path.join(process.cwd(), 'data', 'business-profiles.json');
const GUEST_PATH = path.join(process.cwd(), 'data', 'guests.json');
const GROUP_PATH = path.join(process.cwd(), 'data', 'booking-groups.json');
const SETTINGS_PATH = path.join(process.cwd(), 'data', 'settings.json');
const QUOTE_OFFERS_PATH = path.join(process.cwd(), 'data', 'quote-offers.json');
const ACTIVITY_PATH = path.join(process.cwd(), 'data', 'activity-log.json');
const INVOICE_VIEWS_PATH = path.join(process.cwd(), 'data', 'invoice-views.json');
const VAULT_PATH = path.join(process.cwd(), 'data', 'vault.json');
const QUOTES_PATH = path.join(process.cwd(), 'data', 'quotes.json');
const ACTIVITY_MAX_ROWS = 2000; // local JSON store only — Neon has no cap

export type BookingStatus = 'uncontacted' | 'contacted' | 'quote-booked' | 'quoted' | 'confirmed' | 'completed' | 'cancelled' | 'cold';
export type ServiceType = 'window-washing' | 'pressure-washing' | 'both' | 'flyscreen-repair' | 'solar-panel-cleaning' | 'other';
export type PropertyType = 'residential' | 'commercial';
export type BookingSource = 'website' | 'manual' | 'facebook-lead-ad';

export interface Booking {
  quoteStaff?: StaffProfile;
  callingManaged?: boolean;
  createdBy?: string | null;
  id: string;
  name: string;
  email: string;
  phone: string;
  service: ServiceType;
  propertyType: PropertyType;
  address: string;
  suburb: string;
  preferredDate: string;
  preferredTime: string;
  notes: string;
  status: BookingStatus;
  quoteAmount?: number | null;
  activeQuoteIds?: string[] | null;
  quotedServices?: string[] | null;
  adminNotes?: string;
  paid: boolean;
  source: BookingSource;
  paidAt?: string | null;      // date the booking was marked paid (editable)
  customerMarkedPaidAt?: string | null; // customer clicked "I've paid" on the invoice —
                                         // NOT the same as `paid`. Only counts once the
                                         // money is actually seen in the account.
  completedAt?: string | null; // date the job was marked completed (editable)
  assignedGuestId?: string | null; // guest (subcontractor) this job was sent to
  assignedAt?: string | null;      // when it was assigned
  scheduledAt?: string | null;     // internal calendar slot start (ISO). null = not in calendar
  scheduledEnd?: string | null;    // slot end (ISO). null = default duration from scheduledAt
  recurringId?: string | null;     // recurring plan that generated this booking (customer history)
  leadSource?: LeadSource | null;  // "how did we get this job?" (manual adds)
  attributionSource?: string | null; // auto-captured for website bookings: "Facebook (bio link)",
                                      // "Google Maps", "Google (search)", "Direct", etc. — see src/lib/attribution.ts
  groupId?: string | null;         // booking group this job belongs to
  externalLeadId?: string | null;  // Meta leadgen_id (facebook-lead-ad source) — dedupes webhook retries
  publicToken?: string | null;     // unguessable token for the customer thank-you page
  feedbackStars?: number | null;   // customer rating 1-5 (from the thank-you page)
  feedbackText?: string | null;    // written feedback (shown for 1-3 stars)
  feedbackAt?: string | null;      // when feedback was left
  contactedAt?: string | null;     // auto-stamped the first time status flips to "contacted"
                                    // (mirrors completedAt) — when the lead was first followed up
  quotedAt?: string | null;        // auto-stamped every time status enters "quoted" (resets on
                                    // re-quote, unlike the "first time only" fields above) — powers
                                    // the "unscheduled a week after quoting" Pipeline -> Leads auto-revert
  sortOrder?: number | null;       // manual drag order (Bookings tab, select mode). null = unset
  statusChangedAt?: string | null;
  autoMoved?: boolean;             // true while the CURRENT status was set by the stale-lead
                                    // job, not a person — cleared the moment anyone changes
                                    // status manually (see withAutoMoveReset)
  autoMovedAt?: string | null;     // when the auto-move happened
  autoMovedFrom?: BookingStatus | null; // status it was auto-moved from, so "Undo" can restore it
  flaggedAt?: string | null;       // set when something's gone wrong on this job; null = not flagged
  flagNote?: string | null;        // description of what went wrong
  deletedAt?: string | null;       // soft-delete: set instead of removing the row. Excluded from
                                    // every normal list/stats query while set. Restorable from
                                    // Settings -> Deleted bookings for 60 days, then purged for good.
  createdAt: string;
  updatedAt: string;
}

// How a manually-added job came in. Powers the customer-sources analytics chart.
export type LeadSource = 'called-us' | 'we-called' | 'door-to-door' | 'in-person' | 'real-estate' | 'other';
export const LEAD_SOURCES: { value: LeadSource; label: string }[] = [
  { value: 'called-us', label: 'Called us' },
  { value: 'we-called', label: 'We called them' },
  { value: 'door-to-door', label: 'Door to door' },
  { value: 'in-person', label: 'In person' },
  { value: 'real-estate', label: 'Real estate agent' },
  { value: 'other', label: 'Other' },
];

// ─── Guests (subcontractor / guest logins) ──────────────────────────────────
export interface Guest {
  id: string;            // GST-timestamp
  name: string;
  passwordHash: string;  // HMAC hash — never sent to the client
  active: boolean;
  createdAt: string;
}
export type NewGuest = { name: string; passwordHash: string; active?: boolean };

export type NewBooking = Omit<Booking, 'id' | 'createdAt' | 'updatedAt' | 'status' | 'source' | 'paid'> & {
  status?: BookingStatus;
  source?: BookingSource;
  paid?: boolean;
};

export interface PageView {
  path: string;
  referrer: string;
  visitor: string;
  // viewId correlates this row with a later "how far did they scroll" beacon
  // sent when the visitor leaves the page — sent separately from the initial
  // view (which fires on arrival) since we don't know the final depth yet.
  // Both are optional so LARP's fake page views (which never scroll) and any
  // pre-migration rows still type-check with no data.
  viewId?: string | null;
  maxScrollPercent?: number | null;
  durationSeconds?: number | null;
  createdAt: string;
}
export type NewPageView = Omit<PageView, 'createdAt'>;

// One row per visitor session that touched the booking form (src/app/page.tsx's
// Book component), recording only the furthest field they reached — see
// BOOKING_FUNNEL_STEPS in src/lib/analytics.ts for the step order.
export interface FunnelEvent {
  visitor: string;
  step: string;
  submitted: boolean;
  createdAt: string;
}
export type NewFunnelEvent = Omit<FunnelEvent, 'createdAt'>;

// ─── Job photos (before / after documentation) ──────────────────────────────
export type PhotoType = 'before' | 'after' | 'progress';
export interface BookingPhoto {
  id: string;         // PH-timestamp-rand
  bookingId: string;
  type: PhotoType;
  url: string;        // Vercel Blob URL in prod, /uploads/... locally
  createdAt: string;
}

// ─── Recurring jobs (plan customers: weekly / fortnightly / monthly / quarterly / biannual / custom) ────────
export type RecurringFrequency = 'weekly' | 'fortnightly' | 'monthly' | 'quarterly' | 'biannual' | 'custom';
// How often the customer is actually invoiced — separate from `frequency`
// (how often the crew shows up). A weekly-visit plan might still be billed
// once a month, for instance.
export type BillingCycle = 'per_visit' | 'monthly' | 'custom';
// Unit for a 'custom' cadence: "every N weeks / months / years".
export type IntervalUnit = 'weeks' | 'months' | 'years';
// A recurring customer's profile. Every booking made for them (auto-booked by
// the cron, "New job" on the profile, or linked when the profile was created)
// carries recurringId = this id, which is what ties their history together.
export interface RecurringJob {
  createdBy?: string | null;
  id: string;         // RJ-timestamp
  name: string;
  phone: string;
  email: string;
  address: string;
  suburb: string;
  service: string;    // comma-separated, same convention as bookings
  propertyType: PropertyType;
  frequency: RecurringFrequency;
  // Only meaningful when frequency === 'custom' — every N customIntervalUnit
  // (every 5 weeks, every 2 months, every year...). Stored in the old
  // custom_interval_weeks column, which predates the unit picker.
  customInterval: number | null;
  customIntervalUnit: IntervalUnit;
  // $ off each visit for being on the plan (website tiers: monthly $100,
  // quarterly $75, twice a year $50), only on jobs over $200 — see lib/recurring.ts.
  discount: number | null;
  nextDate: string;   // YYYY-MM-DD of the next visit; advanced by the cron after each auto-create
  preferredTime: string;
  notes: string;
  visitPrice: number | null;  // $ charged per visit (what this plan is worth)
  billingCycle: BillingCycle;
  customBillingCycle: string | null;  // free text, only used when billingCycle === 'custom'
  active: boolean;
  lastBookingId: string | null;
  portal: CustomerPortal | null;  // customer portal login + signed contract (see src/lib/portal.ts)
  createdAt: string;
  updatedAt: string;
}
// A recurring customer's portal (/portal/[token]): they open the link, enter
// the 4-digit PIN, sign the contract once, then see their jobs/invoices/quotes.
export interface CustomerPortal {
  token: string;            // cp_<24 hex>, the unguessable part of the link
  pin: string;              // 4 digits, shown to admin on the profile
  sessionVersion: number;   // bumped on a new PIN, which signs everyone out
  failCount: number;        // wrong PINs in a row; locks for a while at PORTAL_MAX_FAILS
  lockedUntil: string | null;
  contract: SignedContract | null;
  requests: PortalRequest[];
}
export interface SignedContract {
  version: number;          // CONTRACT_VERSION at signing
  signedAt: string;         // ISO
  termStart: string;        // YYYY-MM-DD (Canberra), the day it was signed
  signerName: string;       // typed full name
  signature: string;        // drawn signature, PNG data URL
  ip: string;
  userAgent: string;
  terms: ContractTerms;     // snapshot of the numbers it was signed under
  text: string;             // the exact agreement text shown
}
export interface PortalRequest {
  id: string;
  type: 'book' | 'reschedule';
  bookingId: string | null; // the new booking (book) or the job to move (reschedule)
  preferredDate: string;    // YYYY-MM-DD
  preferredTime: string;
  note: string;
  createdAt: string;
  doneAt: string | null;    // admin ticked it off
}
export type NewRecurringJob = Omit<RecurringJob, 'id' | 'createdAt' | 'updatedAt' | 'lastBookingId' | 'active' | 'customIntervalUnit' | 'discount' | 'portal'> & {
  active?: boolean; customIntervalUnit?: IntervalUnit; discount?: number | null;
};

// ─── Storage mode ────────────────────────────────────────────────────────────
// DATABASE_URL set  → Neon Postgres (production / Vercel)
// DATABASE_URL unset → local JSON file (dev on your machine)

// The neon() HTTP driver wants the DIRECT (unpooled) endpoint. Vercel's Neon
// integration sets DATABASE_URL to the pooled host (-pooler), where the HTTP
// SQL endpoint hangs. Prefer the unpooled URL, fall back to whatever exists.
const CONN =
  process.env.DATABASE_URL_UNPOOLED ||
  process.env.POSTGRES_URL_NON_POOLING ||
  process.env.DATABASE_URL ||
  process.env.POSTGRES_URL;
const sql = CONN ? neon(CONN) : null;

export const DB_DEBUG = {
  chosen:
    process.env.DATABASE_URL_UNPOOLED ? 'DATABASE_URL_UNPOOLED'
    : process.env.POSTGRES_URL_NON_POOLING ? 'POSTGRES_URL_NON_POOLING'
    : process.env.DATABASE_URL ? 'DATABASE_URL'
    : process.env.POSTGRES_URL ? 'POSTGRES_URL' : 'none',
  host: (() => { try { return CONN ? new URL(CONN).host : null; } catch { return 'parse-failed'; } })(),
  present: {
    DATABASE_URL: !!process.env.DATABASE_URL,
    DATABASE_URL_UNPOOLED: !!process.env.DATABASE_URL_UNPOOLED,
    POSTGRES_URL: !!process.env.POSTGRES_URL,
    POSTGRES_URL_NON_POOLING: !!process.env.POSTGRES_URL_NON_POOLING,
    POSTGRES_PRISMA_URL: !!process.env.POSTGRES_PRISMA_URL,
  },
};

// Fail fast instead of hanging if the DB is unreachable.
function withTimeout<T>(p: Promise<T>, ms = 8000): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`DB timeout after ${ms}ms`)), ms)),
  ]);
}

/* eslint-disable @typescript-eslint/no-explicit-any */
function rowToBooking(r: any): Booking {
  const calling = callState(r.call_state);
  return {
    createdBy: r.created_by ?? null,
    quoteStaff: calling.quoteStaff,
    callingManaged: isCallingManaged(calling),
    id: r.id,
    name: r.name,
    email: r.email,
    phone: r.phone,
    service: r.service,
    propertyType: r.property_type,
    address: r.address,
    suburb: r.suburb,
    preferredDate: r.preferred_date,
    preferredTime: r.preferred_time,
    notes: r.notes ?? '',
    status: r.status,
    quoteAmount: r.quote_amount === null || r.quote_amount === undefined ? null : Number(r.quote_amount),
    activeQuoteIds: r.active_quote_ids == null ? null : parseStringArray(r.active_quote_ids),
    quotedServices: r.quoted_services == null ? null : parseStringArray(r.quoted_services),
    adminNotes: r.admin_notes ?? '',
    paid: r.paid === true || r.paid === 1,
    source: r.source ?? 'website',
    paidAt: r.paid_at == null ? null : (typeof r.paid_at === 'string' ? r.paid_at : new Date(r.paid_at).toISOString()),
    customerMarkedPaidAt: r.customer_marked_paid_at == null ? null : (typeof r.customer_marked_paid_at === 'string' ? r.customer_marked_paid_at : new Date(r.customer_marked_paid_at).toISOString()),
    completedAt: r.completed_at == null ? null : (typeof r.completed_at === 'string' ? r.completed_at : new Date(r.completed_at).toISOString()),
    assignedGuestId: r.assigned_guest_id ?? null,
    assignedAt: r.assigned_at == null ? null : (typeof r.assigned_at === 'string' ? r.assigned_at : new Date(r.assigned_at).toISOString()),
    scheduledAt: r.scheduled_at == null ? null : (typeof r.scheduled_at === 'string' ? r.scheduled_at : new Date(r.scheduled_at).toISOString()),
    scheduledEnd: r.scheduled_end == null ? null : (typeof r.scheduled_end === 'string' ? r.scheduled_end : new Date(r.scheduled_end).toISOString()),
    recurringId: r.recurring_id ?? null,
    leadSource: r.lead_source ?? null,
    attributionSource: r.attribution_source ?? null,
    groupId: r.group_id ?? null,
    externalLeadId: r.external_lead_id ?? null,
    publicToken: r.public_token ?? null,
    feedbackStars: r.feedback_stars == null ? null : Number(r.feedback_stars),
    feedbackText: r.feedback_text ?? null,
    feedbackAt: r.feedback_at == null ? null : (typeof r.feedback_at === 'string' ? r.feedback_at : new Date(r.feedback_at).toISOString()),
    contactedAt: r.contacted_at == null ? null : (typeof r.contacted_at === 'string' ? r.contacted_at : new Date(r.contacted_at).toISOString()),
    quotedAt: r.quoted_at == null ? null : (typeof r.quoted_at === 'string' ? r.quoted_at : new Date(r.quoted_at).toISOString()),
    sortOrder: r.sort_order == null ? null : Number(r.sort_order),
    statusChangedAt: r.status_changed_at == null ? null : new Date(r.status_changed_at).toISOString(),
    autoMoved: r.auto_moved === true || r.auto_moved === 1,
    autoMovedAt: r.auto_moved_at == null ? null : (typeof r.auto_moved_at === 'string' ? r.auto_moved_at : new Date(r.auto_moved_at).toISOString()),
    autoMovedFrom: r.auto_moved_from ?? null,
    flaggedAt: r.flagged_at == null ? null : (typeof r.flagged_at === 'string' ? r.flagged_at : new Date(r.flagged_at).toISOString()),
    flagNote: r.flag_note ?? null,
    deletedAt: r.deleted_at == null ? null : (typeof r.deleted_at === 'string' ? r.deleted_at : new Date(r.deleted_at).toISOString()),
    createdAt: typeof r.created_at === 'string' ? r.created_at : new Date(r.created_at).toISOString(),
    updatedAt: typeof r.updated_at === 'string' ? r.updated_at : new Date(r.updated_at).toISOString(),
  };
}

let schemaReady: Promise<void> | null = null;
// Exported so a long-lived caller that isn't a per-request server (e.g. the
// MCP connector, spawned fresh per Claude Desktop session) can pay this
// cost once at startup, unbounded by the per-query 8s withTimeout() below —
// the first real query in a process's lifetime otherwise risks timing out
// on schema setup alone before it ever reaches the actual SELECT.
export async function ensureSchema(): Promise<void> {
  if (!sql) return;
  if (!schemaReady) {
    schemaReady = (async () => {
      await sql`
        CREATE TABLE IF NOT EXISTS bookings (
          id            TEXT PRIMARY KEY,
          name          TEXT NOT NULL,
          email         TEXT NOT NULL DEFAULT '',
          phone         TEXT NOT NULL,
          service       TEXT NOT NULL,
          property_type TEXT NOT NULL,
          address       TEXT NOT NULL DEFAULT '',
          suburb        TEXT NOT NULL DEFAULT '',
          preferred_date TEXT NOT NULL DEFAULT '',
          preferred_time TEXT NOT NULL DEFAULT '',
          notes         TEXT DEFAULT '',
          status        TEXT NOT NULL DEFAULT 'uncontacted',
          quote_amount  NUMERIC,
          admin_notes   TEXT DEFAULT '',
          paid          BOOLEAN NOT NULL DEFAULT false,
          source        TEXT NOT NULL DEFAULT 'website',
          created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      // Backfill columns on pre-existing tables
      await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS quote_amount NUMERIC`;
      await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS active_quote_ids TEXT, ADD COLUMN IF NOT EXISTS quoted_services TEXT`;
      await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS admin_notes TEXT DEFAULT ''`;
      await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS paid BOOLEAN NOT NULL DEFAULT false`;
      await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'website'`;
      await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ`;
      await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS paid_at TIMESTAMPTZ`;
      await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS customer_marked_paid_at TIMESTAMPTZ`;
      await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS assigned_guest_id TEXT`;
      await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS assigned_at TIMESTAMPTZ`;
      await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS scheduled_at TIMESTAMPTZ`;
      await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS call_state JSONB`;
      await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS scheduled_end TIMESTAMPTZ`;
      await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS recurring_id TEXT`;
      await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS lead_source TEXT`;
      await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS group_id TEXT`;
      await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS public_token TEXT`;
      await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS feedback_stars INTEGER`;
      await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS feedback_text TEXT`;
      await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS feedback_at TIMESTAMPTZ`;
      await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS contacted_at TIMESTAMPTZ`;
      await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS quoted_at TIMESTAMPTZ`;
      await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS sort_order NUMERIC`;
      await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS auto_moved BOOLEAN NOT NULL DEFAULT false`;
      await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS auto_moved_at TIMESTAMPTZ`;
      await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS auto_moved_from TEXT`;
      await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS flagged_at TIMESTAMPTZ`;
      await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS flag_note TEXT`;
      await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS attribution_source TEXT`;
      await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS created_by TEXT`;
      await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS external_lead_id TEXT`;
      await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ`;
      await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS status_changed_at TIMESTAMPTZ`;
      await sql`ALTER TABLE bookings ALTER COLUMN status_changed_at SET DEFAULT now()`;
      await sql`CREATE OR REPLACE FUNCTION track_booking_status_change() RETURNS trigger AS $booking_status$
        BEGIN
          IF NEW.status IS DISTINCT FROM OLD.status THEN
            IF NEW.status = 'cold' AND NEW.auto_moved THEN
              NEW.status_changed_at := COALESCE(OLD.status_changed_at, OLD.updated_at);
            ELSE
              NEW.status_changed_at := now();
            END IF;
          END IF;
          RETURN NEW;
        END;
      $booking_status$ LANGUAGE plpgsql`;
      await sql`CREATE OR REPLACE TRIGGER track_booking_status_change BEFORE UPDATE OF status ON bookings
        FOR EACH ROW EXECUTE FUNCTION track_booking_status_change()`;
      // Backfill customer-link tokens for pre-existing rows.
      await sql`UPDATE bookings SET public_token = 'bk_' || substr(md5(random()::text || id), 1, 20) WHERE public_token IS NULL`;
      // One-time cleanup: Meta's sheet connector was prefixing phone answers
      // with "p:" (e.g. "p:+61412345678") — strip it off any rows that
      // already have it. New imports are stripped at the source (see
      // stripPhonePrefix, used in addBooking/updateBooking and metaLeads.ts).
      await sql`UPDATE bookings SET phone = regexp_replace(phone, '^[pP]:\s*', '') WHERE phone ~* '^p:'`;
      // "pending" split into uncontacted/contacted. A pending row that already
      // had contactedAt set (the old side-flag, pre-dating this split)
      // becomes "contacted" so that existing follow-up work isn't lost;
      // everything else becomes "uncontacted".
      await sql`UPDATE bookings SET status = CASE WHEN contacted_at IS NOT NULL THEN 'contacted' ELSE 'uncontacted' END WHERE status = 'pending'`;
      await sql`CREATE INDEX IF NOT EXISTS bookings_scheduled_idx ON bookings (scheduled_at)`;
      await sql`CREATE INDEX IF NOT EXISTS bookings_token_idx ON bookings (public_token)`;
      // Partial unique index — only enforced when set, so it never conflicts with the
      // many bookings that have no external lead. Stops Meta's webhook retries (it
      // resends on anything but a fast 200) from creating duplicate bookings.
      await sql`CREATE UNIQUE INDEX IF NOT EXISTS bookings_external_lead_idx ON bookings (external_lead_id) WHERE external_lead_id IS NOT NULL`;
      // Booking groups (batch a set of jobs under a title)
      await sql`
        CREATE TABLE IF NOT EXISTS booking_groups (
          id         TEXT PRIMARY KEY,
          title      TEXT NOT NULL DEFAULT '',
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      // Guests (subcontractor logins)
      await sql`
        CREATE TABLE IF NOT EXISTS guests (
          id            TEXT PRIMARY KEY,
          name          TEXT NOT NULL,
          password_hash TEXT NOT NULL,
          active        BOOLEAN NOT NULL DEFAULT true,
          created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      // Site traffic tracking
      await sql`
        CREATE TABLE IF NOT EXISTS pageviews (
          id          BIGSERIAL PRIMARY KEY,
          path        TEXT NOT NULL,
          referrer    TEXT NOT NULL DEFAULT '',
          visitor     TEXT NOT NULL DEFAULT '',
          created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      // Scroll-depth tracking: view_id correlates a row with the later
      // "how far they got" beacon; max_scroll_percent stays NULL until that
      // beacon arrives (a bounce before the listener attaches is honestly
      // "no data", not a false 0%).
      await sql`ALTER TABLE pageviews ADD COLUMN IF NOT EXISTS view_id TEXT`;
      await sql`ALTER TABLE pageviews ADD COLUMN IF NOT EXISTS max_scroll_percent INTEGER`;
      await sql`ALTER TABLE pageviews ADD COLUMN IF NOT EXISTS duration_seconds INTEGER`;
      await sql`CREATE INDEX IF NOT EXISTS pageviews_view_id_idx ON pageviews (view_id)`;
      // Booking-form funnel: how far down the form (src/app/page.tsx's Book
      // component) people get before leaving or submitting.
      await sql`
        CREATE TABLE IF NOT EXISTS booking_funnel_events (
          id          BIGSERIAL PRIMARY KEY,
          visitor     TEXT NOT NULL DEFAULT '',
          step        TEXT NOT NULL,
          submitted   BOOLEAN NOT NULL DEFAULT false,
          created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      await sql`CREATE INDEX IF NOT EXISTS booking_funnel_created_idx ON booking_funnel_events (created_at)`;
      await sql`CREATE INDEX IF NOT EXISTS pageviews_created_idx ON pageviews (created_at)`;
      // Job photos
      await sql`
        CREATE TABLE IF NOT EXISTS booking_photos (
          id          TEXT PRIMARY KEY,
          booking_id  TEXT NOT NULL,
          type        TEXT NOT NULL DEFAULT 'before',
          url         TEXT NOT NULL,
          created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      await sql`CREATE INDEX IF NOT EXISTS booking_photos_booking_idx ON booking_photos (booking_id)`;
      // Recurring plan jobs
      await sql`
        CREATE TABLE IF NOT EXISTS recurring_jobs (
          id              TEXT PRIMARY KEY,
          name            TEXT NOT NULL,
          phone           TEXT NOT NULL DEFAULT '',
          email           TEXT NOT NULL DEFAULT '',
          address         TEXT NOT NULL DEFAULT '',
          suburb          TEXT NOT NULL DEFAULT '',
          service         TEXT NOT NULL,
          property_type   TEXT NOT NULL DEFAULT 'residential',
          frequency       TEXT NOT NULL,
          next_date       TEXT NOT NULL,
          preferred_time  TEXT NOT NULL DEFAULT '',
          notes           TEXT DEFAULT '',
          discount        NUMERIC,
          active          BOOLEAN NOT NULL DEFAULT true,
          last_booking_id TEXT,
          created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      // Weekly/fortnightly/custom cadences + per-visit price, added after the
      // original monthly/quarterly/biannual-only design.
      await sql`ALTER TABLE recurring_jobs ADD COLUMN IF NOT EXISTS created_by TEXT`;
      await sql`ALTER TABLE recurring_jobs ADD COLUMN IF NOT EXISTS custom_interval_weeks INTEGER`;
      await sql`ALTER TABLE recurring_jobs ADD COLUMN IF NOT EXISTS visit_price NUMERIC`;
      // Billing cycle (how often invoiced) replaces the old flat $-off-per-clean
      // discount field — that column is left in place, unused, rather than
      // dropped (no destructive migration for a field nothing reads anymore).
      await sql`ALTER TABLE recurring_jobs ADD COLUMN IF NOT EXISTS billing_cycle TEXT NOT NULL DEFAULT 'per_visit'`;
      await sql`ALTER TABLE recurring_jobs ADD COLUMN IF NOT EXISTS custom_billing_cycle TEXT`;
      // Custom cadence unit (weeks/months/years) + the per-visit plan discount
      // (the original `discount` column, back in use for the website tiers).
      await sql`ALTER TABLE recurring_jobs ADD COLUMN IF NOT EXISTS custom_interval_unit TEXT NOT NULL DEFAULT 'weeks'`;
      // Customer portal login + signed contract + requests, one JSON blob (see CustomerPortal)
      await sql`ALTER TABLE recurring_jobs ADD COLUMN IF NOT EXISTS portal_data TEXT`;
      await sql`CREATE INDEX IF NOT EXISTS bookings_recurring_idx ON bookings (recurring_id)`;
      // Invoices + an atomic per-prefix number counter
      await sql`
        CREATE TABLE IF NOT EXISTS invoices (
          id                 TEXT PRIMARY KEY,
          number             TEXT NOT NULL,
          seq                INTEGER NOT NULL,
          is_tax_invoice     BOOLEAN NOT NULL DEFAULT false,
          status             TEXT NOT NULL DEFAULT 'draft',
          from_name          TEXT NOT NULL DEFAULT '',
          from_trading_as    TEXT NOT NULL DEFAULT '',
          from_abn           TEXT NOT NULL DEFAULT '',
          from_address       TEXT NOT NULL DEFAULT '',
          from_email         TEXT NOT NULL DEFAULT '',
          from_phone         TEXT NOT NULL DEFAULT '',
          bill_to_name       TEXT NOT NULL DEFAULT '',
          bill_to_lines      TEXT NOT NULL DEFAULT '',
          client_show        BOOLEAN NOT NULL DEFAULT false,
          client_name        TEXT NOT NULL DEFAULT '',
          client_trn         TEXT NOT NULL DEFAULT '',
          client_file_no     TEXT NOT NULL DEFAULT '',
          client_claim_ref   TEXT NOT NULL DEFAULT '',
          invoice_date       TEXT NOT NULL DEFAULT '',
          service_date       TEXT NOT NULL DEFAULT '',
          due_date           TEXT NOT NULL DEFAULT '',
          items              TEXT NOT NULL DEFAULT '[]',
          subtotal           NUMERIC NOT NULL DEFAULT 0,
          total              NUMERIC NOT NULL DEFAULT 0,
          notes              TEXT NOT NULL DEFAULT '',
          pay_account_name   TEXT NOT NULL DEFAULT '',
          pay_bsb            TEXT NOT NULL DEFAULT '',
          pay_account_number TEXT NOT NULL DEFAULT '',
          token              TEXT NOT NULL,
          booking_id         TEXT,
          created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
          sent_at            TIMESTAMPTZ,
          paid_at            TIMESTAMPTZ,
          view_count         INTEGER NOT NULL DEFAULT 0,
          first_viewed_at    TIMESTAMPTZ,
          last_viewed_at     TIMESTAMPTZ,
          payment_method     TEXT,
          card_payment_url TEXT,
          square_payment_link_url TEXT,
          square_order_id    TEXT,
          square_payment_id  TEXT,
          square_link_amount NUMERIC,
          square_paid_at     TIMESTAMPTZ,
          show_from_address  BOOLEAN NOT NULL DEFAULT true
        )
      `;
      // Backfill view-tracking columns on pre-existing invoice tables
      await sql`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS created_by TEXT`;
      await sql`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS view_count INTEGER NOT NULL DEFAULT 0`;
      await sql`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS first_viewed_at TIMESTAMPTZ`;
      await sql`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS last_viewed_at TIMESTAMPTZ`;
      await sql`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS owner_guest_id TEXT`;
      await sql`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS booking_ids TEXT NOT NULL DEFAULT '[]'`;
      await sql`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS payment_method TEXT`;
      await sql`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS card_payment_url TEXT`;
      await sql`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS stripe_checkout_session_id TEXT, ADD COLUMN IF NOT EXISTS stripe_payment_intent_id TEXT`;
      await sql`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS square_payment_link_url TEXT`;
      await sql`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS square_order_id TEXT`;
      await sql`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS square_payment_id TEXT`;
      await sql`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS square_link_amount NUMERIC`;
      await sql`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS square_paid_at TIMESTAMPTZ`;
      await sql`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS reminder_hold BOOLEAN NOT NULL DEFAULT false`;
      await sql`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS cancellation_message TEXT NOT NULL DEFAULT ''`;
      await sql`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS replacement_invoice_id TEXT`;
      await sql`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS show_from_address BOOLEAN NOT NULL DEFAULT true`;
      await sql`CREATE INDEX IF NOT EXISTS invoices_square_order_idx ON invoices (square_order_id)`;
      // Backfill the multi-link array from the legacy single booking_id.
      await sql`UPDATE invoices SET booking_ids = json_build_array(booking_id)::text WHERE (booking_ids = '[]' OR booking_ids IS NULL) AND booking_id IS NOT NULL`;
      await sql`CREATE UNIQUE INDEX IF NOT EXISTS invoices_token_idx ON invoices (token)`;
      await sql`CREATE UNIQUE INDEX IF NOT EXISTS invoices_number_idx ON invoices (number)`;
      await sql`CREATE TABLE IF NOT EXISTS invoice_counter (id TEXT PRIMARY KEY, last_seq INTEGER NOT NULL)`;
      // Seed so the first generated invoice is GB{INVOICE_START_SEQ}.
      await sql`INSERT INTO invoice_counter (id, last_seq) VALUES (${INVOICE_PREFIX}, ${INVOICE_START_SEQ - 1}) ON CONFLICT (id) DO NOTHING`;
      // Quotes — simpler cousin of invoices: one lump-sum amount (no itemized
      // line items), admin-only, no view tracking, no Square/payment block.
      // See src/lib/quote.ts.
      await sql`
        CREATE TABLE IF NOT EXISTS quotes (
          id                 TEXT PRIMARY KEY,
          number             TEXT NOT NULL,
          seq                INTEGER NOT NULL,
          status             TEXT NOT NULL DEFAULT 'draft',
          booking_id         TEXT NOT NULL,
          services           TEXT NOT NULL DEFAULT '[]',
          extras             TEXT NOT NULL DEFAULT '[]',
          other_text         TEXT NOT NULL DEFAULT '',
          amount             NUMERIC NOT NULL DEFAULT 0,
          property_type      TEXT NOT NULL DEFAULT 'residential',
          bill_to_name       TEXT NOT NULL DEFAULT '',
          bill_to_address    TEXT NOT NULL DEFAULT '',
          from_name          TEXT NOT NULL DEFAULT '',
          from_trading_as    TEXT NOT NULL DEFAULT '',
          from_abn           TEXT NOT NULL DEFAULT '',
          from_address       TEXT NOT NULL DEFAULT '',
          from_email         TEXT NOT NULL DEFAULT '',
          from_phone         TEXT NOT NULL DEFAULT '',
          quote_date         TEXT NOT NULL DEFAULT '',
          valid_until        TEXT NOT NULL DEFAULT '',
          notes              TEXT NOT NULL DEFAULT '',
          terms_text         TEXT NOT NULL DEFAULT '',
          token              TEXT NOT NULL,
          created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
          sent_at            TIMESTAMPTZ
        )
      `;
      // Itemised pricing + scope/assumptions/payment terms, added after the
      // initial lump-sum-only design (see quote.ts) — ALTER so existing rows
      // (and existing prod tables) pick these up without a data migration.
      await sql`ALTER TABLE quotes ADD COLUMN IF NOT EXISTS created_by TEXT`;
      await sql`ALTER TABLE quotes ADD COLUMN IF NOT EXISTS item_amounts TEXT NOT NULL DEFAULT '{}'`;
      await sql`ALTER TABLE quotes ADD COLUMN IF NOT EXISTS scope TEXT NOT NULL DEFAULT ''`;
      await sql`ALTER TABLE quotes ADD COLUMN IF NOT EXISTS assumptions TEXT NOT NULL DEFAULT ''`;
      await sql`ALTER TABLE quotes ADD COLUMN IF NOT EXISTS payment_terms TEXT NOT NULL DEFAULT ''`;
      // Other line(s) — replaces the single other_text + item_amounts.other
      // shape (still read as a fallback in rowToQuote for quotes saved before
      // this column existed; other_text itself is otherwise unused now).
      await sql`ALTER TABLE quotes ADD COLUMN IF NOT EXISTS other_lines TEXT NOT NULL DEFAULT '[]'`;
      await sql`ALTER TABLE quotes ADD COLUMN IF NOT EXISTS show_from_address BOOLEAN NOT NULL DEFAULT true`;
      // Three-package quotes (see quote.ts). Additive; old rows read as single.
      await sql`ALTER TABLE quotes ADD COLUMN IF NOT EXISTS quote_type TEXT NOT NULL DEFAULT 'single'`;
      await sql`ALTER TABLE quotes ADD COLUMN IF NOT EXISTS package_prices TEXT`;
      await sql`ALTER TABLE quotes ADD COLUMN IF NOT EXISTS selected_package TEXT`;
      await sql`ALTER TABLE quotes ADD COLUMN IF NOT EXISTS accepted_at TIMESTAMPTZ`;
      await sql`CREATE UNIQUE INDEX IF NOT EXISTS quotes_token_idx ON quotes (token)`;
      await sql`CREATE UNIQUE INDEX IF NOT EXISTS quotes_number_idx ON quotes (number)`;
      await sql`CREATE INDEX IF NOT EXISTS quotes_booking_idx ON quotes (booking_id)`;
      await sql`CREATE TABLE IF NOT EXISTS quote_counter (id TEXT PRIMARY KEY, last_seq INTEGER NOT NULL)`;
      await sql`INSERT INTO quote_counter (id, last_seq) VALUES (${QUOTE_PREFIX}, ${QUOTE_START_SEQ - 1}) ON CONFLICT (id) DO NOTHING`;
      // Selectable payment profiles for invoices
      await sql`
        CREATE TABLE IF NOT EXISTS payment_profiles (
          id             TEXT PRIMARY KEY,
          name           TEXT NOT NULL,
          account_name   TEXT NOT NULL DEFAULT '',
          bsb            TEXT NOT NULL DEFAULT '',
          account_number TEXT NOT NULL DEFAULT '',
          sort           INTEGER NOT NULL DEFAULT 0,
          builtin        BOOLEAN NOT NULL DEFAULT false,
          created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      for (const p of SEED_PAYMENT_PROFILES) {
        await sql`
          INSERT INTO payment_profiles (id, name, account_name, bsb, account_number, sort, builtin)
          VALUES (${p.id}, ${p.name}, ${p.accountName}, ${p.bsb}, ${p.accountNumber}, ${p.sort}, ${p.builtin})
          ON CONFLICT (id) DO NOTHING
        `;
      }
      // Selectable business-info ("from") profiles for invoices — same idea as
      await sql`CREATE TABLE IF NOT EXISTS smart_actions (
        id TEXT PRIMARY KEY, status TEXT NOT NULL, data JSONB NOT NULL
      )`;
      await sql`CREATE TABLE IF NOT EXISTS sms_messages (
        id TEXT PRIMARY KEY, phone TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL, data JSONB NOT NULL
      )`;
      await sql`CREATE INDEX IF NOT EXISTS sms_messages_phone_idx ON sms_messages (phone, created_at DESC)`;
      await sql`CREATE TABLE IF NOT EXISTS sms_routes (
        phone TEXT PRIMARY KEY, data JSONB NOT NULL
      )`;
      await sql`CREATE TABLE IF NOT EXISTS quote_offers (
        booking_id TEXT PRIMARY KEY,
        phone TEXT NOT NULL,
        start_at TIMESTAMPTZ NOT NULL,
        end_at TIMESTAMPTZ NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL
      )`;
      await sql`CREATE TABLE IF NOT EXISTS sms_read_state (
        phone TEXT NOT NULL, profile TEXT NOT NULL, message_id TEXT NOT NULL,
        message_at TIMESTAMPTZ NOT NULL, read_at TIMESTAMPTZ NOT NULL,
        PRIMARY KEY (phone, profile)
      )`;
      await sql`CREATE TABLE IF NOT EXISTS sms_chatgpt_reads (
        message_id TEXT NOT NULL REFERENCES sms_messages(id) ON DELETE CASCADE,
        profile TEXT NOT NULL, read_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (message_id, profile)
      )`;
      await sql`CREATE UNIQUE INDEX IF NOT EXISTS sms_messages_sid_idx ON sms_messages ((data->>'sid')) WHERE data->>'sid' IS NOT NULL`;
      await sql`CREATE TABLE IF NOT EXISTS sms_preferences (
        phone TEXT PRIMARY KEY, preference TEXT NOT NULL, actor TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`;

      // payment profiles, managed from Settings -> Invoice autofill.
      await sql`
        CREATE TABLE IF NOT EXISTS business_profiles (
          id                TEXT PRIMARY KEY,
          name              TEXT NOT NULL,
          from_name         TEXT NOT NULL DEFAULT '',
          from_trading_as   TEXT NOT NULL DEFAULT '',
          from_abn          TEXT NOT NULL DEFAULT '',
          from_address      TEXT NOT NULL DEFAULT '',
          from_email        TEXT NOT NULL DEFAULT '',
          from_phone        TEXT NOT NULL DEFAULT '',
          sort              INTEGER NOT NULL DEFAULT 0,
          builtin           BOOLEAN NOT NULL DEFAULT false,
          created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      for (const p of SEED_BUSINESS_PROFILES) {
        await sql`
          INSERT INTO business_profiles (id, name, from_name, from_trading_as, from_abn, from_address, from_email, from_phone, sort, builtin)
          VALUES (${p.id}, ${p.name}, ${p.fromName}, ${p.fromTradingAs}, ${p.fromAbn}, ${p.fromAddress}, ${p.fromEmail}, ${p.fromPhone}, ${p.sort}, ${p.builtin})
          ON CONFLICT (id) DO NOTHING
        `;
      }
      // Single-row app settings, stored as one JSON blob so adding new fields
      // later never needs a migration — see src/lib/settings.ts.
      await sql`
        CREATE TABLE IF NOT EXISTS app_settings (
          id         TEXT PRIMARY KEY,
          data       TEXT NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      // Site-wide activity log — bookings/invoices/settings/guests/groups
      // changing, Square payments confirming, etc. See src/lib/activity.ts.
      await sql`
        CREATE TABLE IF NOT EXISTS activity_log (
          id         TEXT PRIMARY KEY,
          type       TEXT NOT NULL,
          summary    TEXT NOT NULL,
          meta       TEXT,
          actor      TEXT NOT NULL DEFAULT 'system',
          invoice_id TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      await sql`CREATE INDEX IF NOT EXISTS activity_log_created_idx ON activity_log (created_at DESC)`;
      await sql`CREATE INDEX IF NOT EXISTS activity_log_invoice_idx ON activity_log (invoice_id)`;
      // Per-invoice public-page view sessions — one row per open, closed off
      // with a duration when the tab is hidden/closed.
      await sql`
        CREATE TABLE IF NOT EXISTS invoice_views (
          id               TEXT PRIMARY KEY,
          invoice_id       TEXT NOT NULL,
          ip               TEXT NOT NULL DEFAULT '',
          device_type      TEXT NOT NULL DEFAULT 'Unknown',
          browser          TEXT NOT NULL DEFAULT '',
          city             TEXT,
          region           TEXT,
          country          TEXT,
          started_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
          ended_at         TIMESTAMPTZ,
          duration_seconds INTEGER
        )
      `;
      await sql`CREATE INDEX IF NOT EXISTS invoice_views_invoice_idx ON invoice_views (invoice_id)`;
      // Vault — a personal clipboard for things the owner wants to copy
      // again later (the ntfy.sh topic/subscribe URL, a webhook secret, a CLI
      // command, whatever). Free-form label/value/notes, no schema beyond
      // that. See "Vault" section in Settings, src/lib/vault.ts.
      await sql`
        CREATE TABLE IF NOT EXISTS vault_items (
          id         TEXT PRIMARY KEY,
          label      TEXT NOT NULL,
          value      TEXT NOT NULL DEFAULT '',
          notes      TEXT NOT NULL DEFAULT '',
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      // Meta lead ads dedupe on delete: deleting a facebook-lead-ad booking
      // records its externalLeadId here so the next sheet poll (which only
      // dedupes against *existing* bookings) doesn't recreate it. See
      // src/lib/metaLeads.ts / /api/cron/meta-leads-sheet.
      await sql`
        CREATE TABLE IF NOT EXISTS dismissed_leads (
          external_lead_id TEXT PRIMARY KEY,
          dismissed_at      TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
    })();
  }
  return schemaReady;
}

// ─── JSON fallback helpers (local dev) ──────────────────────────────────────
function ensureFile(): void {
  const dir = path.dirname(DB_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(DB_PATH)) fs.writeFileSync(DB_PATH, JSON.stringify([], null, 2));
}
function readFile(): Booking[] {
  ensureFile();
  try {
    const rows = JSON.parse(fs.readFileSync(DB_PATH, 'utf-8'));
    // "pending" split into uncontacted/contacted — see the matching SQL
    // migration in ensureSchema() above for why contactedAt decides which.
    return Array.isArray(rows)
      ? rows.map((b: any) => b.status === 'pending' ? { ...b, status: b.contactedAt ? 'contacted' : 'uncontacted' } : b)
      : [];
  } catch { return []; }
}
function writeFile(rows: Booking[]): void {
  ensureFile();
  const previous = new Map(readFile().map(row => [row.id, row]));
  const now = new Date().toISOString();
  for (const row of rows) {
    const prior = previous.get(row.id);
    if (prior && prior.status !== row.status) {
      row.statusChangedAt = row.status === 'cold' && row.autoMoved ? bookingStatusActivity(prior) : now;
    }
  }
  fs.writeFileSync(DB_PATH, JSON.stringify(rows, null, 2));
}

// ─── Public API (async) ──────────────────────────────────────────────────────

export async function getBookings(): Promise<Booking[]> {
  if (sql) {
    await ensureSchema();
    return withTimeout((async () => {
      const rows = await sql`SELECT * FROM bookings WHERE deleted_at IS NULL ORDER BY created_at DESC`;
      return (rows as any[]).map(rowToBooking);
    })());
  }
  return readFile().filter(b => !b.deletedAt).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(row => localCallingRecord(row).booking);
}

// Bookings with a calendar slot inside [startISO, endISO). Powers the internal
// calendar's day / week / month views (the calendar reads bookings directly —
// there is no separate calendar store).
export async function getBookingsInRange(startISO: string, endISO: string): Promise<Booking[]> {
  if (sql) {
    await ensureSchema();
    return withTimeout((async () => {
      const rows = await sql`
        SELECT * FROM bookings
        WHERE deleted_at IS NULL AND scheduled_at IS NOT NULL AND scheduled_at >= ${startISO} AND scheduled_at < ${endISO}
        ORDER BY scheduled_at ASC`;
      return (rows as any[]).map(rowToBooking);
    })());
  }
  return readFile()
    .filter(b => !b.deletedAt && b.scheduledAt && b.scheduledAt >= startISO && b.scheduledAt < endISO)
    .sort((a, b) => (a.scheduledAt ?? '').localeCompare(b.scheduledAt ?? '')).map(row => localCallingRecord(row).booking);
}

export async function getBookingById(id: string): Promise<Booking | null> {
  if (sql) {
    await ensureSchema();
    const rows = await withTimeout(sql`SELECT * FROM bookings WHERE id = ${id} LIMIT 1`);
    const arr = rows as any[];
    return arr.length ? rowToBooking(arr[0]) : null;
  }
  const row = readFile().find(b => b.id === id);
  return row ? localCallingRecord(row).booking : null;
}

function localQuoteOffers(): QuoteOffer[] {
  if (!fs.existsSync(QUOTE_OFFERS_PATH)) return [];
  return JSON.parse(fs.readFileSync(QUOTE_OFFERS_PATH, 'utf8'));
}

export async function claimQuoteOffer(offer: QuoteOffer): Promise<boolean> {
  const now = new Date().toISOString();
  if (sql) {
    await ensureSchema();
    const [, rows] = await sql.transaction([
      sql`SELECT pg_advisory_xact_lock(hashtext('smart-action:calendar'))`,
      sql`INSERT INTO quote_offers (booking_id, phone, start_at, end_at, expires_at)
        SELECT ${offer.bookingId}, ${offer.phone}, ${offer.start}, ${offer.end}, ${offer.expiresAt}
        WHERE EXISTS (SELECT 1 FROM bookings WHERE id = ${offer.bookingId}
          AND source = 'facebook-lead-ad' AND status = 'uncontacted' AND deleted_at IS NULL AND scheduled_at IS NULL)
        AND NOT EXISTS (SELECT 1 FROM quote_offers WHERE expires_at > now() AND
          (phone = ${offer.phone} OR (start_at < ${offer.end} AND end_at > ${offer.start})))
        AND NOT EXISTS (SELECT 1 FROM bookings WHERE deleted_at IS NULL AND status <> 'cancelled'
          AND scheduled_at < ${offer.end} AND COALESCE(scheduled_end, scheduled_at + interval '120 minutes') > ${offer.start})
        ON CONFLICT (booking_id) DO NOTHING RETURNING booking_id`,
    ]);
    return rows.length === 1;
  }
  const offers = localQuoteOffers();
  const bookings = readFile();
  const booking = bookings.find(job => job.id === offer.bookingId);
  if (!booking || booking.source !== 'facebook-lead-ad' || booking.status !== 'uncontacted' ||
      booking.deletedAt || booking.scheduledAt || overlapsBooking(bookings, booking.id, offer.start, offer.end) ||
      offers.some(row => row.bookingId === offer.bookingId || (row.expiresAt > now &&
        (row.phone === offer.phone || (row.start < offer.end && row.end > offer.start))))) return false;
  fs.mkdirSync(path.dirname(QUOTE_OFFERS_PATH), { recursive: true });
  fs.writeFileSync(QUOTE_OFFERS_PATH, JSON.stringify([...offers, offer], null, 2));
  return true;
}

export async function getQuoteOffer(bookingId: string): Promise<QuoteOffer | undefined> {
  if (!sql) return localQuoteOffers().find(offer => offer.bookingId === bookingId);
  await ensureSchema();
  const [row] = await sql`SELECT * FROM quote_offers WHERE booking_id = ${bookingId}`;
  if (row) return { bookingId, phone: row.phone, start: new Date(row.start_at).toISOString(),
    end: new Date(row.end_at).toISOString(), expiresAt: new Date(row.expires_at).toISOString() };
}

export async function listActiveQuoteOffers(now: string): Promise<QuoteOffer[]> {
  if (!sql) return localQuoteOffers().filter(offer => offer.expiresAt > now);
  await ensureSchema();
  const rows = await sql`SELECT * FROM quote_offers WHERE expires_at > ${now}`;
  return rows.map(row => ({
    bookingId: row.booking_id, phone: row.phone, start: new Date(row.start_at).toISOString(),
    end: new Date(row.end_at).toISOString(), expiresAt: new Date(row.expires_at).toISOString(),
  }));
}

// Meta's Google Sheets connector prefixes phone answers with "p:" (e.g.
// "p:+61412345678") on some form configurations — strip it on the way in so
// it never lands in the CRM in the first place. Harmless no-op for numbers
// that never had it.
export function stripPhonePrefix(phone: string): string {
  return (phone ?? '').replace(/^p:\s*/i, '').trim();
}

export async function addBooking(data: NewBooking, createdBy: string | null = null): Promise<Booking> {
  const now = new Date().toISOString();
  const booking: Booking = {
    createdBy,
    name: data.name,
    email: data.email ?? '',
    phone: stripPhonePrefix(data.phone),
    service: data.service,
    propertyType: data.propertyType,
    address: data.address ?? '',
    suburb: data.suburb ?? '',
    preferredDate: data.preferredDate ?? '',
    preferredTime: data.preferredTime ?? '',
    notes: data.notes ?? '',
    quoteAmount: data.quoteAmount ?? null,
    adminNotes: data.adminNotes ?? '',
    paid: data.paid ?? false,
    assignedGuestId: data.assignedGuestId ?? null,
    assignedAt: data.assignedGuestId ? now : null,
    scheduledAt: data.scheduledAt ?? null,
    scheduledEnd: data.scheduledEnd ?? null,
    recurringId: data.recurringId ?? null,
    leadSource: data.leadSource ?? null,
    attributionSource: data.attributionSource ?? null,
    groupId: data.groupId ?? null,
    externalLeadId: data.externalLeadId ?? null,
    publicToken: `bk_${crypto.randomBytes(12).toString('hex')}`,
    feedbackStars: null,
    feedbackText: null,
    feedbackAt: null,
    contactedAt: null,
    quotedAt: data.status === 'quoted' ? now : null,
    sortOrder: null,
    statusChangedAt: now,
    autoMoved: false,
    autoMovedAt: null,
    autoMovedFrom: null,
    flaggedAt: null,
    flagNote: null,
    id: `BK-${Date.now()}`,
    status: data.status ?? 'uncontacted',
    source: data.source ?? 'website',
    createdAt: now,
    updatedAt: now,
  };

  if (sql) {
    await ensureSchema();
    await sql`
      INSERT INTO bookings (id, name, email, phone, service, property_type, address, suburb, preferred_date, preferred_time, notes, status, quote_amount, admin_notes, paid, source, assigned_guest_id, assigned_at, scheduled_at, scheduled_end, recurring_id, lead_source, attribution_source, group_id, external_lead_id, public_token, quoted_at, created_by)
      VALUES (${booking.id}, ${booking.name}, ${booking.email}, ${booking.phone}, ${booking.service}, ${booking.propertyType}, ${booking.address}, ${booking.suburb}, ${booking.preferredDate}, ${booking.preferredTime}, ${booking.notes}, ${booking.status}, ${booking.quoteAmount}, ${booking.adminNotes}, ${booking.paid}, ${booking.source}, ${booking.assignedGuestId}, ${booking.assignedAt}, ${booking.scheduledAt}, ${booking.scheduledEnd}, ${booking.recurringId}, ${booking.leadSource}, ${booking.attributionSource}, ${booking.groupId}, ${booking.externalLeadId}, ${booking.publicToken}, ${booking.quotedAt}, ${createdBy})
    `;
    await bookingSmsTransition(null, booking);
    return booking;
  }

  const rows = readFile();
  rows.push(booking);
  writeFile(rows);
  await bookingSmsTransition(null, booking);
  return booking;
}

// Meta's leadgen webhook retries on anything but a fast 2xx — this lets the
// webhook handler recognize a lead it already turned into a booking and skip
// creating a duplicate.
export async function getBookingByExternalLeadId(externalLeadId: string): Promise<Booking | null> {
  if (sql) {
    await ensureSchema();
    const rows = await sql`SELECT * FROM bookings WHERE external_lead_id = ${externalLeadId} LIMIT 1`;
    const arr = rows as any[];
    return arr.length ? rowToBooking(arr[0]) : null;
  }
  const row = readFile().find(b => b.externalLeadId === externalLeadId);
  return row ? localCallingRecord(row).booking : null;
}

// ─── Customer thank-you link + feedback ─────────────────────────────────────

export async function getBookingByToken(token: string): Promise<Booking | null> {
  if (sql) {
    await ensureSchema();
    const rows = await sql`SELECT * FROM bookings WHERE public_token = ${token} LIMIT 1`;
    const arr = rows as any[];
    return arr.length ? rowToBooking(arr[0]) : null;
  }
  const row = readFile().find(b => b.publicToken === token);
  return row ? localCallingRecord(row).booking : null;
}

// Returns the booking's public token, generating + persisting one if it's an old
// row created before tokens existed.
export async function ensureBookingToken(id: string): Promise<string | null> {
  const b = await getBookingById(id);
  if (!b) return null;
  if (b.publicToken) return b.publicToken;
  const token = `bk_${crypto.randomBytes(12).toString('hex')}`;
  await updateBooking(id, { publicToken: token });
  return token;
}

// Customer taps "I've paid" on the invoice. Records the CLAIM only — never
// flips `paid` itself, since that stays a manual call once the money is
// actually seen in the account. Returns the linked booking (with a public
// token minted if it didn't have one yet) so the caller can redirect to the
// thank-you page, plus the invoice number for the admin notification.
export async function markCustomerPaidByInvoiceToken(invoiceToken: string): Promise<{ booking: Booking; invoiceNumber: string; invoiceId: string } | null> {
  const invoice = await getInvoiceByToken(invoiceToken);
  if (!invoice || invoice.status === 'cancelled') return null;
  const bookingId = invoice.bookingIds[0] ?? invoice.bookingId ?? null;
  if (!bookingId) return null;
  const updated = await updateBooking(bookingId, { customerMarkedPaidAt: new Date().toISOString() });
  if (!updated) return null;
  const token = updated.publicToken ?? (await ensureBookingToken(bookingId));
  return { booking: { ...updated, publicToken: token }, invoiceNumber: invoice.number, invoiceId: invoice.id };
}

// Customer submits feedback from the thank-you page. Stars 1-5; text kept for 1-3.
export async function submitBookingFeedback(token: string, stars: number, text: string): Promise<Booking | null> {
  const b = await getBookingByToken(token);
  if (!b) return null;
  return updateBooking(b.id, {
    feedbackStars: Math.max(1, Math.min(5, Math.round(stars))),
    feedbackText: text ?? '',
    feedbackAt: new Date().toISOString(),
  });
}

// Stamp completedAt the first time a booking flips to "completed", unless the
// caller passed an explicit value (e.g. the owner edited the completion date).
function withCompletedAt(cur: Booking, updates: Partial<Booking>): Partial<Booking> {
  if ('completedAt' in updates) return updates; // explicit edit (incl. clearing it)
  if (updates.status === 'completed' && cur.status !== 'completed' && !cur.completedAt) {
    return { ...updates, completedAt: new Date().toISOString() };
  }
  return updates;
}

// Stamp contactedAt the first time a booking flips to "contacted" — same
// pattern as withCompletedAt above.
function withContactedAt(cur: Booking, updates: Partial<Booking>): Partial<Booking> {
  if ('contactedAt' in updates) return updates; // explicit edit (incl. clearing it)
  if (updates.status === 'contacted' && cur.status !== 'contacted' && !cur.contactedAt) {
    return { ...updates, contactedAt: new Date().toISOString() };
  }
  return updates;
}

// Stamp quotedAt every time a booking ENTERS "quoted" — unlike the "first
// time only" stamps above, this resets on every re-quote (revert to Leads,
// then quote again later), since it's measuring "how long has it been
// quoted THIS time" for the Pipeline -> Leads auto-revert, not a one-off
// historical fact.
function withQuotedAt(cur: Booking, updates: Partial<Booking>): Partial<Booking> {
  if ('quotedAt' in updates) return updates; // explicit edit (incl. clearing it)
  if (updates.status === 'quoted' && cur.status !== 'quoted') {
    return { ...updates, quotedAt: new Date().toISOString() };
  }
  return updates;
}

// Stamp paidAt the first time a booking flips to paid, unless the caller passed
// an explicit value (e.g. the owner edited or cleared the paid date).
function withPaidAt(cur: Booking, updates: Partial<Booking>): Partial<Booking> {
  if ('paidAt' in updates) return updates; // explicit edit (incl. clearing it)
  if (updates.paid === true && !cur.paid && !cur.paidAt) {
    return { ...updates, paidAt: new Date().toISOString() };
  }
  return updates;
}

// Stamp assignedAt whenever the assigned guest changes (and clear it on unassign).
function withAssignedAt(cur: Booking, updates: Partial<Booking>): Partial<Booking> {
  if (!('assignedGuestId' in updates)) return updates;
  if (updates.assignedGuestId && updates.assignedGuestId !== cur.assignedGuestId) {
    return { ...updates, assignedAt: new Date().toISOString() };
  }
  if (!updates.assignedGuestId) return { ...updates, assignedAt: null };
  return updates;
}

// A status set by a person (admin, guest, or bulk action) clears the "auto"
// tag — it's no longer true that the system moved it there unattended.
// checkStaleLeads() bypasses this by passing `autoMoved` explicitly alongside
// `status`, so the tag survives the move that set it.
function withAutoMoveReset(updates: Partial<Booking>): Partial<Booking> {
  if ('status' in updates && !('autoMoved' in updates)) {
    return { ...updates, autoMoved: false, autoMovedAt: null, autoMovedFrom: null };
  }
  return updates;
}

export async function contactUncontactedBooking(id: string): Promise<Booking | null> {
  if (sql) {
    await ensureSchema();
    const rows = await sql`UPDATE bookings SET status = 'contacted',
      contacted_at = COALESCE(contacted_at, now()), updated_at = now(),
      auto_moved = false, auto_moved_at = NULL, auto_moved_from = NULL
      WHERE id = ${id} AND status = 'uncontacted' AND deleted_at IS NULL
      RETURNING *`;
    return rows.length ? rowToBooking(rows[0]) : null;
  }

  const rows = readFile();
  const index = rows.findIndex(booking => booking.id === id && booking.status === 'uncontacted' && !booking.deletedAt);
  if (index === -1) return null;
  const booking = rows[index];
  const updates = withAutoMoveReset(withContactedAt(booking, { status: 'contacted' }));
  rows[index] = { ...booking, ...updates, updatedAt: new Date().toISOString() };
  writeFile(rows);
  return localCallingRecord(rows[index]).booking;
}

export async function rescheduleBookingIfAvailable(
  id: string, slot: { before: string | null; endBefore?: string | null; start: string; end: string; status?: 'confirmed' | 'quote-booked'; updatedAt?: string; skipAutomaticConfirmation?: boolean },
): Promise<Booking | null> {
  const before = await getBookingById(id);
  if (!before || before.deletedAt || (slot.before && !['confirmed', 'quote-booked'].includes(before.status)) ||
      (!slot.before && (!slot.status || !['uncontacted', 'contacted', 'quoted', 'confirmed', 'quote-booked'].includes(before.status))) ||
      (slot.updatedAt && before.updatedAt !== slot.updatedAt) ||
      (before.scheduledAt ?? null) !== slot.before || (before.scheduledEnd ?? null) !== (slot.endBefore ?? null)) return null;
  const status = slot.status ?? before.status;
  if (sql) {
    await ensureSchema();
    const [, rows] = await sql.transaction([
      sql`SELECT pg_advisory_xact_lock(hashtext('smart-action:calendar'))`,
      sql`UPDATE bookings SET scheduled_at = ${slot.start}, scheduled_end = ${slot.end}, status = ${status}, updated_at = now()
        WHERE id = ${id} AND deleted_at IS NULL AND status = ${before.status}
          AND (${slot.updatedAt ?? null}::timestamptz IS NULL OR date_trunc('milliseconds', updated_at) = ${slot.updatedAt ?? null}::timestamptz)
          AND scheduled_at IS NOT DISTINCT FROM ${slot.before}::timestamptz AND scheduled_end IS NOT DISTINCT FROM ${slot.endBefore ?? null}::timestamptz
          AND NOT EXISTS (SELECT 1 FROM bookings AS other
            WHERE other.id <> ${id} AND other.deleted_at IS NULL AND other.status <> 'cancelled'
              AND other.scheduled_at < ${slot.end}::timestamptz
              AND COALESCE(other.scheduled_end, other.scheduled_at + interval '120 minutes') > ${slot.start}::timestamptz)
        RETURNING *`,
    ]);
    const saved = rows.length ? rowToBooking(rows[0]) : null;
    if (saved && !slot.skipAutomaticConfirmation) await bookingSmsTransition(before, saved);
    return saved;
  }
  const rows = readFile();
  const index = rows.findIndex(job => job.id === id && !job.deletedAt && job.status === before.status &&
    (job.scheduledAt ?? null) === slot.before && (job.scheduledEnd ?? null) === (slot.endBefore ?? null) &&
    (!slot.updatedAt || job.updatedAt === slot.updatedAt));
  if (index === -1 || overlapsBooking(rows, id, slot.start, slot.end)) return null;
  rows[index] = { ...rows[index], status, scheduledAt: slot.start, scheduledEnd: slot.end, updatedAt: new Date().toISOString() };
  writeFile(rows);
  const saved = localCallingRecord(rows[index]).booking;
  if (!slot.skipAutomaticConfirmation) await bookingSmsTransition(before, saved);
  return saved;
}

export async function updateBooking(id: string, rawUpdates: Partial<Booking>): Promise<Booking | null> {
  if ('activeQuoteIds' in rawUpdates || 'quotedServices' in rawUpdates) {
    rawUpdates = { ...rawUpdates };
    delete rawUpdates.activeQuoteIds;
    delete rawUpdates.quotedServices;
  }
  if ('createdBy' in rawUpdates || 'callState' in rawUpdates || 'quoteStaff' in rawUpdates || 'callingManaged' in rawUpdates) {
    const safe = { ...rawUpdates } as Partial<StoredCallBooking>;
    delete safe.createdBy;
    delete safe.callState;
    delete safe.quoteStaff;
    delete safe.callingManaged;
    rawUpdates = safe;
  }
  if (typeof rawUpdates.phone === 'string') rawUpdates = { ...rawUpdates, phone: stripPhonePrefix(rawUpdates.phone) };
  if (sql) {
    await ensureSchema();
    const cur = await getBookingById(id);
    if (!cur) return null;
    const updates = withAutoMoveReset(withAssignedAt(cur, withPaidAt(cur, withCompletedAt(cur, withContactedAt(cur, withQuotedAt(cur, rawUpdates))))));
    const m = { ...cur, ...updates };
    const rows = await sql`
      UPDATE bookings SET
        name = ${m.name},
        email = ${m.email ?? ''},
        phone = ${m.phone ?? ''},
        service = ${m.service},
        property_type = ${m.propertyType},
        address = ${m.address ?? ''},
        suburb = ${m.suburb ?? ''},
        status = ${m.status},
        quote_amount = CASE WHEN active_quote_ids IS NULL THEN ${m.quoteAmount ?? null} ELSE quote_amount END,
        admin_notes = ${m.adminNotes ?? ''},
        paid = ${m.paid ?? false},
        notes = ${m.notes ?? ''},
        preferred_date = ${m.preferredDate ?? ''},
        preferred_time = ${m.preferredTime ?? ''},
        completed_at = ${m.completedAt ?? null},
        paid_at = ${m.paidAt ?? null},
        customer_marked_paid_at = ${m.customerMarkedPaidAt ?? null},
        assigned_guest_id = ${m.assignedGuestId ?? null},
        assigned_at = ${m.assignedAt ?? null},
        scheduled_at = ${m.scheduledAt ?? null},
        scheduled_end = ${m.scheduledEnd ?? null},
        recurring_id = ${m.recurringId ?? null},
        lead_source = ${m.leadSource ?? null},
        attribution_source = ${m.attributionSource ?? null},
        group_id = ${m.groupId ?? null},
        public_token = ${m.publicToken ?? null},
        feedback_stars = ${m.feedbackStars ?? null},
        feedback_text = ${m.feedbackText ?? null},
        feedback_at = ${m.feedbackAt ?? null},
        contacted_at = ${m.contactedAt ?? null},
        quoted_at = ${m.quotedAt ?? null},
        sort_order = ${m.sortOrder ?? null},
        auto_moved = ${m.autoMoved ?? false},
        auto_moved_at = ${m.autoMovedAt ?? null},
        auto_moved_from = ${m.autoMovedFrom ?? null},
        flagged_at = ${m.flaggedAt ?? null},
        flag_note = ${m.flagNote ?? null},
        updated_at = now()
      WHERE id = ${id}
      RETURNING *
    `;
    const arr = rows as any[];
    const saved = arr.length ? rowToBooking(arr[0]) : null;
    if (saved) await bookingSmsTransition(cur, saved);
    return saved;
  }

  const rows = readFile();
  const idx = rows.findIndex(b => b.id === id);
  if (idx === -1) return null;
  const prior = rows[idx];
  if (prior.activeQuoteIds != null && 'quoteAmount' in rawUpdates) {
    rawUpdates = { ...rawUpdates };
    delete rawUpdates.quoteAmount;
  }
  const updates = withAutoMoveReset(withAssignedAt(rows[idx], withPaidAt(rows[idx], withCompletedAt(rows[idx], withContactedAt(rows[idx], withQuotedAt(rows[idx], rawUpdates))))));
  rows[idx] = { ...rows[idx], ...updates, updatedAt: new Date().toISOString() };
  writeFile(rows);
  const saved = localCallingRecord(rows[idx]).booking;
  await bookingSmsTransition(prior, saved);
  return saved;
}

// ─── Manual drag order + stale-lead auto-move (Bookings tab, select mode) ───

// Persist a new manual order: ids in display order get sort_order 0..n-1.
export async function bulkReorderBookings(ids: string[]): Promise<number> {
  let n = 0;
  for (let i = 0; i < ids.length; i++) { if (await updateBooking(ids[i], { sortOrder: i })) n++; }
  return n;
}

// Clear every booking's manual sort_order back to unset, so the list falls
// back to plain newest-first (createdAt desc) for everyone until someone
// drags again. For undoing a stale/accidental bulk reorder — e.g. the sort
// numbers a select-mode drag stamps onto the whole visible list can end up
// parked ahead of every new arrival (Facebook leads included) if nobody
// ever drags again afterward. Returns how many rows actually had one set.
export async function resetBookingSortOrder(): Promise<number> {
  if (sql) {
    await ensureSchema();
    const rows = await sql`UPDATE bookings SET sort_order = NULL WHERE sort_order IS NOT NULL RETURNING id`;
    return (rows as any[]).length;
  }
  const all = readFile();
  let n = 0;
  const next = all.map(b => {
    if (b.sortOrder != null) n++;
    return { ...b, sortOrder: null };
  });
  writeFile(next);
  return n;
}

// Legacy bookings predate status timestamps. Their last edit is a conservative starting point.
export function bookingStatusActivity(booking: Booking): string {
  return booking.statusChangedAt ?? booking.updatedAt ?? booking.createdAt;
}

export async function checkStaleLeads(): Promise<Booking[]> {
  const [bookings, sms] = await Promise.all([getBookings(), listLatestCustomerSms(false, undefined, true)]);
  const latestSms = new Map(sms.map(message => [message.phone, Date.parse(smsMessageTime(message))]));
  const cutoff = Date.now() - COLD_ACTIVITY_MS;
  const moved: Booking[] = [];
  for (const booking of bookings) {
    if (booking.status !== 'uncontacted' && booking.status !== 'contacted') continue;
    if (booking.scheduledAt || booking.paid) continue;
    const lastStatus = Date.parse(bookingStatusActivity(booking));
    const phone = smsPhone(booking.phone ?? '');
    const lastSms = latestSms.get(phone ?? '') ?? 0;
    if (!(Math.max(lastStatus, lastSms) <= cutoff)) continue;
    const now = new Date().toISOString();
    let updated: Booking | null;
    if (sql) {
      const rows = await sql`UPDATE bookings SET status = 'cold', auto_moved = true,
        auto_moved_at = ${now}, auto_moved_from = status, updated_at = now()
        WHERE id = ${booking.id} AND status = ${booking.status}
          AND date_trunc('milliseconds', updated_at) = date_trunc('milliseconds', ${booking.updatedAt}::timestamptz)
          AND deleted_at IS NULL AND scheduled_at IS NULL AND NOT paid
          AND NOT EXISTS (
            SELECT 1 FROM sms_messages WHERE phone = ${phone}
              AND data->>'kind' NOT IN ('welcome', 'staff-alert')
              AND (CASE WHEN data->>'direction' = 'inbound' THEN created_at
                WHEN data->>'sid' IS NOT NULL AND data->>'status' IN ('accepted', 'queued', 'sending', 'sent', 'delivered')
                THEN COALESCE((data->>'submittedAt')::timestamptz, (data->>'updatedAt')::timestamptz) END) > ${new Date(cutoff).toISOString()}::timestamptz
          ) RETURNING *`;
      updated = rows.length ? rowToBooking(rows[0]) : null;
    } else {
      const current = readFile().find(row => row.id === booking.id);
      updated = current && !current.deletedAt && current.status === booking.status && current.updatedAt === booking.updatedAt
        ? await updateBooking(booking.id, { status: 'cold', autoMoved: true, autoMovedAt: now, autoMovedFrom: booking.status })
        : null;
    }
    if (updated) {
      moved.push(updated);
      void logActivity('booking.auto_moved_cold', 'Lead moved to Cold after 14 days without SMS or a status change',
        { bookingId: updated.id }, 'system');
    }
  }
  return moved;
}

const PIPELINE_UNSCHEDULED_DAYS = 7;

// A quoted/confirmed job that still has no calendar slot a week after being
// quoted drops back to Leads — a quote that's gone quiet without landing a
// booked-in date is really just a lead again, not something actively moving
// through the Pipeline. Reverts to "contacted" if they'd already been
// contacted before (don't lose that history), else "uncontacted". Same
// on-demand/one-time-popup pattern as checkStaleLeads, and reuses the same
// autoMoved/undo mechanism — Undo restores whichever status (quoted or
// confirmed) it was reverted from.
export async function checkUnscheduledPipeline(): Promise<Booking[]> {
  const all = await getBookings();
  const cutoff = Date.now() - PIPELINE_UNSCHEDULED_DAYS * 24 * 60 * 60 * 1000;
  const stale = all.filter(b =>
    (b.status === 'quoted' || b.status === 'confirmed') &&
    !b.scheduledAt &&
    !!b.quotedAt && new Date(b.quotedAt).getTime() <= cutoff
  );
  const moved: Booking[] = [];
  for (const b of stale) {
    const revertTo: BookingStatus = b.contactedAt ? 'contacted' : 'uncontacted';
    const updated = await updateBooking(b.id, {
      status: revertTo, autoMoved: true, autoMovedAt: new Date().toISOString(), autoMovedFrom: b.status,
    });
    if (updated) {
      moved.push(updated);
      void logActivity('booking.auto_moved_leads', `${updated.name}: ${b.status} ${PIPELINE_UNSCHEDULED_DAYS}d unscheduled, auto-moved back to Leads`, { bookingId: updated.id }, 'system');
    }
  }
  return moved;
}

// "Undo" on the stale-lead popup: put it back exactly where it was, no prompt.
export async function undoAutoMove(id: string): Promise<Booking | null> {
  const cur = await getBookingById(id);
  if (!cur || !cur.autoMoved || !cur.autoMovedFrom) return null;
  return updateBooking(id, { status: cur.autoMovedFrom, autoMoved: false, autoMovedAt: null, autoMovedFrom: null });
}

// ─── LARP mode (src/lib/larp.ts builds the fake rows, these just move them) ─

// Inserts a fully pre-built Booking row as-is — unlike addBooking(), the
// caller controls id/createdAt/status/etc, which is what backdating a
// realistic LARP-mode job history needs.
export async function insertRawBooking(booking: Booking): Promise<void> {
  if (sql) {
    await ensureSchema();
    await sql`
      INSERT INTO bookings (
        id, name, email, phone, service, property_type, address, suburb, preferred_date, preferred_time,
        notes, status, quote_amount, admin_notes, paid, source, assigned_guest_id, assigned_at,
        scheduled_at, scheduled_end, recurring_id, lead_source, attribution_source, group_id, public_token,
        completed_at, paid_at, created_at, updated_at, status_changed_at
      ) VALUES (
        ${booking.id}, ${booking.name}, ${booking.email}, ${booking.phone}, ${booking.service}, ${booking.propertyType},
        ${booking.address}, ${booking.suburb}, ${booking.preferredDate}, ${booking.preferredTime},
        ${booking.notes}, ${booking.status}, ${booking.quoteAmount ?? null}, ${booking.adminNotes ?? ''}, ${booking.paid},
        ${booking.source}, ${booking.assignedGuestId ?? null}, ${booking.assignedAt ?? null},
        ${booking.scheduledAt ?? null}, ${booking.scheduledEnd ?? null}, ${booking.recurringId ?? null},
        ${booking.leadSource ?? null}, ${booking.attributionSource ?? null}, ${booking.groupId ?? null}, ${booking.publicToken ?? null},
        ${booking.completedAt ?? null}, ${booking.paidAt ?? null}, ${booking.createdAt}, ${booking.updatedAt}, ${booking.statusChangedAt ?? booking.updatedAt}
      )
    `;
    return;
  }
  const rows = readFile();
  rows.push(booking);
  writeFile(rows);
}

// Bulk-clean by id prefix — LARP-mode rows all share an id prefix, so turning
// LARP mode off is exactly "delete everything with this prefix," and can
// never touch a real booking (real ids are always `BK-<timestamp>`).
export async function deleteBookingsByIdPrefix(prefix: string): Promise<number> {
  if (sql) {
    await ensureSchema();
    const rows = await sql`DELETE FROM bookings WHERE id LIKE ${prefix + '%'} RETURNING id`;
    return (rows as any[]).length;
  }
  const rows = readFile();
  const kept = rows.filter(b => !b.id.startsWith(prefix));
  const removed = rows.length - kept.length;
  writeFile(kept);
  return removed;
}

// Soft delete — sets deletedAt instead of removing the row. Excluded from
// every normal list (getBookings, getBookingsInRange, getBookingsForGuest,
// and everything built on top: stats, exports, the calendar...) but stays
// recoverable from Settings -> Deleted bookings for DELETED_BOOKING_RETENTION_DAYS,
// then purgeExpiredDeletedBookings() removes it for real.
export const DELETED_BOOKING_RETENTION_DAYS = 60;

export async function deleteBooking(id: string): Promise<boolean> {
  // Facebook lead ads: remember what got deleted so the next sheet poll
  // (dedup-by-existing-booking only) doesn't bring it back — matters once
  // this row is eventually purged for real. Read before the delete so we
  // still have the externalLeadId.
  const existing = await getBookingById(id);
  if (existing?.source === 'facebook-lead-ad' && existing.externalLeadId) {
    await dismissLeadId(existing.externalLeadId);
  }
  if (sql) {
    await ensureSchema();
    const rows = await sql`UPDATE bookings SET deleted_at = now() WHERE id = ${id} AND deleted_at IS NULL RETURNING id`;
    return (rows as any[]).length > 0;
  }
  const rows = readFile();
  const target = rows.find(b => b.id === id);
  if (!target || target.deletedAt) return false;
  target.deletedAt = new Date().toISOString();
  writeFile(rows);
  return true;
}

// Bookings currently in the trash (not yet purged), newest-deleted first.
// Purges anything past retention on the way, so the 60-day promise holds
// even if nobody opens this list for a while.
export async function getDeletedBookings(): Promise<Booking[]> {
  await purgeExpiredDeletedBookings();
  if (sql) {
    await ensureSchema();
    const rows = await sql`SELECT * FROM bookings WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC`;
    return (rows as any[]).map(rowToBooking);
  }
  return readFile().filter(b => b.deletedAt).sort((a, b) => (b.deletedAt ?? '').localeCompare(a.deletedAt ?? ''));
}

// Undo a soft delete — clears deletedAt so it's back in every normal list.
export async function restoreBooking(id: string): Promise<Booking | null> {
  if (sql) {
    await ensureSchema();
    const rows = await sql`UPDATE bookings SET deleted_at = NULL WHERE id = ${id} AND deleted_at IS NOT NULL RETURNING *`;
    const arr = rows as any[];
    return arr.length ? rowToBooking(arr[0]) : null;
  }
  const rows = readFile();
  const target = rows.find(b => b.id === id);
  if (!target || !target.deletedAt) return null;
  target.deletedAt = null;
  writeFile(rows);
  return target;
}

// Hard-delete anything that's been in the trash longer than the retention
// window. Called from getDeletedBookings() (lazy purge) and can also run
// from a cron if we ever want it on a schedule regardless of admin activity.
export async function purgeExpiredDeletedBookings(): Promise<number> {
  const cutoff = new Date(Date.now() - DELETED_BOOKING_RETENTION_DAYS * 86400_000).toISOString();
  if (sql) {
    await ensureSchema();
    const rows = await sql`DELETE FROM bookings WHERE deleted_at IS NOT NULL AND deleted_at < ${cutoff} RETURNING id`;
    return (rows as any[]).length;
  }
  const rows = readFile();
  const kept = rows.filter(b => !(b.deletedAt && b.deletedAt < cutoff));
  const removed = rows.length - kept.length;
  if (removed > 0) writeFile(kept);
  return removed;
}

// ─── Dismissed Meta leads (delete-from-CRM should stick) ───────────────────
const DISMISSED_LEADS_PATH = path.join(process.cwd(), 'data', 'dismissed-leads.json');
function readDismissedLeads(): string[] {
  if (!fs.existsSync(DISMISSED_LEADS_PATH)) return [];
  try { return JSON.parse(fs.readFileSync(DISMISSED_LEADS_PATH, 'utf-8')); } catch { return []; }
}
function writeDismissedLeads(ids: string[]): void {
  const dir = path.dirname(DISMISSED_LEADS_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(DISMISSED_LEADS_PATH, JSON.stringify(ids, null, 2));
}

export async function dismissLeadId(externalLeadId: string): Promise<void> {
  if (sql) {
    await ensureSchema();
    await sql`INSERT INTO dismissed_leads (external_lead_id) VALUES (${externalLeadId}) ON CONFLICT DO NOTHING`;
    return;
  }
  const ids = readDismissedLeads();
  if (!ids.includes(externalLeadId)) writeDismissedLeads([...ids, externalLeadId]);
}

export async function getDismissedLeadIds(): Promise<Set<string>> {
  if (sql) {
    await ensureSchema();
    const rows = await sql`SELECT external_lead_id FROM dismissed_leads`;
    return new Set((rows as any[]).map(r => r.external_lead_id as string));
  }
  return new Set(readDismissedLeads());
}

export async function getStats() {
  const bookings = await getBookings();
  const now = new Date();

  const thisMonth = bookings.filter(b => {
    const d = new Date(b.createdAt);
    return d.getMonth() === now.getMonth() && d.getFullYear() === now.getFullYear();
  });
  const lastMonth = bookings.filter(b => {
    const d = new Date(b.createdAt);
    const lm = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    return d.getMonth() === lm.getMonth() && d.getFullYear() === lm.getFullYear();
  });

  const byMonth: Record<string, number> = {};
  for (let i = 5; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const key = d.toLocaleString('default', { month: 'short', year: '2-digit' });
    byMonth[key] = 0;
  }
  bookings.forEach(b => {
    const d = new Date(b.createdAt);
    const monthsAgo = (now.getFullYear() - d.getFullYear()) * 12 + (now.getMonth() - d.getMonth());
    if (monthsAgo >= 0 && monthsAgo < 6) {
      const key = d.toLocaleString('default', { month: 'short', year: '2-digit' });
      byMonth[key] = (byMonth[key] || 0) + 1;
    }
  });

  const hasService = (b: Booking, key: string) => (b.service ?? '').split(',').includes(key);
  const serviceBreakdown = {
    'Window Washing': bookings.filter(b => hasService(b, 'window-washing')).length,
    'Pressure Washing': bookings.filter(b => hasService(b, 'pressure-washing')).length,
    'Flyscreen Repair': bookings.filter(b => hasService(b, 'flyscreen-repair')).length,
    'Solar Panel Cleaning': bookings.filter(b => hasService(b, 'solar-panel-cleaning')).length,
    'Other': bookings.filter(b => hasService(b, 'other')).length,
    'Both Services': bookings.filter(b => hasService(b, 'both')).length, // legacy records
  };

  const statusBreakdown = {
    uncontacted: bookings.filter(b => b.status === 'uncontacted').length,
    contacted: bookings.filter(b => b.status === 'contacted').length,
    quoteBooked: bookings.filter(b => b.status === 'quote-booked').length,
    quoted: bookings.filter(b => b.status === 'quoted').length,
    confirmed: bookings.filter(b => b.status === 'confirmed').length,
    completed: bookings.filter(b => b.status === 'completed').length,
    cancelled: bookings.filter(b => b.status === 'cancelled').length,
    cold: bookings.filter(b => b.status === 'cold').length,
  };

  // Quote tracking: total $ value of every booking we've put a quote on.
  const quotedBookings = bookings.filter(b => typeof b.quoteAmount === 'number' && (b.quoteAmount ?? 0) > 0);
  const quotedValue = quotedBookings.reduce((sum, b) => sum + (b.quoteAmount ?? 0), 0);

  // Revenue = money actually collected (anything marked paid).
  const paidValue = bookings
    .filter(b => b.paid && typeof b.quoteAmount === 'number')
    .reduce((sum, b) => sum + (b.quoteAmount ?? 0), 0);
  // Paid this calendar month — by paidAt, falling back to completedAt for
  // older records marked paid before paidAt existed.
  const currentMonth = sydneyDay(now).slice(0, 7);
  const paidThisMonthValue = bookings
    .filter(b => {
      if (!b.paid || typeof b.quoteAmount !== 'number') return false;
      const when = b.paidAt || b.completedAt;
      return Boolean(when && Number.isFinite(Date.parse(when)) && sydneyDay(when).startsWith(currentMonth));
    })
    .reduce((sum, b) => sum + (b.quoteAmount ?? 0), 0);
  // Owed = work that's done but not yet paid (accounts receivable).
  const owedValue = bookings
    .filter(b => !b.paid && b.status === 'completed' && typeof b.quoteAmount === 'number')
    .reduce((sum, b) => sum + (b.quoteAmount ?? 0), 0);
  const owedCount = bookings.filter(b => !b.paid && b.status === 'completed' && typeof b.quoteAmount === 'number' && (b.quoteAmount ?? 0) > 0).length;

  return {
    total: bookings.length,
    thisMonth: thisMonth.length,
    lastMonth: lastMonth.length,
    uncontacted: statusBreakdown.uncontacted,
    contacted: statusBreakdown.contacted,
    'quote-booked': statusBreakdown.quoteBooked,
    quoted: statusBreakdown.quoted,
    confirmed: statusBreakdown.confirmed,
    completed: statusBreakdown.completed,
    cancelled: statusBreakdown.cancelled,
    cold: statusBreakdown.cold,
    quotedCount: quotedBookings.length,
    quotedValue,
    paidValue,
    paidThisMonthValue,
    owedValue,
    owedCount,
    wonValue: paidValue,            // revenue won = money collected
    estimatedRevenue: paidValue,    // real revenue = paid only
    byMonth: Object.entries(byMonth).map(([month, count]) => ({ month, count })),
    serviceBreakdown: Object.entries(serviceBreakdown).map(([name, value]) => ({ name, value })),
    statusBreakdown,
    avgPerMonth: bookings.length > 0 ? Math.round(bookings.length / Math.max(1, Object.keys(byMonth).length)) : 0,
  };
}

// ─── Page views / site traffic ───────────────────────────────────────────────

function readPV(): PageView[] {
  try {
    if (!fs.existsSync(PV_PATH)) return [];
    return JSON.parse(fs.readFileSync(PV_PATH, 'utf-8'));
  } catch { return []; }
}
function writePV(rows: PageView[]): void {
  const dir = path.dirname(PV_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(PV_PATH, JSON.stringify(rows, null, 2));
}

export async function addPageView(data: NewPageView): Promise<void> {
  if (sql) {
    await ensureSchema();
    await sql`INSERT INTO pageviews (path, referrer, visitor, view_id) VALUES (${data.path}, ${data.referrer}, ${data.visitor}, ${data.viewId ?? null})`;
    return;
  }
  const rows = readPV();
  rows.push({ ...data, createdAt: new Date().toISOString() });
  writePV(rows);
}

// Best-effort update from the "how far did they scroll, how long did they
// stay" beacon fired when a visitor leaves a page — arrives after the
// initial view row already exists (sometimes long after, sometimes never,
// if the tab was killed outright). GREATEST() so a duplicate/racing flush
// (visibilitychange can fire more than once if a tab is backgrounded and
// re-foregrounded) only ever grows the recorded value, never shrinks it.
// Never throws: this must not be able to break the page it's reporting on.
export async function updatePageViewOnLeave(
  viewId: string,
  data: { maxScrollPercent?: number; durationSeconds?: number },
): Promise<void> {
  const scroll = typeof data.maxScrollPercent === 'number' ? Math.max(0, Math.min(100, Math.round(data.maxScrollPercent))) : null;
  const duration = typeof data.durationSeconds === 'number' ? Math.max(0, Math.round(data.durationSeconds)) : null;
  try {
    if (sql) {
      await ensureSchema();
      await sql`
        UPDATE pageviews SET
          max_scroll_percent = CASE WHEN ${scroll}::int IS NOT NULL THEN GREATEST(COALESCE(max_scroll_percent, 0), ${scroll}::int) ELSE max_scroll_percent END,
          duration_seconds   = CASE WHEN ${duration}::int IS NOT NULL THEN GREATEST(COALESCE(duration_seconds, 0), ${duration}::int) ELSE duration_seconds END
        WHERE view_id = ${viewId}
      `;
      return;
    }
    const rows = readPV();
    for (let i = rows.length - 1; i >= 0; i--) {
      if (rows[i].viewId === viewId) {
        if (scroll !== null) rows[i].maxScrollPercent = Math.max(rows[i].maxScrollPercent ?? 0, scroll);
        if (duration !== null) rows[i].durationSeconds = Math.max(rows[i].durationSeconds ?? 0, duration);
        break;
      }
    }
    writePV(rows);
  } catch (err) {
    console.error('[track] updatePageViewOnLeave failed:', err);
  }
}

// ─── Booking-form funnel ──────────────────────────────────────────────────

function readFunnel(): FunnelEvent[] {
  try {
    if (!fs.existsSync(FUNNEL_PATH)) return [];
    return JSON.parse(fs.readFileSync(FUNNEL_PATH, 'utf-8'));
  } catch { return []; }
}
function writeFunnel(rows: FunnelEvent[]): void {
  const dir = path.dirname(FUNNEL_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(FUNNEL_PATH, JSON.stringify(rows, null, 2));
}

// Best-effort — same "must never break the page" contract as the page-view
// beacons above.
export async function addFunnelEvent(data: NewFunnelEvent): Promise<void> {
  try {
    if (sql) {
      await ensureSchema();
      await sql`INSERT INTO booking_funnel_events (visitor, step, submitted) VALUES (${data.visitor}, ${data.step}, ${data.submitted})`;
      return;
    }
    const rows = readFunnel();
    rows.push({ ...data, createdAt: new Date().toISOString() });
    writeFunnel(rows);
  } catch (err) {
    console.error('[track] addFunnelEvent failed:', err);
  }
}

export async function getFunnelEvents(days = 30): Promise<FunnelEvent[]> {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  if (sql) {
    await ensureSchema();
    const rows = await withTimeout((async () =>
      sql`SELECT visitor, step, submitted, created_at FROM booking_funnel_events WHERE created_at >= ${since.toISOString()} ORDER BY created_at DESC`)());
    return (rows as any[]).map(r => ({
      visitor: r.visitor ?? '',
      step: r.step,
      submitted: r.submitted === true || r.submitted === 1,
      createdAt: typeof r.created_at === 'string' ? r.created_at : new Date(r.created_at).toISOString(),
    }));
  }
  return readFunnel().filter(v => new Date(v.createdAt) >= since);
}

// LARP mode ("fake numbers"): a pre-built page view with a controlled
// createdAt, for backdating fake traffic onto the same story arc as the fake
// bookings. pageviews.id is a bigserial (no text id to tag by prefix), so
// cleanup instead matches on visitor LIKE 'larp_%' — see deletePageViewsByVisitorPrefix.
export async function insertRawPageView(row: PageView): Promise<void> {
  if (sql) {
    await ensureSchema();
    await sql`INSERT INTO pageviews (path, referrer, visitor, created_at, view_id) VALUES (${row.path}, ${row.referrer}, ${row.visitor}, ${row.createdAt}, ${row.viewId ?? null})`;
    return;
  }
  const rows = readPV();
  rows.push(row);
  writePV(rows);
}

export async function deletePageViewsByVisitorPrefix(prefix: string): Promise<number> {
  if (sql) {
    await ensureSchema();
    const rows = await sql`DELETE FROM pageviews WHERE visitor LIKE ${prefix + '%'} RETURNING visitor`;
    return (rows as any[]).length;
  }
  const rows = readPV();
  const kept = rows.filter(v => !v.visitor.startsWith(prefix));
  const removed = rows.length - kept.length;
  writePV(kept);
  return removed;
}

function dayKey(d: Date): string {
  return d.toISOString().slice(0, 10);
}

// Raw page views for the last `days` days, plus an all-time count. Factored
// out of getSiteStats() so callers that need to filter the raw rows first
// (e.g. excluding LARP-mode fake traffic — visitor prefix 'larp_') can do so
// without re-implementing the query.
export async function getPageViews(days = 30): Promise<{ views: PageView[]; allTime: number }> {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  let views: PageView[];
  let allTime = 0;

  if (sql) {
    await ensureSchema();
    const rows = await withTimeout((async () =>
      sql`SELECT path, referrer, visitor, created_at, max_scroll_percent, duration_seconds FROM pageviews WHERE created_at >= ${since.toISOString()} ORDER BY created_at DESC`)());
    views = (rows as any[]).map(r => ({
      path: r.path, referrer: r.referrer ?? '', visitor: r.visitor ?? '',
      maxScrollPercent: r.max_scroll_percent == null ? null : Number(r.max_scroll_percent),
      durationSeconds: r.duration_seconds == null ? null : Number(r.duration_seconds),
      createdAt: typeof r.created_at === 'string' ? r.created_at : new Date(r.created_at).toISOString(),
    }));
    const c = await sql`SELECT count(*)::int AS n FROM pageviews`;
    allTime = (c as any[])[0]?.n ?? 0;
  } else {
    const all = readPV();
    allTime = all.length;
    views = all.filter(v => new Date(v.createdAt) >= since);
  }
  return { views, allTime };
}

export async function getSiteStats() {
  // Pull the last 30 days of views, aggregate in JS (works for both stores).
  const { views, allTime } = await getPageViews(30);
  const funnelEvents = await getFunnelEvents(30);

  const now = new Date();
  const todayKey = dayKey(now);
  const sevenAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

  const today = views.filter(v => dayKey(new Date(v.createdAt)) === todayKey).length;
  const last7 = views.filter(v => new Date(v.createdAt) >= sevenAgo).length;
  const uniqueVisitors = new Set(views.map(v => v.visitor).filter(Boolean)).size;

  // Views by day, last 14 days
  const byDay: { day: string; views: number }[] = [];
  for (let i = 13; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
    const key = dayKey(d);
    const label = d.toLocaleDateString('en-AU', { day: 'numeric', month: 'short' });
    byDay.push({ day: label, views: views.filter(v => dayKey(new Date(v.createdAt)) === key).length });
  }

  // Top pages, with scroll-depth + time-on-page attached (src/lib/analytics.ts
  // — shared with the Claude connector so both report identical numbers).
  const pageCounts: Record<string, number> = {};
  views.forEach(v => { pageCounts[v.path] = (pageCounts[v.path] ?? 0) + 1; });
  const rankedPaths = Object.entries(pageCounts).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([path, n]) => ({ path, views: n }));
  const topPages = computePageEngagement(views, rankedPaths);

  const { buckets: scrollBuckets, sampleCount: scrollSampleCount } = computeScrollBuckets(views);
  const { avgTimeOnPageSeconds, timeSamples, avgSessionDurationSeconds, sessionSamples } = computeSiteWideTimeStats(views);
  const { steps: bookingFunnel, started: bookingFunnelStarted } = computeBookingFunnel(funnelEvents);

  // Top referrers (external only)
  const refCounts: Record<string, number> = {};
  views.forEach(v => {
    if (!v.referrer) return;
    let host = v.referrer;
    try { host = new URL(v.referrer).hostname.replace(/^www\./, ''); } catch {}
    if (!host) return;
    refCounts[host] = (refCounts[host] ?? 0) + 1;
  });
  const topReferrers = Object.entries(refCounts)
    .sort((a, b) => b[1] - a[1]).slice(0, 6)
    .map(([source, views]) => ({ source, views }));

  return {
    allTimeViews: allTime,
    views30d: views.length,
    today,
    last7,
    uniqueVisitors,
    byDay,
    topPages,
    topReferrers,
    scrollBuckets,
    scrollSampleCount,
    avgTimeOnPageSeconds,
    timeSamples,
    avgSessionDurationSeconds,
    sessionSamples,
    bookingFunnel,
    bookingFunnelStarted,
    directShare: views.length ? Math.round(((views.length - Object.values(refCounts).reduce((a, b) => a + b, 0)) / views.length) * 100) : 0,
  };
}

export async function getBusinessStats() {
  const bookings = await getBookings();
  const invoices = await getInvoices();
  const total = bookings.length;
  const completed = bookings.filter(b => b.status === 'completed').length;
  const withQuote = bookings.filter(b => typeof b.quoteAmount === 'number' && (b.quoteAmount ?? 0) > 0);

  const paidValue = bookings.filter(b => b.paid).reduce((s, b) => s + (b.quoteAmount ?? 0), 0);
  const owedValue = bookings
    .filter(b => !b.paid && b.status === 'completed')
    .reduce((s, b) => s + (b.quoteAmount ?? 0), 0);
  const avgQuote = withQuote.length ? Math.round(withQuote.reduce((s, b) => s + (b.quoteAmount ?? 0), 0) / withQuote.length) : 0;
  const conversionRate = total ? Math.round((completed / total) * 100) : 0;

  // Revenue (paid) by month, last 6 months
  const now = new Date();
  const revByMonth: { month: string; revenue: number }[] = [];
  for (let i = 5; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const key = d.toLocaleString('default', { month: 'short', year: '2-digit' });
    const revenue = bookings
      .filter(b => b.paid)
      .filter(b => {
        const cd = new Date(b.createdAt);
        return cd.getMonth() === d.getMonth() && cd.getFullYear() === d.getFullYear();
      })
      .reduce((s, b) => s + (b.quoteAmount ?? 0), 0);
    revByMonth.push({ month: key, revenue });
  }

  // Top suburbs
  const subCounts: Record<string, number> = {};
  bookings.forEach(b => {
    const s = (b.suburb || '').trim();
    if (!s) return;
    subCounts[s] = (subCounts[s] ?? 0) + 1;
  });
  const topSuburbs = Object.entries(subCounts)
    .sort((a, b) => b[1] - a[1]).slice(0, 6)
    .map(([suburb, count]) => ({ suburb, count }));

  const hasService = (b: Booking, key: string) => (b.service ?? '').split(',').includes(key);
  const serviceBreakdown = {
    'Window Washing': bookings.filter(b => hasService(b, 'window-washing')).length,
    'Pressure Washing': bookings.filter(b => hasService(b, 'pressure-washing')).length,
    'Flyscreen Repair': bookings.filter(b => hasService(b, 'flyscreen-repair')).length,
    'Solar Panel Cleaning': bookings.filter(b => hasService(b, 'solar-panel-cleaning')).length,
    'Other': bookings.filter(b => hasService(b, 'other')).length,
    'Both Services': bookings.filter(b => hasService(b, 'both')).length, // legacy records
  };

  // Debtor days: whole days from an invoice being marked sent to being marked
  // paid, averaged across every invoice where both timestamps exist.
  const debtorSamples = invoices.map(debtorDays).filter((d): d is number => d != null);
  const avgDebtorDays = debtorSamples.length ? Math.round(debtorSamples.reduce((a, b) => a + b, 0) / debtorSamples.length) : null;

  // Overdue: sent, unpaid, past the due date.
  const overdueInvoices = invoices.filter(isInvoiceOverdue);
  const overdueCount = overdueInvoices.length;
  const overdueValue = overdueInvoices.reduce((s, i) => s + i.total, 0);

  return {
    total,
    completed,
    conversionRate,
    avgQuote,
    paidValue,
    owedValue,
    quotedCount: withQuote.length,
    leadsBySource: {
      website: bookings.filter(b => (b.source ?? 'website') === 'website').length,
      manual: bookings.filter(b => b.source === 'manual').length,
      facebookLeadAd: bookings.filter(b => b.source === 'facebook-lead-ad').length,
    },
    revByMonth,
    topSuburbs,
    serviceBreakdown: Object.entries(serviceBreakdown).map(([name, value]) => ({ name, value })),
    avgDebtorDays,
    overdueCount,
    overdueValue,
  };
}

// ─── Booking photos ──────────────────────────────────────────────────────────

function readPhotos(): BookingPhoto[] {
  try {
    if (!fs.existsSync(PHOTO_PATH)) return [];
    return JSON.parse(fs.readFileSync(PHOTO_PATH, 'utf-8'));
  } catch { return []; }
}
function writePhotos(rows: BookingPhoto[]): void {
  const dir = path.dirname(PHOTO_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(PHOTO_PATH, JSON.stringify(rows, null, 2));
}

function rowToPhoto(r: any): BookingPhoto {
  return {
    id: r.id,
    bookingId: r.booking_id,
    type: r.type,
    url: r.url,
    createdAt: typeof r.created_at === 'string' ? r.created_at : new Date(r.created_at).toISOString(),
  };
}

export async function getPhotos(bookingId: string): Promise<BookingPhoto[]> {
  if (sql) {
    await ensureSchema();
    const rows = await sql`SELECT * FROM booking_photos WHERE booking_id = ${bookingId} ORDER BY created_at ASC`;
    return (rows as any[]).map(rowToPhoto);
  }
  return readPhotos().filter(p => p.bookingId === bookingId);
}

export async function addPhoto(data: { bookingId: string; type: PhotoType; url: string }): Promise<BookingPhoto> {
  const photo: BookingPhoto = {
    id: `PH-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    bookingId: data.bookingId,
    type: data.type,
    url: data.url,
    createdAt: new Date().toISOString(),
  };
  if (sql) {
    await ensureSchema();
    await sql`INSERT INTO booking_photos (id, booking_id, type, url) VALUES (${photo.id}, ${photo.bookingId}, ${photo.type}, ${photo.url})`;
    return photo;
  }
  const rows = readPhotos();
  rows.push(photo);
  writePhotos(rows);
  return photo;
}

// Returns the deleted photo (caller needs the url to remove the blob file too).
export async function deletePhoto(id: string): Promise<BookingPhoto | null> {
  if (sql) {
    await ensureSchema();
    const rows = await sql`DELETE FROM booking_photos WHERE id = ${id} RETURNING *`;
    const arr = rows as any[];
    return arr.length ? rowToPhoto(arr[0]) : null;
  }
  const rows = readPhotos();
  const idx = rows.findIndex(p => p.id === id);
  if (idx === -1) return null;
  const [removed] = rows.splice(idx, 1);
  writePhotos(rows);
  return removed;
}

// ─── Recurring jobs ──────────────────────────────────────────────────────────

const BILLING_CYCLES: BillingCycle[] = ['per_visit', 'monthly', 'custom'];
function coerceBillingCycle(v: unknown): BillingCycle {
  return BILLING_CYCLES.includes(v as BillingCycle) ? (v as BillingCycle) : 'per_visit';
}
const INTERVAL_UNITS: IntervalUnit[] = ['weeks', 'months', 'years'];
function coerceUnit(v: unknown): IntervalUnit {
  return INTERVAL_UNITS.includes(v as IntervalUnit) ? (v as IntervalUnit) : 'weeks';
}
const numOrNull = (v: unknown) => (v === null || v === undefined || v === '' ? null : Number(v));

// Customer portal: a fresh link token + 4-digit PIN. crypto.randomInt for the
// PIN so it isn't guessable from Math.random state.
export function newPortalPin(): string {
  return String(crypto.randomInt(0, 10000)).padStart(4, '0');
}
export function newPortal(): CustomerPortal {
  return {
    token: `cp_${crypto.randomBytes(12).toString('hex')}`,
    pin: newPortalPin(),
    sessionVersion: 1,
    failCount: 0,
    lockedUntil: null,
    contract: null,
    requests: [],
  };
}
function parsePortal(v: unknown): CustomerPortal | null {
  if (!v || typeof v !== 'string') return null;
  try { const p = JSON.parse(v); return p && typeof p.token === 'string' ? { requests: [], contract: null, ...p } : null; }
  catch { return null; }
}

function readRecurring(): RecurringJob[] {
  try {
    if (!fs.existsSync(RECURRING_PATH)) return [];
    const rows = JSON.parse(fs.readFileSync(RECURRING_PATH, 'utf-8'));
    // Backfill billingCycle for plans saved before it existed — an old row's
    // value here is `undefined`, not a valid BillingCycle, and every consumer
    // (the picker, the badge label lookup) assumes it's always one of the three.
    // Same for the unit/discount fields; customIntervalWeeks is customInterval's old name.
    return Array.isArray(rows) ? rows.map((r: any) => {
      const { customIntervalWeeks, ...rest } = r;
      return {
        ...rest,
        customInterval: numOrNull(r.customInterval ?? customIntervalWeeks),
        customIntervalUnit: coerceUnit(r.customIntervalUnit),
        discount: numOrNull(r.discount),
        billingCycle: coerceBillingCycle(r.billingCycle),
        customBillingCycle: r.customBillingCycle ?? null,
        portal: r.portal ?? null,
      };
    }) : [];
  } catch { return []; }
}
function writeRecurring(rows: RecurringJob[]): void {
  const dir = path.dirname(RECURRING_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(RECURRING_PATH, JSON.stringify(rows, null, 2));
}

function rowToRecurring(r: any): RecurringJob {
  return {
    createdBy: r.created_by ?? null,
    id: r.id,
    name: r.name,
    phone: r.phone ?? '',
    email: r.email ?? '',
    address: r.address ?? '',
    suburb: r.suburb ?? '',
    service: r.service,
    propertyType: r.property_type ?? 'residential',
    frequency: r.frequency,
    customInterval: numOrNull(r.custom_interval_weeks),
    customIntervalUnit: coerceUnit(r.custom_interval_unit),
    discount: numOrNull(r.discount),
    portal: parsePortal(r.portal_data),
    nextDate: r.next_date,
    preferredTime: r.preferred_time ?? '',
    notes: r.notes ?? '',
    visitPrice: r.visit_price === null || r.visit_price === undefined ? null : Number(r.visit_price),
    billingCycle: coerceBillingCycle(r.billing_cycle),
    customBillingCycle: r.custom_billing_cycle ?? null,
    active: r.active === true || r.active === 1,
    lastBookingId: r.last_booking_id ?? null,
    createdAt: typeof r.created_at === 'string' ? r.created_at : new Date(r.created_at).toISOString(),
    updatedAt: typeof r.updated_at === 'string' ? r.updated_at : new Date(r.updated_at).toISOString(),
  };
}

export async function getRecurringJobs(): Promise<RecurringJob[]> {
  if (sql) {
    return withTimeout((async () => {
      await ensureSchema();
      const rows = await sql`SELECT * FROM recurring_jobs ORDER BY next_date ASC`;
      return (rows as any[]).map(rowToRecurring);
    })());
  }
  return readRecurring().sort((a, b) => a.nextDate.localeCompare(b.nextDate));
}

export async function addRecurringJob(data: NewRecurringJob, createdBy: string | null = null): Promise<RecurringJob> {
  const now = new Date().toISOString();
  const job: RecurringJob = {
    createdBy,
    id: `RJ-${Date.now()}`,
    name: data.name,
    phone: data.phone ?? '',
    email: data.email ?? '',
    address: data.address ?? '',
    suburb: data.suburb ?? '',
    service: data.service,
    propertyType: data.propertyType ?? 'residential',
    frequency: data.frequency,
    customInterval: data.frequency === 'custom' ? (data.customInterval ?? 1) : null,
    customIntervalUnit: coerceUnit(data.customIntervalUnit),
    discount: data.discount ?? null,
    nextDate: data.nextDate,
    preferredTime: data.preferredTime ?? '',
    notes: data.notes ?? '',
    visitPrice: data.visitPrice ?? null,
    billingCycle: data.billingCycle ?? 'per_visit',
    customBillingCycle: data.billingCycle === 'custom' ? (data.customBillingCycle ?? null) : null,
    active: data.active ?? true,
    lastBookingId: null,
    portal: newPortal(),
    createdAt: now,
    updatedAt: now,
  };
  if (sql) {
    await ensureSchema();
    await sql`
      INSERT INTO recurring_jobs (id, name, phone, email, address, suburb, service, property_type, frequency, custom_interval_weeks, custom_interval_unit, discount, next_date, preferred_time, notes, visit_price, billing_cycle, custom_billing_cycle, active, portal_data, created_by)
      VALUES (${job.id}, ${job.name}, ${job.phone}, ${job.email}, ${job.address}, ${job.suburb}, ${job.service}, ${job.propertyType}, ${job.frequency}, ${job.customInterval}, ${job.customIntervalUnit}, ${job.discount}, ${job.nextDate}, ${job.preferredTime}, ${job.notes}, ${job.visitPrice}, ${job.billingCycle}, ${job.customBillingCycle}, ${job.active}, ${job.portal ? JSON.stringify(job.portal) : null}, ${createdBy})
    `;
    return job;
  }
  const rows = readRecurring();
  rows.push(job);
  writeRecurring(rows);
  return job;
}

// LARP mode: a pre-built plan, id and all — same idea as insertRawBooking.
export async function insertRawRecurringJob(job: RecurringJob): Promise<void> {
  if (sql) {
    await ensureSchema();
    await sql`
      INSERT INTO recurring_jobs (id, name, phone, email, address, suburb, service, property_type, frequency, custom_interval_weeks, custom_interval_unit, discount, next_date, preferred_time, notes, visit_price, billing_cycle, custom_billing_cycle, active, portal_data, created_at, updated_at)
      VALUES (${job.id}, ${job.name}, ${job.phone}, ${job.email}, ${job.address}, ${job.suburb}, ${job.service}, ${job.propertyType}, ${job.frequency}, ${job.customInterval}, ${job.customIntervalUnit}, ${job.discount}, ${job.nextDate}, ${job.preferredTime}, ${job.notes}, ${job.visitPrice}, ${job.billingCycle}, ${job.customBillingCycle}, ${job.active}, ${job.portal ? JSON.stringify(job.portal) : null}, ${job.createdAt}, ${job.updatedAt})
    `;
    return;
  }
  const rows = readRecurring();
  rows.push(job);
  writeRecurring(rows);
}

export async function deleteRecurringByIdPrefix(prefix: string): Promise<number> {
  if (sql) {
    await ensureSchema();
    const rows = await sql`DELETE FROM recurring_jobs WHERE id LIKE ${prefix + '%'} RETURNING id`;
    return (rows as any[]).length;
  }
  const rows = readRecurring();
  const kept = rows.filter(j => !j.id.startsWith(prefix));
  const removed = rows.length - kept.length;
  writeRecurring(kept);
  return removed;
}

export async function updateRecurringJob(id: string, updates: Partial<RecurringJob>): Promise<RecurringJob | null> {
  if ("createdBy" in updates) {
    updates = { ...updates };
    delete updates.createdBy;
  }
  if (sql) {
    await ensureSchema();
    const rows = await sql`SELECT * FROM recurring_jobs WHERE id = ${id} LIMIT 1`;
    const arr = rows as any[];
    if (!arr.length) return null;
    const m = { ...rowToRecurring(arr[0]), ...updates };
    const updated = await sql`
      UPDATE recurring_jobs SET
        name = ${m.name}, phone = ${m.phone}, email = ${m.email},
        address = ${m.address}, suburb = ${m.suburb}, service = ${m.service},
        property_type = ${m.propertyType}, frequency = ${m.frequency}, custom_interval_weeks = ${m.frequency === 'custom' ? (m.customInterval ?? 1) : null},
        custom_interval_unit = ${coerceUnit(m.customIntervalUnit)}, discount = ${m.discount ?? null},
        next_date = ${m.nextDate}, preferred_time = ${m.preferredTime},
        notes = ${m.notes}, visit_price = ${m.visitPrice ?? null},
        billing_cycle = ${coerceBillingCycle(m.billingCycle)}, custom_billing_cycle = ${m.billingCycle === 'custom' ? (m.customBillingCycle ?? null) : null},
        active = ${m.active},
        last_booking_id = ${m.lastBookingId}, portal_data = ${m.portal ? JSON.stringify(m.portal) : null}, updated_at = now()
      WHERE id = ${id}
      RETURNING *
    `;
    const uarr = updated as any[];
    return uarr.length ? rowToRecurring(uarr[0]) : null;
  }
  const rows = readRecurring();
  const idx = rows.findIndex(j => j.id === id);
  if (idx === -1) return null;
  rows[idx] = { ...rows[idx], ...updates, updatedAt: new Date().toISOString() };
  writeRecurring(rows);
  return rows[idx];
}

export async function deleteRecurringJob(id: string): Promise<boolean> {
  if (sql) {
    await ensureSchema();
    const rows = await sql`DELETE FROM recurring_jobs WHERE id = ${id} RETURNING id`;
    if (!(rows as any[]).length) return false;
    // The customer's bookings stay; they just stop pointing at a profile that's gone.
    await sql`UPDATE bookings SET recurring_id = NULL WHERE recurring_id = ${id}`;
    return true;
  }
  const rows = readRecurring();
  const filtered = rows.filter(j => j.id !== id);
  if (filtered.length === rows.length) return false;
  writeRecurring(filtered);
  const bookings = readFile();
  if (bookings.some(b => b.recurringId === id)) writeFile(bookings.map(b => b.recurringId === id ? { ...b, recurringId: null } : b));
  return true;
}

// Advance a YYYY-MM-DD date by the plan's cadence. Month-based steps clamp to
// end of month (e.g. 31 Jan + 1 month = 28/29 Feb, not 3 Mar). Week-based
// steps just add days, which keeps landing on the same weekday every cycle —
// e.g. nextDate on a Saturday + fortnightly always lands on a Saturday.
// Custom plans step by customInterval × customIntervalUnit (weeks/months/years).
export function advanceDate(dateStr: string, frequency: RecurringFrequency, customInterval?: number | null, customUnit?: IntervalUnit | null): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const [y, m, d] = dateStr.split('-').map(Number);

  let weeks = 0;
  let months = 0;
  if (frequency === 'weekly') weeks = 1;
  else if (frequency === 'fortnightly') weeks = 2;
  else if (frequency === 'monthly') months = 1;
  else if (frequency === 'quarterly') months = 3;
  else if (frequency === 'biannual') months = 6;
  else {
    const n = Math.max(1, customInterval || 1);
    const unit = customUnit ?? 'weeks';
    if (unit === 'weeks') weeks = n;
    else months = unit === 'years' ? n * 12 : n;
  }

  if (weeks) {
    const target = new Date(y, m - 1, d + weeks * 7);
    return `${target.getFullYear()}-${pad(target.getMonth() + 1)}-${pad(target.getDate())}`;
  }
  const target = new Date(y, m - 1 + months, 1);
  const lastDay = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
  target.setDate(Math.min(d, lastDay));
  return `${target.getFullYear()}-${pad(target.getMonth() + 1)}-${pad(target.getDate())}`;
}
const advancePlan = (j: Pick<RecurringJob, 'frequency' | 'customInterval' | 'customIntervalUnit'>, from: string) =>
  advanceDate(from, j.frequency, j.customInterval, j.customIntervalUnit);

// YYYY-MM-DD of an instant on the Canberra calendar.
function sydneyDate(iso: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Sydney', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
}

// Price a job made under a profile: the plan discount comes off when the job
// is over $200 (same rule as the website). Returns the booking's quoteAmount
// plus an admin-notes line explaining it.
function planPricing(job: RecurringJob, price: number | null): { quoteAmount: number | null; note: string } {
  if (price == null) return { quoteAmount: null, note: '' };
  const off = discountFor(price, job.discount);
  return off
    ? { quoteAmount: price - off, note: `$${price} less $${off} plan discount` }
    : { quoteAmount: price, note: '' };
}

// Create one confirmed, calendar-scheduled booking from a plan's current
// nextDate, then advance the plan a cycle. Shared by the daily cron and the
// manual "book next visit" action. The booking carries recurringId so the
// customer's visit history stays linked to their profile.
async function createBookingFromPlan(job: RecurringJob, createdBy: string | null = null): Promise<{ job: RecurringJob; booking: Booking }> {
  // Default recurring visits to the configured start time (Settings ->
  // Scheduling) on the due date; editable on the calendar afterwards. This is
  // what "generates the future calendar entry".
  const settings = await getSettings();
  const scheduledAt = new Date(`${job.nextDate}T${settings.defaultJobStartTime}:00`).toISOString();
  const pricing = planPricing(job, job.visitPrice);
  const booking = await addBooking({
    name: job.name,
    phone: job.phone,
    email: job.email,
    address: job.address,
    suburb: job.suburb,
    // Bookings store services as a comma-separated string (same as the website form)
    service: job.service as ServiceType,
    propertyType: job.propertyType,
    preferredDate: job.nextDate,
    preferredTime: job.preferredTime,
    notes: job.notes,
    quoteAmount: pricing.quoteAmount,
    adminNotes: [`Recurring visit for ${job.name} (${job.id})`, pricing.note].filter(Boolean).join(' · '),
    status: 'confirmed',
    source: 'manual',
    scheduledAt,
    recurringId: job.id,
  }, createdBy);
  const advanced = await updateRecurringJob(job.id, {
    nextDate: advancePlan(job, job.nextDate),
    lastBookingId: booking.id,
  });
  return { job: advanced ?? job, booking };
}

export async function runRecurringDue(): Promise<{ job: RecurringJob; booking: Booking }[]> {
  // Settings -> Scheduling -> "Recurring auto-book enabled" pauses just the
  // unattended daily cron; the manual "book next visit" button still works.
  if (!(await getSettings()).recurringAutoBookEnabled) return [];
  const today = new Date().toISOString().slice(0, 10);
  const jobs = await getRecurringJobs();
  // Defense in depth: LARP-mode plans should never auto-book a real, untagged
  // booking via the daily cron, no matter how far out their nextDate ended up
  // or how long LARP mode is left on. See src/lib/larp.ts.
  const due = jobs.filter(j => j.active && j.nextDate <= today && !j.id.startsWith('LARP-'));
  const created: { job: RecurringJob; booking: Booking }[] = [];
  for (const job of due) created.push(await createBookingFromPlan(job));
  return created;
}

// Manually roll a plan forward one visit now (regardless of due date), placing a
// scheduled booking on the calendar. Returns the created booking + advanced plan.
export async function generateNextVisit(planId: string, createdBy: string | null = null): Promise<{ job: RecurringJob; booking: Booking } | null> {
  const job = (await getRecurringJobs()).find(j => j.id === planId);
  if (!job) return null;
  return createBookingFromPlan(job, createdBy);
}

// "New job" on a customer's profile: a booking on a date the admin picks,
// prefilled from the profile and linked to it. If the job lands on or after
// the next due visit, the plan's nextDate moves to one cycle after it, so the
// daily cron doesn't book that same visit a second time.
export async function createJobForProfile(planId: string, input: {
  date: string;               // YYYY-MM-DD (Canberra)
  scheduledAt: string | null; // ISO instant, or null for no calendar slot yet
  price: number | null;       // before the plan discount
  service?: string;
  notes?: string;
}, createdBy: string | null = null): Promise<{ job: RecurringJob; booking: Booking } | null> {
  const job = (await getRecurringJobs()).find(j => j.id === planId);
  if (!job) return null;
  const pricing = planPricing(job, input.price);
  const booking = await addBooking({
    name: job.name,
    phone: job.phone,
    email: job.email,
    address: job.address,
    suburb: job.suburb,
    service: (input.service || job.service) as ServiceType,
    propertyType: job.propertyType,
    preferredDate: input.date,
    preferredTime: job.preferredTime,
    notes: input.notes ?? job.notes,
    quoteAmount: pricing.quoteAmount,
    adminNotes: [`Recurring visit for ${job.name} (${job.id})`, pricing.note].filter(Boolean).join(' · '),
    status: 'confirmed',
    source: 'manual',
    scheduledAt: input.scheduledAt,
    recurringId: job.id,
  }, createdBy);
  const next = advancePlan(job, input.date);
  const advanced = await updateRecurringJob(job.id, {
    lastBookingId: booking.id,
    ...(next > job.nextDate ? { nextDate: next } : {}),
  });
  return { job: advanced ?? job, booking };
}

// Same person, judged by phone (last 9 digits, so 04xx and +614xx match), email,
// or — for bookings with neither — the same name at the same address.
type CustomerKey = { name: string; phone: string; email: string; address: string };
function sameCustomer(a: CustomerKey, b: CustomerKey): boolean {
  const ph = (p: string) => (p ?? '').replace(/\D/g, '').slice(-9);
  const lo = (e: string) => (e ?? '').trim().toLowerCase();
  return (ph(a.phone).length === 9 && ph(a.phone) === ph(b.phone))
    || (!!lo(a.email) && lo(a.email) === lo(b.email))
    || (!!lo(a.name) && !!lo(a.address) && lo(a.name) === lo(b.name) && lo(a.address) === lo(b.address));
}

// A customer's page (/admin/customers/[bookingId]) — no stored customer record;
// it's every booking that matches the one you clicked (same phone/email, same
// name+address, or the same recurring profile), newest first.
export async function getCustomerBookings(bookingId: string): Promise<{ anchor: Booking; bookings: Booking[] } | null> {
  const anchor = await getBookingById(bookingId);
  if (!anchor) return null;
  const when = (b: Booking) => b.scheduledAt ?? b.createdAt;
  const bookings = (await getBookings())
    .filter(b => b.id === anchor.id || sameCustomer(b, anchor) || (!!anchor.recurringId && b.recurringId === anchor.recurringId))
    .sort((a, b) => when(b).localeCompare(when(a)));
  return { anchor, bookings };
}

// "New job" on a customer's page: a one-off booking with their details copied
// from their most recent booking. Not a plan — nothing repeats. If they happen
// to be a recurring customer the job still links to that profile.
export async function createJobForCustomer(bookingId: string, input: {
  date: string; scheduledAt: string | null; price: number | null; service?: string; notes?: string;
}, createdBy: string | null = null): Promise<Booking | null> {
  const found = await getCustomerBookings(bookingId);
  if (!found) return null;
  const src = found.bookings[0] ?? found.anchor;
  return addBooking({
    name: src.name,
    phone: src.phone,
    email: src.email,
    address: src.address,
    suburb: src.suburb,
    service: (input.service || src.service) as ServiceType,
    propertyType: src.propertyType,
    preferredDate: input.date,
    preferredTime: '',
    notes: input.notes ?? '',
    quoteAmount: input.price,
    adminNotes: `Repeat job for ${src.name}`,
    status: 'confirmed',
    source: 'manual',
    scheduledAt: input.scheduledAt,
    recurringId: found.bookings.find(b => b.recurringId)?.recurringId ?? null,
  }, createdBy);
}

// "Make recurring customer" on a booking: build the profile from that
// booking's details, link the booking (and this customer's other unlinked
// bookings, matched by phone/email) to it, and set the next visit one cycle
// after the job — rolled forward past today if the job was a while ago.
export async function createProfileFromBooking(bookingId: string, plan: {
  frequency: RecurringFrequency;
  customInterval: number | null;
  customIntervalUnit: IntervalUnit;
  discount: number | null;
  visitPrice: number | null;
}, createdBy: string | null = null): Promise<{ job: RecurringJob; linked: number } | null> {
  const b = await getBookingById(bookingId);
  if (!b) return null;
  if (b.recurringId) {
    const existing = (await getRecurringJobs()).find(j => j.id === b.recurringId);
    if (existing) return { job: existing, linked: 0 };
  }
  const today = sydneyDate(new Date().toISOString());
  const base = b.scheduledAt ? sydneyDate(b.scheduledAt) : b.completedAt ? sydneyDate(b.completedAt) : today;
  let nextDate = advancePlan(plan, base);
  for (let i = 0; i < 500 && nextDate < today; i++) nextDate = advancePlan(plan, nextDate);

  const job = await addRecurringJob({
    name: b.name,
    phone: b.phone,
    email: b.email,
    address: b.address,
    suburb: b.suburb,
    service: b.service || 'window-washing',
    propertyType: b.propertyType,
    frequency: plan.frequency,
    customInterval: plan.frequency === 'custom' ? plan.customInterval : null,
    customIntervalUnit: plan.customIntervalUnit,
    discount: plan.discount,
    nextDate,
    preferredTime: b.preferredTime,
    notes: '',
    visitPrice: plan.visitPrice,
    billingCycle: 'per_visit',
    customBillingCycle: null,
  }, createdBy);

  const toLink = (await getBookings()).filter(x => x.id === b.id || (!x.recurringId && sameCustomer(x, b)));
  for (const x of toLink) await updateBooking(x.id, { recurringId: job.id });
  const linked = await updateRecurringJob(job.id, { lastBookingId: b.id });
  return { job: linked ?? job, linked: toLink.length };
}

// A customer's history: every booking linked to their profile, newest first.
export async function getBookingsForRecurring(planId: string): Promise<Booking[]> {
  const all = await getBookings();
  const when = (b: Booking) => b.scheduledAt ?? b.createdAt;
  return all.filter(b => b.recurringId === planId).sort((a, b) => when(b).localeCompare(when(a)));
}

// ─── Invoices ────────────────────────────────────────────────────────────────

function readInvoices(): Invoice[] {
  try {
    if (!fs.existsSync(INVOICE_PATH)) return [];
    return JSON.parse(fs.readFileSync(INVOICE_PATH, 'utf-8'));
  } catch { return []; }
}
function writeInvoices(rows: Invoice[]): void {
  const dir = path.dirname(INVOICE_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(INVOICE_PATH, JSON.stringify(rows, null, 2));
}

function parseItems(raw: any): InvoiceLineItem[] {
  if (Array.isArray(raw)) return raw;
  try {
    const arr = JSON.parse(raw ?? '[]');
    return Array.isArray(arr) ? arr : [];
  } catch { return []; }
}

function rowToInvoice(r: any): Invoice {
  const items = parseItems(r.items);
  return {
    createdBy: r.created_by ?? null,
    id: r.id,
    number: r.number,
    seq: Number(r.seq),
    isTaxInvoice: r.is_tax_invoice === true || r.is_tax_invoice === 1,
    status: r.status as InvoiceStatus,
    cancellationMessage: r.cancellation_message ?? '',
    replacementInvoiceId: r.replacement_invoice_id ?? null,
    paymentMethod: r.payment_method ?? null,
    cardPaymentUrl: r.card_payment_url ?? null,
    stripeCheckoutSessionId: r.stripe_checkout_session_id ?? null,
    stripePaymentIntentId: r.stripe_payment_intent_id ?? null,
    squarePaymentLinkUrl: r.square_payment_link_url ?? null,
    squareOrderId: r.square_order_id ?? null,
    squarePaymentId: r.square_payment_id ?? null,
    squareLinkAmount: r.square_link_amount == null ? null : Number(r.square_link_amount),
    reminderHold: r.reminder_hold === true,
    squarePaidAt: r.square_paid_at == null ? null : (typeof r.square_paid_at === 'string' ? r.square_paid_at : new Date(r.square_paid_at).toISOString()),
    fromName: r.from_name ?? '',
    fromTradingAs: r.from_trading_as ?? '',
    fromAbn: r.from_abn ?? '',
    fromAddress: r.from_address ?? '',
    fromEmail: r.from_email ?? '',
    fromPhone: r.from_phone ?? '',
    showFromAddress: r.show_from_address !== false && r.show_from_address !== 0,
    billToName: r.bill_to_name ?? '',
    billToLines: r.bill_to_lines ?? '',
    client: {
      show: r.client_show === true || r.client_show === 1,
      clientName: r.client_name ?? '',
      trn: r.client_trn ?? '',
      fileNo: r.client_file_no ?? '',
      claimRef: r.client_claim_ref ?? '',
    },
    invoiceDate: r.invoice_date ?? '',
    serviceDate: r.service_date ?? '',
    dueDate: r.due_date ?? '',
    items,
    subtotal: r.subtotal == null ? 0 : Number(r.subtotal),
    total: r.total == null ? 0 : Number(r.total),
    notes: r.notes ?? '',
    payAccountName: r.pay_account_name ?? '',
    payBsb: r.pay_bsb ?? '',
    payAccountNumber: r.pay_account_number ?? '',
    token: r.token,
    bookingId: r.booking_id ?? null,
    bookingIds: (() => {
      const raw = r.booking_ids;
      let arr: unknown[] = [];
      if (Array.isArray(raw)) arr = raw;
      else { try { const p = JSON.parse(raw ?? '[]'); if (Array.isArray(p)) arr = p; } catch { /* ignore */ } }
      const ids = arr.filter((x): x is string => typeof x === 'string' && !!x);
      return ids.length === 0 && r.booking_id ? [r.booking_id] : ids;
    })(),
    ownerGuestId: r.owner_guest_id ?? null,
    createdAt: typeof r.created_at === 'string' ? r.created_at : new Date(r.created_at).toISOString(),
    updatedAt: typeof r.updated_at === 'string' ? r.updated_at : new Date(r.updated_at).toISOString(),
    sentAt: r.sent_at == null ? null : (typeof r.sent_at === 'string' ? r.sent_at : new Date(r.sent_at).toISOString()),
    paidAt: r.paid_at == null ? null : (typeof r.paid_at === 'string' ? r.paid_at : new Date(r.paid_at).toISOString()),
    viewCount: r.view_count == null ? 0 : Number(r.view_count),
    firstViewedAt: r.first_viewed_at == null ? null : (typeof r.first_viewed_at === 'string' ? r.first_viewed_at : new Date(r.first_viewed_at).toISOString()),
    lastViewedAt: r.last_viewed_at == null ? null : (typeof r.last_viewed_at === 'string' ? r.last_viewed_at : new Date(r.last_viewed_at).toISOString()),
  };
}

// Atomically reserve the next invoice sequence number.
async function nextInvoiceSeq(): Promise<number> {
  if (sql) {
    const rows = await sql`UPDATE invoice_counter SET last_seq = last_seq + 1 WHERE id = ${INVOICE_PREFIX} RETURNING last_seq`;
    const arr = rows as any[];
    return arr.length ? Number(arr[0].last_seq) : INVOICE_START_SEQ;
  }
  const rows = readInvoices();
  const maxSeq = rows.reduce((m, i) => Math.max(m, i.seq), INVOICE_START_SEQ - 1);
  return maxSeq + 1;
}

// Pass a guestId to scope the list to that guest's own invoices; omit for the
// admin view (all invoices).
export async function getInvoices(ownerGuestId?: string): Promise<Invoice[]> {
  if (sql) {
    return withTimeout((async () => {
      await ensureSchema();
      const rows = ownerGuestId
        ? await sql`SELECT * FROM invoices WHERE owner_guest_id = ${ownerGuestId} ORDER BY seq DESC`
        : await sql`SELECT * FROM invoices ORDER BY seq DESC`;
      return (rows as any[]).map(rowToInvoice);
    })());
  }
  const all = readInvoices().sort((a, b) => b.seq - a.seq);
  return ownerGuestId ? all.filter(i => i.ownerGuestId === ownerGuestId) : all;
}

// Every invoice linked to a booking (linkage lives only on invoice.bookingIds —
// the booking derives its invoices, keeping one source of truth).
export async function getInvoicesForBooking(bookingId: string): Promise<Invoice[]> {
  const all = await getInvoices();
  return all.filter(i => i.bookingIds.includes(bookingId));
}

export async function getInvoiceById(id: string): Promise<Invoice | null> {
  if (sql) {
    await ensureSchema();
    const rows = await sql`SELECT * FROM invoices WHERE id = ${id} LIMIT 1`;
    const arr = rows as any[];
    return arr.length ? rowToInvoice(arr[0]) : null;
  }
  return readInvoices().find(i => i.id === id) ?? null;
}

export async function getInvoiceByToken(token: string): Promise<Invoice | null> {
  if (sql) {
    await ensureSchema();
    const rows = await sql`SELECT * FROM invoices WHERE token = ${token} LIMIT 1`;
    const arr = rows as any[];
    return arr.length ? rowToInvoice(arr[0]) : null;
  }
  return readInvoices().find(i => i.token === token) ?? null;
}

// Used by the Square webhook to match an incoming payment back to the
// invoice whose payment link generated that order.
export async function getInvoiceBySquareOrderId(orderId: string): Promise<Invoice | null> {
  if (sql) {
    await ensureSchema();
    const rows = await sql`SELECT * FROM invoices WHERE square_order_id = ${orderId} LIMIT 1`;
    const arr = rows as any[];
    return arr.length ? rowToInvoice(arr[0]) : null;
  }
  return readInvoices().find(i => i.squareOrderId === orderId) ?? null;
}

export async function createInvoice(input: InvoiceInput, createdBy: string | null = null): Promise<Invoice> {
  const now = new Date().toISOString();
  const items = (input.items ?? []).map(it => ({
    description: it.description ?? '',
    detail: it.detail ?? '',
    serviceAddress: it.serviceAddress ?? '',
    date: it.date ?? '',
    amount: Number(it.amount) || 0,
  }));
  const { subtotal, total } = computeTotals(items);

  // Linked bookings: merge the multi-link array with the legacy single id, dedupe.
  const bookingIds = Array.from(new Set(
    [...(input.bookingIds ?? []), ...(input.bookingId ? [input.bookingId] : [])].filter(Boolean),
  ));
  const bookingId = bookingIds[0] ?? null;

  if (sql) {
    await ensureSchema();
    const seq = await nextInvoiceSeq();
    const invoice: Invoice = {
      id: `INV-${Date.now()}`,
      number: `${INVOICE_PREFIX}${seq}`,
      seq,
      isTaxInvoice: !!input.isTaxInvoice,
      status: input.status ?? 'draft',
      paymentMethod: input.paymentMethod ?? null,
      fromName: input.fromName, fromTradingAs: input.fromTradingAs, fromAbn: input.fromAbn,
      fromAddress: input.fromAddress, fromEmail: input.fromEmail, fromPhone: input.fromPhone,
      showFromAddress: input.isTaxInvoice ? true : (input.showFromAddress ?? true),
      billToName: input.billToName ?? '', billToLines: input.billToLines ?? '',
      client: input.client ?? { show: false, clientName: '', trn: '', fileNo: '', claimRef: '' },
      invoiceDate: input.invoiceDate ?? '', serviceDate: input.serviceDate ?? '', dueDate: input.dueDate ?? '',
      items, subtotal, total,
      notes: input.notes ?? '',
      payAccountName: input.payAccountName ?? '', payBsb: input.payBsb ?? '', payAccountNumber: input.payAccountNumber ?? '',
      cardPaymentUrl: input.cardPaymentUrl ?? null,
      token: `inv_${crypto.randomBytes(12).toString('hex')}`,
      bookingId,
      bookingIds,
      ownerGuestId: input.ownerGuestId ?? null,
      createdBy,
      createdAt: now, updatedAt: now, sentAt: null, paidAt: null,
      viewCount: 0, firstViewedAt: null, lastViewedAt: null,
      squarePaymentLinkUrl: null, squareOrderId: null, squarePaymentId: null, squareLinkAmount: null, squarePaidAt: null,
    };
    await sql`
      INSERT INTO invoices (
        id, number, seq, is_tax_invoice, status,
        from_name, from_trading_as, from_abn, from_address, from_email, from_phone, show_from_address,
        bill_to_name, bill_to_lines,
        client_show, client_name, client_trn, client_file_no, client_claim_ref,
        invoice_date, service_date, due_date,
        items, subtotal, total, notes,
        pay_account_name, pay_bsb, pay_account_number, card_payment_url,
        token, booking_id, booking_ids, owner_guest_id, payment_method, created_by
      ) VALUES (
        ${invoice.id}, ${invoice.number}, ${invoice.seq}, ${invoice.isTaxInvoice}, ${invoice.status},
        ${invoice.fromName}, ${invoice.fromTradingAs}, ${invoice.fromAbn}, ${invoice.fromAddress}, ${invoice.fromEmail}, ${invoice.fromPhone}, ${invoice.showFromAddress},
        ${invoice.billToName}, ${invoice.billToLines},
        ${invoice.client.show}, ${invoice.client.clientName}, ${invoice.client.trn}, ${invoice.client.fileNo}, ${invoice.client.claimRef},
        ${invoice.invoiceDate}, ${invoice.serviceDate}, ${invoice.dueDate},
        ${JSON.stringify(invoice.items)}, ${invoice.subtotal}, ${invoice.total}, ${invoice.notes},
        ${invoice.payAccountName}, ${invoice.payBsb}, ${invoice.payAccountNumber}, ${invoice.cardPaymentUrl ?? null},
        ${invoice.token}, ${invoice.bookingId}, ${JSON.stringify(invoice.bookingIds)}, ${invoice.ownerGuestId}, ${invoice.paymentMethod}, ${createdBy}
      )
    `;
    if (invoice.status === "sent") await documentSmsTransition("invoice", invoice.id);
    return invoice;
  }

  const rows = readInvoices();
  const seq = await nextInvoiceSeq();
  const invoice: Invoice = {
    id: `INV-${Date.now()}`,
    number: `${INVOICE_PREFIX}${seq}`,
    seq,
    isTaxInvoice: !!input.isTaxInvoice,
    status: input.status ?? 'draft',
    paymentMethod: input.paymentMethod ?? null,
    fromName: input.fromName, fromTradingAs: input.fromTradingAs, fromAbn: input.fromAbn,
    fromAddress: input.fromAddress, fromEmail: input.fromEmail, fromPhone: input.fromPhone,
    showFromAddress: input.isTaxInvoice ? true : (input.showFromAddress ?? true),
    billToName: input.billToName ?? '', billToLines: input.billToLines ?? '',
    client: input.client ?? { show: false, clientName: '', trn: '', fileNo: '', claimRef: '' },
    invoiceDate: input.invoiceDate ?? '', serviceDate: input.serviceDate ?? '', dueDate: input.dueDate ?? '',
    items, subtotal, total,
    notes: input.notes ?? '',
    payAccountName: input.payAccountName ?? '', payBsb: input.payBsb ?? '', payAccountNumber: input.payAccountNumber ?? '',
    cardPaymentUrl: input.cardPaymentUrl ?? null,
    token: `inv_${crypto.randomBytes(12).toString('hex')}`,
    bookingId,
    bookingIds,
    ownerGuestId: input.ownerGuestId ?? null,
      createdBy,
    createdAt: now, updatedAt: now, sentAt: null, paidAt: null,
    viewCount: 0, firstViewedAt: null, lastViewedAt: null,
    squarePaymentLinkUrl: null, squareOrderId: null, squarePaymentId: null, squareLinkAmount: null, squarePaidAt: null,
  };
  rows.push(invoice);
  writeInvoices(rows);
  if (invoice.status === "sent") await documentSmsTransition("invoice", invoice.id);
  return invoice;
}

// LARP mode: inserts a fully pre-built Invoice — bypasses nextInvoiceSeq()
// entirely, so fake invoices can never consume or disturb the real GB####
// sequence. Fake `number`s live in a deliberately far-off range (see
// buildLarpInvoices in larp.ts) instead.
export async function insertRawInvoice(invoice: Invoice): Promise<void> {
  if (sql) {
    await ensureSchema();
    await sql`
      INSERT INTO invoices (
        id, number, seq, is_tax_invoice, status, payment_method,
        from_name, from_trading_as, from_abn, from_address, from_email, from_phone, show_from_address,
        bill_to_name, bill_to_lines,
        client_show, client_name, client_trn, client_file_no, client_claim_ref,
        invoice_date, service_date, due_date,
        items, subtotal, total, notes,
        pay_account_name, pay_bsb, pay_account_number, card_payment_url,
        token, booking_id, booking_ids, owner_guest_id,
        created_at, updated_at, sent_at, paid_at, view_count, first_viewed_at, last_viewed_at
      ) VALUES (
        ${invoice.id}, ${invoice.number}, ${invoice.seq}, ${invoice.isTaxInvoice}, ${invoice.status}, ${invoice.paymentMethod},
        ${invoice.fromName}, ${invoice.fromTradingAs}, ${invoice.fromAbn}, ${invoice.fromAddress}, ${invoice.fromEmail}, ${invoice.fromPhone}, ${invoice.showFromAddress},
        ${invoice.billToName}, ${invoice.billToLines},
        ${invoice.client.show}, ${invoice.client.clientName}, ${invoice.client.trn}, ${invoice.client.fileNo}, ${invoice.client.claimRef},
        ${invoice.invoiceDate}, ${invoice.serviceDate}, ${invoice.dueDate},
        ${JSON.stringify(invoice.items)}, ${invoice.subtotal}, ${invoice.total}, ${invoice.notes},
        ${invoice.payAccountName}, ${invoice.payBsb}, ${invoice.payAccountNumber}, ${invoice.cardPaymentUrl ?? null},
        ${invoice.token}, ${invoice.bookingId}, ${JSON.stringify(invoice.bookingIds)}, ${invoice.ownerGuestId},
        ${invoice.createdAt}, ${invoice.updatedAt}, ${invoice.sentAt}, ${invoice.paidAt}, ${invoice.viewCount}, ${invoice.firstViewedAt}, ${invoice.lastViewedAt}
      )
    `;
    return;
  }
  const rows = readInvoices();
  rows.push(invoice);
  writeInvoices(rows);
}

export async function deleteInvoicesByIdPrefix(prefix: string): Promise<number> {
  if (sql) {
    await ensureSchema();
    const rows = await sql`DELETE FROM invoices WHERE id LIKE ${prefix + '%'} RETURNING id`;
    return (rows as any[]).length;
  }
  const rows = readInvoices();
  const kept = rows.filter(i => !i.id.startsWith(prefix));
  const removed = rows.length - kept.length;
  writeInvoices(kept);
  return removed;
}

// Stamp sentAt / paidAt the first time an invoice reaches that status, unless
// the caller passed an explicit value.
function withInvoiceStamps(cur: Invoice, updates: Partial<Invoice>): Partial<Invoice> {
  const out = { ...updates };
  if (!('sentAt' in updates) && updates.status === 'sent' && cur.status !== 'sent' && !cur.sentAt) {
    out.sentAt = new Date().toISOString();
  }
  if (!('paidAt' in updates) && updates.status === 'paid' && cur.status !== 'paid' && !cur.paidAt) {
    out.paidAt = new Date().toISOString();
  }
  // Un-marking paid (e.g. "Unmark paid") without specifying a new method
  // clears the stale one, so a later re-mark-paid doesn't inherit it.
  if (!('paymentMethod' in updates) && updates.status && updates.status !== 'paid' && cur.status === 'paid') {
    out.paymentMethod = null;
  }
  return out;
}

// Authoritative linked-booking set for an invoice update. If the caller passes
// bookingIds it wins outright (so unlinking works); otherwise merge the legacy
// single id in.
function resolveBookingIds(cur: Invoice, rawUpdates: Partial<Invoice>, mergedBookingId: string | null): string[] {
  if (Array.isArray(rawUpdates.bookingIds)) {
    return Array.from(new Set(rawUpdates.bookingIds.filter(Boolean)));
  }
  return Array.from(new Set([...(cur.bookingIds ?? []), ...(mergedBookingId ? [mergedBookingId] : [])].filter(Boolean)));
}

// When an invoice first becomes paid, flip every linked booking to paid too
// (one-way: invoice → booking). Best-effort; never throws.
async function syncInvoicePaidToBookings(cur: Invoice, updated: Invoice): Promise<void> {
  if (cur.status === 'paid' || updated.status !== 'paid') return;
  for (const bid of updated.bookingIds) {
    try {
      const b = await getBookingById(bid);
      if (b && !b.paid) await updateBooking(bid, { paid: true });
    } catch { /* best-effort */ }
  }
}

export async function saveStripeInvoiceSession(invoice: Invoice, sessionId: string, cents: number): Promise<boolean> {
  if (sql) {
    await ensureSchema();
    const rows = await sql`
      UPDATE invoices SET stripe_checkout_session_id = ${sessionId}
      WHERE id = ${invoice.id}
        AND status IN ('draft', 'sent')
        AND ROUND(total * 100) = ${cents}
        AND stripe_checkout_session_id IS NOT DISTINCT FROM ${invoice.stripeCheckoutSessionId ?? null}
      RETURNING id
    `;
    return rows.length > 0;
  }
  const rows = readInvoices();
  const current = rows.find(row => row.id === invoice.id);
  if (!current || !['draft', 'sent'].includes(current.status) || Math.round(current.total * 100) !== cents ||
      (current.stripeCheckoutSessionId ?? null) !== (invoice.stripeCheckoutSessionId ?? null)) return false;
  current.stripeCheckoutSessionId = sessionId;
  writeInvoices(rows);
  return true;
}

export async function settleStripeInvoice(invoiceId: string, sessionId: string, paymentId: string, cents: number): Promise<boolean> {
  const cur = await getInvoiceById(invoiceId);
  if (!cur) return false;
  if (cur.stripePaymentIntentId === paymentId && cur.status === 'paid') return true;
  if (cur.stripeCheckoutSessionId !== sessionId || !['draft', 'sent'].includes(cur.status) ||
      Math.round(cur.total * 100) !== cents) return false;
  let updated: Invoice;
  if (sql) {
    await ensureSchema();
    const [row] = await sql`
      UPDATE invoices SET status = 'paid', payment_method = 'card', paid_at = COALESCE(paid_at, now()),
        stripe_payment_intent_id = ${paymentId}, updated_at = now()
      WHERE id = ${invoiceId} AND stripe_checkout_session_id = ${sessionId}
        AND status IN ('draft', 'sent') AND ROUND(total * 100) = ${cents}
      RETURNING *
    `;
    if (!row) return (await getInvoiceById(invoiceId))?.stripePaymentIntentId === paymentId;
    updated = rowToInvoice(row);
  } else {
    const rows = readInvoices();
    const index = rows.findIndex(row => row.id === invoiceId);
    const current = rows[index];
    if (!current || current.stripeCheckoutSessionId !== sessionId || !['draft', 'sent'].includes(current.status) ||
        Math.round(current.total * 100) !== cents) return false;
    const now = new Date().toISOString();
    updated = { ...current, status: 'paid', paymentMethod: 'card', paidAt: current.paidAt ?? now,
      stripePaymentIntentId: paymentId, updatedAt: now };
    rows[index] = updated;
    writeInvoices(rows);
  }
  await syncInvoicePaidToBookings(cur, updated);
  return true;
}

export async function updateInvoice(id: string, rawUpdates: Partial<Invoice>): Promise<Invoice | null> {
  if ("createdBy" in rawUpdates) {
    rawUpdates = { ...rawUpdates };
    delete rawUpdates.createdBy;
  }
  if (sql) {
    await ensureSchema();
    const cur = await getInvoiceById(id);
    if (!cur) return null;
    const updates = withInvoiceStamps(cur, rawUpdates);
    const m = { ...cur, ...updates };
    // Never let the caller rewrite identity/number/seq/token.
    m.id = cur.id; m.number = cur.number; m.seq = cur.seq; m.token = cur.token;
    const totals = computeTotals(m.items);
    m.subtotal = totals.subtotal; m.total = totals.total;
    m.bookingIds = resolveBookingIds(cur, rawUpdates, m.bookingId);
    m.bookingId = m.bookingIds[0] ?? null;
    // A tax invoice always shows the business address — non-negotiable, so
    // this holds even if the caller sent conflicting fields.
    if (m.isTaxInvoice) m.showFromAddress = true;
    const rows = await sql`
      UPDATE invoices SET
        is_tax_invoice = ${m.isTaxInvoice},
        status = ${m.status},
        from_name = ${m.fromName}, from_trading_as = ${m.fromTradingAs}, from_abn = ${m.fromAbn},
        from_address = ${m.fromAddress}, from_email = ${m.fromEmail}, from_phone = ${m.fromPhone},
        show_from_address = ${m.showFromAddress},
        bill_to_name = ${m.billToName}, bill_to_lines = ${m.billToLines},
        client_show = ${m.client.show}, client_name = ${m.client.clientName}, client_trn = ${m.client.trn},
        client_file_no = ${m.client.fileNo}, client_claim_ref = ${m.client.claimRef},
        invoice_date = ${m.invoiceDate}, service_date = ${m.serviceDate}, due_date = ${m.dueDate},
        items = ${JSON.stringify(m.items)}, subtotal = ${m.subtotal}, total = ${m.total}, notes = ${m.notes},
        pay_account_name = ${m.payAccountName}, pay_bsb = ${m.payBsb}, pay_account_number = ${m.payAccountNumber},
        card_payment_url = CASE WHEN ${rawUpdates.cardPaymentUrl !== undefined} THEN ${rawUpdates.cardPaymentUrl ?? null} ELSE card_payment_url END,
        booking_id = ${m.bookingId},
        booking_ids = ${JSON.stringify(m.bookingIds)},
        sent_at = ${m.sentAt ?? null}, paid_at = ${m.paidAt ?? null},
        payment_method = ${m.paymentMethod ?? null},
        square_payment_link_url = ${m.squarePaymentLinkUrl ?? null},
        square_order_id = ${m.squareOrderId ?? null},
        square_payment_id = ${m.squarePaymentId ?? null},
        square_link_amount = ${m.squareLinkAmount ?? null},
        square_paid_at = ${m.squarePaidAt ?? null},
        reminder_hold = ${m.reminderHold ?? false},
        cancellation_message = ${m.cancellationMessage ?? ''},
        replacement_invoice_id = ${m.replacementInvoiceId ?? null},
        updated_at = now()
      WHERE id = ${id}
      RETURNING *
    `;
    const arr = rows as any[];
    const updated = arr.length ? rowToInvoice(arr[0]) : null;
    if (updated) await syncInvoicePaidToBookings(cur, updated);
    if (updated?.status === "sent" && cur.status !== "sent") await documentSmsTransition("invoice", updated.id);
    return updated;
  }

  const rows = readInvoices();
  const idx = rows.findIndex(i => i.id === id);
  if (idx === -1) return null;
  const updates = withInvoiceStamps(rows[idx], rawUpdates);
  const cur = rows[idx];
  const m = { ...cur, ...updates };
  m.id = cur.id; m.number = cur.number; m.seq = cur.seq; m.token = cur.token;
  const totals = computeTotals(m.items);
  m.subtotal = totals.subtotal; m.total = totals.total;
  m.bookingIds = resolveBookingIds(cur, rawUpdates, m.bookingId);
  m.bookingId = m.bookingIds[0] ?? null;
  if (m.isTaxInvoice) m.showFromAddress = true;
  m.updatedAt = new Date().toISOString();
  rows[idx] = m;
  writeInvoices(rows);
  await syncInvoicePaidToBookings(cur, m);
  if (m.status === "sent" && cur.status !== "sent") await documentSmsTransition("invoice", m.id);
  return rows[idx];
}

export async function deleteInvoice(id: string): Promise<boolean> {
  if (sql) {
    await ensureSchema();
    const rows = await sql`DELETE FROM invoices WHERE id = ${id} RETURNING id`;
    return (rows as any[]).length > 0;
  }
  const rows = readInvoices();
  const filtered = rows.filter(i => i.id !== id);
  if (filtered.length === rows.length) return false;
  writeInvoices(filtered);
  return true;
}

// Record a customer view of the public invoice link. Stamps the first view and
// bumps the counter. Callers must exclude logged-in admins before calling this.
export async function recordInvoiceView(token: string): Promise<Invoice | null> {
  const now = new Date().toISOString();
  if (sql) {
    await ensureSchema();
    const rows = await sql`
      UPDATE invoices SET
        view_count = view_count + 1,
        first_viewed_at = COALESCE(first_viewed_at, ${now}),
        last_viewed_at = ${now}
      WHERE token = ${token}
      RETURNING *
    `;
    const arr = rows as any[];
    return arr.length ? rowToInvoice(arr[0]) : null;
  }
  const rows = readInvoices();
  const idx = rows.findIndex(i => i.token === token);
  if (idx === -1) return null;
  rows[idx].viewCount = (rows[idx].viewCount ?? 0) + 1;
  rows[idx].firstViewedAt = rows[idx].firstViewedAt ?? now;
  rows[idx].lastViewedAt = now;
  writeInvoices(rows);
  return rows[idx];
}

// ─── Quotes (see src/lib/quote.ts) ──────────────────────────────────────────

// Backfills fields added after the JSON store's initial (lump-sum-only) Quote
// shape — see the item_amounts/scope/assumptions/payment_terms/other_lines
// ALTER TABLEs above for the SQL-side equivalent. Without this, a quote saved
// before those fields existed comes back with them simply missing (JSON.parse
// doesn't invent keys), and anything indexing quote.itemAmounts[key] throws.
// Typed `any` in, not `Quote` — old rows may still carry the retired
// otherText field, which this reads once to migrate, then drops.
function normalizeQuote(q: any): Quote {
  const itemAmounts = q.itemAmounts && typeof q.itemAmounts === 'object' ? q.itemAmounts : {};
  const otherLines = sanitizeOtherLines(q.otherLines);
  return {
    ...q,
    itemAmounts,
    otherLines: otherLines.length ? otherLines : migrateLegacyOtherLine(q.otherText, itemAmounts),
    scope: q.scope ?? '',
    assumptions: q.assumptions ?? '',
    paymentTerms: coercePaymentDueTerms(q.paymentTerms),
    showFromAddress: q.showFromAddress !== false,
    quoteType: q.quoteType === 'packages' ? 'packages' : 'single',
    packagePrices: parsePackagePrices(q.packagePrices),
    selectedPackage: isPackageKey(q.selectedPackage) ? q.selectedPackage : null,
    acceptedAt: q.acceptedAt ?? null,
  };
}

// Stored as integer cents ({essential, complete, premium}); JSON text in SQL.
function parsePackagePrices(raw: unknown): PackagePricesCents | null {
  let obj: unknown = raw;
  if (typeof raw === 'string') { try { obj = JSON.parse(raw); } catch { return null; } }
  if (!obj || typeof obj !== 'object') return null;
  const o = obj as Record<string, unknown>;
  const n = (v: unknown) => Math.round(Number(v));
  const out = { essential: n(o.essential), complete: n(o.complete), premium: n(o.premium) };
  return Object.values(out).every(v => Number.isFinite(v) && v >= 0) ? out : null;
}

function readQuotes(): Quote[] {
  try {
    if (!fs.existsSync(QUOTES_PATH)) return [];
    const rows = JSON.parse(fs.readFileSync(QUOTES_PATH, 'utf-8'));
    return Array.isArray(rows) ? rows.map(normalizeQuote) : [];
  } catch { return []; }
}
function writeQuotes(rows: Quote[]): void {
  const dir = path.dirname(QUOTES_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(QUOTES_PATH, JSON.stringify(rows, null, 2));
}

function parseStringArray(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((x): x is string => typeof x === 'string');
  try {
    const arr = JSON.parse((raw as string) ?? '[]');
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string') : [];
  } catch { return []; }
}

// Legacy quotes may hold '' or an old free-text sentence (pre-dates the
// fixed cash/bank-transfer due-terms enum) — fall back to the default rather
// than storing garbage a <select> can't represent.
function coercePaymentDueTerms(raw: unknown): PaymentDueTerms {
  return isPaymentDueTerms(raw) ? raw : DEFAULT_PAYMENT_DUE_TERMS;
}

function parseNumberRecord(raw: unknown): Record<string, number> {
  let obj: unknown = raw;
  if (typeof raw === 'string') { try { obj = JSON.parse(raw || '{}'); } catch { obj = {}; } }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) { const n = Number(v); if (!isNaN(n)) out[k] = n; }
  return out;
}

function sanitizeOtherLines(raw: unknown): QuoteOtherLine[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((l): l is Record<string, unknown> => !!l && typeof l === 'object')
    .map((l, i) => ({
      id: typeof l.id === 'string' && l.id ? l.id : `ol-${i}`,
      description: typeof l.description === 'string' ? l.description : '',
      amount: Number(l.amount) || 0,
    }));
}

function parseOtherLines(raw: unknown): QuoteOtherLine[] {
  if (Array.isArray(raw)) return sanitizeOtherLines(raw);
  try { return sanitizeOtherLines(JSON.parse((raw as string) ?? '[]')); } catch { return []; }
}

// Quotes saved before the multi-line "Other" existed had one otherText string
// + itemAmounts.other — fold that into a single line so older quotes still
// render/total correctly. Only used when other_lines itself is empty.
function migrateLegacyOtherLine(legacyOtherText: unknown, itemAmounts: Record<string, number>): QuoteOtherLine[] {
  const text = typeof legacyOtherText === 'string' ? legacyOtherText.trim() : '';
  if (!text) return [];
  return [{ id: 'legacy-other', description: text, amount: itemAmounts.other ?? 0 }];
}

// SQL-row mapper only (snake_case columns) — the JSON fallback store already
// holds plain camelCase Quote objects, same as every other entity in this file.
function rowToQuote(r: any): Quote {
  return {
    createdBy: r.created_by ?? null,
    id: r.id,
    number: r.number,
    seq: Number(r.seq),
    token: r.token,
    bookingId: r.booking_id,
    status: (r.status as QuoteStatus) ?? 'draft',
    services: parseStringArray(r.services),
    extras: parseStringArray(r.extras),
    itemAmounts: parseNumberRecord(r.item_amounts),
    otherLines: (() => {
      const lines = parseOtherLines(r.other_lines);
      return lines.length ? lines : migrateLegacyOtherLine(r.other_text, parseNumberRecord(r.item_amounts));
    })(),
    amount: r.amount == null ? 0 : Number(r.amount),
    scope: r.scope ?? '',
    assumptions: r.assumptions ?? '',
    paymentTerms: coercePaymentDueTerms(r.payment_terms),
    propertyType: r.property_type ?? 'residential',
    billToName: r.bill_to_name ?? '',
    billToAddress: r.bill_to_address ?? '',
    fromName: r.from_name ?? '',
    fromTradingAs: r.from_trading_as ?? '',
    fromAbn: r.from_abn ?? '',
    fromAddress: r.from_address ?? '',
    fromEmail: r.from_email ?? '',
    fromPhone: r.from_phone ?? '',
    showFromAddress: r.show_from_address !== false && r.show_from_address !== 0,
    quoteDate: r.quote_date ?? '',
    validUntil: r.valid_until ?? '',
    notes: r.notes ?? '',
    termsText: r.terms_text ?? '',
    createdAt: typeof r.created_at === 'string' ? r.created_at : new Date(r.created_at).toISOString(),
    updatedAt: typeof r.updated_at === 'string' ? r.updated_at : new Date(r.updated_at).toISOString(),
    sentAt: r.sent_at == null ? null : (typeof r.sent_at === 'string' ? r.sent_at : new Date(r.sent_at).toISOString()),
    quoteType: r.quote_type === 'packages' ? 'packages' : 'single',
    packagePrices: parsePackagePrices(r.package_prices),
    selectedPackage: isPackageKey(r.selected_package) ? r.selected_package : null,
    acceptedAt: r.accepted_at == null ? null : (typeof r.accepted_at === 'string' ? r.accepted_at : new Date(r.accepted_at).toISOString()),
  };
}

// Atomically reserve the next quote sequence number.
async function nextQuoteSeq(): Promise<number> {
  if (sql) {
    const rows = await sql`UPDATE quote_counter SET last_seq = last_seq + 1 WHERE id = ${QUOTE_PREFIX} RETURNING last_seq`;
    const arr = rows as any[];
    return arr.length ? Number(arr[0].last_seq) : QUOTE_START_SEQ;
  }
  const rows = readQuotes();
  const maxSeq = rows.reduce((m, q) => Math.max(m, q.seq), QUOTE_START_SEQ - 1);
  return maxSeq + 1;
}

// Admin-only entity — always all rows, no ownerGuestId scoping.
export async function getQuotes(): Promise<Quote[]> {
  if (sql) {
    return withTimeout((async () => {
      await ensureSchema();
      const rows = await sql`SELECT * FROM quotes ORDER BY seq DESC`;
      return (rows as any[]).map(rowToQuote);
    })());
  }
  return readQuotes().sort((a, b) => b.seq - a.seq);
}

export async function getQuotesForBooking(bookingId: string): Promise<Quote[]> {
  if (sql) {
    await ensureSchema();
    const rows = await sql`SELECT * FROM quotes WHERE booking_id = ${bookingId} ORDER BY seq DESC`;
    return rows.map(rowToQuote);
  }
  return readQuotes().filter(q => q.bookingId === bookingId).sort((a, b) => b.seq - a.seq);
}

export async function getQuoteById(id: string): Promise<Quote | null> {
  if (sql) {
    await ensureSchema();
    const rows = await sql`SELECT * FROM quotes WHERE id = ${id} LIMIT 1`;
    const arr = rows as any[];
    return arr.length ? rowToQuote(arr[0]) : null;
  }
  return readQuotes().find(q => q.id === id) ?? null;
}

export async function getQuoteByToken(token: string): Promise<Quote | null> {
  if (sql) {
    await ensureSchema();
    const rows = await sql`SELECT * FROM quotes WHERE token = ${token} LIMIT 1`;
    const arr = rows as any[];
    return arr.length ? rowToQuote(arr[0]) : null;
  }
  return readQuotes().find(q => q.token === token) ?? null;
}

export async function setQuoteActive(quote: Quote, active: boolean): Promise<Booking | null> {
  return syncActiveQuoteSelection(quote.bookingId, { id: quote.id, active });
}

async function syncActiveQuoteSelection(bookingId: string, toggle?: { id: string; active: boolean }): Promise<Booking | null> {
  for (let attempt = 0; attempt < 4; attempt++) {
    // Use the row version so overlapping toggles or quote edits recompute from the latest selection.
    const stored = sql
      ? (await sql`SELECT *, xmin::text AS row_version FROM bookings WHERE id = ${bookingId}`)[0]
      : null;
    const localRows = sql ? [] : readFile();
    const index = localRows.findIndex(job => job.id === bookingId);
    const booking = stored ? rowToBooking(stored) : localRows[index];
    if (!booking || booking.deletedAt) return null;
    if (!toggle && booking.activeQuoteIds == null) return booking;
    const quotes = sql ? await getQuotesForBooking(bookingId) : readQuotes().filter(q => q.bookingId === bookingId);
    if (toggle && !quotes.some(quote => quote.id === toggle.id)) return null;
    const selected = new Set(activeQuoteIdsForBooking(booking, quotes));
    if (toggle?.active) selected.add(toggle.id);
    else if (toggle) selected.delete(toggle.id);
    const activeQuotes = quotes.filter(quote => selected.has(quote.id));
    const activeQuoteIds = activeQuotes.map(quote => quote.id).sort();
    const summary = summarizeActiveQuotes(activeQuotes);
    if (!sql) {
      localRows[index] = { ...booking, ...summary, activeQuoteIds, updatedAt: new Date().toISOString() };
      writeFile(localRows);
      return localCallingRecord(localRows[index]).booking;
    }
    const [updated] = await sql`
      UPDATE bookings SET active_quote_ids = ${JSON.stringify(activeQuoteIds)},
        quote_amount = ${summary.quoteAmount}, quoted_services = ${JSON.stringify(summary.quotedServices)}, updated_at = now()
      WHERE id = ${bookingId} AND xmin::text = ${stored?.row_version}
      RETURNING *
    `;
    if (updated) return rowToBooking(updated);
  }
  throw new Error('Job changed while saving active quotes. Retry the change.');
}

// Keep legacy job prices in sync until staff explicitly choose the active quotes.
async function syncQuoteAmountToBooking(quote: Quote): Promise<void> {
  const b = await getBookingById(quote.bookingId);
  if (!b) return;
  if (b.activeQuoteIds != null) {
    await syncActiveQuoteSelection(quote.bookingId);
    return;
  }
  try {
    const updates: Partial<Booking> = { quoteAmount: quote.amount };
    if (b.status === 'uncontacted' || b.status === 'contacted' || b.status === 'quote-booked') updates.status = 'quoted';
    await updateBooking(quote.bookingId, updates);
  } catch { /* best-effort */ }
}

// opts.syncBooking=false skips syncQuoteAmountToBooking — the ChatGPT/Atlas
// connector applies its own narrower booking rules instead (src/lib/mcp/writeTools.ts).
export async function createQuote(input: QuoteInput, opts: { syncBooking?: boolean; createdBy?: string } = {}): Promise<Quote> {
  const now = new Date().toISOString();
  if (sql) {
    await ensureSchema();
    const seq = await nextQuoteSeq();
    const quote: Quote = {
      id: `QT-${Date.now()}`,
      number: `${QUOTE_PREFIX}${seq}`,
      seq,
      token: `qt_${crypto.randomBytes(12).toString('hex')}`,
      bookingId: input.bookingId,
      status: input.status ?? 'draft',
      services: input.services ?? [],
      extras: input.extras ?? [],
      itemAmounts: input.itemAmounts ?? {},
      otherLines: sanitizeOtherLines(input.otherLines),
      amount: Number(input.amount) || 0,
      scope: input.scope ?? '', assumptions: input.assumptions ?? '', paymentTerms: coercePaymentDueTerms(input.paymentTerms),
      propertyType: input.propertyType ?? 'residential',
      billToName: input.billToName ?? '', billToAddress: input.billToAddress ?? '',
      fromName: input.fromName ?? '', fromTradingAs: input.fromTradingAs ?? '', fromAbn: input.fromAbn ?? '',
      fromAddress: input.fromAddress ?? '', fromEmail: input.fromEmail ?? '', fromPhone: input.fromPhone ?? '',
      showFromAddress: input.showFromAddress ?? true,
      quoteDate: input.quoteDate ?? '', validUntil: input.validUntil ?? '',
      notes: input.notes ?? '', termsText: input.termsText ?? '',
      createdAt: now, updatedAt: now, sentAt: null,
      quoteType: input.quoteType === 'packages' ? 'packages' : 'single',
      packagePrices: input.quoteType === 'packages' ? parsePackagePrices(input.packagePrices) : null,
      selectedPackage: null, acceptedAt: null,
      createdBy: opts.createdBy ?? null,
    };
    await sql`
      INSERT INTO quotes (
        id, number, seq, status, booking_id, services, extras, item_amounts, other_lines, amount, property_type,
        bill_to_name, bill_to_address,
        from_name, from_trading_as, from_abn, from_address, from_email, from_phone, show_from_address,
        quote_date, valid_until, notes, scope, assumptions, payment_terms, terms_text, token,
        quote_type, package_prices, created_by
      ) VALUES (
        ${quote.id}, ${quote.number}, ${quote.seq}, ${quote.status}, ${quote.bookingId},
        ${JSON.stringify(quote.services)}, ${JSON.stringify(quote.extras)}, ${JSON.stringify(quote.itemAmounts)}, ${JSON.stringify(quote.otherLines)}, ${quote.amount}, ${quote.propertyType},
        ${quote.billToName}, ${quote.billToAddress},
        ${quote.fromName}, ${quote.fromTradingAs}, ${quote.fromAbn}, ${quote.fromAddress}, ${quote.fromEmail}, ${quote.fromPhone}, ${quote.showFromAddress},
        ${quote.quoteDate}, ${quote.validUntil}, ${quote.notes}, ${quote.scope}, ${quote.assumptions}, ${quote.paymentTerms}, ${quote.termsText}, ${quote.token},
        ${quote.quoteType}, ${quote.packagePrices ? JSON.stringify(quote.packagePrices) : null}, ${quote.createdBy}
      )
    `;
    if (opts.syncBooking !== false) await syncQuoteAmountToBooking(quote);
    if (quote.status === "sent") await documentSmsTransition("quote", quote.id);
    return quote;
  }

  const rows = readQuotes();
  const seq = await nextQuoteSeq();
  const quote: Quote = {
    id: `QT-${Date.now()}`,
    number: `${QUOTE_PREFIX}${seq}`,
    seq,
    token: `qt_${crypto.randomBytes(12).toString('hex')}`,
    bookingId: input.bookingId,
    status: input.status ?? 'draft',
    services: input.services ?? [],
    extras: input.extras ?? [],
    itemAmounts: input.itemAmounts ?? {},
    otherLines: sanitizeOtherLines(input.otherLines),
    amount: Number(input.amount) || 0,
    scope: input.scope ?? '', assumptions: input.assumptions ?? '', paymentTerms: coercePaymentDueTerms(input.paymentTerms),
    propertyType: input.propertyType ?? 'residential',
    billToName: input.billToName ?? '', billToAddress: input.billToAddress ?? '',
    fromName: input.fromName ?? '', fromTradingAs: input.fromTradingAs ?? '', fromAbn: input.fromAbn ?? '',
    fromAddress: input.fromAddress ?? '', fromEmail: input.fromEmail ?? '', fromPhone: input.fromPhone ?? '',
    showFromAddress: input.showFromAddress ?? true,
    quoteDate: input.quoteDate ?? '', validUntil: input.validUntil ?? '',
    notes: input.notes ?? '', termsText: input.termsText ?? '',
    createdAt: now, updatedAt: now, sentAt: null,
    quoteType: input.quoteType === 'packages' ? 'packages' : 'single',
    packagePrices: input.quoteType === 'packages' ? parsePackagePrices(input.packagePrices) : null,
    selectedPackage: null, acceptedAt: null,
      createdBy: opts.createdBy ?? null,
  };
  rows.push(quote);
  writeQuotes(rows);
  if (opts.syncBooking !== false) await syncQuoteAmountToBooking(quote);
  if (quote.status === "sent") await documentSmsTransition("quote", quote.id);
  return quote;
}

// Stamp sentAt the first time a quote reaches 'sent', unless the caller
// passed an explicit value. Mirrors withInvoiceStamps, simpler (one stamp).
function withQuoteStamps(cur: Quote, updates: Partial<Quote>): Partial<Quote> {
  const out = { ...updates };
  if (!('sentAt' in updates) && updates.status === 'sent' && cur.status !== 'sent' && !cur.sentAt) {
    out.sentAt = new Date().toISOString();
  }
  return out;
}

export async function updateQuote(id: string, rawUpdates: Partial<Quote>): Promise<Quote | null> {
  if ("createdBy" in rawUpdates) {
    rawUpdates = { ...rawUpdates };
    delete rawUpdates.createdBy;
  }
  if (sql) {
    await ensureSchema();
    const cur = await getQuoteById(id);
    if (!cur) return null;
    const updates = withQuoteStamps(cur, rawUpdates);
    const m = { ...cur, ...updates };
    // Never let the caller rewrite identity/number/seq/token/bookingId.
    m.id = cur.id; m.number = cur.number; m.seq = cur.seq; m.token = cur.token; m.bookingId = cur.bookingId;
    m.paymentTerms = coercePaymentDueTerms(m.paymentTerms);
    m.otherLines = sanitizeOtherLines(m.otherLines);
    const rows = await sql`
      UPDATE quotes SET
        status = ${m.status},
        services = ${JSON.stringify(m.services)}, extras = ${JSON.stringify(m.extras)},
        item_amounts = ${JSON.stringify(m.itemAmounts)}, other_lines = ${JSON.stringify(m.otherLines)}, amount = ${m.amount}, property_type = ${m.propertyType},
        bill_to_name = ${m.billToName}, bill_to_address = ${m.billToAddress},
        from_name = ${m.fromName}, from_trading_as = ${m.fromTradingAs}, from_abn = ${m.fromAbn},
        from_address = ${m.fromAddress}, from_email = ${m.fromEmail}, from_phone = ${m.fromPhone}, show_from_address = ${m.showFromAddress},
        quote_date = ${m.quoteDate}, valid_until = ${m.validUntil}, notes = ${m.notes},
        scope = ${m.scope}, assumptions = ${m.assumptions}, payment_terms = ${m.paymentTerms}, terms_text = ${m.termsText},
        sent_at = ${m.sentAt ?? null},
        quote_type = ${m.quoteType === 'packages' ? 'packages' : 'single'},
        package_prices = ${m.packagePrices ? JSON.stringify(m.packagePrices) : null},
        selected_package = ${m.selectedPackage ?? null}, accepted_at = ${m.acceptedAt ?? null},
        updated_at = now()
      WHERE id = ${id}
      RETURNING *
    `;
    const arr = rows as any[];
    const updated = arr.length ? rowToQuote(arr[0]) : null;
    if (updated) {
      if (updated.amount !== cur.amount) await syncQuoteAmountToBooking(updated);
      else await syncActiveQuoteSelection(updated.bookingId);
    }
    if (updated?.status === "sent" && cur.status !== "sent") await documentSmsTransition("quote", updated.id);
    return updated;
  }

  const rows = readQuotes();
  const idx = rows.findIndex(q => q.id === id);
  if (idx === -1) return null;
  const cur = rows[idx];
  const updates = withQuoteStamps(cur, rawUpdates);
  const m = { ...cur, ...updates };
  m.id = cur.id; m.number = cur.number; m.seq = cur.seq; m.token = cur.token; m.bookingId = cur.bookingId;
  m.paymentTerms = coercePaymentDueTerms(m.paymentTerms);
  m.otherLines = sanitizeOtherLines(m.otherLines);
  m.updatedAt = new Date().toISOString();
  rows[idx] = m;
  writeQuotes(rows);
  if (m.amount !== cur.amount) await syncQuoteAmountToBooking(m);
  else await syncActiveQuoteSelection(m.bookingId);
  if (m.status === "sent" && cur.status !== "sent") await documentSmsTransition("quote", m.id);
  return rows[idx];
}

// Customer accepts a quote. Single quotes: pkg is null and the amount stays
// as saved. Three-package quotes: pkg is required and the total is worked out
// here from the stored prices (never from the browser). Either way it locks:
// the WHERE accepted_at IS NULL makes a second accept a no-op. The amount
// flows to booking.quoteAmount (and from there to invoices) as usual.
export async function acceptQuote(token: string, pkg: PackageKey | null): Promise<{ quote: Quote; already: boolean } | null> {
  const cur = await getQuoteByToken(token);
  if (!cur) return null;
  if (cur.acceptedAt) return { quote: cur, already: true };
  if (isPackageQuote(cur) && (!pkg || !cur.packagePrices)) return null;
  if (!isPackageQuote(cur)) pkg = null;
  const amount = pkg ? packageTotal(cur, pkg) : cur.amount;
  const now = new Date().toISOString();
  if (sql) {
    const rows = await sql`
      UPDATE quotes SET selected_package = ${pkg}, accepted_at = ${now}, amount = ${amount}, updated_at = now()
      WHERE token = ${token} AND accepted_at IS NULL
      RETURNING *
    `;
    const arr = rows as any[];
    if (!arr.length) { const again = await getQuoteByToken(token); return again ? { quote: again, already: true } : null; }
    const quote = rowToQuote(arr[0]);
    await syncAcceptedQuoteToBooking(quote);
    return { quote, already: false };
  }
  const rows = readQuotes();
  const idx = rows.findIndex(q => q.token === token);
  if (idx === -1) return null;
  rows[idx] = { ...rows[idx], selectedPackage: pkg, acceptedAt: now, amount, updatedAt: now };
  writeQuotes(rows);
  await syncAcceptedQuoteToBooking(rows[idx]);
  return { quote: rows[idx], already: false };
}

// Accepted total -> booking.quoteAmount (which invoices copy from), plus a
// line in the private admin notes saying what they accepted.
async function syncAcceptedQuoteToBooking(quote: Quote): Promise<void> {
  await syncQuoteAmountToBooking(quote);
  try {
    const b = await getBookingById(quote.bookingId);
    if (!b) return;
    const what = quote.selectedPackage ? `${PACKAGE_INFO[quote.selectedPackage].name} package on quote` : 'quote';
    const line = `Accepted ${what} ${quote.number} ($${quote.amount}).`;
    if ((b.adminNotes ?? '').includes(line)) return;
    await updateBooking(quote.bookingId, { adminNotes: [b.adminNotes?.trim(), line].filter(Boolean).join('\n') });
  } catch { /* best-effort */ }
}

export async function deleteQuote(id: string): Promise<boolean> {
  if (sql) {
    await ensureSchema();
    const rows = await sql`DELETE FROM quotes WHERE id = ${id} RETURNING booking_id`;
    if (rows[0]) await syncActiveQuoteSelection(rows[0].booking_id);
    return (rows as any[]).length > 0;
  }
  const rows = readQuotes();
  const deleted = rows.find(q => q.id === id);
  if (!deleted) return false;
  const filtered = rows.filter(q => q.id !== id);
  writeQuotes(filtered);
  await syncActiveQuoteSelection(deleted.bookingId);
  return true;
}

// ─── Payment profiles ────────────────────────────────────────────────────────

function readPaymentProfiles(): PaymentProfile[] {
  try {
    if (!fs.existsSync(PAYMENT_PROFILE_PATH)) {
      const dir = path.dirname(PAYMENT_PROFILE_PATH);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(PAYMENT_PROFILE_PATH, JSON.stringify(SEED_PAYMENT_PROFILES, null, 2));
      return [...SEED_PAYMENT_PROFILES];
    }
    return JSON.parse(fs.readFileSync(PAYMENT_PROFILE_PATH, 'utf-8'));
  } catch { return [...SEED_PAYMENT_PROFILES]; }
}
function writePaymentProfiles(rows: PaymentProfile[]): void {
  const dir = path.dirname(PAYMENT_PROFILE_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(PAYMENT_PROFILE_PATH, JSON.stringify(rows, null, 2));
}

function rowToProfile(r: any): PaymentProfile {
  return {
    id: r.id,
    name: r.name,
    accountName: r.account_name ?? '',
    bsb: r.bsb ?? '',
    accountNumber: r.account_number ?? '',
    sort: Number(r.sort ?? 0),
    builtin: r.builtin === true || r.builtin === 1,
  };
}

export async function getPaymentProfiles(): Promise<PaymentProfile[]> {
  if (sql) {
    return withTimeout((async () => {
      await ensureSchema();
      const rows = await sql`SELECT * FROM payment_profiles ORDER BY sort ASC, created_at ASC`;
      return (rows as any[]).map(rowToProfile);
    })());
  }
  return readPaymentProfiles().sort((a, b) => a.sort - b.sort);
}

export async function addPaymentProfile(data: { name: string; accountName: string; bsb: string; accountNumber: string }): Promise<PaymentProfile> {
  if (sql) {
    await ensureSchema();
    const maxRows = await sql`SELECT COALESCE(MAX(sort), 0) + 1 AS next FROM payment_profiles`;
    const sort = Number((maxRows as any[])[0]?.next ?? 1);
    const profile: PaymentProfile = {
      id: `PP-${Date.now()}`, name: data.name, accountName: data.accountName,
      bsb: data.bsb, accountNumber: data.accountNumber, sort, builtin: false,
    };
    await sql`
      INSERT INTO payment_profiles (id, name, account_name, bsb, account_number, sort, builtin)
      VALUES (${profile.id}, ${profile.name}, ${profile.accountName}, ${profile.bsb}, ${profile.accountNumber}, ${profile.sort}, false)
    `;
    return profile;
  }
  const rows = readPaymentProfiles();
  const sort = rows.reduce((m, p) => Math.max(m, p.sort), 0) + 1;
  const profile: PaymentProfile = {
    id: `PP-${Date.now()}`, name: data.name, accountName: data.accountName,
    bsb: data.bsb, accountNumber: data.accountNumber, sort, builtin: false,
  };
  rows.push(profile);
  writePaymentProfiles(rows);
  return profile;
}

function readBusinessProfiles(): BusinessProfile[] {
  try {
    if (!fs.existsSync(BUSINESS_PROFILE_PATH)) {
      const dir = path.dirname(BUSINESS_PROFILE_PATH);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(BUSINESS_PROFILE_PATH, JSON.stringify(SEED_BUSINESS_PROFILES, null, 2));
      return [...SEED_BUSINESS_PROFILES];
    }
    return JSON.parse(fs.readFileSync(BUSINESS_PROFILE_PATH, 'utf-8'));
  } catch { return [...SEED_BUSINESS_PROFILES]; }
}
function writeBusinessProfiles(rows: BusinessProfile[]): void {
  const dir = path.dirname(BUSINESS_PROFILE_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(BUSINESS_PROFILE_PATH, JSON.stringify(rows, null, 2));
}

function rowToBusinessProfile(r: any): BusinessProfile {
  return {
    id: r.id,
    name: r.name,
    fromName: r.from_name ?? '',
    fromTradingAs: r.from_trading_as ?? '',
    fromAbn: r.from_abn ?? '',
    fromAddress: r.from_address ?? '',
    fromEmail: r.from_email ?? '',
    fromPhone: r.from_phone ?? '',
    sort: Number(r.sort ?? 0),
    builtin: r.builtin === true || r.builtin === 1,
  };
}

export async function getBusinessProfiles(): Promise<BusinessProfile[]> {
  if (sql) {
    return withTimeout((async () => {
      await ensureSchema();
      const rows = await sql`SELECT * FROM business_profiles ORDER BY sort ASC, created_at ASC`;
      return (rows as any[]).map(rowToBusinessProfile);
    })());
  }
  return readBusinessProfiles().sort((a, b) => a.sort - b.sort);
}

export async function addBusinessProfile(data: {
  name: string; fromName: string; fromTradingAs: string; fromAbn: string; fromAddress: string; fromEmail: string; fromPhone: string;
}): Promise<BusinessProfile> {
  if (sql) {
    await ensureSchema();
    const maxRows = await sql`SELECT COALESCE(MAX(sort), 0) + 1 AS next FROM business_profiles`;
    const sort = Number((maxRows as any[])[0]?.next ?? 1);
    const profile: BusinessProfile = { id: `BP-${Date.now()}`, sort, builtin: false, ...data };
    await sql`
      INSERT INTO business_profiles (id, name, from_name, from_trading_as, from_abn, from_address, from_email, from_phone, sort, builtin)
      VALUES (${profile.id}, ${profile.name}, ${profile.fromName}, ${profile.fromTradingAs}, ${profile.fromAbn}, ${profile.fromAddress}, ${profile.fromEmail}, ${profile.fromPhone}, ${profile.sort}, false)
    `;
    return profile;
  }
  const rows = readBusinessProfiles();
  const sort = rows.reduce((m, p) => Math.max(m, p.sort), 0) + 1;
  const profile: BusinessProfile = { id: `BP-${Date.now()}`, sort, builtin: false, ...data };
  rows.push(profile);
  writeBusinessProfiles(rows);
  return profile;
}

// Editing is allowed on any profile, built-in included — only deletion is
// restricted, so the seeded identity can be corrected but not removed.
export async function updateBusinessProfile(id: string, data: Partial<Omit<BusinessProfile, 'id' | 'sort' | 'builtin'>>): Promise<BusinessProfile | null> {
  if (sql) {
    await ensureSchema();
    const cur = (await sql`SELECT * FROM business_profiles WHERE id = ${id} LIMIT 1`) as any[];
    if (!cur.length) return null;
    const m = { ...rowToBusinessProfile(cur[0]), ...data };
    await sql`
      UPDATE business_profiles SET
        name = ${m.name}, from_name = ${m.fromName}, from_trading_as = ${m.fromTradingAs}, from_abn = ${m.fromAbn},
        from_address = ${m.fromAddress}, from_email = ${m.fromEmail}, from_phone = ${m.fromPhone}
      WHERE id = ${id}
    `;
    return m;
  }
  const rows = readBusinessProfiles();
  const idx = rows.findIndex(p => p.id === id);
  if (idx === -1) return null;
  rows[idx] = { ...rows[idx], ...data };
  writeBusinessProfiles(rows);
  return rows[idx];
}

export async function deleteBusinessProfile(id: string): Promise<boolean> {
  if (sql) {
    await ensureSchema();
    const rows = await sql`DELETE FROM business_profiles WHERE id = ${id} AND builtin = false RETURNING id`;
    return (rows as any[]).length > 0;
  }
  const rows = readBusinessProfiles();
  const target = rows.find(p => p.id === id);
  if (!target || target.builtin) return false;
  writeBusinessProfiles(rows.filter(p => p.id !== id));
  return true;
}

// ─── Vault (personal clipboard — see src/lib/vault.ts) ─────────────────────
function readVaultItems(): VaultItem[] {
  try {
    if (!fs.existsSync(VAULT_PATH)) return [];
    return JSON.parse(fs.readFileSync(VAULT_PATH, 'utf-8'));
  } catch { return []; }
}
function writeVaultItems(rows: VaultItem[]): void {
  const dir = path.dirname(VAULT_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(VAULT_PATH, JSON.stringify(rows, null, 2));
}
function rowToVaultItem(r: any): VaultItem {
  return {
    id: r.id,
    label: r.label,
    value: r.value ?? '',
    notes: r.notes ?? '',
    createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at ?? r.createdAt),
  };
}

export async function getVaultItems(): Promise<VaultItem[]> {
  if (sql) {
    return withTimeout((async () => {
      await ensureSchema();
      const rows = await sql`SELECT * FROM vault_items ORDER BY created_at DESC`;
      return (rows as any[]).map(rowToVaultItem);
    })());
  }
  return readVaultItems().sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function addVaultItem(data: { label: string; value: string; notes: string }): Promise<VaultItem> {
  const id = `VLT-${Date.now()}`;
  if (sql) {
    await ensureSchema();
    const rows = await sql`
      INSERT INTO vault_items (id, label, value, notes)
      VALUES (${id}, ${data.label}, ${data.value}, ${data.notes})
      RETURNING *
    `;
    return rowToVaultItem((rows as any[])[0]);
  }
  const item: VaultItem = { id, label: data.label, value: data.value, notes: data.notes, createdAt: new Date().toISOString() };
  const rows = readVaultItems();
  rows.push(item);
  writeVaultItems(rows);
  return item;
}

export async function updateVaultItem(id: string, data: Partial<Pick<VaultItem, 'label' | 'value' | 'notes'>>): Promise<VaultItem | null> {
  if (sql) {
    await ensureSchema();
    const cur = (await sql`SELECT * FROM vault_items WHERE id = ${id} LIMIT 1`) as any[];
    if (!cur.length) return null;
    const m = { ...rowToVaultItem(cur[0]), ...data };
    await sql`UPDATE vault_items SET label = ${m.label}, value = ${m.value}, notes = ${m.notes} WHERE id = ${id}`;
    return m;
  }
  const rows = readVaultItems();
  const idx = rows.findIndex(s => s.id === id);
  if (idx === -1) return null;
  rows[idx] = { ...rows[idx], ...data };
  writeVaultItems(rows);
  return rows[idx];
}

export async function deleteVaultItem(id: string): Promise<boolean> {
  if (sql) {
    await ensureSchema();
    const rows = await sql`DELETE FROM vault_items WHERE id = ${id} RETURNING id`;
    return (rows as any[]).length > 0;
  }
  const rows = readVaultItems();
  if (!rows.some(s => s.id === id)) return false;
  writeVaultItems(rows.filter(s => s.id !== id));
  return true;
}

// ─── App settings (singleton) ───────────────────────────────────────────────
// Projects the stored blob through only the keys AppSettings currently
// defines: a field added later just fills in from DEFAULT_SETTINGS (no
// migration needed), and a field removed from the type stops appearing even
// if an old stored row/file still has it lying around.
function projectSettings(stored: Record<string, unknown> | null | undefined): AppSettings {
  const out = { ...DEFAULT_SETTINGS };
  if (stored) {
    for (const key of Object.keys(DEFAULT_SETTINGS) as (keyof AppSettings)[]) {
      if (key in stored) (out as any)[key] = stored[key];
    }
  }
  return out;
}

function readSettingsFile(): AppSettings {
  try {
    if (!fs.existsSync(SETTINGS_PATH)) {
      const dir = path.dirname(SETTINGS_PATH);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(SETTINGS_PATH, JSON.stringify(DEFAULT_SETTINGS, null, 2));
      return { ...DEFAULT_SETTINGS };
    }
    const stored = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf-8'));
    return projectSettings(stored);
  } catch { return { ...DEFAULT_SETTINGS }; }
}
function writeSettingsFile(s: AppSettings): void {
  const dir = path.dirname(SETTINGS_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(SETTINGS_PATH, JSON.stringify(s, null, 2));
}

export async function getSettings(): Promise<AppSettings> {
  if (sql) {
    return withTimeout((async () => {
      await ensureSchema();
      const rows = await sql`SELECT data FROM app_settings WHERE id = 'global' LIMIT 1`;
      const arr = rows as any[];
      if (!arr.length) return { ...DEFAULT_SETTINGS };
      try { return projectSettings(JSON.parse(arr[0].data)); }
      catch { return { ...DEFAULT_SETTINGS }; }
    })());
  }
  return readSettingsFile();
}

export async function updateSettings(partial: Partial<AppSettings>): Promise<AppSettings> {
  const cur = await getSettings();
  const enabledAt = { ...cur.smsBookingReminderEnabledAt };
  const updated: AppSettings = { ...cur, ...partial, smsBookingReminderEnabledAt: enabledAt };
  const now = Date.now();
  for (const { key, hours } of BOOKING_SMS_REMINDERS) {
    if (partial[key] === false) delete enabledAt[hours];
    if (partial[key] === true && (!cur[key] || !Number.isFinite(enabledAt[hours]))) enabledAt[hours] = now;
  }
  if (sql) {
    await ensureSchema();
    await sql`
      INSERT INTO app_settings (id, data, updated_at) VALUES ('global', ${JSON.stringify(updated)}, now())
      ON CONFLICT (id) DO UPDATE SET data = ${JSON.stringify(updated)}, updated_at = now()
    `;
    return updated;
  }
  writeSettingsFile(updated);
  return updated;
}

// ─── Activity log (site-wide events) ────────────────────────────────────────

function readActivityLog(): ActivityEntry[] {
  try {
    if (!fs.existsSync(ACTIVITY_PATH)) return [];
    return JSON.parse(fs.readFileSync(ACTIVITY_PATH, 'utf-8'));
  } catch { return []; }
}
function writeActivityLog(rows: ActivityEntry[]): void {
  const dir = path.dirname(ACTIVITY_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(ACTIVITY_PATH, JSON.stringify(rows, null, 2));
}

// Best-effort — never throws, never blocks the caller's response on failure.
// `actor` is a free-form label: 'admin' | 'guest:<id>' | 'customer' | 'system'.
export async function logActivity(
  type: string,
  summary: string,
  meta: Record<string, unknown> | null = null,
  actor: string = 'system',
  invoiceId: string | null = null,
): Promise<void> {
  const entry: ActivityEntry = {
    id: `ACT-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    type, summary, meta, actor, invoiceId,
    createdAt: new Date().toISOString(),
  };
  try {
    if (sql) {
      await ensureSchema();
      await sql`
        INSERT INTO activity_log (id, type, summary, meta, actor, invoice_id)
        VALUES (${entry.id}, ${entry.type}, ${entry.summary}, ${JSON.stringify(entry.meta)}, ${entry.actor}, ${entry.invoiceId})
      `;
      return;
    }
    const rows = readActivityLog();
    rows.unshift(entry);
    writeActivityLog(rows.slice(0, ACTIVITY_MAX_ROWS));
  } catch (err) {
    console.error('logActivity failed:', err);
  }
}

function rowToActivity(r: any): ActivityEntry {
  let meta: Record<string, unknown> | null = null;
  try { meta = r.meta ? JSON.parse(r.meta) : null; } catch { meta = null; }
  return {
    id: r.id, type: r.type, summary: r.summary, meta, actor: r.actor,
    invoiceId: r.invoice_id ?? null,
    createdAt: typeof r.created_at === 'string' ? r.created_at : new Date(r.created_at).toISOString(),
  };
}

export async function getActivityLog(limit = 200, invoiceId?: string): Promise<ActivityEntry[]> {
  if (sql) {
    return withTimeout((async () => {
      await ensureSchema();
      const rows = invoiceId
        ? await sql`SELECT * FROM activity_log WHERE invoice_id = ${invoiceId} ORDER BY created_at DESC LIMIT ${limit}`
        : await sql`SELECT * FROM activity_log ORDER BY created_at DESC LIMIT ${limit}`;
      return (rows as any[]).map(rowToActivity);
    })());
  }
  const rows = readActivityLog();
  const filtered = invoiceId ? rows.filter(r => r.invoiceId === invoiceId) : rows;
  return filtered.slice(0, limit);
}

// ─── Invoice view sessions (per-open detail log) ────────────────────────────

function readInvoiceViews(): InvoiceViewSession[] {
  try {
    if (!fs.existsSync(INVOICE_VIEWS_PATH)) return [];
    return JSON.parse(fs.readFileSync(INVOICE_VIEWS_PATH, 'utf-8'));
  } catch { return []; }
}
function writeInvoiceViews(rows: InvoiceViewSession[]): void {
  const dir = path.dirname(INVOICE_VIEWS_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(INVOICE_VIEWS_PATH, JSON.stringify(rows, null, 2));
}

export async function createInvoiceViewSession(invoiceId: string, info: {
  ip: string; deviceType: string; browser: string; city: string | null; region: string | null; country: string | null;
}): Promise<string> {
  const id = `IVW-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const now = new Date().toISOString();
  try {
    if (sql) {
      await ensureSchema();
      await sql`
        INSERT INTO invoice_views (id, invoice_id, ip, device_type, browser, city, region, country, started_at)
        VALUES (${id}, ${invoiceId}, ${info.ip}, ${info.deviceType}, ${info.browser}, ${info.city}, ${info.region}, ${info.country}, ${now})
      `;
      return id;
    }
    const rows = readInvoiceViews();
    rows.unshift({
      id, invoiceId, ip: info.ip, deviceType: info.deviceType, browser: info.browser,
      city: info.city, region: info.region, country: info.country,
      startedAt: now, endedAt: null, durationSeconds: null,
    });
    writeInvoiceViews(rows.slice(0, ACTIVITY_MAX_ROWS));
    return id;
  } catch (err) {
    console.error('createInvoiceViewSession failed:', err);
    return id; // still return an id — ending a session that failed to write is harmless
  }
}

export async function endInvoiceViewSession(id: string): Promise<void> {
  try {
    if (sql) {
      await ensureSchema();
      await sql`
        UPDATE invoice_views SET ended_at = now(),
          duration_seconds = GREATEST(0, EXTRACT(EPOCH FROM (now() - started_at))::int)
        WHERE id = ${id} AND ended_at IS NULL
      `;
      return;
    }
    const rows = readInvoiceViews();
    const idx = rows.findIndex(r => r.id === id);
    if (idx === -1 || rows[idx].endedAt) return;
    const endedAt = new Date();
    const startedAt = new Date(rows[idx].startedAt);
    rows[idx].endedAt = endedAt.toISOString();
    rows[idx].durationSeconds = Math.max(0, Math.round((endedAt.getTime() - startedAt.getTime()) / 1000));
    writeInvoiceViews(rows);
  } catch (err) {
    console.error('endInvoiceViewSession failed:', err);
  }
}

export async function getInvoiceViewSessions(invoiceId: string): Promise<InvoiceViewSession[]> {
  if (sql) {
    return withTimeout((async () => {
      await ensureSchema();
      const rows = await sql`SELECT * FROM invoice_views WHERE invoice_id = ${invoiceId} ORDER BY started_at DESC`;
      return (rows as any[]).map(r => ({
        id: r.id, invoiceId: r.invoice_id, ip: r.ip, deviceType: r.device_type, browser: r.browser,
        city: r.city ?? null, region: r.region ?? null, country: r.country ?? null,
        startedAt: typeof r.started_at === 'string' ? r.started_at : new Date(r.started_at).toISOString(),
        endedAt: r.ended_at == null ? null : (typeof r.ended_at === 'string' ? r.ended_at : new Date(r.ended_at).toISOString()),
        durationSeconds: r.duration_seconds == null ? null : Number(r.duration_seconds),
      }));
    })());
  }
  return readInvoiceViews().filter(r => r.invoiceId === invoiceId).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

// ─── Guests (subcontractor logins) ──────────────────────────────────────────

function readGuests(): Guest[] {
  try {
    if (!fs.existsSync(GUEST_PATH)) return [];
    return JSON.parse(fs.readFileSync(GUEST_PATH, 'utf-8'));
  } catch { return []; }
}
function writeGuests(rows: Guest[]): void {
  const dir = path.dirname(GUEST_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(GUEST_PATH, JSON.stringify(rows, null, 2));
}

function rowToGuest(r: any): Guest {
  return {
    id: r.id,
    name: r.name,
    passwordHash: r.password_hash,
    active: r.active === true || r.active === 1,
    createdAt: typeof r.created_at === 'string' ? r.created_at : new Date(r.created_at).toISOString(),
  };
}

export async function getGuests(): Promise<Guest[]> {
  if (sql) {
    return withTimeout((async () => {
      await ensureSchema();
      const rows = await sql`SELECT * FROM guests ORDER BY created_at ASC`;
      return (rows as any[]).map(rowToGuest);
    })());
  }
  return readGuests();
}

export async function getGuestById(id: string): Promise<Guest | null> {
  if (sql) {
    await ensureSchema();
    const rows = await sql`SELECT * FROM guests WHERE id = ${id} LIMIT 1`;
    const arr = rows as any[];
    return arr.length ? rowToGuest(arr[0]) : null;
  }
  return readGuests().find(g => g.id === id) ?? null;
}

export async function addGuest(data: NewGuest): Promise<Guest> {
  const guest: Guest = {
    id: `GST-${Date.now()}`,
    name: data.name,
    passwordHash: data.passwordHash,
    active: data.active ?? true,
    createdAt: new Date().toISOString(),
  };
  if (sql) {
    await ensureSchema();
    await sql`INSERT INTO guests (id, name, password_hash, active) VALUES (${guest.id}, ${guest.name}, ${guest.passwordHash}, ${guest.active})`;
    return guest;
  }
  const rows = readGuests();
  rows.push(guest);
  writeGuests(rows);
  return guest;
}

export async function updateGuest(id: string, updates: Partial<Pick<Guest, 'name' | 'active' | 'passwordHash'>>): Promise<Guest | null> {
  if (sql) {
    await ensureSchema();
    const cur = await getGuestById(id);
    if (!cur) return null;
    const m = { ...cur, ...updates };
    const rows = await sql`
      UPDATE guests SET name = ${m.name}, password_hash = ${m.passwordHash}, active = ${m.active}
      WHERE id = ${id} RETURNING *
    `;
    const arr = rows as any[];
    return arr.length ? rowToGuest(arr[0]) : null;
  }
  const rows = readGuests();
  const idx = rows.findIndex(g => g.id === id);
  if (idx === -1) return null;
  rows[idx] = { ...rows[idx], ...updates };
  writeGuests(rows);
  return rows[idx];
}

// Deleting a guest unassigns their jobs (jobs are never deleted with the guest).
export async function deleteGuest(id: string): Promise<boolean> {
  if (sql) {
    await ensureSchema();
    await sql`UPDATE bookings SET assigned_guest_id = NULL, assigned_at = NULL WHERE assigned_guest_id = ${id}`;
    const rows = await sql`DELETE FROM guests WHERE id = ${id} RETURNING id`;
    return (rows as any[]).length > 0;
  }
  const guests = readGuests();
  const filtered = guests.filter(g => g.id !== id);
  if (filtered.length === guests.length) return false;
  writeGuests(filtered);
  const bookings = readFile();
  let touched = false;
  bookings.forEach(b => {
    if (b.assignedGuestId === id) { b.assignedGuestId = null; b.assignedAt = null; touched = true; }
  });
  if (touched) writeFile(bookings);
  return true;
}

// ─── Bulk booking actions ───────────────────────────────────────────────────

export async function bulkUpdateBookingStatus(ids: string[], status: BookingStatus): Promise<number> {
  let n = 0;
  for (const id of ids) { if (await updateBooking(id, { status })) n++; }
  return n;
}

export async function bulkDeleteBookings(ids: string[]): Promise<number> {
  let n = 0;
  for (const id of ids) { if (await deleteBooking(id)) n++; }
  return n;
}

// ─── Booking groups ─────────────────────────────────────────────────────────

export interface BookingGroup {
  id: string;
  title: string;
  createdAt: string;
  jobCount: number;   // computed
  totalValue: number; // computed (sum of quoteAmount)
}

function readGroups(): { id: string; title: string; createdAt: string }[] {
  try {
    if (!fs.existsSync(GROUP_PATH)) return [];
    return JSON.parse(fs.readFileSync(GROUP_PATH, 'utf-8'));
  } catch { return []; }
}
function writeGroups(rows: { id: string; title: string; createdAt: string }[]): void {
  const dir = path.dirname(GROUP_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(GROUP_PATH, JSON.stringify(rows, null, 2));
}

// Groups with live job count + total value (from their member bookings).
export async function getBookingGroups(): Promise<BookingGroup[]> {
  const bookings = await getBookings();
  const tally = (id: string) => {
    const members = bookings.filter(b => b.groupId === id);
    return { jobCount: members.length, totalValue: members.reduce((s, b) => s + (b.quoteAmount ?? 0), 0) };
  };
  if (sql) {
    return withTimeout((async () => {
      await ensureSchema();
      const rows = await sql`SELECT * FROM booking_groups ORDER BY created_at DESC`;
      return (rows as any[]).map(r => ({
        id: r.id, title: r.title ?? '',
        createdAt: typeof r.created_at === 'string' ? r.created_at : new Date(r.created_at).toISOString(),
        ...tally(r.id),
      }));
    })());
  }
  return readGroups()
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .map(g => ({ ...g, ...tally(g.id) }));
}

export async function createBookingGroup(title: string, bookingIds: string[]): Promise<BookingGroup> {
  const id = `GRP-${Date.now()}`;
  const createdAt = new Date().toISOString();
  if (sql) {
    await ensureSchema();
    await sql`INSERT INTO booking_groups (id, title) VALUES (${id}, ${title})`;
    for (const bid of bookingIds) await sql`UPDATE bookings SET group_id = ${id}, updated_at = now() WHERE id = ${bid}`;
  } else {
    const rows = readGroups();
    rows.push({ id, title, createdAt });
    writeGroups(rows);
    const bks = readFile();
    bks.forEach(b => { if (bookingIds.includes(b.id)) b.groupId = id; });
    writeFile(bks);
  }
  const groups = await getBookingGroups();
  return groups.find(g => g.id === id) ?? { id, title, createdAt, jobCount: 0, totalValue: 0 };
}

// Delete a group only — its bookings survive (group_id cleared).
export async function deleteBookingGroup(id: string): Promise<boolean> {
  if (sql) {
    await ensureSchema();
    await sql`UPDATE bookings SET group_id = NULL, updated_at = now() WHERE group_id = ${id}`;
    const rows = await sql`DELETE FROM booking_groups WHERE id = ${id} RETURNING id`;
    return (rows as any[]).length > 0;
  }
  const groups = readGroups();
  const filtered = groups.filter(g => g.id !== id);
  if (filtered.length === groups.length) return false;
  writeGroups(filtered);
  const bks = readFile();
  bks.forEach(b => { if (b.groupId === id) b.groupId = null; });
  writeFile(bks);
  return true;
}

// Delete a group AND every booking inside it (confirmed in the UI). Soft
// deletes the bookings — same as deleteBooking(), they land in the trash
// (Settings -> Deleted bookings) for 60 days.
export async function deleteBookingGroupWithBookings(id: string): Promise<{ ok: boolean; deletedBookings: number }> {
  if (sql) {
    await ensureSchema();
    const leads = await sql`SELECT external_lead_id FROM bookings WHERE group_id = ${id} AND source = 'facebook-lead-ad' AND external_lead_id IS NOT NULL`;
    for (const r of leads as any[]) await dismissLeadId(r.external_lead_id);
    const del = await sql`UPDATE bookings SET deleted_at = now() WHERE group_id = ${id} AND deleted_at IS NULL RETURNING id`;
    const rows = await sql`DELETE FROM booking_groups WHERE id = ${id} RETURNING id`;
    return { ok: (rows as any[]).length > 0, deletedBookings: (del as any[]).length };
  }
  const groups = readGroups();
  const filtered = groups.filter(g => g.id !== id);
  if (filtered.length === groups.length) return { ok: false, deletedBookings: 0 };
  const bks = readFile();
  const now = new Date().toISOString();
  let deletedBookings = 0;
  for (const b of bks) {
    if (b.groupId === id && !b.deletedAt) {
      if (b.source === 'facebook-lead-ad' && b.externalLeadId) await dismissLeadId(b.externalLeadId);
      b.deletedAt = now;
      deletedBookings++;
    }
  }
  writeFile(bks);
  writeGroups(filtered);
  return { ok: true, deletedBookings };
}

// Jobs sent to a particular guest (their whole dashboard).
export async function getBookingsForGuest(guestId: string): Promise<Booking[]> {
  if (sql) {
    return withTimeout((async () => {
      await ensureSchema();
      const rows = await sql`SELECT * FROM bookings WHERE assigned_guest_id = ${guestId} AND deleted_at IS NULL ORDER BY created_at DESC`;
      return (rows as any[]).map(rowToBooking);
    })());
  }
  return readFile().filter(b => b.assignedGuestId === guestId && !b.deletedAt).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(row => localCallingRecord(row).booking);
}

// Editing is allowed on any profile, built-in included — only deletion is
// restricted, so the seeded identity can be corrected but not removed.
export async function updatePaymentProfile(id: string, data: Partial<Omit<PaymentProfile, 'id' | 'sort' | 'builtin'>>): Promise<PaymentProfile | null> {
  if (sql) {
    await ensureSchema();
    const cur = (await sql`SELECT * FROM payment_profiles WHERE id = ${id} LIMIT 1`) as any[];
    if (!cur.length) return null;
    const m = { ...rowToProfile(cur[0]), ...data };
    await sql`
      UPDATE payment_profiles SET name = ${m.name}, account_name = ${m.accountName}, bsb = ${m.bsb}, account_number = ${m.accountNumber}
      WHERE id = ${id}
    `;
    return m;
  }
  const rows = readPaymentProfiles();
  const idx = rows.findIndex(p => p.id === id);
  if (idx === -1) return null;
  rows[idx] = { ...rows[idx], ...data };
  writePaymentProfiles(rows);
  return rows[idx];
}

// Built-in profiles can't be deleted.
export async function deletePaymentProfile(id: string): Promise<boolean> {
  if (sql) {
    await ensureSchema();
    const rows = await sql`DELETE FROM payment_profiles WHERE id = ${id} AND builtin = false RETURNING id`;
    return (rows as any[]).length > 0;
  }
  const rows = readPaymentProfiles();
  const target = rows.find(p => p.id === id);
  if (!target || target.builtin) return false;
  writePaymentProfiles(rows.filter(p => p.id !== id));
  return true;
}

type StoredCallBooking = Booking & { callState?: CallState };
export type CallingRecord = { booking: Booking; state: CallState };

function isCallingManaged(state: CallState) {
  return state.events.length > 0 || (state.lease?.expires ?? 0) > Date.now();
}

function localCallingRecord(row: StoredCallBooking): CallingRecord {
  const { callState: raw, ...booking } = row;
  const state = callState(raw);
  return { booking: { ...booking, callingManaged: isCallingManaged(state) }, state };
}

export function callingRecordFromRow(row: Record<string, unknown>): CallingRecord {
  return { booking: rowToBooking(row), state: callState(row.call_state) };
}

export async function listCallingRecords(): Promise<CallingRecord[]> {
  if (!sql) return (readFile() as StoredCallBooking[])
    .filter(row => !row.deletedAt && (['uncontacted', 'contacted', 'quote-booked'].includes(row.status) || (row.status === 'cold' && row.autoMovedFrom === 'uncontacted') || row.callState))
    .map(localCallingRecord);
  await ensureSchema();
  const rows = await sql`SELECT * FROM bookings WHERE deleted_at IS NULL
    AND (status IN ('uncontacted', 'contacted', 'quote-booked') OR (status = 'cold' AND auto_moved_from = 'uncontacted') OR call_state IS NOT NULL)`;
  return (rows as Record<string, unknown>[]).map(callingRecordFromRow);
}

export type CallingPatch = Pick<Partial<Booking>, 'status' | 'scheduledAt' | 'scheduledEnd' | 'service' | 'quoteStaff'> & {
  noteLine?: string;
};

// One compare-and-swap commits the activity, reservation and booking update.
export async function saveCallingRecord(before: CallingRecord, state: CallState, patch: CallingPatch = {}): Promise<boolean> {
  const b = before.booking;
  if (!sql) {
    const rows = readFile() as StoredCallBooking[];
    const row = rows.find(item => item.id === b.id);
    if (!row || row.deletedAt || row.status !== b.status || (row.scheduledAt ?? null) !== (b.scheduledAt ?? null) ||
      JSON.stringify(callState(row.callState)) !== JSON.stringify(before.state)) return false;
    if (patch.scheduledAt && patch.scheduledEnd && rows.some(item => item.id !== b.id && !item.deletedAt &&
      item.scheduledAt && !['cold', 'cancelled'].includes(item.status) && (!item.quoteStaff || item.quoteStaff === patch.quoteStaff) &&
      Date.parse(item.scheduledAt) < Date.parse(patch.scheduledEnd!) &&
      (item.scheduledEnd ? Date.parse(item.scheduledEnd) : Date.parse(item.scheduledAt) + 3600000) > Date.parse(patch.scheduledAt!))) return false;
    const { noteLine, ...fields } = patch;
    Object.assign(row, fields, { callState: state });
    if (fields.status) Object.assign(row, { autoMoved: false, autoMovedAt: null, autoMovedFrom: null });
    if (fields.status === 'contacted' || fields.status === 'quote-booked') row.contactedAt ??= new Date().toISOString();
    if (noteLine) row.adminNotes = [row.adminNotes, noteLine].filter(Boolean).join('\n');
    if (Object.keys(patch).length) row.updatedAt = new Date().toISOString();
    writeFile(rows);
    if (patch.status || patch.scheduledAt) await bookingSmsTransition(b, row);
    return true;
  }
  await ensureSchema();
  const update = sql`
    UPDATE bookings SET call_state = ${JSON.stringify(state)}::jsonb,
      status = COALESCE(${patch.status ?? null}, status),
      scheduled_at = COALESCE(${patch.scheduledAt ?? null}::timestamptz, scheduled_at),
      scheduled_end = COALESCE(${patch.scheduledEnd ?? null}::timestamptz, scheduled_end),
      service = COALESCE(${patch.service ?? null}, service),
      contacted_at = CASE WHEN ${patch.status ?? ''} IN ('contacted', 'quote-booked') THEN COALESCE(contacted_at, now()) ELSE contacted_at END,
      admin_notes = CASE WHEN ${!!patch.noteLine} THEN concat_ws(chr(10), NULLIF(admin_notes, ''), ${patch.noteLine ?? ''}) ELSE admin_notes END,
      auto_moved = CASE WHEN ${!!patch.status} THEN false ELSE auto_moved END,
      auto_moved_at = CASE WHEN ${!!patch.status} THEN NULL ELSE auto_moved_at END,
      auto_moved_from = CASE WHEN ${!!patch.status} THEN NULL ELSE auto_moved_from END,
      updated_at = CASE WHEN ${Object.keys(patch).length > 0} THEN now() ELSE updated_at END
    WHERE id = ${b.id} AND deleted_at IS NULL AND status = ${b.status}
      AND scheduled_at IS NOT DISTINCT FROM ${b.scheduledAt ?? null}::timestamptz
      AND COALESCE(call_state, '{"events":[]}'::jsonb) = ${JSON.stringify(before.state)}::jsonb
      AND (${patch.scheduledAt ?? null}::timestamptz IS NULL OR NOT EXISTS (
        SELECT FROM bookings other WHERE other.id <> ${b.id} AND other.deleted_at IS NULL
          AND other.status NOT IN ('cold', 'cancelled')
          AND (other.call_state->>'quoteStaff' IS NULL OR other.call_state->>'quoteStaff' = ${patch.quoteStaff ?? null})
          AND other.scheduled_at < ${patch.scheduledEnd ?? null}::timestamptz
          AND COALESCE(other.scheduled_end, other.scheduled_at + interval '1 hour') > ${patch.scheduledAt ?? null}::timestamptz
      ))
    RETURNING id`;
  if (patch.scheduledAt) {
    const [, rows] = await sql.transaction([sql`SELECT pg_advisory_xact_lock(472391804)`, update]);
    if (rows.length === 1) await bookingSmsTransition(b, { ...b, ...patch });
    return rows.length === 1;
  }
  return (await update).length === 1;
}

const SMS_FILE = path.join(process.cwd(), 'data', 'sms.json');
type LocalSms = {
  messages: SmsMessage[]; preferences: Record<string, SmsPreference>; readStates?: Record<string, SmsReadState>;
  routes?: Record<string, SmsRoute>;
  chatgptReads?: Record<string, StaffProfile[]>;
};
function readSmsFile(): LocalSms {
  if (!fs.existsSync(SMS_FILE)) return { messages: [], preferences: {} };
  return JSON.parse(fs.readFileSync(SMS_FILE, 'utf8'));
}
function writeSmsFile(value: LocalSms) {
  fs.mkdirSync(path.dirname(SMS_FILE), { recursive: true });
  const temp = SMS_FILE + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(value, null, 2));
  fs.renameSync(temp, SMS_FILE);
}

export async function claimSmsRoute(candidate: SmsRoute, twilioNumber: string, inbound = false): Promise<SmsRoute> {
  if (!sql) {
    const file = readSmsFile();
    const routes = file.routes ??= {};
    const history = file.messages.filter(row => smsPhone(row.phone) === candidate.phone &&
      !row.id.startsWith('LARP-') && row.kind !== 'staff-alert' && (row.provider ?? 'twilio') === 'twilio');
    const dates = history.map(row => row.createdAt).sort();
    const senders = [...new Set(history.flatMap(row => row.senderNumber ? [row.senderNumber] : []))];
    const first = dates[0];
    if (!routes[candidate.phone] && !first && !candidate.senderNumber) return candidate;
    const original = senders.length === 1 ? senders[0] : twilioNumber;
    const route = routes[candidate.phone] ?? (first ? {
      ...candidate, provider: 'twilio' as const, senderNumber: original, firstInteraction: first,
      migrationStatus: senders.length !== 1 ? 'review' as const : 'legacy' as const,
    } : candidate);
    routes[candidate.phone] = { ...route, customerId: route.customerId ?? candidate.customerId,
      lastInteraction: [route.lastInteraction, candidate.lastInteraction].sort()[1],
      migrationStatus: inbound && (route.provider !== candidate.provider || route.senderNumber !== candidate.senderNumber) ? 'review' : route.migrationStatus };
    writeSmsFile(file);
    return routes[candidate.phone];
  }
  await ensureSchema();
  const rows = await sql`
    WITH history AS (
      SELECT min(created_at) AS first, count(DISTINCT data->>'senderNumber') AS senders,
        min(data->>'senderNumber') AS sender
      FROM sms_messages WHERE (phone = ${candidate.phone} OR regexp_replace(lower(phone), '[^0-9]', '', 'g')
        IN (${candidate.phone.slice(1)}, ${'0' + candidate.phone.slice(3)}, ${'00' + candidate.phone.slice(1)}))
        AND id NOT LIKE 'LARP-%'
        AND data->>'kind' <> 'staff-alert' AND COALESCE(data->>'provider','twilio') = 'twilio'
    )
    INSERT INTO sms_routes (phone, data)
    SELECT ${candidate.phone}, ${JSON.stringify(candidate)}::jsonb ||
      CASE WHEN first IS NULL THEN '{}'::jsonb ELSE jsonb_build_object(
        'provider','twilio','senderNumber',CASE WHEN senders = 1 THEN sender ELSE ${twilioNumber}::text END,
        'firstInteraction',to_char(first AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'migrationStatus',CASE WHEN senders <> 1 OR (${inbound} AND ${candidate.provider} <> 'twilio') THEN 'review' ELSE 'legacy' END)
      END FROM history WHERE first IS NOT NULL OR ${candidate.senderNumber} <> ''
        OR EXISTS (SELECT 1 FROM sms_routes WHERE phone = ${candidate.phone})
    ON CONFLICT (phone) DO UPDATE SET data = sms_routes.data || jsonb_build_object(
      'lastInteraction',greatest(sms_routes.data->>'lastInteraction',EXCLUDED.data->>'lastInteraction'),
      'customerId',coalesce(sms_routes.data->>'customerId',EXCLUDED.data->>'customerId'),
      'migrationStatus',CASE WHEN ${inbound} AND (sms_routes.data->>'provider' <> ${candidate.provider}
        OR sms_routes.data->>'senderNumber' <> ${candidate.senderNumber}) THEN 'review'
        ELSE sms_routes.data->>'migrationStatus' END)
    RETURNING data`;
  return rows[0]?.data as SmsRoute ?? candidate;
}

export async function getSmsBySid(sid: string): Promise<SmsMessage | null> {
  if (!sql) return readSmsFile().messages.find(row => row.sid === sid) ?? null;
  await ensureSchema();
  const rows = await sql`SELECT data FROM sms_messages WHERE data->>'sid' = ${sid}`;
  return rows[0]?.data as SmsMessage ?? null;
}

export async function listSmsRoutes(): Promise<SmsRoute[]> {
  if (!sql) return Object.values(readSmsFile().routes ?? {});
  await ensureSchema();
  const rows = await sql`SELECT data FROM sms_routes`;
  return rows.map(row => row.data as SmsRoute);
}

export async function smsRoutingSnapshot() {
  if (!sql) {
    const file = readSmsFile();
    return { routes: Object.values(file.routes ?? {}), messages: file.messages };
  }
  await ensureSchema();
  const [routes, messages] = await Promise.all([
    sql`SELECT data FROM sms_routes`, sql`SELECT data FROM sms_messages WHERE id NOT LIKE 'LARP-%'`,
  ]);
  return { routes: routes.map(row => row.data as SmsRoute), messages: messages.map(row => row.data as SmsMessage) };
}

export async function getSmsPreference(phone: string): Promise<SmsPreference | null> {
  if (!sql) return readSmsFile().preferences[phone] ?? null;
  await ensureSchema();
  const rows = await sql`SELECT preference FROM sms_preferences WHERE phone = ${phone}`;
  return (rows[0]?.preference ?? null) as SmsPreference | null;
}
export async function setSmsPreference(phone: string, preference: SmsPreference, actor: string, explicit = false) {
  if (!sql) {
    const data = readSmsFile();
    if (preference === 'opted-in' && data.preferences[phone] === 'opted-out' && !explicit) return false;
    data.preferences[phone] = preference;
    writeSmsFile(data);
    return true;
  }
  await ensureSchema();
  const rows = await sql`INSERT INTO sms_preferences (phone, preference, actor) VALUES (${phone}, ${preference}, ${actor})
    ON CONFLICT (phone) DO UPDATE SET preference = EXCLUDED.preference, actor = EXCLUDED.actor, updated_at = now()
    WHERE sms_preferences.preference <> 'opted-out' OR EXCLUDED.preference = 'opted-out' OR ${explicit}
    RETURNING phone`;
  return rows.length > 0;
}
export async function insertSms(message: SmsMessage): Promise<boolean> {
  if (!sql) {
    const data = readSmsFile();
    if (data.messages.some(row => row.id === message.id || message.sid && message.sid === row.sid)) return false;
    data.messages.push(message);
    writeSmsFile(data);
    return true;
  }
  await ensureSchema();
  const rows = await sql`INSERT INTO sms_messages (id, phone, created_at, data)
    VALUES (${message.id}, ${message.phone}, ${message.createdAt}, ${JSON.stringify(message)}::jsonb)
    ON CONFLICT DO NOTHING RETURNING id`;
  return rows.length > 0;
}
export async function getSms(id: string): Promise<SmsMessage | null> {
  if (!sql) return readSmsFile().messages.find(message => message.id === id) ?? null;
  await ensureSchema();
  const rows = await sql`SELECT data FROM sms_messages WHERE id = ${id}`;
  return (rows[0]?.data ?? null) as SmsMessage | null;
}
export async function changeSms(before: SmsMessage, patch: Partial<SmsMessage>): Promise<boolean> {
  const next = { ...before, ...patch, updatedAt: new Date().toISOString() };
  if (!sql) {
    const data = readSmsFile();
    const index = data.messages.findIndex(row => row.id === before.id && JSON.stringify(row) === JSON.stringify(before));
    if (index < 0) return false;
    data.messages[index] = next;
    writeSmsFile(data);
    return true;
  }
  await ensureSchema();
  const rows = await sql`UPDATE sms_messages SET data = ${JSON.stringify(next)}::jsonb
    WHERE id = ${before.id} AND data = ${JSON.stringify(before)}::jsonb RETURNING id`;
  return rows.length > 0;
}
export async function listSmsReadStates(phone?: string): Promise<Record<string, SmsReadState>> {
  if (!sql) {
    const states = readSmsFile().readStates ?? {};
    return phone ? { [phone]: states[phone] ?? {} } : states;
  }
  await ensureSchema();
  const rows = await sql`SELECT * FROM sms_read_state WHERE (${phone ?? null}::text IS NULL OR phone = ${phone ?? null})`;
  const states: Record<string, SmsReadState> = {};
  for (const row of rows) {
    const state = states[row.phone] ??= {};
    state[row.profile as StaffProfile] = {
      id: row.message_id, createdAt: new Date(row.message_at).toISOString(), readAt: new Date(row.read_at).toISOString(),
    };
  }
  return states;
}

export async function markSmsRead(phone: string, profile: StaffProfile, id: string) {
  const readAt = new Date().toISOString();
  if (!sql) {
    const data = readSmsFile();
    const message = data.messages.find(row => row.id === id && row.phone === phone &&
      row.direction === 'inbound' && row.kind !== 'staff-alert');
    if (!message) return;
    const states = data.readStates ??= {};
    const state = states[phone] ??= {};
    if (hasReadSms(state[profile], message)) return;
    state[profile] = { id, createdAt: message.createdAt, readAt };
    writeSmsFile(data);
    return;
  }
  await ensureSchema();
  await sql`INSERT INTO sms_read_state (phone, profile, message_id, message_at, read_at)
    SELECT phone, ${profile}, id, created_at, ${readAt} FROM sms_messages
    WHERE id = ${id} AND phone = ${phone} AND data->>'direction' = 'inbound' AND data->>'kind' <> 'staff-alert'
    ON CONFLICT (phone, profile) DO UPDATE SET
      message_id = EXCLUDED.message_id, message_at = EXCLUDED.message_at, read_at = EXCLUDED.read_at
    WHERE (sms_read_state.message_at, sms_read_state.message_id) < (EXCLUDED.message_at, EXCLUDED.message_id)`;
}

export async function listChatgptSmsReads(ids: string[]): Promise<Record<string, StaffProfile[]>> {
  if (!ids.length) return {};
  const reads: Record<string, StaffProfile[]> = {};
  if (!sql) {
    const stored = readSmsFile().chatgptReads;
    for (const id of ids) if (stored?.[id]) reads[id] = stored[id];
    return reads;
  }
  await ensureSchema();
  const rows = await sql`SELECT message_id, profile FROM sms_chatgpt_reads
    WHERE message_id IN (SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`;
  for (const row of rows) (reads[row.message_id] ??= []).push(row.profile as StaffProfile);
  return reads;
}

export async function markChatgptSmsRead(ids: string[], profile: StaffProfile) {
  if (!ids.length) return;
  if (!sql) {
    const data = readSmsFile();
    const reads = data.chatgptReads ??= {};
    let changed = false;
    for (const id of ids) {
      const profiles = reads[id] ??= [];
      if (profiles.includes(profile)) continue;
      profiles.push(profile);
      changed = true;
    }
    if (changed) writeSmsFile(data);
    return;
  }
  await ensureSchema();
  await sql`INSERT INTO sms_chatgpt_reads (message_id, profile)
    SELECT id, ${profile} FROM sms_messages WHERE data->>'direction' = 'inbound' AND data->>'kind' <> 'staff-alert'
      AND id IN (SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))
    ON CONFLICT DO NOTHING`;
}

export async function listSms(phone: string | null, includeStaffAlerts = true, offset = 0, limit = 50): Promise<SmsMessage[]> {
  if (!sql) return readSmsFile().messages.filter(row => (!phone || row.phone === phone) && (includeStaffAlerts || row.kind !== 'staff-alert'))
    .sort((a, b) => smsMessageTime(b).localeCompare(smsMessageTime(a)) ||
      Number(a.kind === 'welcome') - Number(b.kind === 'welcome') || b.id.localeCompare(a.id)).slice(offset, offset + limit);
  await ensureSchema();
  const rows = await sql`SELECT data FROM sms_messages WHERE (${phone}::text IS NULL OR phone = ${phone})
    AND (${includeStaffAlerts} OR data->>'kind' <> 'staff-alert')
    ORDER BY (CASE WHEN data->>'direction' = 'outbound' AND data->>'sid' IS NOT NULL THEN COALESCE(data->>'submittedAt', data->>'updatedAt')
      ELSE data->>'createdAt' END) DESC, (data->>'kind' = 'welcome') ASC, id DESC LIMIT ${limit} OFFSET ${offset}`;
  return rows.map(row => row.data as SmsMessage);
}

export async function listLatestCustomerSms(incomingOnly = false, phone?: string, activityOnly = false): Promise<SmsMessage[]> {
  if (!sql) {
    const latest = new Map<string, SmsMessage>();
    for (const message of readSmsFile().messages) {
      if (message.kind === 'staff-alert' || (incomingOnly && message.direction !== 'inbound') || (phone && phone !== message.phone)) continue;
      if (activityOnly && (message.kind === 'welcome' ||
        (message.direction === 'outbound' && (!message.sid || !['accepted', 'queued', 'sending', 'sent', 'delivered'].includes(message.status))))) continue;
      const previous = latest.get(message.phone);
      if (!previous || smsMessageTime(message) > smsMessageTime(previous) ||
        (smsMessageTime(message) === smsMessageTime(previous) && message.id > previous.id)) latest.set(message.phone, message);
    }
    return [...latest.values()];
  }
  await ensureSchema();
  const rows = await sql`SELECT DISTINCT ON (phone) data FROM sms_messages
    WHERE data->>'kind' <> 'staff-alert'
      AND (NOT ${incomingOnly} OR data->>'direction' = 'inbound')
      AND (NOT ${activityOnly} OR (data->>'kind' <> 'welcome' AND (data->>'direction' = 'inbound' OR
        (data->>'sid' IS NOT NULL AND data->>'status' IN ('accepted', 'queued', 'sending', 'sent', 'delivered')))))
      AND (${phone ?? null}::text IS NULL OR phone = ${phone ?? null})
    ORDER BY phone, (CASE WHEN data->>'direction' = 'outbound' AND data->>'sid' IS NOT NULL
      THEN COALESCE(data->>'submittedAt', data->>'updatedAt') ELSE data->>'createdAt' END) DESC, id DESC`;
  return rows.map(row => row.data as SmsMessage);
}

export async function hasSubmittedCustomerSms(phone: string): Promise<boolean> {
  if (!sql) return readSmsFile().messages.some(row => row.phone === phone && row.direction === 'outbound' && !['staff-alert', 'welcome'].includes(row.kind) && row.sid);
  await ensureSchema();
  const rows = await sql`SELECT 1 FROM sms_messages WHERE phone = ${phone}
    AND data->>'direction' = 'outbound' AND data->>'kind' NOT IN ('staff-alert', 'welcome') AND data->>'sid' IS NOT NULL LIMIT 1`;
  return rows.length > 0;
}

export async function listPendingCustomerSms(phone: string): Promise<SmsMessage[]> {
  if (!sql) return readSmsFile().messages.filter(row => row.phone === phone && row.direction === 'outbound' &&
    row.status === 'pending' && !['staff-alert', 'welcome'].includes(row.kind)).slice(0, 8);
  await ensureSchema();
  const rows = await sql`SELECT data FROM sms_messages WHERE phone = ${phone}
    AND data->>'status' = 'pending' AND data->>'direction' = 'outbound'
    AND data->>'kind' NOT IN ('staff-alert', 'welcome') ORDER BY created_at, id LIMIT 8`;
  return rows.map(row => row.data as SmsMessage);
}
export async function listSmsWork(kind: 'pending' | 'invoice' | 'accepted'): Promise<SmsMessage[]> {
  const now = new Date().toISOString();
  if (!sql) return readSmsFile().messages.filter(row => kind === 'pending'
    ? row.status === 'pending' || (row.status === 'retry' && (row.retryAt ?? '') <= now)
    : kind === 'invoice' ? row.kind === 'invoice' && ['sent', 'delivered'].includes(row.status)
    : !!row.sid && !row.sid.startsWith('DF-CAMPAIGN:') && ['queued', 'accepted', 'sending', 'sent'].includes(row.status)).slice(0, 100);
  await ensureSchema();
  const rows = kind === 'pending'
    ? await sql`SELECT data FROM sms_messages WHERE data->>'status' = 'pending'
        OR (data->>'status' = 'retry' AND data->>'retryAt' <= ${now}) ORDER BY created_at ASC LIMIT 100`
    : kind === 'invoice'
      ? await sql`SELECT DISTINCT ON (data->>'recordId') data FROM sms_messages WHERE data->>'kind' = 'invoice'
          AND data->>'status' IN ('sent','delivered') ORDER BY data->>'recordId', created_at DESC`
      : await sql`SELECT data FROM sms_messages WHERE data->>'sid' IS NOT NULL AND data->>'sid' NOT LIKE 'DF-CAMPAIGN:%'
          AND data->>'status' IN ('queued','accepted','sending','sent') ORDER BY (data->>'updatedAt') ASC LIMIT 100`;
  return rows.map(row => row.data as SmsMessage);
}

async function documentSmsTransition(kind: 'quote' | 'invoice', id: string) {
  if (process.env.TWILIO_SMS_AUTOMATION !== 'true' || process.env.TWILIO_SMS_ENABLED !== 'true') return;
  try { await (await import('./sms')).automaticSms(kind, id); }
  catch { console.error('SMS document hook failed', kind); }
}

async function bookingSmsTransition(before: Booking | null, booking: Booking) {
  if (process.env.TWILIO_SMS_AUTOMATION !== 'true' || process.env.TWILIO_SMS_ENABLED !== 'true') return;
  try {
    const confirmed = ['confirmed', 'quote-booked'].includes(booking.status) && booking.scheduledAt &&
      (before?.status !== booking.status || before?.scheduledAt !== booking.scheduledAt);
    if (confirmed) await (await import('./sms')).automaticSms('booking', booking.id);
    if (booking.status === 'completed' && before?.status !== 'completed') {
      await (await import('./sms')).completedBookingSms(booking.id);
    }
  } catch { console.error('SMS booking hook failed'); }
}

function readSmartActions(): Record<string, SmartActionRecord> {
  const file = path.join(path.dirname(DB_PATH), 'smart-actions.json');
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
}

function writeSmartActions(records: Record<string, SmartActionRecord>) {
  ensureFile();
  const file = path.join(path.dirname(DB_PATH), 'smart-actions.json');
  fs.writeFileSync(file + '.tmp', JSON.stringify(records, null, 2));
  fs.renameSync(file + '.tmp', file);
}

export async function getSmartActionRecords(ids: string[]): Promise<Map<string, SmartActionRecord>> {
  if (!ids.length) return new Map();
  if (!sql) {
    const records = readSmartActions();
    return new Map(ids.flatMap(id => records[id] ? [[id, records[id]]] : []));
  }
  await ensureSchema();
  const rows = await sql`SELECT data FROM smart_actions WHERE id IN (SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`;
  return new Map(rows.map(row => [row.data.id, row.data as SmartActionRecord]));
}

export async function claimSmartAction(record: SmartActionRecord): Promise<boolean> {
  if (!sql) {
    const records = readSmartActions();
    if (records[record.id]) return false;
    records[record.id] = record;
    writeSmartActions(records);
    return true;
  }
  await ensureSchema();
  const rows = await sql`INSERT INTO smart_actions (id, status, data)
    VALUES (${record.id}, ${record.status}, ${JSON.stringify(record)}::jsonb) ON CONFLICT (id) DO NOTHING RETURNING id`;
  return rows.length === 1;
}

export async function finishSmartAction(record: SmartActionRecord): Promise<void> {
  if (!sql) {
    const records = readSmartActions();
    if (records[record.id]?.status !== 'executing') return;
    records[record.id] = record;
    writeSmartActions(records);
    return;
  }
  await ensureSchema();
  await sql`UPDATE smart_actions SET status = ${record.status}, data = ${JSON.stringify(record)}::jsonb
    WHERE id = ${record.id} AND status = 'executing'`;
}

export async function listSmartActionSms(since: string): Promise<SmsMessage[]> {
  if (!sql) return readSmsFile().messages.filter(row => row.createdAt >= since && row.kind !== 'staff-alert');
  await ensureSchema();
  const rows = await sql`SELECT data FROM sms_messages WHERE created_at >= ${since}::timestamptz
    AND data->>'kind' <> 'staff-alert'`;
  return rows.map(row => row.data as SmsMessage);
}

export async function listSmsOptOuts(): Promise<Set<string>> {
  if (!sql) return new Set(Object.entries(readSmsFile().preferences).filter(([, entry]) => entry === 'opted-out').map(([phone]) => phone));
  await ensureSchema();
  const rows = await sql`SELECT phone FROM sms_preferences WHERE preference = 'opted-out'`;
  return new Set(rows.map(row => row.phone));
}

export async function listLatestInvoiceReminderSms(): Promise<SmsMessage[]> {
  const active = ['pending', 'retry', 'sending', 'accepted', 'queued', 'sent', 'delivered', 'unknown'];
  if (!sql) {
    const latest = new Map<string, SmsMessage>();
    for (const row of readSmsFile().messages) {
      if (row.kind !== 'reminder' || !row.recordId || !active.includes(row.status)) continue;
      const prior = latest.get(row.recordId);
      if (!prior || smsMessageTime(row) > smsMessageTime(prior)) latest.set(row.recordId, row);
    }
    return [...latest.values()];
  }
  await ensureSchema();
  const rows = await sql`SELECT DISTINCT ON (data->>'recordId') data FROM sms_messages
    WHERE data->>'kind' = 'reminder' AND data->>'recordId' IS NOT NULL
      AND data->>'status' IN (SELECT jsonb_array_elements_text(${JSON.stringify(active)}::jsonb))
    ORDER BY data->>'recordId', COALESCE(data->>'submittedAt', data->>'updatedAt', data->>'createdAt') DESC`;
  return rows.map(row => row.data as SmsMessage);
}

export async function deleteLarpSms(): Promise<number> {
  if (sql) {
    await ensureSchema();
    await sql`DELETE FROM sms_read_state WHERE message_id LIKE 'LARP-%'`;
    const rows = await sql`DELETE FROM sms_messages WHERE id LIKE 'LARP-%' RETURNING id`;
    return rows.length;
  }
  const data = readSmsFile();
  const count = data.messages.length;
  data.messages = data.messages.filter(row => !row.id.startsWith('LARP-'));
  for (const id of Object.keys(data.chatgptReads ?? {})) {
    if (id.startsWith('LARP-')) delete data.chatgptReads?.[id];
  }
  for (const states of Object.values(data.readStates ?? {})) {
    for (const profile of ['liam', 'lincoln'] as const) {
      if (states[profile]?.id.startsWith('LARP-')) delete states[profile];
    }
  }
  writeSmsFile(data);
  return count - data.messages.length;
}
