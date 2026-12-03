import { createHmac, timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { receiveDataFlowsSms, receiveDataFlowsStatus, SmsError } from '@/lib/sms';

const uid = z.string().regex(/^[\w.-]{1,128}$/);
const event = z.discriminatedUnion('type', [
  z.object({ type: z.literal('inbound'), uid, from: z.string().max(32), to: z.string().max(32),
    body: z.string().max(10000), timestamp: z.iso.datetime({ offset: true }) }),
  z.object({ type: z.literal('status'), uid, status: z.enum(['accepted', 'sent', 'delivered', 'failed']) }),
]);

const nativeEnvelope = z.object({ id: uid, type: z.string(), data: z.unknown() });
const nativeReply = z.object({
  from: z.string().max(32), to: z.string().max(32), message: z.string().max(10000),
  received_at: z.iso.datetime({ offset: true }),
});

function equal(a: string, b: string) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export async function POST(request: Request) {
  const configured = process.env.DATAFLOWS_WEBHOOK_SECRET;
  const signature = request.headers.get('x-dataflows-signature');
  const raw = Buffer.from(await request.arrayBuffer());
  const parts = signature ? /^t=(\d+),\s*v1=([a-f0-9]{64})$/.exec(signature) : null;
  const authorized = configured && configured.length >= 32 && (signature
    ? parts && Math.abs(Date.now() / 1000 - Number(parts[1])) <= 300 &&
      equal(parts[2], createHmac('sha256', configured).update(parts[1] + '.').update(raw).digest('hex'))
    : equal(request.headers.get('authorization') ?? '', 'Bearer ' + configured));
  if (!authorized) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  let payload: unknown;
  try { payload = JSON.parse(raw.toString('utf8')); }
  catch { return NextResponse.json({ error: 'Invalid event' }, { status: 400 }); }
  if (signature) {
    const envelope = nativeEnvelope.safeParse(payload);
    if (!envelope.success) return NextResponse.json({ error: 'Invalid event' }, { status: 400 });
    if (envelope.data.type !== 'sms.received') return NextResponse.json({ ok: true });
    const reply = nativeReply.safeParse(envelope.data.data);
    if (!reply.success) return NextResponse.json({ error: 'Invalid reply' }, { status: 400 });
    const { from, to, message, received_at } = reply.data;
    payload = { type: 'inbound', uid: envelope.data.id, from, to, body: message, timestamp: received_at };
  }
  const parsed = event.safeParse(payload);
  if (!parsed.success) return NextResponse.json({ error: 'Invalid event' }, { status: 400 });
  try {
    const data = parsed.data;
    if (data.type === 'inbound') await receiveDataFlowsSms(data);
    else if (!await receiveDataFlowsStatus(data.uid, data.status)) {
      return NextResponse.json({ error: 'Message not recorded yet' }, { status: 409 });
    }
    return NextResponse.json({ ok: true });
  } catch (error) {
    if (error instanceof SmsError) return NextResponse.json({ error: error.message }, { status: error.status });
    console.error('DataFlows relay event could not be stored', parsed.data.type);
    return NextResponse.json({ error: 'Could not process event' }, { status: 503 });
  }
}
