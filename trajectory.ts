import { textOf } from "@minhtri2710/pi-durable-shared/worker-prompts";

type TrajectoryQuery = { last?: number; types?: string[]; tools?: string[]; min_index?: number; max_index?: number };
const MAX_TEXT = 500, DEFAULT_LAST = 50, MAX_LAST = 200;
const clip = (text: string) => text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}…` : text;

/**
 * A compact, filtered view of session entries for a script: each entry's index in `entries`, its type (a message's role,
 * else the entry type), its text cut short, its tool calls, and for a tool result the tool and whether it failed.
 * `types` and `tools` keep matching entries, `min_index`/`max_index` bound the index, `last` keeps the newest N (default 50, at most 200).
 */
export function trajectoryView(entries: readonly any[], query: TrajectoryQuery = {}) {
  // Anything else would leave `last` without its bound.
  if (query.last != null && typeof query.last !== "number") throw new Error("trajectory: last must be a number");
  // A string would match by the text in it.
  for (const key of ["types", "tools"] as const) if (query[key] != null && !Array.isArray(query[key])) throw new Error(`trajectory: ${key} must be an array of strings`);
  const items = entries.map((entry, index) => {
    const message = entry.type === "message" ? entry.message : undefined;
    const calls = Array.isArray(message?.content) ? message.content.filter((part: any) => part?.type === "toolCall").map((part: any) => ({ name: String(part.name), arguments: clip(JSON.stringify(part.arguments ?? {})) })) : [];
    const text = clip(message ? textOf(message.content) : entry.type === "compaction" ? String(entry.summary ?? "") : entry.type === "custom_message" ? textOf(entry.content) : "");
    const tool = message?.role === "toolResult" ? String(message.toolName) : undefined;
    return { index, type: message ? String(message.role) : String(entry.type), ...tool ? { tool, isError: message.isError === true } : {}, ...text ? { text } : {}, ...calls.length ? { calls } : {} };
  }).filter((item) => (query.min_index === undefined || item.index >= query.min_index) && (query.max_index === undefined || item.index <= query.max_index)
    && (!query.types || query.types.includes(item.type))
    && (!query.tools || (item.tool !== undefined && query.tools.includes(item.tool)) || item.calls?.some((call: { name: string }) => query.tools!.includes(call.name))));
  return items.slice(-Math.min(Math.max(Math.floor(query.last ?? DEFAULT_LAST), 1), MAX_LAST));
}
