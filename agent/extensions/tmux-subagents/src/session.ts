/** Child session result extraction. */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/** Recover legacy reports written under the launcher's cwd instead of the child's. */
export function resolveSessionFile(requested: string, sessionsRoot: string): string {
  try {
    const actual = readFileSync(`${requested}.session-path`, "utf8").trim();
    if (actual && existsSync(actual)) return actual;
  } catch {}
  if (existsSync(requested)) return requested;
  const filename = basename(requested);
  const suffix = filename.includes("_") ? filename.slice(filename.indexOf("_")) : filename;
  if (!suffix.endsWith(".jsonl")) return requested;
  const matches = new Set<string>();
  for (const root of new Set([sessionsRoot, dirname(dirname(requested))])) {
    try {
      for (const dir of readdirSync(root, { withFileTypes: true })) {
        if (!dir.isDirectory() || dir.name === "artifacts") continue;
        for (const file of readdirSync(join(root, dir.name))) {
          if (file.endsWith(suffix)) matches.add(join(root, dir.name, file));
        }
      }
    } catch {}
  }
  return matches.size === 1 ? [...matches][0] : requested;
}

export interface SessionEntry {
  type: string;
  id: string;
  parentId?: string;
  [key: string]: unknown;
}

export interface MessageEntry extends SessionEntry {
  type: "message";
  message: {
    role: "user" | "assistant" | "toolResult";
    content: Array<{ type: string; text?: string; [key: string]: unknown }>;
    toolCallId?: string;
    stopReason?: string;
  };
}

export function getNewEntries(sessionFile: string, afterLine: number): SessionEntry[] {
  return readFileSync(sessionFile, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .slice(afterLine)
    .flatMap((line) => {
      try { return [JSON.parse(line) as SessionEntry]; }
      catch { return []; } // A process crash can leave a partial JSONL entry.
    });
}

/** `message` argument of a `subagent_done` call in this content, if any. */
function doneMessage(content: MessageEntry["message"]["content"]): string | null {
  for (const block of content) {
    if (block.type !== "toolCall" || block.name !== "subagent_done") continue;
    const message = (block.arguments as { message?: unknown } | undefined)?.message;
    if (typeof message === "string" && message.trim() !== "") return message;
  }
  return null;
}

/**
 * The child's summary: an explicit `subagent_done({ message })` wins, else the
 * last assistant text. Falls back to `errorMessage` when the turn ended with
 * stopReason "error" (retry exhausted), so the parent does not mistake a crash
 * for a completion.
 */
export function findLastAssistantMessage(entries: SessionEntry[], includeErrors = true): string | null {
  let error: string | null = null;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type !== "message") continue;
    const msg = entry as MessageEntry;
    if (msg.message.role !== "assistant") continue;

    const done = doneMessage(msg.message.content);
    if (done) return done;

    const texts = msg.message.content
      .filter((block) => block.type === "text" && typeof block.text === "string" && block.text.trim() !== "")
      .map((block) => block.text as string);
    if (texts.length > 0 && texts.join("").trim()) return texts.join("\n");

    const stopReason = (msg.message as { stopReason?: unknown }).stopReason;
    const errorMessage = (msg.message as { errorMessage?: unknown }).errorMessage;
    if (stopReason === "error" && typeof errorMessage === "string" && errorMessage.trim() !== "") {
      error ??= `Subagent error: ${errorMessage.trim()}`;
    }
  }
  return includeErrors ? error : null;
}

/** Last persisted work, including tool calls with no matching result. */
export function lastSessionActivity(entries: SessionEntry[]): string {
  const completed = new Set<string>();
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type !== "message") continue;
    const msg = (entry as MessageEntry).message;
    if (msg.role === "toolResult" && typeof msg.toolCallId === "string") completed.add(msg.toolCallId);
    if (msg.role !== "assistant") continue;
    const pending = msg.content.filter((b) => b.type === "toolCall" && !completed.has(String(b.id)));
    if (pending.length) return `Died during tool call ${pending.map((b) => String(b.name)).join(", ")}.`;
    const text = msg.content.filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n").trim();
    if (text) return `Last assistant text: ${text.slice(-1200)}`;
    return `Last assistant entry: ${String(msg.stopReason ?? "no text")}.`;
  }
  return `Last session entry: ${entries.at(-1)?.type ?? "none (session not written)"}.`;
}
