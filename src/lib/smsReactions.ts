import { smsMessageTime, type SmsMessage } from './smsTypes';

const reactions = [
  { verb: 'Liked', emoji: '👍' },
  { verb: 'Loved', emoji: '❤️' },
  { verb: 'Disliked', emoji: '👎' },
  { verb: 'Laughed at', emoji: '😂' },
  { verb: 'Emphasized', emoji: '‼️' },
  { verb: 'Questioned', emoji: '❓' },
] as const;

const normalized = (body: string) => body.normalize('NFC').replace(/\s+/g, ' ').trim();

export function parseSmsReaction(body: string) {
  const match = /^(Liked|Loved|Disliked|Laughed at|Emphasized|Questioned) (?:“([\s\S]+)”|"([\s\S]+)")$/i.exec(body.trim());
  if (!match) return null;
  const reaction = reactions.find(item => item.verb.toLowerCase() === match[1].toLowerCase());
  return reaction ? { ...reaction, quote: normalized(match[2] ?? match[3]) } : null;
}

export function smsPreviewText(message: Pick<SmsMessage, 'direction' | 'body'>) {
  if (message.direction === 'outbound') return 'You: ' + message.body;
  const reaction = parseSmsReaction(message.body);
  return reaction ? reaction.verb + ' a message' : message.body;
}

export function smsThreadBubbles(messages: SmsMessage[]) {
  const bubbles: { message: SmsMessage; reaction?: NonNullable<ReturnType<typeof parseSmsReaction>> }[] = [];
  const outboundByBody = new Map<string, (typeof bubbles)[number]>();
  for (const message of [...messages].reverse()) {
    if (message.direction === 'inbound') {
      const reaction = parseSmsReaction(message.body);
      const target = reaction && outboundByBody.get(reaction.quote);
      if (target && smsMessageTime(target.message) <= message.createdAt) {
        target.reaction = reaction;
        continue;
      }
    }
    const bubble = { message };
    bubbles.push(bubble);
    if (message.direction === 'outbound') outboundByBody.set(normalized(message.body), bubble);
  }
  return bubbles;
}
