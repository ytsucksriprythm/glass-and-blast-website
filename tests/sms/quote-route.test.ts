import assert from 'node:assert/strict';
import test from 'node:test';
import { orderQuoteSlots } from '../../src/lib/quoteRoute';

function slot(day: number, hour: number) {
  const start = Date.UTC(2026, 11, day, hour - 11);
  return { start: new Date(start).toISOString(), end: new Date(start + 3600_000).toISOString() };
}

test('ranks slots by the detour between fixed stops on the earliest available Sydney day', () => {
  const morning = slot(14, 9);
  const afternoon = slot(14, 15);
  const tomorrow = slot(15, 9);
  const stops = [
    { ...slot(14, 8), suburb: 'Gungahlin' },
    { ...slot(14, 10), suburb: 'Franklin' },
    { ...slot(14, 14), suburb: 'Calwell' },
    { ...slot(14, 16), suburb: 'Calwell' },
    { ...slot(15, 10), suburb: 'Calwell' },
  ];
  assert.deepEqual(orderQuoteSlots([tomorrow, morning, afternoon], 'Calwell ACT 2905', stops),
    [afternoon, morning, tomorrow]);
  assert.deepEqual(orderQuoteSlots([tomorrow, afternoon, morning], '', stops),
    [morning, afternoon, tomorrow]);
});
