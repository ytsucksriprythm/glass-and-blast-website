import type { Booking } from './db';
import type { StaffProfile } from './staff';
import { filterBookings } from './bookingFilters';

const listUrl = '/api/admin/bookings?';
const snapshotLifetime = 8 * 60 * 60_000;
type Snapshot<T> = { data: T; savedAt: number };
type Read<T> = Snapshot<T> & { stale: boolean };
const snapshots = new Map<string, Snapshot<unknown>>();

export class BookingReadError extends Error {
  constructor(public status: number) { super('Bookings could not be loaded.'); }
}

export function clearBookingReads() { snapshots.clear(); }

function cached<T>(profile: StaffProfile | null, url: string) {
  if (!profile) return;
  const snapshot = snapshots.get(profile + ':' + url) as Snapshot<T> | undefined;
  if (snapshot && Date.now() - snapshot.savedAt < snapshotLifetime) return snapshot;
}

async function read<T>(url: string, profile: StaffProfile | null, valid: (data: unknown) => data is T,
  fallback: () => Snapshot<T> | undefined, signal?: AbortSignal): Promise<Read<T>> {
  let failure: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.throwIfAborted();
    signal?.addEventListener('abort', abort, { once: true });
    const timeout = setTimeout(abort, 18_000);
    try {
      const response = await fetch(url, { signal: controller.signal, cache: 'no-store' });
      if (!response.ok) throw new BookingReadError(response.status);
      const data: unknown = await response.json();
      if (!valid(data)) throw new BookingReadError(502);
      signal?.throwIfAborted();
      const result = { data, savedAt: Date.now(), stale: false };
      if (profile) {
        const key = profile + ':' + url;
        snapshots.delete(key);
        if (snapshots.size >= 24) snapshots.delete(snapshots.keys().next().value!);
        snapshots.set(key, result);
      }
      return result;
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof BookingReadError && error.status < 500 && ![408, 429].includes(error.status)) {
        if ([401, 403].includes(error.status)) clearBookingReads();
        throw error;
      }
      failure = error;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) break;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
    }
  }
  const snapshot = cached<T>(profile, url) ?? fallback();
  if (snapshot) return { ...snapshot, stale: true };
  throw failure;
}

const isBooking = (data: unknown): data is Booking =>
  !!data && typeof data === 'object' && 'id' in data && typeof data.id === 'string';
const isList = (data: unknown): data is Booking[] => Array.isArray(data) && data.every(isBooking);
const isCalendar = (data: unknown): data is { bookings: Booking[] } =>
  !!data && typeof data === 'object' && 'bookings' in data && isList(data.bookings);

export function readBookingList(params: URLSearchParams, profile: StaffProfile | null, signal?: AbortSignal) {
  const unfiltered = !params.get('search') && ['status', 'service'].every(key =>
    !params.get(key) || params.get(key) === 'all');
  if (unfiltered) {
    return read(listUrl, profile, isList, () => undefined, signal)
      .then(result => ({ ...result, data: filterBookings(result.data, params) }));
  }
  return read(listUrl + params, profile, isList, () => {
    const full = cached<Booking[]>(profile, listUrl);
    return full && { ...full, data: filterBookings(full.data, params) };
  }, signal);
}

export function readCalendar(start: string, end: string, profile: StaffProfile | null, signal?: AbortSignal) {
  const query = new URLSearchParams({ start, end });
  return read('/api/admin/calendar?' + query, profile, isCalendar, () => {
    const full = cached<Booking[]>(profile, listUrl);
    return full && { ...full, data: { bookings: full.data.filter(booking => {
      const slot = Date.parse(booking.scheduledAt ?? '');
      return slot >= Date.parse(start) && slot < Date.parse(end);
    }) } };
  }, signal);
}

export function readBooking(id: string, profile: StaffProfile | null, signal?: AbortSignal) {
  return read('/api/admin/bookings/' + encodeURIComponent(id), profile, isBooking, () => {
    if (!profile) return;
    for (const [key, snapshot] of [...snapshots].reverse()) {
      if (!key.startsWith(profile + ':') || Date.now() - snapshot.savedAt >= snapshotLifetime) continue;
      const rows = isList(snapshot.data) ? snapshot.data : isCalendar(snapshot.data) ? snapshot.data.bookings : [];
      const booking = rows.find(row => row.id === id);
      if (booking) return { data: booking, savedAt: snapshot.savedAt };
    }
  }, signal);
}
