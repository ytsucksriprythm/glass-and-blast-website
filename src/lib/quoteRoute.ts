import { actSuburbCentres } from './actSuburbCentres';

type Point = readonly [number, number];
type Slot = { start: string; end: string };
export type QuoteRouteStop = Slot & { suburb: string };

const sydneyDate = new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Sydney', dateStyle: 'short' });

function centre(suburb: string): Point | undefined {
  const name = suburb.toLowerCase().trim()
    .replace(/(?:[\s,]+act)?[\s,]+\d{4}$/, '').replace(/[\s,]+act$/, '').trim();
  const key = ['canberra', 'canberra city', 'civic'].includes(name) ? 'city' : name;
  return Object.hasOwn(actSuburbCentres, key) ? actSuburbCentres[key] : undefined;
}

function distance(a: Point, b: Point) {
  // Scale longitude for Canberra's latitude to compare local straight-line distances.
  return Math.hypot(a[0] - b[0], (a[1] - b[1]) * 0.816);
}

export function orderQuoteSlots<T extends Slot>(slots: T[], suburb: string, stops: QuoteRouteStop[]): T[] {
  const chronological = [...slots].sort((a, b) => a.start.localeCompare(b.start));
  const target = centre(suburb);
  if (!target || !stops.length) return chronological;

  const scored = chronological.map(slot => {
    const date = sydneyDate.format(new Date(slot.start));
    let previous: QuoteRouteStop | undefined;
    let next: QuoteRouteStop | undefined;
    for (const stop of stops) {
      if (sydneyDate.format(new Date(stop.start)) !== date) continue;
      if (stop.end <= slot.start && (!previous || stop.end > previous.end)) previous = stop;
      if (stop.start >= slot.end && (!next || stop.start < next.start)) next = stop;
    }
    const from = previous && centre(previous.suburb);
    const to = next && centre(next.suburb);
    const detour = (from ? distance(from, target) : 0) + (to ? distance(target, to) : 0)
      - (from && to ? distance(from, to) : 0);
    const gap = Math.min(
      from && previous ? Date.parse(slot.start) - Date.parse(previous.end) : Infinity,
      to && next ? Date.parse(next.start) - Date.parse(slot.end) : Infinity,
    );
    return { slot, date, detour: from || to ? Math.round(detour * 100_000) : Infinity, gap };
  });
  return scored.sort((a, b) => a.date === b.date
    ? a.detour - b.detour || a.gap - b.gap
    : a.slot.start.localeCompare(b.slot.start)).map(item => item.slot);
}
