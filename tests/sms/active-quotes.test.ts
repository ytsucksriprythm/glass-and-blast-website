import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { emptyQuoteDraft } from '../../src/lib/quote';

test('active quotes control a job total and service scope through edits and deletions', async () => {
  const cwd = process.cwd();
  process.chdir(mkdtempSync(join(tmpdir(), 'gb-active-quotes-')));
  for (const env of ['DATABASE_URL', 'DATABASE_URL_UNPOOLED', 'POSTGRES_URL', 'POSTGRES_URL_NON_POOLING']) {
    delete process.env[env];
  }
  try {
    const { addBooking, createQuote, deleteQuote, getBookingById, setQuoteActive, updateBooking, updateQuote } = await import('../../src/lib/db');
    const job = await addBooking({
      name: 'Sample Customer', phone: '', email: '', address: '', suburb: '', notes: '',
      preferredDate: '', preferredTime: '', service: 'window-washing', propertyType: 'residential',
    });
    const draft = emptyQuoteDraft({
      fromName: '', fromTradingAs: '', fromAbn: '', fromAddress: '', fromEmail: '', fromPhone: '',
    }, '2026-12-13');
    const windows = await createQuote({
      ...draft, bookingId: job.id, amount: 120.45, services: ['window-washing-outside'],
      extras: ['flyscreen-repair'],
    });
    const pressure = await createQuote({
      ...draft, bookingId: job.id, amount: 79.75, services: ['pressure-washing'],
      otherLines: [{ id: '1', description: 'Driveway sealing', amount: 10 }, { id: '2', description: 'Discount', amount: -5 }],
    });
    assert.equal((await getBookingById(job.id))?.quoteAmount, 79.75);
    const both = await setQuoteActive(windows, true);
    assert.equal(both?.quoteAmount, 200.20);
    assert.deepEqual(new Set(both?.quotedServices), new Set([
      'Window Cleaning - Outside', 'Flyscreen Repair', 'Pressure Washing', 'Driveway sealing',
    ]));
    assert.equal((await updateBooking(job.id, { quoteAmount: 999 }))?.quoteAmount, 200.20);
    await updateQuote(pressure.id, { amount: 85, extras: ['gutter-cleaning'] });
    assert.equal((await getBookingById(job.id))?.quoteAmount, 205.45);
    assert.ok((await getBookingById(job.id))?.quotedServices?.includes('Gutter Cleaning'));
    await deleteQuote(windows.id);
    assert.equal((await getBookingById(job.id))?.quoteAmount, 85);
    const empty = await setQuoteActive(pressure, false);
    assert.equal(empty?.quoteAmount, 0);
    assert.deepEqual(empty?.quotedServices, []);
  } finally {
    process.chdir(cwd);
  }
});
