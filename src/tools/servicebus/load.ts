// Loads a whole queue for views that need every message, such as newest first. Service Bus only reads
// forward from a sequence number, 250 at a time, so start at the end and step backwards: the newest
// messages show up straight away and the rest fill in behind them.
import { api } from "../../lib/api";
import type { Auth, Message, PeekTarget } from "../../types";
import { b64ToBytes, detect, type Detection } from "./detect";

export type Item = { msg: Message; det: Detection };
// items are always in queue order. partial: not everything is here, either still loading or over the limits.
export type Peeked = { auth: Auth; items: Item[]; partial?: boolean };

const PAGE = 250;
export const MAX_MESSAGES = 50_000;
const MAX_BYTES = 256 * 1024 * 1024;

const seq = (it: Item) => BigInt(it.msg.sequenceNumber);

// A message's body never changes, so anything already decoded is reused.
export async function toItems(messages: Message[], known?: Map<string, Item>): Promise<Item[]> {
  return Promise.all(messages.map(async (msg) => ({ msg, det: known?.get(msg.sequenceNumber)?.det ?? (await detect(b64ToBytes(msg.body), msg.contentType)) })));
}

// Replaces everything from lo up to (not including) hi with what was just read there.
function replaceRange(items: Item[], lo: bigint, hi: bigint | null, fresh: Item[]) {
  return [...items.filter((i) => seq(i) < lo), ...fresh, ...(hi === null ? [] : items.filter((i) => seq(i) >= hi))];
}

async function readRange(target: PeekTarget, lo: bigint, hi: bigint | null, known: Map<string, Item>) {
  const items: Item[] = [];
  let pages = 0;
  for (let from: string | null = lo.toString(); from !== null; pages++) {
    const r = await api.sb.peek({ ...target, max: PAGE, fromSequenceNumber: from, toSequenceNumber: hi?.toString() });
    items.push(...(await toItems(r.messages, known)));
    from = r.next;
  }
  return { items, pages };
}

export async function loadAll(target: PeekTarget, previous: Peeked | undefined, publish: (p: Peeked) => void): Promise<Peeked> {
  let items = previous?.items ?? [];
  const known = new Map(items.map((i) => [i.msg.sequenceNumber, i]));
  const tail = await api.sb.peekTail(target);
  const { auth } = tail;
  if (tail.first === null) return { auth, items: [] };

  const first = BigInt(tail.first);
  let hi = BigInt(tail.from);
  let fresh = await toItems(tail.messages, known);
  items = replaceRange(items, hi, null, fresh);
  let count = fresh.length;
  let bytes = fresh.reduce((n, i) => n + i.msg.size, 0);
  let width = BigInt(PAGE);

  while (hi > first) {
    publish({ auth, items, partial: true });
    if (count >= MAX_MESSAGES || bytes >= MAX_BYTES) return { auth, items: items.filter((i) => seq(i) >= hi), partial: true };
    const lo = hi - width > first ? hi - width : first;
    const r = await readRange(target, lo, hi, known);
    fresh = r.items;
    items = replaceRange(items, lo, hi, fresh);
    count += fresh.length;
    bytes += fresh.reduce((n, i) => n + i.msg.size, 0);
    // Sequence numbers have gaps where messages were consumed; aim for about one page per step.
    if (fresh.length < PAGE / 2) width *= 2n;
    else if (r.pages > 2 && width > BigInt(PAGE)) width /= 2n;
    hi = lo;
  }
  return { auth, items: items.filter((i) => seq(i) >= first) };
}

// Reads the newest page again plus anything after it, which picks up arrivals and drops consumed messages.
export async function loadNew(target: PeekTarget, current: Peeked): Promise<Peeked> {
  const lo = current.items.length ? seq(current.items[Math.max(0, current.items.length - PAGE)]) : 0n;
  const known = new Map(current.items.slice(-PAGE).map((i) => [i.msg.sequenceNumber, i]));
  const { items } = await readRange(target, lo, null, known);
  return { ...current, items: replaceRange(current.items, lo, null, items) };
}
