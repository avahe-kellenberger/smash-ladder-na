// The Switch caches the last 150 messages and hashes their IDs in display order.
export const CHAT_HISTORY_LIMIT = 150;
const FNV_OFFSET = BigInt("0xcbf29ce484222325");
const FNV_PRIME = BigInt("0x100000001b3");

export function chatIdsHash(ids: string[]) {
  let hash = FNV_OFFSET;
  for (const id of ids) {
    for (const byte of Buffer.from(id + "\0")) {
      hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * FNV_PRIME);
    }
  }

  return hash.toString(16).padStart(16, "0");
}

// A late write can sort before the cursor. Only append if the history through
// that cursor still matches what the console actually has.
export function chatPage<T extends { id: string }>(messages: T[], matchId: string, query: URLSearchParams) {
  const reset = () => ({ reset: true, messages: messages.slice(-CHAT_HISTORY_LIMIT) });
  const after = query.get("chatAfter");
  if (query.get("chatMatch") !== matchId || after === null) return reset();

  // An empty cursor represents a client that has seen an empty thread.
  const cursor = after === "" ? -1 : messages.findIndex((message) => message.id === after);
  if (cursor < 0 && after !== "") return reset();

  const start = cursor + 1;
  if (messages.length - start >= CHAT_HISTORY_LIMIT) return reset();

  const cached = messages.slice(Math.max(0, start - CHAT_HISTORY_LIMIT), start);
  const hash = chatIdsHash(cached.map((message) => message.id));
  if (hash !== query.get("chatHash")) return reset();
  return { reset: false, messages: messages.slice(start) };
}
