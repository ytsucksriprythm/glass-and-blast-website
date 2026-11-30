'use client';

import { documentBusinessDefaults, documentPaymentDefaults } from '@/lib/documentDefaults';
import { useStaffProfile } from '@/components/admin/StaffSession';
import type { StaffProfile } from '@/lib/staff';

import DocumentSmsDialog from '@/components/admin/DocumentSmsDialog';

import CreatedBy from '@/components/admin/CreatedBy';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import toast from 'react-hot-toast';
import {
  Plus, Trash2, Check, Copy, ExternalLink, Send, BadgeCheck, Undo2, FileText, Search, X, ClipboardList, Eye, Link2, Sparkles, Banknote, Loader2, AlertTriangle,
} from 'lucide-react';
import {
  type Invoice, type InvoiceStatus, type InvoiceLineItem, type PaymentProfile, type BusinessProfile, type PaymentMethod,
  PAYMENT_METHOD_LABEL, SQUARE_SURCHARGE_PERCENT_FALLBACK, isInvoiceOverdue, addDays, cardTotal, computeTotals, money, longDate, addressesMatch,
  DEFAULT_PAYMENT_DUE_TERMS, paymentDueTermsDays, PAYMENT_DUE_TERMS_OPTIONS, cleanAmountInput, DISCOUNT_PRESETS,
} from '@/lib/invoice';
import type { AppSettings } from '@/lib/settings';
import type { Booking } from '@/lib/db';
import InvoicePreview, { type InvoicePreviewData } from '@/components/InvoicePreview';

const SERVICE_LABELS: Record<string, string> = {
  'window-washing': 'Window Cleaning',
  'pressure-washing': 'Pressure Washing',
  'flyscreen-repair': 'Flyscreen Repair',
  'solar-panel-cleaning': 'Solar Panel Cleaning',
  'both': 'Window & Pressure Washing',
  'other': 'Cleaning Service',
};
const serviceText = (s: string) =>
  (s ?? '').split(',').filter(Boolean).map(x => SERVICE_LABELS[x] ?? x).join(' + ') || 'Cleaning Service';

type ItemForm = { description: string; detail: string; serviceAddress: string; date: string; amount: string };

type Form = {
  isTaxInvoice: boolean;
  fromName: string; fromTradingAs: string; fromAbn: string; fromAddress: string; fromEmail: string; fromPhone: string;
  showFromAddress: boolean; // per-invoice toggle; tax invoices always show it regardless (enforced at save/render)
  billToName: string; billToLines: string;
  clientShow: boolean; clientName: string; clientTrn: string; clientFileNo: string; clientClaimRef: string;
  invoiceDate: string; serviceDate: string; dueDate: string;
  items: ItemForm[];
  notes: string;
  payAccountName: string; payBsb: string; payAccountNumber: string;
  cardPaymentUrl: string;
};

function todayStr(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function emptyItemForm(): ItemForm {
  return { description: '', detail: '', serviceAddress: '', date: '', amount: '' };
}

function fromInvoice(inv: Invoice): Form {
  return {
    isTaxInvoice: inv.isTaxInvoice,
    fromName: inv.fromName, fromTradingAs: inv.fromTradingAs, fromAbn: inv.fromAbn,
    fromAddress: inv.fromAddress, fromEmail: inv.fromEmail, fromPhone: inv.fromPhone,
    showFromAddress: inv.showFromAddress,
    billToName: inv.billToName, billToLines: inv.billToLines,
    clientShow: inv.client.show, clientName: inv.client.clientName, clientTrn: inv.client.trn,
    clientFileNo: inv.client.fileNo, clientClaimRef: inv.client.claimRef,
    invoiceDate: inv.invoiceDate, serviceDate: inv.serviceDate, dueDate: inv.dueDate,
    items: inv.items.length
      ? inv.items.map(it => ({ description: it.description, detail: it.detail, serviceAddress: it.serviceAddress, date: it.date, amount: it.amount ? String(it.amount) : '' }))
      : [emptyItemForm()],
    notes: inv.notes,
    cardPaymentUrl: inv.cardPaymentUrl ?? '',
    payAccountName: inv.payAccountName, payBsb: inv.payBsb, payAccountNumber: inv.payAccountNumber,
  };
}

// Auto-fill shape passed when creating an invoice from a booking. `dueDays`
// comes from that booking's most recent Quote (see PAYMENT_DUE_TERMS_OPTIONS
// in lib/invoice.ts) so the invoice's due date matches what was already
// promised on the quote — falls back to the business default when there's
// no quote (or the quote predates this field) to carry over.
export type InvoicePrefill = {
  billToName?: string;
  billToLines?: string;
  itemDescription?: string;
  itemDetail?: string;
  itemServiceAddress?: string;
  amount?: number | null;
  serviceDate?: string;
  bookingId?: string | null;
  dueDays?: number;
};

function blankForm(prefill: InvoicePrefill | undefined, staff: StaffProfile | null): Form {
  const t = todayStr();
  return {
    isTaxInvoice: false,
    ...documentBusinessDefaults(staff, []),
    showFromAddress: true,
    billToName: prefill?.billToName ?? '',
    billToLines: prefill?.billToLines ?? '',
    clientShow: false, clientName: '', clientTrn: '', clientFileNo: '', clientClaimRef: '',
    invoiceDate: t, serviceDate: prefill?.serviceDate || t,
    dueDate: addDays(t, prefill?.dueDays ?? paymentDueTermsDays(DEFAULT_PAYMENT_DUE_TERMS)),
    items: [{
      ...emptyItemForm(),
      description: prefill?.itemDescription ?? '',
      detail: prefill?.itemDetail ?? '',
      serviceAddress: prefill?.itemServiceAddress ?? '',
      date: prefill?.serviceDate ?? '',
      amount: prefill?.amount ? String(prefill.amount) : '',
    }],
    notes: 'Thank you for your business.',
    ...documentPaymentDefaults(staff, []),
    cardPaymentUrl: '',
  };
}

function toLineItems(items: ItemForm[]): InvoiceLineItem[] {
  return items.map(it => ({
    description: it.description.trim(),
    detail: it.detail.trim(),
    serviceAddress: it.serviceAddress.trim(),
    date: it.date,
    amount: Number(it.amount) || 0,
  }));
}

function Section({ title, children, right }: { title: string; children: React.ReactNode; right?: React.ReactNode }) {
  return (
    <div className="crm-panel p-4">
      <div className="flex items-center justify-between mb-3">
        <h3 className="text-white font-semibold text-sm">{title}</h3>
        {right}
      </div>
      {children}
    </div>
  );
}
function L({ children }: { children: React.ReactNode }) {
  return <label className="block text-slate-400 text-xs font-medium mb-1">{children}</label>;
}

const STATUS_LABEL: Record<InvoiceStatus, string> = { draft: 'Draft', sent: 'Sent', paid: 'Paid', cancelled: 'Cancelled' };
const STATUS_STYLE: Record<InvoiceStatus, string> = {
  draft: 'bg-slate-400/15 text-slate-300 border-slate-400/25',
  sent: 'bg-sky-400/15 text-sky-300 border-sky-400/25',
  paid: 'bg-emerald-400/15 text-emerald-300 border-emerald-400/25',
  cancelled: 'bg-red-400/15 text-red-300 border-red-400/25',
};

export default function InvoiceEditor({ initial, prefill, returnHref, onChanged, onDeleted }: { initial: Invoice | null; prefill?: InvoicePrefill; returnHref?: string; onChanged?: (invoice: Invoice) => void; onDeleted?: () => void }) {
  const router = useRouter();
  const staff = useStaffProfile();
  const [smsOpen, setSmsOpen] = useState(false);
  const [inv, setInv] = useState<Invoice | null>(initial);
  const [f, setF] = useState<Form>(initial ? fromInvoice(initial) : blankForm(prefill, staff));
  const [saving, setSaving] = useState(false);
  const [cancellationOpen, setCancellationOpen] = useState(false);
  const [cancellationMessage, setCancellationMessage] = useState('');
  const [replacementInvoiceId, setReplacementInvoiceId] = useState('');
  const [replacementOptions, setReplacementOptions] = useState<Invoice[] | null>(null);
  const [cancellationError, setCancellationError] = useState('');
  const [savingCancellation, setSavingCancellation] = useState(false);
  const [reminderBusy, setReminderBusy] = useState(false);
  const [tab, setTab] = useState<'edit' | 'preview'>('edit');
  // Linked bookings (multi). Linkage is the single source of truth on the invoice.
  const [linkedIds, setLinkedIds] = useState<string[]>(
    initial?.bookingIds?.length ? initial.bookingIds : (prefill?.bookingId ? [prefill.bookingId] : []),
  );

  // Payment profiles
  const [profiles, setProfiles] = useState<PaymentProfile[]>([]);
  const [newProfileOpen, setNewProfileOpen] = useState(false);
  const [newProfileName, setNewProfileName] = useState('');
  const [savingProfile, setSavingProfile] = useState(false);

  // Business-info profiles — same idea, for the "from" block
  const [businessProfiles, setBusinessProfiles] = useState<BusinessProfile[]>([]);
  const [newBusinessProfileOpen, setNewBusinessProfileOpen] = useState(false);
  const [newBusinessProfileName, setNewBusinessProfileName] = useState('');
  const [savingBusinessProfile, setSavingBusinessProfile] = useState(false);

  // Copy-from-booking picker
  const [pickerOpen, setPickerOpen] = useState(false);
  const [bookings, setBookings] = useState<Booking[] | null>(null);
  const [pickerSearch, setPickerSearch] = useState('');

  // Business-wide settings (/admin/settings) — gates the Square section below.
  const [settings, setSettings] = useState<AppSettings | null>(null);
  useEffect(() => {
    (async () => {
      try {
        const res = await fetch('/api/admin/settings');
        if (res.ok) setSettings(await res.json());
      } catch { /* Square section just stays hidden */ }
    })();
  }, []);

  useEffect(() => {
    (async () => {
      try {
        const res = await fetch('/api/admin/payment-profiles');
        if (res.ok) setProfiles(await res.json());
      } catch { /* selector just won't show presets */ }
    })();
  }, []);

  useEffect(() => {
    (async () => {
      try {
        const res = await fetch('/api/admin/business-profiles');
        if (res.ok) setBusinessProfiles(await res.json());
      } catch { /* selector just won't show presets */ }
    })();
  }, []);

  // For a brand-new invoice only: once settings + both profile lists have
  // loaded, seed the form from the first profile of each section (or leave it
  // blank) according to Settings -> Invoice autofill. Runs once — after the
  // admin starts editing, further profile changes shouldn't stomp their work.
  const seededAutofill = useRef(false);
  useEffect(() => {
    if (initial || seededAutofill.current) return;
    if (!settings || profiles.length === 0 || businessProfiles.length === 0) return;
    seededAutofill.current = true;
    setF(prev => {
      const next = { ...prev };
      Object.assign(next, documentBusinessDefaults(staff, businessProfiles, settings.autofillBusinessInfo),
        documentPaymentDefaults(staff, profiles, settings.autofillPaymentDetails));
      next.showFromAddress = settings.defaultShowAddressOnInvoice;
      return next;
    });
  }, [initial, settings, profiles, businessProfiles, staff]);

  // Load bookings up front so linked jobs render by name and address suggestions work.
  useEffect(() => {
    (async () => {
      try {
        const res = await fetch('/api/admin/bookings');
        const data = res.ok ? await res.json() : [];
        setBookings(Array.isArray(data) ? data : (data.bookings ?? []));
      } catch { setBookings([]); }
    })();
  }, []);

  const set = <K extends keyof Form>(k: K, v: Form[K]) => setF(prev => ({ ...prev, [k]: v }));
  const setItem = (i: number, k: keyof ItemForm, v: string) =>
    setF(prev => ({ ...prev, items: prev.items.map((it, idx) => idx === i ? { ...it, [k]: v } : it) }));
  const addItem = () => setF(prev => ({ ...prev, items: [...prev.items, emptyItemForm()] }));
  const addDiscount = (label: string, amount: number) =>
    setF(prev => ({ ...prev, items: [...prev.items, { ...emptyItemForm(), description: label, amount: String(amount) }] }));
  const removeItem = (i: number) =>
    setF(prev => ({ ...prev, items: prev.items.length > 1 ? prev.items.filter((_, idx) => idx !== i) : prev.items }));

  // Payment profile helpers
  const applyProfile = (p: PaymentProfile) =>
    setF(prev => ({ ...prev, payAccountName: p.accountName, payBsb: p.bsb, payAccountNumber: p.accountNumber }));
  const applyOther = () =>
    setF(prev => ({ ...prev, payAccountName: '', payBsb: '', payAccountNumber: '' }));
  const activeProfileId = profiles.find(p =>
    p.accountName === f.payAccountName && p.bsb === f.payBsb && p.accountNumber === f.payAccountNumber
  )?.id ?? null;
  const isOther = !activeProfileId && !f.payAccountName && !f.payBsb && !f.payAccountNumber;

  const saveNewProfile = async () => {
    const name = newProfileName.trim();
    if (!name) { toast.error('Give the profile a name'); return; }
    setSavingProfile(true);
    try {
      const res = await fetch('/api/admin/payment-profiles', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, accountName: f.payAccountName, bsb: f.payBsb, accountNumber: f.payAccountNumber }),
      });
      if (!res.ok) throw new Error((await res.json()).error || 'Failed');
      const created: PaymentProfile = await res.json();
      setProfiles(ps => [...ps, created]);
      setNewProfileOpen(false); setNewProfileName('');
      toast.success(`Saved profile "${created.name}"`);
    } catch (err) { toast.error(err instanceof Error ? err.message : 'Failed'); }
    finally { setSavingProfile(false); }
  };

  const deleteProfile = async (p: PaymentProfile) => {
    if (p.builtin) return;
    if (!window.confirm(`Delete payment profile "${p.name}"?`)) return;
    const res = await fetch(`/api/admin/payment-profiles/${p.id}`, { method: 'DELETE' });
    if (res.ok) { setProfiles(ps => ps.filter(x => x.id !== p.id)); toast.success('Profile deleted'); }
    else toast.error('Delete failed');
  };

  // Business-info profile helpers (same pattern as payment profiles above)
  const applyBusinessProfile = (p: BusinessProfile) =>
    setF(prev => ({ ...prev, fromName: p.fromName, fromTradingAs: p.fromTradingAs, fromAbn: p.fromAbn, fromAddress: p.fromAddress, fromEmail: p.fromEmail, fromPhone: p.fromPhone }));
  const applyOtherBusiness = () =>
    setF(prev => ({ ...prev, fromName: '', fromTradingAs: '', fromAbn: '', fromAddress: '', fromEmail: '', fromPhone: '' }));
  const activeBusinessProfileId = businessProfiles.find(p =>
    p.fromName === f.fromName && p.fromTradingAs === f.fromTradingAs && p.fromAbn === f.fromAbn &&
    p.fromAddress === f.fromAddress && p.fromEmail === f.fromEmail && p.fromPhone === f.fromPhone
  )?.id ?? null;
  const isOtherBusiness = !activeBusinessProfileId && !f.fromName && !f.fromTradingAs && !f.fromAbn && !f.fromAddress && !f.fromEmail && !f.fromPhone;

  const saveNewBusinessProfile = async () => {
    const name = newBusinessProfileName.trim();
    if (!name) { toast.error('Give the profile a name'); return; }
    setSavingBusinessProfile(true);
    try {
      const res = await fetch('/api/admin/business-profiles', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name, fromName: f.fromName, fromTradingAs: f.fromTradingAs, fromAbn: f.fromAbn,
          fromAddress: f.fromAddress, fromEmail: f.fromEmail, fromPhone: f.fromPhone,
        }),
      });
      if (!res.ok) throw new Error((await res.json()).error || 'Failed');
      const created: BusinessProfile = await res.json();
      setBusinessProfiles(ps => [...ps, created]);
      setNewBusinessProfileOpen(false); setNewBusinessProfileName('');
      toast.success(`Saved profile "${created.name}"`);
    } catch (err) { toast.error(err instanceof Error ? err.message : 'Failed'); }
    finally { setSavingBusinessProfile(false); }
  };

  const deleteBusinessProfile = async (p: BusinessProfile) => {
    if (p.builtin) return;
    if (!window.confirm(`Delete business profile "${p.name}"?`)) return;
    const res = await fetch(`/api/admin/business-profiles/${p.id}`, { method: 'DELETE' });
    if (res.ok) { setBusinessProfiles(ps => ps.filter(x => x.id !== p.id)); toast.success('Profile deleted'); }
    else toast.error('Delete failed');
  };

  // Copy-from-booking helpers
  const openPicker = () => setPickerOpen(true);
  const byId = (id: string) => (bookings ?? []).find(b => b.id === id) ?? null;
  const linkBooking = (id: string) => setLinkedIds(ids => ids.includes(id) ? ids : [...ids, id]);
  const unlinkBooking = (id: string) => setLinkedIds(ids => ids.filter(x => x !== id));
  const applyBooking = (b: Booking) => {
    const address = [b.address, b.suburb].filter(Boolean).join(', ');
    const validDate = /^\d{4}-\d{2}-\d{2}$/.test(b.preferredDate) ? b.preferredDate : '';
    setF(prev => ({
      ...prev,
      billToName: b.name || prev.billToName,
      billToLines: address || prev.billToLines,
      serviceDate: validDate || prev.serviceDate,
      items: prev.items.map((it, idx) => idx === 0 ? {
        ...it,
        description: serviceText(b.service),
        serviceAddress: address || it.serviceAddress,
        date: validDate || it.date,
        amount: (typeof b.quoteAmount === 'number' && b.quoteAmount > 0) ? String(b.quoteAmount) : it.amount,
      } : it),
    }));
    linkBooking(b.id);            // copying details also links the job
    setPickerOpen(false);
    setPickerSearch('');
    toast.success(`Copied + linked ${b.name}`);
  };
  const filteredBookings = (bookings ?? []).filter(b => {
    const q = pickerSearch.trim().toLowerCase();
    if (!q) return true;
    return [b.name, b.phone, b.address, b.suburb].filter(Boolean).join(' ').toLowerCase().includes(q);
  });

  // Address-primary auto-linking: bookings whose address matches the bill-to /
  // line-item service address and aren't linked yet. Matching is by address, not
  // name or amount (per spec).
  const invoiceAddresses = [f.billToLines, ...f.items.map(it => it.serviceAddress)].filter(Boolean);
  const suggestedBookings = (bookings ?? []).filter(b =>
    !linkedIds.includes(b.id) &&
    (b.address || b.suburb) &&
    invoiceAddresses.some(addr => addressesMatch(addr, [b.address, b.suburb].filter(Boolean).join(', '))),
  ).slice(0, 5);

  const lineItems = useMemo(() => toLineItems(f.items), [f.items]);
  const { subtotal, total } = useMemo(() => computeTotals(lineItems), [lineItems]);

  // Tax invoices always show the address, regardless of the stored toggle —
  // computed here rather than mutating f.showFromAddress so flipping "Tax
  // invoice" off doesn't silently wipe out what the admin had set.
  const effectiveShowFromAddress = f.isTaxInvoice || f.showFromAddress;

  const previewData: InvoicePreviewData = {
    number: inv?.number ?? 'GB####',
    isTaxInvoice: f.isTaxInvoice,
    fromName: f.fromName, fromTradingAs: f.fromTradingAs, fromAbn: f.fromAbn,
    fromAddress: f.fromAddress, fromEmail: f.fromEmail, fromPhone: f.fromPhone,
    showFromAddress: effectiveShowFromAddress,
    billToName: f.billToName, billToLines: f.billToLines,
    client: { show: f.clientShow, clientName: f.clientName, trn: f.clientTrn, fileNo: f.clientFileNo, claimRef: f.clientClaimRef },
    invoiceDate: f.invoiceDate, serviceDate: f.serviceDate, dueDate: f.dueDate,
    items: lineItems, subtotal, total,
    notes: f.notes,
    payAccountName: f.payAccountName, payBsb: f.payBsb, payAccountNumber: f.payAccountNumber,
    paid: inv?.status === 'paid',
    cancelled: inv?.status === 'cancelled',
    paymentMethod: inv?.paymentMethod ?? null,
    cardPayable: !f.cardPaymentUrl.trim() && !!settings?.squareCardPaymentsEnabled && !!inv?.squarePaymentLinkUrl,
    surchargePercent: settings?.squareSurchargePercent ?? SQUARE_SURCHARGE_PERCENT_FALLBACK,
  };

  const payload = () => ({
    isTaxInvoice: f.isTaxInvoice,
    fromName: f.fromName, fromTradingAs: f.fromTradingAs, fromAbn: f.fromAbn,
    fromAddress: f.fromAddress, fromEmail: f.fromEmail, fromPhone: f.fromPhone,
    showFromAddress: effectiveShowFromAddress,
    billToName: f.billToName, billToLines: f.billToLines,
    client: { show: f.clientShow, clientName: f.clientName, trn: f.clientTrn, fileNo: f.clientFileNo, claimRef: f.clientClaimRef },
    invoiceDate: f.invoiceDate, serviceDate: f.serviceDate, dueDate: f.dueDate,
    items: lineItems,
    notes: f.notes,
    ...(staff ? { cardPaymentUrl: f.cardPaymentUrl.trim() || null } : {}),
    payAccountName: f.payAccountName, payBsb: f.payBsb, payAccountNumber: f.payAccountNumber,
    bookingId: linkedIds[0] ?? null,
    bookingIds: linkedIds,
  });

  const [saveError, setSaveError] = useState("");
  const save = async () => {
    if (saving) return;
    setSaveError("");
    if (!f.billToName.trim() && !f.clientShow) { toast.error('Add who the invoice is billed to'); return; }
    if (lineItems.every(i => !i.description && !i.amount)) { toast.error('Add at least one line item'); return; }
    setSaving(true);
    try {
      if (inv) {
        const res = await fetch(`/api/admin/invoices/${inv.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload()) });
        if (res.status === 401) { router.push('/admin'); return; }
        if (!res.ok) throw new Error((await res.json()).error || 'Save failed');
        const updated: Invoice = await res.json();
        setInv(updated);
        onChanged?.(updated);
        toast.success('Invoice saved');
      } else {
        const res = await fetch('/api/admin/invoices', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload()) });
        if (res.status === 401) { router.push('/admin'); return; }
        if (!res.ok) throw new Error((await res.json()).error || 'Create failed');
        const created: Invoice = await res.json();
        toast.success(`Invoice ${created.number} created`);
        if (onChanged) { setInv(created); onChanged(created); }
        else router.replace("/admin/invoices/" + created.id + (returnHref ? "?from=" + encodeURIComponent(returnHref) : ""));
      }
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Save failed');
    } finally { setSaving(false); }
  };

  const setStatus = async (status: InvoiceStatus, paymentMethod?: PaymentMethod) => {
    if (!inv) return;
    const body: Record<string, unknown> = { status };
    if (paymentMethod) body.paymentMethod = paymentMethod;
    const res = await fetch(`/api/admin/invoices/${inv.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (res.ok) {
      const updated: Invoice = await res.json();
      setInv(updated);
      onChanged?.(updated);
      toast.success(status === 'paid' && paymentMethod ? `Marked paid: ${PAYMENT_METHOD_LABEL[paymentMethod].toLowerCase()}` : `Marked ${STATUS_LABEL[status].toLowerCase()}`);
    } else toast.error('Update failed');
  };

  async function openCancellation() {
    if (!inv) return;
    setCancellationMessage(inv.cancellationMessage ?? '');
    setReplacementInvoiceId(inv.replacementInvoiceId ?? '');
    setCancellationError('');
    setReplacementOptions(null);
    setCancellationOpen(true);
    try {
      const response = await fetch('/api/admin/invoices');
      if (!response.ok) throw new Error();
      const invoices: Invoice[] = await response.json();
      setReplacementOptions(invoices.filter(option => option.id !== inv.id && option.status !== 'cancelled'));
    } catch {
      setCancellationError('Could not load replacement invoices. Reopen this form to try again.');
    }
  }

  async function saveCancellation() {
    if (!inv || savingCancellation) return;
    setSavingCancellation(true);
    setCancellationError('');
    try {
      const response = await fetch(`/api/admin/invoices/${inv.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          status: 'cancelled',
          cancellationMessage,
          ...(replacementInvoiceId !== (inv.replacementInvoiceId ?? '') && {
            replacementInvoiceId: replacementInvoiceId || null,
          }),
        }),
      });
      if (!response.ok) throw new Error((await response.json()).error || 'Could not save cancellation');
      const updated: Invoice = await response.json();
      setInv(updated);
      onChanged?.(updated);
      setCancellationOpen(false);
      toast.success(inv.status === 'cancelled' ? 'Cancellation details saved' : 'Invoice cancelled');
    } catch (error) {
      setCancellationError(error instanceof Error ? error.message : 'Could not save cancellation');
    } finally {
      setSavingCancellation(false);
    }
  }

  async function toggleReminderHold() {
    if (!inv || reminderBusy) return;
    setReminderBusy(true);
    try {
      const response = await fetch(`/api/admin/invoices/${inv.id}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reminderHold: !inv.reminderHold }),
      });
      if (!response.ok) throw new Error('Could not change payment reminders.');
      const updated: Invoice = await response.json();
      setInv(updated);
      onChanged?.(updated);
      toast.success(updated.reminderHold ? 'Payment reminders paused' : 'Payment reminders resumed');
    } catch {
      toast.error('Could not change payment reminders.');
    } finally {
      setReminderBusy(false);
    }
  }

  const [squareBusy, setSquareBusy] = useState(false);
  const generateSquareLink = async () => {
    if (!inv) return;
    setSquareBusy(true);
    try {
      const res = await fetch(`/api/admin/invoices/${inv.id}/square-link`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed');
      setInv(data);
      toast.success('Square payment link ready');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not create Square link');
    } finally { setSquareBusy(false); }
  };
  const copySquareLink = async () => {
    if (!inv?.squarePaymentLinkUrl) return;
    try { await navigator.clipboard.writeText(inv.squarePaymentLinkUrl); toast.success('Link copied'); }
    catch { toast.error('Copy failed'); }
  };

  const remove = async () => {
    if (!inv) return;
    if (!window.confirm(`Delete invoice ${inv.number}? This cannot be undone.`)) return;
    const res = await fetch(`/api/admin/invoices/${inv.id}`, { method: 'DELETE' });
    if (res.ok) { toast.success('Invoice deleted'); if (onDeleted) onDeleted(); else router.push('/admin/invoices'); }
    else toast.error('Delete failed');
  };

  const publicUrl = inv ? `${typeof window !== 'undefined' ? window.location.origin : ''}/invoice/${inv.token}` : '';
  const copyLink = async () => {
    try { await navigator.clipboard.writeText(publicUrl); toast.success('Link copied'); }
    catch { toast.error('Copy failed'); }
  };

  const shareInvoice = async () => {
    if (!navigator.share) return copyLink();
    try {
      await navigator.share({ title: "Invoice " + inv?.number, url: publicUrl });
      toast.success("Invoice link shared");
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError")) toast.error("Could not share invoice.");
    }
  };

  return (
    <div className="max-w-6xl mx-auto">
      {inv && smsOpen && <DocumentSmsDialog target={{ kind: "invoice", id: inv.id, draft: inv.status === "draft" }} onClose={() => setSmsOpen(false)} onInvoiceApproved={invoice => { setInv(invoice); onChanged?.(invoice); }} />}
      {/* Share link + status (existing invoices) */}
      {inv && (
        <div className="mb-5 rounded-xl border border-sky-400/25 bg-sky-400/5 p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <span className={`inline-flex items-center px-2.5 py-1 rounded-lg text-xs font-semibold border ${STATUS_STYLE[inv.status]}`}>{STATUS_LABEL[inv.status]}</span>
              <span className="text-white font-semibold">{inv.number}</span>
              {isInvoiceOverdue(inv) && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold border border-red-400/30 bg-red-500/15 text-red-300" title={`Due ${longDate(inv.dueDate)}`}>
                  <AlertTriangle className="w-3 h-3" /> Overdue
                </span>
              )}
              {inv.status === 'paid' && inv.paymentMethod && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold border border-amber-400/25 bg-amber-400/10 text-amber-300">
                  {PAYMENT_METHOD_LABEL[inv.paymentMethod]}
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {inv.status !== 'sent' && inv.status !== 'cancelled' && <button onClick={() => setStatus('sent')} className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-white/15 text-slate-200 hover:border-sky-400/40 text-xs font-semibold cursor-pointer"><Send className="w-3.5 h-3.5" /> Mark sent</button>}
              {inv.status !== 'paid' && inv.status !== 'cancelled' && (
                <div className="relative">
                  <select
                    value=""
                    onChange={e => { const v = e.target.value as PaymentMethod; if (v) setStatus('paid', v); }}
                    className="appearance-none pl-7 pr-6 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-white/15 text-slate-200 hover:border-emerald-400/40 text-xs font-semibold cursor-pointer bg-navy-800"
                    title="Mark paid: choose how"
                  >
                    <option value="" disabled>Mark paid…</option>
                    <option value="bank_transfer">Bank transfer</option>
                    <option value="cash">Cash (in person)</option>
                    <option value="card">Card (in person)</option>
                    <option value="other">Other</option>
                  </select>
                  <BadgeCheck className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none text-slate-200" />
                </div>
              )}
              {inv.status !== 'draft' && inv.status !== 'cancelled' && <button onClick={() => setStatus('draft')} className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-white/15 text-slate-400 hover:text-white text-xs font-semibold cursor-pointer"><Undo2 className="w-3.5 h-3.5" /> Draft</button>}
              <button type="button" onClick={openCancellation} className="rounded-lg border border-red-400/30 px-3 py-1.5 text-xs font-semibold text-red-300 hover:bg-red-400/10">
                {inv.status === 'cancelled' ? 'Edit cancellation' : 'Cancel invoice'}
              </button>
            </div>
          </div>
          {cancellationOpen && (
            <form onSubmit={event => { event.preventDefault(); void saveCancellation(); }} className="mt-4 space-y-3 rounded-lg border border-red-400/25 p-4">
              <p className="text-sm text-slate-300">Customers will see a cancellation notice before opening the original invoice.</p>
              <label className="block text-sm text-slate-200">
                Message to customer (optional)
                <textarea className="form-input mt-1 w-full" rows={3} maxLength={2000}
                  value={cancellationMessage} onChange={event => setCancellationMessage(event.target.value)} />
              </label>
              <label className="block text-sm text-slate-200">
                Replacement invoice (optional)
                <select className="form-input mt-1 w-full" value={replacementInvoiceId}
                  onChange={event => setReplacementInvoiceId(event.target.value)} disabled={!replacementOptions}>
                  <option value="">No replacement invoice</option>
                  {replacementInvoiceId && !replacementOptions?.some(option => option.id === replacementInvoiceId) &&
                    <option value={replacementInvoiceId}>Current replacement invoice</option>}
                  {replacementOptions?.map(option => (
                    <option key={option.id} value={option.id}>{option.number} · {option.billToName || option.client.clientName} · {STATUS_LABEL[option.status]}</option>
                  ))}
                </select>
              </label>
              {cancellationError && <p role="alert" className="text-sm text-red-300">{cancellationError}</p>}
              <div className="flex flex-wrap gap-2">
                <button type="submit" disabled={savingCancellation} className="rounded-lg bg-red-700 px-3 py-2 text-sm font-semibold text-white disabled:opacity-50">
                  {savingCancellation ? 'Saving…' : inv.status === 'cancelled' ? 'Save cancellation details' : 'Confirm cancellation'}
                </button>
                <button type="button" onClick={() => setCancellationOpen(false)} disabled={savingCancellation} className="rounded-lg border border-white/15 px-3 py-2 text-sm text-slate-200">Close</button>
              </div>
            </form>
          )}
          <CreatedBy name={inv.createdBy} />
          {staff && !inv.ownerGuestId && inv.status === 'sent' && <button type="button" aria-pressed={!!inv.reminderHold}
            disabled={reminderBusy} onClick={() => void toggleReminderHold()}
            className="min-h-11 rounded-lg px-2 text-xs font-semibold text-amber-200 disabled:opacity-40">
            {inv.reminderHold ? 'Resume payment reminders' : 'Pause payment reminders'}
          </button>}
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <input readOnly value={publicUrl} aria-label="Invoice link" className="form-input w-full min-h-11 text-base sm:flex-1" onFocus={e => e.currentTarget.select()} />
            <button onClick={shareInvoice} className="min-h-11 rounded-lg bg-sky-500 px-3 font-semibold text-navy-900">Share invoice</button>
            {inv.status !== 'cancelled' && <button onClick={() => setSmsOpen(true)} className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-white/15 px-3 text-sm font-semibold text-sky-300"><Send className="size-4" /> Send via SMS</button>}
            <a href={publicUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 px-3 py-2.5 rounded-lg border border-white/15 text-slate-200 hover:text-white text-sm font-semibold cursor-pointer"><ExternalLink className="w-4 h-4" /> Open</a>
          </div>
          <p className="mt-2 text-slate-500 text-xs">{inv.status === 'cancelled'
            ? 'This link opens the cancellation notice.'
            : <>Send this link to the customer. They view the invoice and pay by bank transfer using reference <span className="text-sky-300 font-semibold">{inv.number}</span>.</>}</p>
          {inv.firstViewedAt ? (
            <p className="mt-2 inline-flex items-center gap-1.5 text-emerald-400 text-xs font-medium">
              <Eye className="w-3.5 h-3.5" /> Customer opened this{inv.viewCount > 1 ? ` ${inv.viewCount} times` : ''} · last {longDate(inv.lastViewedAt || inv.firstViewedAt)}
            </p>
          ) : (
            <p className="mt-2 inline-flex items-center gap-1.5 text-slate-500 text-xs">
              <Eye className="w-3.5 h-3.5" /> Not opened by the customer yet
            </p>
          )}

          {/* Square card payment (online checkout link) */}
          {!!settings?.squareCardPaymentsEnabled && inv.status !== 'paid' && inv.status !== 'cancelled' && (
            <div className="mt-4 pt-4 border-t border-white/10">
              {inv.squarePaidAt && (
                <div className="mb-3 rounded-lg border border-amber-400/25 bg-amber-400/10 p-3 flex flex-wrap items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-amber-300 text-xs font-semibold">
                    <Banknote className="w-3.5 h-3.5" /> Square says this was paid by card. Verify the money's in the account, then confirm.
                  </span>
                  <button onClick={() => setStatus('paid', 'card')} className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-white text-xs font-semibold cursor-pointer">
                    <BadgeCheck className="w-3.5 h-3.5" /> Confirm paid
                  </button>
                </div>
              )}
              {inv.squarePaymentLinkUrl ? (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <input readOnly value={inv.squarePaymentLinkUrl} className="form-input flex-1 min-w-[12rem] text-xs" onFocus={e => e.currentTarget.select()} />
                    <button onClick={copySquareLink} className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-white/15 text-slate-200 hover:text-white text-xs font-semibold cursor-pointer"><Copy className="w-3.5 h-3.5" /> Copy</button>
                    <a href={inv.squarePaymentLinkUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-white/15 text-slate-200 hover:text-white text-xs font-semibold cursor-pointer"><ExternalLink className="w-3.5 h-3.5" /> Open</a>
                    <button onClick={generateSquareLink} disabled={squareBusy} className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-white/15 text-slate-400 hover:text-white text-xs font-semibold cursor-pointer disabled:opacity-50">
                      {squareBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Banknote className="w-3.5 h-3.5" />} Regenerate
                    </button>
                  </div>
                  <p className="mt-2 text-slate-500 text-xs">
                    Card total incl. {settings?.squareSurchargePercent ?? SQUARE_SURCHARGE_PERCENT_FALLBACK}% surcharge: <span className="text-slate-300 font-semibold">{money(cardTotal(total, settings?.squareSurchargePercent))}</span>.
                    {inv.squareLinkAmount != null && Math.abs(inv.squareLinkAmount - cardTotal(total, settings?.squareSurchargePercent)) > 0.01 && (
                      <span className="text-amber-400"> Invoice total changed since this link was made. Hit Regenerate.</span>
                    )}
                  </p>
                </>
              ) : (
                <button onClick={generateSquareLink} disabled={squareBusy} className="inline-flex items-center gap-1.5 px-3 py-2.5 rounded-lg bg-sky-500 hover:bg-sky-400 disabled:opacity-50 text-white text-sm font-semibold cursor-pointer">
                  {squareBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Banknote className="w-4 h-4" />} Set up card payment (Square)
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {/* Mobile edit/preview tabs */}
      <div className="lg:hidden mb-4 grid grid-cols-2 gap-2">
        {(['edit', 'preview'] as const).map(t => (
          <button key={t} onClick={() => setTab(t)} className={`py-2.5 rounded-lg text-sm font-semibold border transition-colors cursor-pointer ${tab === t ? 'border-sky-400 bg-sky-400/15 text-white' : 'border-white/10 text-slate-400'}`}>
            {t === 'edit' ? 'Edit' : 'Preview'}
          </button>
        ))}
      </div>

      <div className="grid lg:grid-cols-2 gap-6 items-start">
        {/* ── Form ── */}
        <div className={`space-y-4 ${tab === 'edit' ? '' : 'hidden lg:block'}`}>
          <Section title="Bill to">
            <div className="space-y-3">
              <div><L>Name / business</L><input className="form-input text-base sm:text-sm" value={f.billToName} onChange={e => set('billToName', e.target.value)} placeholder="Customer or organisation" /></div>
              <div><L>Extra lines (optional)</L><textarea className="form-input text-base sm:text-sm resize-none" rows={2} value={f.billToLines} onChange={e => set('billToLines', e.target.value)} placeholder="Attn / program / address" /></div>
            </div>
          </Section>

          <Section title="Client details" right={
            <button type="button" onClick={() => set('clientShow', !f.clientShow)} className={`text-xs font-semibold cursor-pointer ${f.clientShow ? 'text-sky-400' : 'text-slate-500'}`}>{f.clientShow ? 'Shown' : 'Hidden'}</button>
          }>
            <p className="text-xs text-slate-500 mb-3">Optional block for government / DVA jobs. Leave hidden for normal customers.</p>
            {f.clientShow && (
              <div className="grid grid-cols-2 gap-3">
                <div><L>Client name</L><input className="form-input text-base sm:text-sm" value={f.clientName} onChange={e => set('clientName', e.target.value)} /></div>
                <div><L>TRN</L><input className="form-input text-base sm:text-sm" value={f.clientTrn} onChange={e => set('clientTrn', e.target.value)} /></div>
                <div><L>File no.</L><input className="form-input text-base sm:text-sm" value={f.clientFileNo} onChange={e => set('clientFileNo', e.target.value)} /></div>
                <div><L>Claim reference</L><input className="form-input text-base sm:text-sm" value={f.clientClaimRef} onChange={e => set('clientClaimRef', e.target.value)} /></div>
              </div>
            )}
          </Section>

          <Section title="Line items" right={
            <span className="text-xs text-slate-400">Subtotal <span className="text-white font-semibold">{money(subtotal)}</span></span>
          }>
            <div className="space-y-3">
              {f.items.map((it, i) => (
                <div key={i} className="rounded-lg border border-white/10 bg-white/[0.02] p-3">
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-xs text-slate-500">Item {i + 1}</span>
                    <button type="button" onClick={() => removeItem(i)} disabled={f.items.length <= 1} className="text-slate-500 hover:text-red-400 disabled:opacity-30 cursor-pointer disabled:cursor-not-allowed"><Trash2 className="w-4 h-4" /></button>
                  </div>
                  <div className="space-y-2">
                    <input className="form-input text-base sm:text-sm" placeholder="Description (e.g. Window Cleaning)" value={it.description} onChange={e => setItem(i, 'description', e.target.value)} />
                    <textarea className="form-input text-base sm:text-sm resize-none" rows={2} placeholder="Detail (optional)" value={it.detail} onChange={e => setItem(i, 'detail', e.target.value)} />
                    <input className="form-input text-base sm:text-sm" placeholder="Service address (optional)" value={it.serviceAddress} onChange={e => setItem(i, 'serviceAddress', e.target.value)} />
                    <div className="grid grid-cols-2 gap-2">
                      <div><L>Date</L><input type="date" className="form-input text-base sm:text-sm" value={it.date} onChange={e => setItem(i, 'date', e.target.value)} /></div>
                      <div><L>Amount ($)</L><input inputMode="text" className={`form-input text-base sm:text-sm ${it.amount.startsWith('-') ? 'text-emerald-300' : ''}`} placeholder="0.00 (use - for a discount)" value={it.amount} onChange={e => setItem(i, 'amount', cleanAmountInput(e.target.value))} /></div>
                    </div>
                  </div>
                </div>
              ))}
              <button type="button" onClick={addItem} className="w-full inline-flex items-center justify-center gap-2 px-3 py-2.5 rounded-lg border border-dashed border-white/15 text-slate-300 hover:border-sky-400/40 hover:text-white text-sm font-semibold cursor-pointer"><Plus className="w-4 h-4" /> Add item</button>
              <div className="flex flex-wrap gap-1.5">
                {DISCOUNT_PRESETS.map(d => (
                  <button key={d.label} type="button" onClick={() => addDiscount(d.label, d.amount)} className="px-2.5 py-1 rounded-md border border-emerald-400/30 text-xs text-emerald-300 hover:bg-emerald-400/10 cursor-pointer">
                    + {d.label} ({money(d.amount)})
                  </button>
                ))}
              </div>
            </div>
          </Section>

          <div className="flex justify-between rounded-lg border border-white/10 p-3 font-semibold text-white"><span>Total</span><span>{money(lineItems.reduce((sum, item) => sum + item.amount, 0))}</span></div>

          <details className="rounded-xl border border-white/10">
            <summary className="min-h-11 cursor-pointer p-3 font-semibold text-slate-200">Invoice options</summary>
            <div className="space-y-4 px-3 pb-3">
          <button type="button" onClick={openPicker} className="w-full inline-flex items-center justify-center gap-2 px-4 py-3 rounded-lg border border-dashed border-sky-400/40 bg-sky-400/5 text-sky-300 hover:bg-sky-400/10 text-sm font-semibold cursor-pointer">
            <ClipboardList className="w-4 h-4" /> Copy details from a booking
          </button>

          <Section title="Linked jobs" right={
            <span className="text-xs text-slate-400">{linkedIds.length} linked</span>
          }>
            <p className="text-xs text-slate-500 mb-3">Connect this invoice to one or more bookings. When it&apos;s marked paid, every linked job is marked paid too.</p>
            {linkedIds.length === 0 ? (
              <div className="text-slate-500 text-sm">No jobs linked yet.</div>
            ) : (
              <div className="space-y-2">
                {linkedIds.map(id => {
                  const b = byId(id);
                  return (
                    <div key={id} className="flex items-center gap-2 rounded-lg border border-sky-400/20 bg-sky-400/5 px-3 py-2">
                      <Link2 className="w-3.5 h-3.5 text-sky-400 flex-shrink-0" />
                      <div className="min-w-0 flex-1">
                        <div className="text-white text-sm truncate">{b?.name ?? id}</div>
                        {b && <div className="text-slate-500 text-xs truncate">{[serviceText(b.service), [b.address, b.suburb].filter(Boolean).join(', ')].filter(Boolean).join(' · ')}</div>}
                      </div>
                      <button type="button" onClick={() => unlinkBooking(id)} title="Unlink" className="text-slate-500 hover:text-red-400 cursor-pointer"><X className="w-4 h-4" /></button>
                    </div>
                  );
                })}
              </div>
            )}
            {suggestedBookings.length > 0 && (
              <div className="mt-3">
                <div className="text-xs text-slate-400 mb-1.5 inline-flex items-center gap-1"><Sparkles className="w-3.5 h-3.5 text-amber-400" /> Suggested by address</div>
                <div className="flex flex-wrap gap-2">
                  {suggestedBookings.map(b => (
                    <button key={b.id} type="button" onClick={() => linkBooking(b.id)} className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-amber-400/30 bg-amber-400/5 text-amber-200 hover:bg-amber-400/10 text-xs font-medium cursor-pointer">
                      <Plus className="w-3 h-3" /> {b.name}
                    </button>
                  ))}
                </div>
              </div>
            )}
            <button type="button" onClick={openPicker} className="mt-3 w-full inline-flex items-center justify-center gap-2 px-3 py-2.5 rounded-lg border border-dashed border-white/15 text-slate-300 hover:border-sky-400/40 hover:text-white text-sm font-semibold cursor-pointer">
              <Plus className="w-4 h-4" /> Link a booking
            </button>
          </Section>

          <Section title="Invoice type">
            <div className="grid grid-cols-2 gap-2">
              <button type="button" onClick={() => set('isTaxInvoice', false)} className={`px-3 py-2.5 rounded-lg border text-sm font-medium cursor-pointer ${!f.isTaxInvoice ? 'border-sky-400 bg-sky-400/15 text-white' : 'border-white/10 text-slate-300'}`}>Invoice</button>
              <button type="button" onClick={() => set('isTaxInvoice', true)} className={`px-3 py-2.5 rounded-lg border text-sm font-medium cursor-pointer ${f.isTaxInvoice ? 'border-sky-400 bg-sky-400/15 text-white' : 'border-white/10 text-slate-300'}`}>Tax Invoice</button>
            </div>
            <p className="mt-2 text-xs text-slate-500">{f.isTaxInvoice ? 'Only use "Tax Invoice" if a client requires it, you’re not registered for GST.' : 'Compliant default: you’re not registered for GST, so this is titled "Invoice".'}</p>
          </Section>

          <Section title="Dates">
            <div className="grid grid-cols-3 gap-3">
              <div><L>Invoice date</L><input type="date" className="form-input text-base sm:text-sm" value={f.invoiceDate} onChange={e => { set('invoiceDate', e.target.value); }} /></div>
              <div><L>Service date</L><input type="date" className="form-input text-base sm:text-sm" value={f.serviceDate} onChange={e => set('serviceDate', e.target.value)} /></div>
              <div><L>Due date</L><input type="date" className="form-input text-base sm:text-sm" value={f.dueDate} onChange={e => set('dueDate', e.target.value)} /></div>
            </div>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {PAYMENT_DUE_TERMS_OPTIONS.map(o => (
                <button key={o.key} type="button" onClick={() => set('dueDate', addDays(f.invoiceDate, o.days))} className="px-2.5 py-1 rounded-md border border-white/10 text-xs text-slate-400 hover:text-sky-300 hover:border-sky-400/40 cursor-pointer">
                  {o.label}
                </button>
              ))}
            </div>
          </Section>

          <Section title="Footer note">
            <input className="form-input text-base sm:text-sm" value={f.notes} onChange={e => set('notes', e.target.value)} placeholder="Thank you for your business." />
          </Section>

          <Section title="Payment details">
            {profiles.length > 1 && <p className="text-xs text-slate-500 mb-2">Pick who gets paid. Fields below stay editable for one-offs.</p>}
            {profiles.length > 1 && (
              <div className="flex flex-wrap gap-2">
                {profiles.map(p => {
                  const on = activeProfileId === p.id;
                  return (
                    <span key={p.id} className={`inline-flex items-center rounded-lg border text-sm font-medium ${on ? 'border-sky-400 bg-sky-400/15 text-white' : 'border-white/10 text-slate-300'}`}>
                      <button type="button" onClick={() => applyProfile(p)} className="pl-3 pr-2 py-2 cursor-pointer">{p.name}</button>
                      {!p.builtin && (
                        <button type="button" onClick={() => deleteProfile(p)} title="Delete profile" className="pr-2 text-slate-500 hover:text-red-400 cursor-pointer"><X className="w-3.5 h-3.5" /></button>
                      )}
                    </span>
                  );
                })}
                <button type="button" onClick={applyOther} className={`px-3 py-2 rounded-lg border text-sm font-medium cursor-pointer ${isOther ? 'border-sky-400 bg-sky-400/15 text-white' : 'border-white/10 text-slate-300'}`}>Other</button>
                <button type="button" onClick={() => setNewProfileOpen(v => !v)} className="inline-flex items-center gap-1 px-3 py-2 rounded-lg border border-dashed border-white/15 text-slate-300 hover:text-white text-sm font-medium cursor-pointer"><Plus className="w-3.5 h-3.5" /> New profile</button>
              </div>
            )}

            {newProfileOpen && profiles.length > 1 && (
              <div className="mt-3 rounded-lg border border-sky-400/30 bg-sky-400/5 p-3">
                <p className="text-xs text-slate-400 mb-2">Set the account fields below, then name and save them as a reusable profile.</p>
                <div className="flex items-center gap-2">
                  <input className="form-input text-base sm:text-sm flex-1" placeholder="Profile name (e.g. Liam)" value={newProfileName} onChange={e => setNewProfileName(e.target.value)} />
                  <button onClick={saveNewProfile} disabled={savingProfile} className="px-3 py-2.5 rounded-lg bg-sky-500 hover:bg-sky-400 disabled:opacity-50 text-white text-sm font-semibold cursor-pointer whitespace-nowrap">Save profile</button>
                  <button onClick={() => { setNewProfileOpen(false); setNewProfileName(''); }} className="p-2.5 text-slate-400 hover:text-white cursor-pointer"><X className="w-4 h-4" /></button>
                </div>
              </div>
            )}

            <div className={`grid grid-cols-3 gap-3 ${profiles.length > 1 ? 'mt-3' : ''}`}>
              <div><L>Account name</L><input className="form-input text-base sm:text-sm" value={f.payAccountName} onChange={e => set('payAccountName', e.target.value)} /></div>
              <div><L>BSB</L><input className="form-input text-base sm:text-sm" value={f.payBsb} onChange={e => set('payBsb', e.target.value)} /></div>
              <div><L>Account no.</L><input className="form-input text-base sm:text-sm" value={f.payAccountNumber} onChange={e => set('payAccountNumber', e.target.value)} /></div>
            </div>
            {staff && (
              <label className="mt-3 block text-xs font-medium text-slate-300">
                Card payment link (optional)
                <input type="url" className="form-input mt-1 text-base sm:text-sm" value={f.cardPaymentUrl}
                  onChange={e => set('cardPaymentUrl', e.target.value)} placeholder="https://" />
              </label>
            )}
          </Section>

          <Section title="Business details (from)">
            {businessProfiles.length > 0 && <p className="text-xs text-slate-500 mb-2">Pick which identity this invoice is from. Fields below stay editable for one-offs.</p>}
            {businessProfiles.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {businessProfiles.map(p => {
                  const on = activeBusinessProfileId === p.id;
                  return (
                    <span key={p.id} className={`inline-flex items-center rounded-lg border text-sm font-medium ${on ? 'border-sky-400 bg-sky-400/15 text-white' : 'border-white/10 text-slate-300'}`}>
                      <button type="button" onClick={() => applyBusinessProfile(p)} className="pl-3 pr-2 py-2 cursor-pointer">{p.name}</button>
                      {!p.builtin && (
                        <button type="button" onClick={() => deleteBusinessProfile(p)} title="Delete profile" className="pr-2 text-slate-500 hover:text-red-400 cursor-pointer"><X className="w-3.5 h-3.5" /></button>
                      )}
                    </span>
                  );
                })}
                <button type="button" onClick={applyOtherBusiness} className={`px-3 py-2 rounded-lg border text-sm font-medium cursor-pointer ${isOtherBusiness ? 'border-sky-400 bg-sky-400/15 text-white' : 'border-white/10 text-slate-300'}`}>Other</button>
                <button type="button" onClick={() => setNewBusinessProfileOpen(v => !v)} className="inline-flex items-center gap-1 px-3 py-2 rounded-lg border border-dashed border-white/15 text-slate-300 hover:text-white text-sm font-medium cursor-pointer"><Plus className="w-3.5 h-3.5" /> New profile</button>
              </div>
            )}

            {newBusinessProfileOpen && businessProfiles.length > 0 && (
              <div className="mt-3 rounded-lg border border-sky-400/30 bg-sky-400/5 p-3">
                <p className="text-xs text-slate-400 mb-2">Set the fields below, then name and save them as a reusable profile.</p>
                <div className="flex items-center gap-2">
                  <input className="form-input text-base sm:text-sm flex-1" placeholder="Profile name (e.g. Liam)" value={newBusinessProfileName} onChange={e => setNewBusinessProfileName(e.target.value)} />
                  <button onClick={saveNewBusinessProfile} disabled={savingBusinessProfile} className="px-3 py-2.5 rounded-lg bg-sky-500 hover:bg-sky-400 disabled:opacity-50 text-white text-sm font-semibold cursor-pointer whitespace-nowrap">Save profile</button>
                  <button onClick={() => { setNewBusinessProfileOpen(false); setNewBusinessProfileName(''); }} className="p-2.5 text-slate-400 hover:text-white cursor-pointer"><X className="w-4 h-4" /></button>
                </div>
              </div>
            )}

            {/* Field order matches how they render on the actual invoice's From block. */}
            <div className={`grid grid-cols-2 gap-3 ${businessProfiles.length > 0 ? 'mt-3' : ''}`}>
              <div><L>Your name</L><input className="form-input text-base sm:text-sm" value={f.fromName} onChange={e => set('fromName', e.target.value)} /></div>
              <div><L>Trading as</L><input className="form-input text-base sm:text-sm" value={f.fromTradingAs} onChange={e => set('fromTradingAs', e.target.value)} /></div>
              <div className="col-span-2"><L>ABN</L><input className="form-input text-base sm:text-sm" value={f.fromAbn} onChange={e => set('fromAbn', e.target.value)} /></div>
              <div className="col-span-2">
                <div className="flex items-center justify-between mb-1">
                  <span className="block text-slate-400 text-xs font-medium">Address</span>
                  <label className={`inline-flex items-center gap-1.5 text-xs ${f.isTaxInvoice ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'}`} title={f.isTaxInvoice ? 'Tax invoices always show the business address' : 'Show the business address on this invoice'}>
                    <input
                      type="checkbox"
                      checked={effectiveShowFromAddress}
                      disabled={f.isTaxInvoice}
                      onChange={e => set('showFromAddress', e.target.checked)}
                      className="appearance-none w-3.5 h-3.5 rounded border border-white/25 bg-white/10 checked:bg-sky-500 checked:border-sky-500 cursor-pointer disabled:cursor-not-allowed relative before:content-['✓'] before:absolute before:inset-0 before:flex before:items-center before:justify-center before:text-[9px] before:leading-none before:text-white before:opacity-0 checked:before:opacity-100"
                    />
                    <span className="text-slate-400">{f.isTaxInvoice ? 'Always shown on tax invoices' : 'Show on invoice'}</span>
                  </label>
                </div>
                <input className="form-input text-base sm:text-sm" value={f.fromAddress} onChange={e => set('fromAddress', e.target.value)} />
              </div>
              <div><L>Email</L><input className="form-input text-base sm:text-sm" value={f.fromEmail} onChange={e => set('fromEmail', e.target.value)} /></div>
              <div><L>Phone</L><input className="form-input text-base sm:text-sm" value={f.fromPhone} onChange={e => set('fromPhone', e.target.value)} /></div>
            </div>
          </Section>

            </div>
          </details>

          {saveError && <p role="alert" className="text-sm text-red-300">{saveError}</p>}
          <div className="sticky bottom-0 z-20 flex items-center gap-3 border-t border-white/10 bg-navy-900 pt-3 lg:static lg:border-0" style={{ paddingBottom: "calc(0.75rem + env(safe-area-inset-bottom))" }}>
            <button onClick={save} disabled={saving} className="flex-1 inline-flex items-center justify-center gap-2 py-3 bg-sky-500 hover:bg-sky-400 disabled:opacity-50 text-white font-semibold rounded-lg cursor-pointer">
              {saving ? <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" /> : <Check className="w-4 h-4" />}
              {inv ? 'Save changes' : 'Create invoice'}
            </button>
            {inv && <button onClick={remove} className="px-4 py-3 rounded-lg border border-white/10 text-red-400 hover:border-red-400/40 cursor-pointer"><Trash2 className="w-4 h-4" /></button>}
          </div>
        </div>

        {/* ── Live preview ── */}
        <div className={`lg:sticky lg:top-4 ${tab === 'preview' ? '' : 'hidden lg:block'}`}>
          <div className="flex items-center gap-2 mb-2 text-slate-500 text-xs"><FileText className="w-3.5 h-3.5" /> Live preview</div>
          <div className="rounded-xl overflow-hidden ring-1 ring-white/10 shadow-xl">
            <InvoicePreview invoice={previewData} />
          </div>
        </div>
      </div>

      {/* Copy-from-booking picker */}
      {pickerOpen && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/60 sm:p-4" onClick={() => setPickerOpen(false)}>
          <div className="bg-navy-800 border border-white/10 rounded-t-2xl sm:rounded-2xl w-full sm:max-w-lg max-h-[85svh] flex flex-col" onClick={e => e.stopPropagation()}>
            <div className="p-4 border-b border-white/10 flex items-center justify-between">
              <h3 className="text-white font-semibold flex items-center gap-2"><ClipboardList className="w-4 h-4 text-sky-400" /> Copy from a booking</h3>
              <button onClick={() => setPickerOpen(false)} className="text-slate-400 hover:text-white cursor-pointer"><X className="w-5 h-5" /></button>
            </div>
            <div className="p-3 border-b border-white/5">
              <div className="relative">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-500" />
                <input autoFocus className="form-input text-base sm:text-sm pl-9" placeholder="Search name, phone, address…" value={pickerSearch} onChange={e => setPickerSearch(e.target.value)} />
              </div>
            </div>
            <div className="overflow-y-auto p-2" style={{ paddingBottom: 'calc(0.5rem + env(safe-area-inset-bottom))' }}>
              {bookings === null ? (
                <div className="p-6 text-center text-slate-500 text-sm">Loading…</div>
              ) : filteredBookings.length === 0 ? (
                <div className="p-6 text-center text-slate-500 text-sm">No bookings found.</div>
              ) : filteredBookings.map(b => (
                <button key={b.id} onClick={() => applyBooking(b)} className="w-full text-left p-3 rounded-lg hover:bg-white/5 active:bg-white/10 cursor-pointer">
                  <div className="text-white text-sm font-medium">{b.name}</div>
                  <div className="text-slate-500 text-xs mt-0.5 truncate">{[serviceText(b.service), [b.address, b.suburb].filter(Boolean).join(', ')].filter(Boolean).join(' · ')}</div>
                  {typeof b.quoteAmount === 'number' && b.quoteAmount > 0 && <div className="text-sky-400 text-xs mt-0.5">{money(b.quoteAmount)}</div>}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
