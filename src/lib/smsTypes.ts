import type { QuoteOffer } from './quoteOutreachTypes';
import { STAFF_PROFILES, type StaffProfile } from './staff';

export const SMS_READ_EVENT = 'crm:sms-read';
export const SMS_SENT_EVENT = 'crm:sms-sent';

export type SmsReadState = Partial<Record<StaffProfile, { id: string; createdAt: string; readAt: string }>>;
export type SmsReadReceipt = { profile: StaffProfile; source: 'crm' | 'chatgpt' };

export function smsReadLabel({ profile, source }: SmsReadReceipt): string {
  return source === 'crm' ? 'Read - ' + STAFF_PROFILES[profile] : 'Seen via ChatGPT for ' + STAFF_PROFILES[profile];
}

export function smsReadReceipts(state: SmsReadState | undefined, chatgpt: StaffProfile[] | undefined, message: Pick<SmsMessage, 'id' | 'createdAt'>): SmsReadReceipt[] {
  const receipts: SmsReadReceipt[] = [];
  for (const profile of ['liam', 'lincoln'] as const) {
    if (hasReadSms(state?.[profile], message)) receipts.push({ profile, source: 'crm' });
    if (chatgpt?.includes(profile)) receipts.push({ profile, source: 'chatgpt' });
  }
  return receipts;
}

export function hasReadSms(marker: Pick<SmsMessage, 'id' | 'createdAt'> | undefined, message: Pick<SmsMessage, 'id' | 'createdAt'>) {
  return Boolean(marker && (marker.createdAt > message.createdAt ||
    (marker.createdAt === message.createdAt && marker.id >= message.id)));
}

export const BOOKING_SMS_REMINDERS = [
  { key: 'smsBookingReminderWeek', hours: 168, label: '1 week before' },
  { key: 'smsBookingReminderDay', hours: 24, label: '24 hours before' },
  { key: 'smsBookingReminderHour', hours: 1, label: '1 hour before' },
] as const;
export type BookingSmsReminderHours = typeof BOOKING_SMS_REMINDERS[number]['hours'];

export type SmsKind = 'quote' | 'invoice' | 'booking' | 'booking-reminder' | 'reminder' | 'manual' | 'reply' | 'staff-alert' | 'welcome';
export type SmsProvider = 'twilio' | 'dataflows';
export type SmsRoute = {
  phone: string; provider: SmsProvider; senderNumber: string; customerId: string | null;
  firstInteraction: string; lastInteraction: string; locked: true; migrationStatus: 'legacy' | 'assigned' | 'review';
};
export type SmsMessage = {
  id: string; kind: SmsKind; recordId: string | null; phone: string; body: string;
  direction: 'inbound' | 'outbound'; status: string; sid?: string; error?: string;
  bookingIntro?: string;
  quoteOffer?: QuoteOffer;
  automatic?: boolean; actor: string; createdAt: string; updatedAt: string;
  provider?: SmsProvider; senderNumber?: string; segments?: number; estimatedCostAud?: number;
  submittedAt?: string; retryAt?: string; attempts?: number; bookingReminderHours?: BookingSmsReminderHours;
};
export function smsMessageTime(message: SmsMessage): string {
  return message.direction === 'outbound' && message.sid ? message.submittedAt ?? message.updatedAt : message.createdAt;
}

export type SmsPreference = 'opted-in' | 'opted-out';
export const COLD_ACTIVITY_MS = 14 * 24 * 60 * 60 * 1000;

export type SmsConversation = {
  provider: SmsProvider;
  group: 'active' | 'inactive' | 'cold';
  phone: string;
  jobs: { id: string; name: string; address: string; status: string; scheduledAt?: string | null }[];
  latest?: Pick<SmsMessage, 'id' | 'body' | 'direction' | 'createdAt'>;
  unread?: boolean;
  latestIncomingReceipts?: SmsReadReceipt[];
};

export function smsPhone(input: string): string | null {
  return australianMobile(input) ?? (/^\+[1-9]\d{7,14}$/.test(input) ? input : null);
}
export function australianMobile(input: string): string | null {
  const digits = input.trim().replace(/^p:\s*/i, '').replace(/[\s().-]/g, '');
  const match = /^(?:\+61|0061|61|0)(4\d{8})$/.exec(digits);
  return match ? '+61' + match[1] : null;
}
