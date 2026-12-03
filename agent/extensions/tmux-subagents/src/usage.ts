/** Child run usage → parent session (`pi.appendUsage`), so the parent footer/`/session` cost counts subagents. */
import type { ExtensionAPI, ExtensionContext, UsageRecord } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { getNewEntries, type SessionEntry } from "./session.ts";

type Usage = UsageRecord["usage"];

export const SUBAGENT_USAGE_KIND = "subagent";

/**
 * Record usage the child wrote during one run (entries at or after `startTime`), one entry per
 * provider/model. Covers the child's assistant messages, its own usage entries (grandchildren,
 * cache warming) and summary usage (compaction, branch summary, tool results; attributed to the
 * child's last model). Idempotent per run: `note` keys the run, so a re-delivery after a parent
 * crash does not count twice.
 */
export function recordRunUsage(
  pi: ExtensionAPI,
  run: { name: string; sessionFile: string; startTime: number },
  ctx: Pick<ExtensionContext, "sessionManager"> | null,
): void {
  if (!existsSync(run.sessionFile)) return;
  const note = `${run.name} ${basename(run.sessionFile)}@${run.startTime}`;
  if (ctx?.sessionManager.getEntries().some((e) => e.type === "usage" && e.kind === SUBAGENT_USAGE_KIND && e.note === note)) return;
  for (const [key, usage] of collectRunUsage(getNewEntries(run.sessionFile, 0), run.startTime)) {
    const slash = key.indexOf("/");
    pi.appendUsage({ kind: SUBAGENT_USAGE_KIND, provider: key.slice(0, slash), model: key.slice(slash + 1), usage, note });
  }
}

/** Usage per `provider/model` for entries at or after `sinceMs`. */
export function collectRunUsage(entries: SessionEntry[], sinceMs: number): Map<string, Usage> {
  const byModel = new Map<string, Usage>();
  let lastModel: string | undefined;
  const pendingSummaries: Usage[] = [];
  for (const entry of entries) {
    const at = Date.parse(String(entry.timestamp));
    const inRun = Number.isFinite(at) && at >= sinceMs;
    // Child session file = wire input: shape-check before trusting it.
    const found = usageOf(entry);
    if (!found) continue;
    if (found.model) lastModel = found.model;
    if (!inRun) continue;
    if (found.model) add(byModel, found.model, found.usage);
    else pendingSummaries.push(found.usage);
  }
  if (lastModel) for (const usage of pendingSummaries) add(byModel, lastModel, usage);
  return byModel;
}

function usageOf(entry: SessionEntry): { model?: string; usage: Usage } | undefined {
  const e = entry as Record<string, any>;
  if (e.type === "message" && e.message?.role === "assistant" && isUsage(e.message.usage)) {
    return { model: `${e.message.provider}/${e.message.responseModel ?? e.message.model}`, usage: e.message.usage };
  }
  if (e.type === "usage" && isUsage(e.usage)) return { model: `${e.provider}/${e.model}`, usage: e.usage };
  if (e.type === "message" && e.message?.role === "toolResult" && isUsage(e.message.usage)) return { usage: e.message.usage };
  if ((e.type === "compaction" || e.type === "branch_summary") && isUsage(e.usage)) return { usage: e.usage };
  return undefined;
}

function isUsage(value: unknown): value is Usage {
  const u = value as Usage | undefined;
  return typeof u?.input === "number" && typeof u.output === "number" && typeof u.cost?.total === "number";
}

function add(byModel: Map<string, Usage>, key: string, usage: Usage): void {
  const prev = byModel.get(key);
  byModel.set(key, prev ? sum(prev, usage) : usage);
}

function sum(a: Usage, b: Usage): Usage {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: (a.cacheRead ?? 0) + (b.cacheRead ?? 0),
    cacheWrite: (a.cacheWrite ?? 0) + (b.cacheWrite ?? 0),
    totalTokens: (a.totalTokens ?? 0) + (b.totalTokens ?? 0),
    cost: {
      input: (a.cost.input ?? 0) + (b.cost.input ?? 0),
      output: (a.cost.output ?? 0) + (b.cost.output ?? 0),
      cacheRead: (a.cost.cacheRead ?? 0) + (b.cost.cacheRead ?? 0),
      cacheWrite: (a.cost.cacheWrite ?? 0) + (b.cost.cacheWrite ?? 0),
      total: a.cost.total + b.cost.total,
    },
  };
}
