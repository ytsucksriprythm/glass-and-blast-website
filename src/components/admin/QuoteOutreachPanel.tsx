'use client';

import { useEffect, useState } from 'react';
import type { QuoteWindow } from '@/lib/quoteOutreachTypes';

type Setup = { windows: QuoteWindow[]; enabled: boolean };
const dateTime = new Intl.DateTimeFormat('en-AU', {
  timeZone: 'Australia/Sydney', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit',
});

export default function QuoteOutreachPanel({ onWindows }: { onWindows: (windows: QuoteWindow[]) => void }) {
  const [open, setOpen] = useState(false);
  const [setup, setSetup] = useState<Setup | null>(null);
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    setError('');
    fetch('/api/admin/quote-outreach', { signal: controller.signal, cache: 'no-store' })
      .then(response => {
        if (!response.ok) throw new Error('Could not load quote availability.');
        return response.json();
      })
      .then((data: Setup) => {
        if (controller.signal.aborted) return;
        setSetup(data);
        onWindows(data.windows);
      })
      .catch(() => { if (!controller.signal.aborted) setError('Could not load quote availability. Close and reopen to retry.'); });
    return () => controller.abort();
  }, [open, onWindows]);

  async function update(command: { action: 'toggle'; enabled: boolean } | { action: 'add'; start: string; end: string } | { action: 'remove'; id: string }) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const response = await fetch('/api/admin/quote-outreach', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(command),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error ?? 'Could not save quote availability.');
      setSetup(data);
      onWindows(data.windows);
      if (command.action === 'add') { setStart(''); setEnd(''); }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not save quote availability.');
    } finally { setBusy(false); }
  }

  return <section className="crm-panel mb-4 rounded-xl px-4">
    <button type="button" aria-expanded={open} onClick={() => setOpen(value => !value)}
      className="flex min-h-11 w-full items-center justify-between gap-2 text-left text-sm font-semibold text-sky-200">
      Quote availability {setup && <span className="text-xs text-slate-300">{setup.enabled ? 'Auto-text on' : 'Auto-text off'}</span>}
    </button>
    {open && <div className="space-y-3 pb-4 text-sm text-slate-300">
      {error && <p role="alert" className="text-red-300">{error}</p>}
      {!setup && !error && <p role="status">Loading quote availability…</p>}
      {setup && <>
        <label className="flex min-h-11 items-center gap-2">
          <input type="checkbox" checked={setup.enabled} disabled={busy}
            onChange={event => void update({ action: 'toggle', enabled: event.target.checked })} />
          Automatically offer a free quote to new Facebook leads
        </label>
        <p>Offers use a free one-hour slot. Enter your availability in Canberra time.</p>
        <ul className="divide-y divide-white/10">
          {setup.windows.map(window => <li key={window.id} className="flex items-center justify-between gap-2">
            <span>{dateTime.format(new Date(window.start))} to {dateTime.format(new Date(window.end))}</span>
            <button type="button" disabled={busy} onClick={() => void update({ action: 'remove', id: window.id })}
              className="min-h-11 text-red-300">Remove</button>
          </li>)}
        </ul>
        <form className="grid gap-2 sm:grid-cols-2" onSubmit={event => {
          event.preventDefault();
          void update({ action: 'add', start, end });
        }}>
          <label className="min-w-0">Starts<input type="datetime-local" required value={start} onChange={event => setStart(event.target.value)} className="form-input w-full" /></label>
          <label className="min-w-0">Ends<input type="datetime-local" required value={end} onChange={event => setEnd(event.target.value)} className="form-input w-full" /></label>
          <button type="submit" disabled={busy} className="min-h-11 rounded-lg bg-sky-500 px-3 font-semibold text-navy-900 disabled:opacity-50 sm:justify-self-start">Add quote window</button>
        </form>
      </>}
    </div>}
  </section>;
}
