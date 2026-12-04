/**
 * Rooms: a durable mailbox + roster shared by a host (root pi or a lead child)
 * and its direct children. Plain files, so messages and results survive a
 * parent restart and need no live process to relay them.
 *
 *   ~/.pi/agent/rooms/<host session id>/
 *     members/<name>.json        written only by the host
 *     inbox/<name>/<ts>-<r>.json any member writes; the owner deletes after delivery
 *
 * Every write is tmp file + rename, so readers never see partial JSON.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Inbox name of the room's host. */
export const HOST = "parent";
const MAX_AGE_MS = 7 * 24 * 3600 * 1000;

export interface Member {
  name: string;
  id: string;
  agent?: string;
  status: "running" | "done" | "failed" | "stopped" | "lost";
  sessionFile: string;
  /** Pane of the child's pi; lead children also own `sessionId`. */
  surface: string;
  sessionId?: string;
  tmuxSession?: string;
  activityFile?: string;
  interactive: boolean;
  task: string;
  startedAt: number;
  endedAt?: number;
  /** Final message, truncated. */
  result?: string;
}

export interface RoomMessage {
  /** Durable inbox filename, acknowledged when Pi consumes the custom message. */
  inboxId?: string;
  /** Pin named addresses to a run; optional for legacy mailbox files. */
  recipientId?: string;
  /** Sender-process sequence; timestamp remains authoritative across processes. */
  sequence?: number;
  /** Delivery-failure receipts must never generate another receipt. */
  notDelivered?: boolean;
  from: string;
  to: string;
  body: string;
  ts: number;
  broadcast?: boolean;
  /** caller_ping: the sender is blocked until it gets a reply. */
  ping?: boolean;
}

export function roomsRoot(): string {
  return join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "rooms");
}

export function roomDir(hostSessionId: string, root = roomsRoot()): string {
  return join(root, hostSessionId);
}

const fileName = (name: string) => encodeURIComponent(name);

function writeAtomic(file: string, data: unknown): void {
  const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify(data));
  renameSync(tmp, file);
}

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function jsonFiles(dir: string): string[] {
  try {
    return readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  } catch {
    return [];
  }
}

export function writeMember(room: string, member: Member): void {
  const dir = join(room, "members");
  mkdirSync(dir, { recursive: true });
  writeAtomic(join(dir, `${fileName(member.name)}.json`), member);
}

export function updateMember(room: string, name: string, patch: Partial<Member>): void {
  const current = readMember(room, name);
  if (current) writeMember(room, { ...current, ...patch });
}

export function readMember(room: string, name: string): Member | undefined {
  return readJson<Member>(join(room, "members", `${fileName(name)}.json`));
}

export function readMembers(room: string): Member[] {
  const dir = join(room, "members");
  return jsonFiles(dir)
    .map((f) => readJson<Member>(join(dir, f)))
    .filter((m): m is Member => !!m)
    .sort((a, b) => a.startedAt - b.startedAt);
}

const SEQUENCE_KEY = Symbol.for("pi-tmux-subagents/room-sequence");
const sequenceGlobal = globalThis as typeof globalThis & { [SEQUENCE_KEY]?: { value: number } };
const sequence = sequenceGlobal[SEQUENCE_KEY] ??= { value: 0 };

/** Queue a message in `to`'s inbox. */
export function postMessage(room: string, message: RoomMessage): void {
  const dir = join(room, "inbox", fileName(message.to));
  mkdirSync(dir, { recursive: true });
  // Timestamp prefix keeps delivery order; random suffix avoids collisions.
  const inboxId = `${String(message.ts).padStart(15, "0")}-${randomBytes(6).toString("hex")}`;
  const recipientId = message.recipientId ?? (message.to !== HOST ? readMember(room, message.to)?.id : undefined);
  writeAtomic(join(dir, `${inboxId}.json`), { ...message, recipientId, sequence: ++sequence.value, inboxId });
}

// Keep queued steering durable until session persistence, not merely sendMessage.
// index.ts and child.ts are separate extension roots with separate module caches.
const IN_FLIGHT_KEY = Symbol.for("pi-tmux-subagents/inbox-in-flight");
const shared = globalThis as typeof globalThis & { [IN_FLIGHT_KEY]?: Set<string> };
const inFlight = shared[IN_FLIGHT_KEY] ??= new Set<string>();

/** Settled runs have consumed or discarded their steering queue. Retry unread mail. */
export function releaseInbox(room: string, name: string): void {
  const dir = join(room, "inbox", fileName(name));
  for (const path of inFlight) if (path.startsWith(`${dir}/`)) inFlight.delete(path);
}

function acknowledgeInbox(room: string, name: string, inboxId: unknown): void {
  if (typeof inboxId !== "string" || !/^\d+-[a-f0-9]+$/.test(inboxId)) return;
  const path = join(room, "inbox", fileName(name), `${inboxId}.json`);
  rmSync(path, { force: true });
  inFlight.delete(path);
}

/** Clear only messages already persisted in the recipient's session history. */
export function acknowledgePersistedInbox(room: string, name: string, getEntries: () => readonly { type: string }[]): void {
  const dir = join(room, "inbox", fileName(name));
  const unread = new Set(jsonFiles(dir).map((file) => file.slice(0, -5)));
  if (!unread.size) return;
  for (const entry of getEntries()) {
    if (entry.type !== "custom_message") continue;
    const message = entry as { type: string; customType?: string; details?: { inboxId?: string; inboxIds?: string[] } };
    if (message.customType !== "room_message" && message.customType !== "subagent_ping") continue;
    for (const id of message.details?.inboxIds ?? [message.details?.inboxId]) {
      if (id && unread.has(id)) acknowledgeInbox(room, name, id);
    }
  }
}

/** Queue oldest first; acknowledge only once Pi persists each consumed message. */
export function drainInbox(room: string, name: string, deliver: (messages: RoomMessage[]) => void, recipientId?: string): number {
  const dir = join(room, "inbox", fileName(name));
  const messages: RoomMessage[] = [];
  for (const file of jsonFiles(dir)) {
    const path = join(dir, file);
    if (inFlight.has(path)) continue;
    const message = readJson<RoomMessage>(path);
    if (!message) { rmSync(path, { force: true }); continue; }
    if (recipientId && message.recipientId && message.recipientId !== recipientId) {
      returnUndelivered(room, name, "The original recipient run ended; the name was reused.", message.recipientId);
      continue;
    }
    message.inboxId = file.slice(0, -5); // Includes mail written by older versions.
    inFlight.add(path);
    messages.push(message);
  }
  if (messages.length) {
    messages.sort((a, b) => a.ts - b.ts || a.from.localeCompare(b.from) || (a.sequence ?? 0) - (b.sequence ?? 0));
    try { deliver(messages); }
    catch (error) {
      for (const message of messages) inFlight.delete(join(dir, `${message.inboxId}.json`));
      throw error;
    }
  }
  return messages.length;
}

/** Includes custom steering already queued in Pi but not yet persisted. */
export function inboxMessageCount(room: string, name: string): number {
  return jsonFiles(join(room, "inbox", fileName(name))).length;
}

/** Return unread mail explicitly; never silently discard a sender's decision. */
export function returnUndelivered(room: string, name: string, reason: string, recipientId?: string): void {
  const dir = join(room, "inbox", fileName(name));
  for (const file of jsonFiles(dir)) {
    const message = readJson<RoomMessage>(join(dir, file));
    if (!message || (recipientId && message.recipientId && message.recipientId !== recipientId)) continue;
    if (!message.notDelivered) postMessage(room, {
      from: name, to: message.from, ts: Date.now(), notDelivered: true,
      body: `NOT DELIVERED: message ${message.inboxId ?? file.slice(0, -5)} sent ${new Date(message.ts).toISOString()} to "${name}". ${reason} Resume the recipient with current instructions if still needed.\n\nOriginal message:\n${message.body}`,
    });
    acknowledgeInbox(room, name, file.slice(0, -5));
  }
}

/**
 * A process sees up to two rooms: `up` (its parent's room, where it is `self`)
 * and `own` (the room it hosts, where it is `parent`).
 */
export interface Scopes {
  self: string;
  up?: string;
  own?: string;
}

export interface Target {
  room: string;
  to: string;
  /** Sender's name in that room. */
  from: string;
  recipientId?: string;
}

const running = (room: string | undefined, except?: string) =>
  room ? readMembers(room).filter((m) => m.status === "running" && m.name !== except).map((m) => m.name) : [];

/** Where `to` points: a running child or sibling, `parent`, or `all` reachable members. */
export function resolveTargets(s: Scopes, to: string): { targets: Target[] } | { error: string } {
  const children = running(s.own);
  const siblings = running(s.up, s.self);
  const inOwn = (to: string): Target => ({ room: s.own!, to, from: HOST, recipientId: readMember(s.own!, to)?.id });
  const inUp = (to: string): Target => ({ room: s.up!, to, from: s.self, recipientId: to !== HOST ? readMember(s.up!, to)?.id : undefined });
  const reachable = [...(s.up ? [HOST] : []), ...siblings, ...children];
  if (to === "all") {
    const targets = [...(s.up ? [inUp(HOST)] : []), ...siblings.map(inUp), ...children.map(inOwn)];
    return targets.length ? { targets } : { error: "Nobody to message: no parent and no running siblings or children." };
  }
  if (to === HOST) return s.up ? { targets: [inUp(HOST)] } : { error: "You have no parent: you are the root agent." };
  const child = children.includes(to);
  const sibling = siblings.includes(to);
  if (child && sibling) return { error: `"${to}" is both your child and your sibling; rename one of them.` };
  if (child) return { targets: [inOwn(to)] };
  if (sibling) return { targets: [inUp(to)] };
  if (to === s.self) return { error: "Cannot message yourself." };
  const known = (s.own && readMember(s.own, to)) || (s.up && readMember(s.up, to));
  if (known) return { error: `"${to}" is ${known.status}; it cannot receive messages.` };
  return { error: `Nobody named "${to}". Reachable: ${reachable.join(", ") || "(none)"}.` };
}

export function formatRoomMessage(m: RoomMessage): string {
  const origin = `[room from=${JSON.stringify(m.from)} to=${JSON.stringify(m.to)} sent=${new Date(m.ts).toISOString()} sequence=${m.sequence ?? "legacy"} id=${m.inboxId ?? "legacy"}]`;
  const reply = `room({ action: "send", to: "${m.from}", message: "..." })`;
  if (m.ping) {
    return `${origin}\n"${m.from}" needs help:\n\n${m.body}\n\nIt is blocked until you answer. Reply with ${reply}; it then continues its task.`;
  }
  const scope = m.broadcast ? "to everyone" : "to you";
  return `${origin}\nMessage from "${m.from}" ${scope}:\n\n${m.body}\n\nReply only if useful: ${reply}.`;
}

/** Queue `body` for every target of `to`. Throws when `to` reaches nobody. */
export function sendRoom(s: Scopes, to: string, body: string, extra: Partial<RoomMessage> = {}): Target[] {
  const resolved = resolveTargets(s, to);
  if ("error" in resolved) throw new Error(resolved.error);
  const ts = Date.now();
  for (const t of resolved.targets) {
    postMessage(t.room, { from: t.from, to: t.to, body, ts, broadcast: to === "all", ...extra, recipientId: t.recipientId });
    // Close the race where the host ended the recipient after target resolution.
    const member = t.to !== HOST ? readMember(t.room, t.to) : undefined;
    if (member && (member.status !== "running" || member.id !== t.recipientId)) {
      returnUndelivered(t.room, t.to, `Recipient is ${member.status}, or its name was reused.`, t.recipientId);
    }
  }
  return resolved.targets;
}

export const ROOM_TOOL_DESCRIPTION =
  `The only way to message other agents. Reach your parent ("${HOST}"; subagents only), your running siblings, and ` +
  'your running subagents (children) by name, or "all" of them. action "wait" marks deliberate waiting (suppresses idle nags until your next turn); action "members" lists members, plus finished ones, ' +
  "with task and status. " +
  'action "send" queues `message` for `to`; it arrives as a message in their session within ~1s and wakes them. ' +
  "Sending never waits for a reply: keep working, replies arrive as your next messages. Finished agents cannot " +
  "receive messages. If ending your turn ends your run, replies sent after that are lost: do not end a turn just " +
  "to wait for a reply. Use it to answer a child's question, give follow-up instructions, share findings, or coordinate; not for chatter.";

export interface RoomActivity {
  busy: boolean;
  waiting?: boolean;
  tools: Array<{ name: string; startedAt: number }>;
}

export function publishRoomActivity(room: string, name: string, activity: RoomActivity): void {
  const dir = join(room, "activity");
  mkdirSync(dir, { recursive: true });
  writeAtomic(join(dir, `${fileName(name)}.json`), activity);
}

export function isRoomWaiting(room: string, name: string): boolean {
  return readJson<RoomActivity>(join(room, "activity", `${fileName(name)}.json`))?.waiting === true;
}

export function roomDeliveryStatus(target: Target): string {
  const activity = readJson<RoomActivity>(join(target.room, "activity", `${fileName(target.to)}.json`));
  if (activity && !activity.busy) return `queued: ${target.to} idle (awaiting consumption)`;
  const tool = activity?.tools[0];
  return tool
    ? `queued: ${target.to} busy in ${tool.name} for ${Math.max(0, Math.floor((Date.now() - tool.startedAt) / 1000))}s; steer at next tool boundary`
    : `queued: ${target.to} ${activity ? "busy in agent turn" : "activity unknown"}`;
}

function inboxLabel(room: string, name: string): string {
  const dir = join(room, "inbox", fileName(name));
  const unread = jsonFiles(dir).map((file) => readJson<RoomMessage>(join(dir, file))).filter((m): m is RoomMessage => !!m);
  const oldest = unread.length ? Math.max(0, Math.floor((Date.now() - Math.min(...unread.map((m) => m.ts))) / 1000)) : 0;
  return `unread ${unread.length}, oldest ${unread.length ? `${oldest}s` : "—"}`;
}

function memberLine(room: string, m: Member, self?: string): string {
  const tag = m.name === self ? " (you)" : "";
  return `• ${m.name}${tag}${m.agent ? ` [${m.agent}]` : ""} — ${m.status}; ${inboxLabel(room, m.name)}: ${m.task.split("\n")[0].slice(0, 120)}`;
}

export function formatRoster(s: Scopes): string {
  const parts: string[] = [];
  if (s.up) parts.push(`Your parent's room (address the host as "${HOST}"):\n• ${HOST} — ${inboxLabel(s.up, HOST)}\n${readMembers(s.up).map((m) => memberLine(s.up!, m, s.self)).join("\n")}`);
  if (s.own) {
    const children = readMembers(s.own);
    if (children.length) parts.push(`Your children:\n${children.map((m) => memberLine(s.own!, m)).join("\n")}`);
  }
  return parts.join("\n\n") || "No parent and no children: nobody to message.";
}

/** Delete rooms nobody touched for a week. */
export function pruneRooms(root = roomsRoot(), now = Date.now()): void {
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return;
  }
  for (const entry of entries) {
    const dir = join(root, entry);
    const mtime = (p: string) => {
      try {
        return statSync(p).mtimeMs;
      } catch {
        return 0;
      }
    };
    const newest = Math.max(mtime(dir), mtime(join(dir, "members")), mtime(join(dir, "inbox")));
    if (newest && now - newest > MAX_AGE_MS) rmSync(dir, { recursive: true, force: true });
  }
}

/** A live process (other than `except`) running `pi --session <sessionFile>`. Linux /proc only. */
export function liveSessionPid(sessionFile: string, except = process.pid): number | undefined {
  let pids: string[];
  try {
    pids = readdirSync("/proc").filter((p) => /^\d+$/.test(p));
  } catch {
    return undefined;
  }
  for (const pid of pids) {
    if (Number(pid) === except) continue;
    try {
      const argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
      const i = argv.indexOf("--session");
      if (i >= 0 && argv[i + 1] === sessionFile) return Number(pid);
    } catch {}
  }
  return undefined;
}
