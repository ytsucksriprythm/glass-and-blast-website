import type { Booking } from './db';

export function filterBookings(bookings: Booking[], searchParams: URLSearchParams) {
  const status = searchParams.get('status');
  const service = searchParams.get('service');
  const sort = searchParams.get('sort') ?? 'createdAt';
  const order = searchParams.get('order') ?? 'desc';
  const search = searchParams.get('search')?.toLowerCase() ?? '';

  let filtered = [...bookings];
  // Comma-separated = OR match across whatever's checked (multi-select
  // filter UI). 'facebook-lead-ad' is a synthetic status value that
  // actually matches on source, not status — see the Bookings tab filter.
  if (status && status !== 'all') {
    const statuses = status.split(',').filter(Boolean);
    filtered = filtered.filter(b => statuses.includes(b.status) || (statuses.includes('facebook-lead-ad') && b.source === 'facebook-lead-ad'));
  }
  if (service && service !== 'all') {
    const services = service.split(',').filter(Boolean);
    filtered = filtered.filter(b => (b.service ?? '').split(',').some(s => services.includes(s)));
  }
  if (search) filtered = filtered.filter(b =>
    b.name.toLowerCase().includes(search) ||
    b.email.toLowerCase().includes(search) ||
    b.phone.includes(search) ||
    b.address.toLowerCase().includes(search) ||
    b.suburb.toLowerCase().includes(search)
  );

  if (sort === 'sortOrder') {
    // Manual drag order (Bookings tab, select mode) — numeric, unset FLOATS
    // TO THE TOP. A booking only gets a sortOrder once someone drags it (or
    // anything else in the same view — a drag stamps the whole visible
    // list), so "unset" means "arrived after the last manual arrangement".
    // Sinking those to the bottom would bury every new lead (including
    // every incoming Facebook lead) below a manually-arranged block
    // forever; floating them to the top keeps "newest first" as the
    // default and lets a manual drag hold its position underneath. Two
    // unset rows must compare as a clean 0, not `Infinity - Infinity`
    // (= NaN, an invalid comparator return) — they then keep getBookings()'
    // underlying created_at DESC order via Array.sort's stability.
    filtered = [...filtered].sort((a, b) => {
      if (a.sortOrder == null && b.sortOrder == null) return 0;
      if (a.sortOrder == null) return -1;
      if (b.sortOrder == null) return 1;
      return a.sortOrder - b.sortOrder;
    });
  } else {
    filtered.sort((a, b) => {
      const av = a[sort as keyof typeof a] ?? '';
      const bv = b[sort as keyof typeof b] ?? '';
      return order === 'asc'
        ? String(av).localeCompare(String(bv))
        : String(bv).localeCompare(String(av));
    });
  }

  return filtered;
}
