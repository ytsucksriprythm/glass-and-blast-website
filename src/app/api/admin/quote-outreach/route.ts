import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { isAdminAuthenticated } from '@/lib/auth';
import { getSettings, updateSettings } from '@/lib/db';
import { sydneyLocalToIso } from '@/lib/mcp/time';
import { QUOTE_SLOT_MS } from '@/lib/quoteOutreachTypes';

const input = z.discriminatedUnion('action', [
  z.object({ action: z.literal('toggle'), enabled: z.boolean() }),
  z.object({ action: z.literal('add'), start: z.string().max(16), end: z.string().max(16) }),
  z.object({ action: z.literal('remove'), id: z.string().uuid() }),
]);

export async function GET() {
  if (!await isAdminAuthenticated()) return NextResponse.json({ error: 'Sign in to manage quote availability.' }, { status: 401 });
  const settings = await getSettings();
  return NextResponse.json({ enabled: settings.quoteOutreachEnabledAt !== null, windows: settings.quoteWindows }, {
    headers: { 'Cache-Control': 'no-store' },
  });
}

export async function POST(request: Request) {
  if (!await isAdminAuthenticated()) return NextResponse.json({ error: 'Sign in to manage quote availability.' }, { status: 401 });
  const parsed = input.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'Invalid quote availability request.' }, { status: 400 });
  const command = parsed.data;
  const now = Date.now();
  const settings = await getSettings();
  const windows = settings.quoteWindows.filter(window => Date.parse(window.end) > now);
  if (command.action === 'toggle') {
    const enabledAt = command.enabled ? settings.quoteOutreachEnabledAt ?? now : null;
    await updateSettings({ quoteOutreachEnabledAt: enabledAt });
    return NextResponse.json({ enabled: enabledAt !== null, windows });
  }
  if (command.action === 'add') {
    const start = sydneyLocalToIso(command.start);
    const end = sydneyLocalToIso(command.end);
    const length = Date.parse(end ?? '') - Date.parse(start ?? '');
    if (!start || !end || Date.parse(start) <= now || length < QUOTE_SLOT_MS || length > 12 * QUOTE_SLOT_MS) {
      return NextResponse.json({ error: 'Choose a future window between 1 and 12 hours.' }, { status: 400 });
    }
    if (windows.length >= 30 || windows.some(window => window.start < end && window.end > start)) {
      return NextResponse.json({ error: 'Use up to 30 non-overlapping windows.' }, { status: 409 });
    }
    windows.push({ id: randomUUID(), start, end });
  } else {
    const index = windows.findIndex(window => window.id === command.id);
    if (index !== -1) windows.splice(index, 1);
  }
  windows.sort((a, b) => a.start.localeCompare(b.start));
  await updateSettings({ quoteWindows: windows });
  return NextResponse.json({ enabled: settings.quoteOutreachEnabledAt !== null, windows });
}
