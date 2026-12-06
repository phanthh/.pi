/**
 * tmux-subagents — async subagents in tmux, one unified `tmux_subagent` tool.
 *
 * Launches return immediately. A child opens as a detached window in the
 * spawner's tmux session; a child whose agent definition says `lead: true`
 * gets its own new tmux session instead, which it owns (its own windows and
 * further children land there) and which dies with it. Ownership is tagged in
 * tmux (see @pi-ext/tmux-windows), so cleanup finds children without memory.
 * The result is steered back into this session when the child finishes.
 * Liveness comes from the child-written activity snapshot.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Box, Text, truncateToWidth } from "@earendil-works/pi-tui";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Type, type Static } from "typebox";
import {
  closeWindow,
  createSession,
  createWindow,
  isPaneAlive,
  killSession,
  ownedSessions,
  ownedWindows,
  ownSession,
  sessionName,
  viaUserShell,
} from "@pi-ext/tmux-windows";
import { registerBackgroundActivity } from "@pi-ext/tmux-windows/activity";
import { formatElapsedMMSS, renderBox, SECTION_ORDER, setStackSection } from "@pi-ext/tmux-windows/widget";
import {
  allowedSpawns,
  csv,
  type LaunchSpec,
  readLaunchSpec,
  resolveDenyTools,
  spawnRefusal,
  writeLaunchSpec,
} from "./policy.ts";
import {
  getSubagentActivityFile,
  readSubagentActivityFile,
  type ActivityReadResult,
  type SubagentActivityState,
} from "./activity.ts";
import { findLastAssistantMessage, getNewEntries, resolveSessionFile } from "./session.ts";
import { preflightAuth } from "./auth.ts";
import { isProviderRefusal, isRetryableModelAccessError } from "./refusal.ts";
import { recordRunUsage } from "./usage.ts";
import {
  acknowledgePersistedInbox,
  drainInbox,
  formatRoomMessage,
  formatRoster,
  HOST,
  liveSessionPid,
  isRoomWaiting,
  ROOM_TOOL_DESCRIPTION,
  type Scopes,
  sendRoom,
  type Member,
  pruneRooms,
  readMembers,
  readMember,
  returnUndelivered,
  roomDir,
  roomDeliveryStatus,
  publishRoomActivity,
  releaseInbox,
  updateMember,
  writeMember,
} from "./room.ts";
import {
  advanceStatusState,
  capStatusLines,
  classifyStatus,
  createStatusState,
  forceStatusAfterInterrupt,
  formatStatusAggregate,
  formatTransitionLine,
  idleSteerDue,
  observeStatus,
  STATUS_LINE_LIMIT,
  type StatusSnapshot,
  type SubagentStatusState,
} from "./status.ts";
import {
  isTmuxAvailable,
  pollForExit,
  readStatusSidecar,
  silentDeath,
  sendEscape,
  shellEscape,
  tmuxSetupHint,
} from "./tmux.ts";

const EXT_DIR = dirname(fileURLToPath(import.meta.url));
const CHILD_EXTENSION = join(EXT_DIR, "child.ts");

// Survive /reload: the re-imported module gets fresh state, but closures from the
// old module keep their timers and poll loops running. Kill them here.
const WIDGET_INTERVAL_KEY = Symbol.for("pi-tmux-subagents/widget-interval");
const STATUS_INTERVAL_KEY = Symbol.for("pi-tmux-subagents/status-interval");
const POLL_ABORT_KEY = Symbol.for("pi-tmux-subagents/poll-abort-controller");
const RUNNING_SUBAGENTS_KEY = Symbol.for("pi-tmux-subagents/running");
// Children alive at /reload: the old module parks them here, the new one re-watches them.
const RELOAD_HANDOFF_KEY = Symbol.for("pi-tmux-subagents/reload-handoff");
const HOST_INBOX_INTERVAL_KEY = Symbol.for("pi-tmux-subagents/host-inbox-interval");

{
  const g = globalThis as any;
  clearInterval(g[WIDGET_INTERVAL_KEY]);
  clearInterval(g[STATUS_INTERVAL_KEY]);
  clearInterval(g[HOST_INBOX_INTERVAL_KEY]);
  g[WIDGET_INTERVAL_KEY] = null;
  g[STATUS_INTERVAL_KEY] = null;
  (g[POLL_ABORT_KEY] as AbortController | undefined)?.abort();
  g[POLL_ABORT_KEY] = new AbortController();
}

function moduleAbortSignal(): AbortSignal {
  return ((globalThis as any)[POLL_ABORT_KEY] as AbortController).signal;
}

// ── Agent definitions (bundled `agents/*.md` only) ──

export interface AgentDefinition {
  name: string;
  description?: string;
  model?: string;
  fallbackModel?: string;
  thinking?: string;
  tools?: string;
  denyTools?: string;
  spawning?: boolean;
  spawns?: string;
  /** Child gets its own tmux session and is a full lead there. */
  lead: boolean;
  /** No auto-exit after a turn; ends via subagent_done, stop, or the user. */
  interactive: boolean;
  systemPromptMode?: "append" | "replace";
  body?: string;
}

function agentConfigDir(): string {
  return process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
}

function bundledAgentsDir(): string {
  return join(EXT_DIR, "..", "agents");
}

function frontmatterValue(frontmatter: string, key: string): string | undefined {
  const match = frontmatter.match(new RegExp(`^${key}:\\s*(.+)$`, "m"));
  return match ? match[1].trim() : undefined;
}

function parseBool(value: string | undefined): boolean | undefined {
  return value != null ? value.toLowerCase() === "true" : undefined;
}

export function parseAgentDefinition(content: string, fallbackName: string): AgentDefinition | null {
  const match = content.match(/^---\n([\s\S]*?)\n---/);
  if (!match) return null;

  const fm = match[1];
  const body = content.replace(/^---\n[\s\S]*?\n---\n*/, "").trim();
  const promptMode = frontmatterValue(fm, "system-prompt");

  return {
    name: frontmatterValue(fm, "name") ?? fallbackName,
    description: frontmatterValue(fm, "description"),
    model: frontmatterValue(fm, "model"),
    fallbackModel: frontmatterValue(fm, "fallbackModel"),
    thinking: frontmatterValue(fm, "thinking"),
    tools: frontmatterValue(fm, "tools"),
    denyTools: frontmatterValue(fm, "deny-tools"),
    spawning: parseBool(frontmatterValue(fm, "spawning")),
    spawns: frontmatterValue(fm, "spawns"),
    lead: parseBool(frontmatterValue(fm, "lead")) === true,
    interactive: parseBool(frontmatterValue(fm, "interactive")) === true,
    systemPromptMode: promptMode === "replace" ? "replace" : promptMode === "append" ? "append" : undefined,
    body: body || undefined,
  };
}

export function discoverAgentDefinitions(dir = bundledAgentsDir()): AgentDefinition[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((entry) => entry.endsWith(".md"))
    .map((file) => parseAgentDefinition(readFileSync(join(dir, file), "utf8"), file.replace(/\.md$/, "")))
    .filter((agent): agent is AgentDefinition => agent !== null);
}

function loadAgentDefinition(agentName: string): AgentDefinition | null {
  return discoverAgentDefinitions().find((agent) => agent.name === agentName) ?? null;
}

// Keep codemode available without widening the child's tool allowlist.
const CHILD_CONTROL_TOOLS = ["caller_ping", "subagent_done", "room", "codemode"] as const;

/** Child `--tools` allowlist always keeps the control tools and codemode reachable. */
export function buildChildToolAllowlist(effectiveTools?: string): string | null {
  const requested = (effectiveTools ?? "").split(",").map((t) => t.trim()).filter(Boolean);
  if (requested.length === 0) return null;
  const allow = new Set(requested);
  for (const tool of CHILD_CONTROL_TOOLS) allow.add(tool);
  return [...allow].join(",");
}

// ── Launch helpers ──

export interface LaunchParams {
  name: string;
  task: string;
  agent: string;
  cwd?: string;
}

/** A child cwd with its own `.pi/agent` picks up that config. */
function resolveSubagentPaths(cwd: string) {
  const localAgentDir = join(cwd, ".pi", "agent");
  const hasLocal = existsSync(localAgentDir);
  return {
    effectiveAgentDir: hasLocal ? localAgentDir : agentConfigDir(),
    agentDirEnv: hasLocal ? localAgentDir : process.env.PI_CODING_AGENT_DIR,
  };
}

function sessionDirFor(cwd: string, agentDir: string): string {
  const safePath = `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  const dir = join(agentDir, "sessions", safePath);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function slug(name: string, fallback = "subagent"): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, "")
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "") || fallback
  );
}

function artifactDirFor(sessionDir: string, sessionId: string): string {
  return join(sessionDir, "artifacts", sessionId);
}

function formatElapsed(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

// ── Running state ──

interface SubagentResult {
  name: string;
  task: string;
  summary: string;
  sessionFile?: string;
  exitCode: number;
  elapsed: number;
  error?: string;
  errorMessage?: string;
}

interface RunningSubagent {
  id: string;
  name: string;
  task: string;
  agent?: string;
  model?: string;
  /** Pane id of the child's pi. */
  surface: string;
  /** Lead children: their own tmux session. */
  sessionId?: string;
  tmuxSession?: string;
  startTime: number;
  sessionFile: string;
  launchScriptFile?: string;
  activityFile?: string;
  activity?: SubagentActivityState;
  abortController?: AbortController;
  completion?: Promise<void>;
  stopRequested?: boolean;
  interactive: boolean;
  /** caller_ping delivered, no reply from us yet. */
  awaitingReply: boolean;
  /** waitingSince of the idle episode already reported. */
  idleSteeredFor: number | null;
  statusState: SubagentStatusState;
}

const runningSubagents = new Map<string, RunningSubagent>();
// child.ts (loaded separately via -e) reads this to hold auto-exit while own children run.
(globalThis as any)[RUNNING_SUBAGENTS_KEY] = runningSubagents;

let latestCtx: ExtensionContext | null = null;
/** Room this process hosts for its direct children (every spawner hosts one). */
let hostRoom: string | null = null;
const RESULT_LIMIT = 4000;

/** Running member with this name but another session: names are room addresses. */
function nameTaken(name: string, sessionFile: string, replacingId?: string): boolean {
  return [...runningSubagents.values()].some((c) => c.id !== replacingId && c.name === name && c.sessionFile !== sessionFile);
}

function memberOf(running: RunningSubagent): Member {
  return {
    name: running.name,
    id: running.id,
    agent: running.agent,
    status: "running",
    sessionFile: running.sessionFile,
    surface: running.surface,
    sessionId: running.sessionId,
    tmuxSession: running.tmuxSession,
    activityFile: running.activityFile,
    interactive: running.interactive,
    task: running.task,
    startedAt: running.startTime,
  };
}

function endMember(running: Pick<RunningSubagent, "name" | "id">, status: Member["status"], result?: string): void {
  if (!hostRoom) return;
  try {
    // An old watch may finish after the name was reused by a new run.
    const member = readMember(hostRoom, running.name);
    if (member?.id !== running.id) return;
    updateMember(hostRoom, running.name, { status, sessionFile: resolveSessionFile(member.sessionFile, join(agentConfigDir(), "sessions")), endedAt: Date.now(), result: result?.slice(0, RESULT_LIMIT) });
    returnUndelivered(hostRoom, running.name, `Recipient ${status}.`, running.id);
  } catch {}
}
let widgetInterval: ReturnType<typeof setInterval> | null = null;
let statusInterval: ReturnType<typeof setInterval> | null = null;

// ── Widget ──

export function formatWidgetRightLabel(snapshot: StatusSnapshot): string {
  if (snapshot.kind === "starting") return " starting… ";
  if (snapshot.kind === "active") {
    const label = snapshot.activityLabel ?? snapshot.activeScope;
    const duration = snapshot.activeDurationText ? ` ${snapshot.activeDurationText}` : "";
    return label ? ` active · ${label}${duration} ` : " active ";
  }
  if (snapshot.kind === "waiting") {
    const duration = snapshot.waitingDurationText ? ` ${snapshot.waitingDurationText}` : "";
    const detail = snapshot.statusLabel ? ` · ${snapshot.statusLabel}` : "";
    return ` waiting${duration}${detail} `;
  }
  const detail = snapshot.statusLabel ? ` · ${snapshot.statusLabel}` : "";
  const duration = snapshot.snapshotProblemText ? ` ${snapshot.snapshotProblemText}` : "";
  return ` stalled${detail}${duration} `;
}

export function renderSubagentWidgetLines(agents: RunningSubagent[], width: number): string[] {
  const rows = agents.map((agent) => {
    const agentTag = agent.agent ? ` (${agent.agent})` : "";
    const where = agent.tmuxSession ? ` @${agent.tmuxSession}` : "";
    return {
      left: ` ${formatElapsedMMSS(agent.startTime)}  ${agent.name}${agentTag}${where} `,
      right: formatWidgetRightLabel(classifyStatus(agent.statusState, Date.now())),
    };
  });
  return renderBox("Subagents", `${agents.length} running`, rows, width);
}

function updateWidget() {
  if (!latestCtx?.hasUI) return;

  if (runningSubagents.size === 0) {
    setStackSection(latestCtx.ui, "subagent-status", SECTION_ORDER.subagents, undefined);
    if (widgetInterval) {
      clearInterval(widgetInterval);
      widgetInterval = null;
      (globalThis as any)[WIDGET_INTERVAL_KEY] = null;
    }
    return;
  }

  setStackSection(latestCtx.ui, "subagent-status", SECTION_ORDER.subagents, (width) =>
    runningSubagents.size === 0 ? [] : renderSubagentWidgetLines([...runningSubagents.values()], width),
  );
}

function startWidgetRefresh() {
  if (widgetInterval) return;
  updateWidget();
  widgetInterval = setInterval(updateWidget, 1000);
  (globalThis as any)[WIDGET_INTERVAL_KEY] = widgetInterval;
}

// ── Activity observation ──

function activityLabel(activity: SubagentActivityState): string | undefined {
  if (activity.phase !== "active") return undefined;
  if (activity.activeScope === "tool") return activity.toolName ?? "tool";
  return activity.activeScope;
}

export function observeRunningSubagent(running: RunningSubagent, observedAt = Date.now()) {
  const read: ActivityReadResult = running.activityFile
    ? readSubagentActivityFile(running.activityFile, running.id)
    : { ok: false, reason: "missing" };

  if (read.ok) {
    running.activity = read.activity;
    running.statusState = observeStatus(
      running.statusState,
      {
        snapshot: "present",
        updatedAt: read.activity.updatedAt,
        sequence: read.activity.sequence,
        phase: read.activity.phase,
        active: read.activity.phase === "active",
        activeScope: read.activity.activeScope,
        activeSince: read.activity.activeSince,
        waitingSince: read.activity.waitingSince,
        latestEvent: read.activity.latestEvent,
        activityLabel: activityLabel(read.activity),
      },
      observedAt,
    );
    return;
  }

  running.statusState = observeStatus(
    running.statusState,
    { snapshot: read.reason, snapshotError: read.error },
    observedAt,
  );
}

export function formatIdleNote(running: Pick<RunningSubagent, "id" | "name" | "tmuxSession">): string {
  const where = running.tmuxSession ? ` in tmux session "${running.tmuxSession}"` : "";
  return `Sub-agent "${running.name}" [${running.id}] idle 2m${where} without calling subagent_done. ` +
    `Message it with room({ action: "send", to: "${running.name}", message }) or stop it.`;
}

function startStatusRefresh(pi: ExtensionAPI) {
  if (statusInterval) return;

  statusInterval = setInterval(() => {
    if (runningSubagents.size === 0) {
      if (statusInterval) {
        clearInterval(statusInterval);
        statusInterval = null;
        (globalThis as any)[STATUS_INTERVAL_KEY] = null;
      }
      return;
    }

    const transitionLines: string[] = [];
    const now = Date.now();
    let refreshWidget = false;

    for (const running of runningSubagents.values()) {
      observeRunningSubagent(running, now);
      const { nextState, snapshot, transition } = advanceStatusState(running.statusState, now);
      if (nextState.currentKind !== running.statusState.currentKind) refreshWidget = true;
      running.statusState = nextState;
      // Interactive children stay silent on stall/recovery: the user may be driving them.
      if (transition && !running.interactive) {
        transitionLines.push(formatTransitionLine(running.name, snapshot, transition));
      }
      if (idleSteerDue({
        interactive: running.interactive,
        snapshot,
        pendingChildren: running.activity?.pendingChildren ?? 0,
        awaitingReply: running.awaitingReply || (hostRoom ? isRoomWaiting(hostRoom, running.name) : false),
        steeredFor: running.idleSteeredFor,
        now,
      })) {
        running.idleSteeredFor = snapshot.waitingSinceMs;
        pi.sendMessage(
          {
            customType: "subagent_status",
            content: formatIdleNote(running),
            display: true,
            details: { lines: [formatIdleNote(running)], overflow: 0 },
          },
          { triggerTurn: true, deliverAs: "steer" },
        );
      }
    }

    if (refreshWidget) updateWidget();

    if (transitionLines.length > 0) {
      const capped = capStatusLines(transitionLines, STATUS_LINE_LIMIT);
      pi.sendMessage(
        {
          customType: "subagent_status",
          content: formatStatusAggregate(transitionLines, STATUS_LINE_LIMIT),
          display: true,
          details: { lines: capped.visibleLines, overflow: capped.overflow },
        },
        { triggerTurn: true, deliverAs: "steer" },
      );
    }
  }, 1000);

  (globalThis as any)[STATUS_INTERVAL_KEY] = statusInterval;
}

// ── Launch / watch ──

interface LaunchContext {
  sessionManager: { getSessionFile(): string | null; getSessionId(): string; getSessionDir(): string };
  cwd: string;
  /** Parent model/thinking, used when the agent definition pins no model. */
  inheritedModel?: string;
  inheritedThinking?: string;
  modelRegistry: ExtensionContext["modelRegistry"];
}

/**
 * Bash script that runs (or resumes) a child pi from a launch spec, shared by
 * launch and resume. It records pi's exit code for the parent watcher; a lead
 * child's script then kills the child's whole tmux session.
 */
export function buildChildScript(o: {
  spec: LaunchSpec;
  sessionFile: string;
  id: string;
  activityFile: string;
  artifactDir: string;
  promptArgs: string[];
  /** Host room the child joins; absent → no room. */
  room?: string;
}): string {
  const { spec } = o;
  const parts: string[] = [
    "pi", "--session", shellEscape(o.sessionFile),
    "-e", shellEscape(CHILD_EXTENSION), "-e", "builtin:codemode",
  ];
  if (spec.model) parts.push("--model", shellEscape(spec.model));

  // Multiline system prompts go through a file; pi reads path arguments.
  if (spec.systemPrompt) {
    const flag = spec.systemPrompt.mode === "replace" ? "--system-prompt" : "--append-system-prompt";
    const syspromptPath = join(o.artifactDir, "context", `${slug(spec.name)}-sysprompt-${o.id}.md`);
    mkdirSync(dirname(syspromptPath), { recursive: true });
    writeFileSync(syspromptPath, spec.systemPrompt.text, "utf8");
    parts.push(flag, shellEscape(syspromptPath));
  }
  if (spec.tools) parts.push("--tools", shellEscape(spec.tools));
  if (spec.denyTools.length > 0) parts.push("--exclude-tools", shellEscape(spec.denyTools.join(",")));
  for (const arg of o.promptArgs) parts.push(shellEscape(arg));

  const env: string[] = [];
  if (spec.agentDir) env.push(`PI_CODING_AGENT_DIR=${shellEscape(spec.agentDir)}`);
  if (spec.denyTools.length > 0) env.push(`PI_DENY_TOOLS=${shellEscape(spec.denyTools.join(","))}`);
  if (spec.spawns) env.push(`PI_SUBAGENT_SPAWNS=${shellEscape(spec.spawns.join(","))}`);
  env.push(`PI_SUBAGENT_PARENT_PANE=${shellEscape(process.env.TMUX_PANE ?? "")}`);
  env.push(`PI_SUBAGENT_NAME=${shellEscape(spec.name)}`);
  env.push(`PI_SUBAGENT_AGENT=${shellEscape(spec.agent)}`);
  if (spec.interactive) env.push("PI_SUBAGENT_INTERACTIVE=1");
  if (spec.lead) env.push("PI_SUBAGENT_LEAD=1");
  env.push(`PI_SUBAGENT_SESSION=${shellEscape(o.sessionFile)}`);
  env.push(`PI_SUBAGENT_ID=${shellEscape(o.id)}`);
  env.push(`PI_SUBAGENT_ACTIVITY_FILE=${shellEscape(o.activityFile)}`);
  if (o.room) env.push(`PI_ROOM=${shellEscape(o.room)}`);

  const statusFile = shellEscape(`${o.sessionFile}.status`);
  const lines = [
    "#!/bin/bash",
    `# Subagent "${spec.name.replace(/\n/g, " ")}" (${spec.agent}), session ${o.sessionFile}`,
  ];
  if (spec.cwd) lines.push(`cd ${shellEscape(spec.cwd)} || { echo 1 > ${statusFile}; exit 1; }`);
  // The spawner's own room must not leak into the child.
  lines.push("unset PI_ROOM");
  // Pipe stderr through a bounded writer; keep stdout/terminal interaction unchanged.
  const stderrWriter = `const fs = require("node:fs"); let tail = Buffer.alloc(0); const file = process.argv[1]; fs.writeFileSync(file, tail); process.stdin.on("data", chunk => { tail = Buffer.concat([tail, chunk]).subarray(-65536); fs.writeFileSync(file, tail); });`;
  lines.push(`exec 3> >(node -e ${shellEscape(stderrWriter)} ${shellEscape(`${o.sessionFile}.stderr`)})`);
  lines.push("stderr_pid=$!");
  lines.push(`{ ${env.join(" ")} ${parts.join(" ")} 3>&-; } 2>&3`);
  lines.push("child_status=$?");
  // Publish process exit before waiting: descendants may have inherited stderr's pipe.
  lines.push(`echo "$child_status" > ${statusFile}`);
  const crashWriter = `const fs = require("node:fs"); const os = require("node:os"); const file = process.argv[1]; const code = Number(process.argv[2]); if (code && !fs.existsSync(file + ".exit")) { const signal = Object.entries(os.constants.signals).find(([, n]) => n === code - 128)?.[0]; let stderrTail = ""; try { stderrTail = fs.readFileSync(file + ".stderr", "utf8").slice(-65536).split("\\n").slice(-30).join("\\n"); } catch {} fs.writeFileSync(file + ".exit", JSON.stringify({ type: "error", crash: true, exitCode: code, signal, stderrTail, errorMessage: "Subagent process exited " + code + (signal ? " (" + signal + ")" : "") })); }`;
  lines.push(`node -e ${shellEscape(crashWriter)} ${shellEscape(o.sessionFile)} "$child_status"`);
  lines.push("exec 3>&-", 'wait "$stderr_pid"');
  // Preserve crash-owned runs for the parent's inventory/manual recovery. The
  // watcher closes this surface; a restarted parent also adopts the status file.
  if (spec.lead) lines.push(`tmux wait-for ${shellEscape(`pi-subagent-reaped-${o.id}`)}`);
  return lines.join("\n") + "\n";
}

/** Start a child from a spec: lead → new tmux session, else window in own session. */
function startChild(o: {
  spec: LaunchSpec;
  sessionFile: string;
  promptArgs: string[];
  task: string;
  artifactDir: string;
}): RunningSubagent {
  const { spec, sessionFile } = o;
  const id = Math.random().toString(16).slice(2, 10);
  const startTime = Date.now();
  const activityFile = getSubagentActivityFile(o.artifactDir, id);
  mkdirSync(dirname(activityFile), { recursive: true });
  // Leftovers from an earlier run of this session would end the new watch at once.
  for (const suffix of [".status", ".exit"]) rmSync(`${sessionFile}${suffix}`, { force: true });

  const launchScriptFile = join(o.artifactDir, "subagent-scripts", `${slug(spec.name)}-${id}.sh`);
  mkdirSync(dirname(launchScriptFile), { recursive: true });
  writeFileSync(
    launchScriptFile,
    buildChildScript({
      spec, sessionFile, id, activityFile, artifactDir: o.artifactDir, promptArgs: o.promptArgs, room: hostRoom ?? undefined,
    }),
    { mode: 0o755 },
  );
  // Interactive shell: the child gets the user's rc env, like `tmux` tool runs.
  const command = viaUserShell(`bash ${shellEscape(launchScriptFile)}`);

  let surface: string;
  let sessionId: string | undefined;
  let tmuxSession: string | undefined;
  if (spec.lead) {
    const created = createSession({ name: `${sessionName(ownSession())}-${slug(spec.name)}`, cwd: spec.cwd, command });
    ({ paneId: surface, sessionId, name: tmuxSession } = created);
  } else {
    surface = createWindow({ name: spec.name, tag: { key: "@pi_subagent", value: spec.name }, cwd: spec.cwd, command });
  }

  const running: RunningSubagent = {
    id,
    name: spec.name,
    task: o.task,
    agent: spec.agent,
    model: spec.model,
    surface,
    sessionId,
    tmuxSession,
    startTime,
    sessionFile,
    launchScriptFile,
    activityFile,
    interactive: spec.interactive,
    awaitingReply: false,
    idleSteeredFor: null,
    statusState: createStatusState({ startTimeMs: startTime }),
  };
  runningSubagents.set(id, running);
  if (hostRoom) {
    try {
      writeMember(hostRoom, memberOf(running));
    } catch {}
  }
  return running;
}

/** Idempotent: a lead's whole session, else the child's window. */
function closeChild(running: Pick<RunningSubagent, "surface" | "sessionId">): void {
  if (running.sessionId) killSession(running.sessionId);
  else closeWindow(running.surface);
}

async function launchSubagent(params: LaunchParams, ctx: LaunchContext): Promise<RunningSubagent> {
  const signal = moduleAbortSignal();
  const def = loadAgentDefinition(params.agent);
  if (!def) throw new Error(`Agent "${params.agent}" not found.`);

  // Model comes only from the agent definition (or the parent); callers cannot override it.
  const pinnedModel = def.model;
  const effectiveModel = pinnedModel ?? ctx.inheritedModel;
  const effectiveThinking = def.thinking ?? (pinnedModel ? undefined : ctx.inheritedThinking);

  const sessionFile = ctx.sessionManager.getSessionFile();
  if (!sessionFile) throw new Error("No session file");
  const artifactDir = artifactDirFor(ctx.sessionManager.getSessionDir(), ctx.sessionManager.getSessionId());

  const cwd = params.cwd ? resolve(ctx.cwd, params.cwd) : ctx.cwd;
  const { effectiveAgentDir, agentDirEnv } = resolveSubagentPaths(cwd);
  await preflightAuth(effectiveModel, ctx.modelRegistry, effectiveAgentDir, agentConfigDir());
  signal.throwIfAborted();
  const sessionDir = sessionDirFor(cwd, effectiveAgentDir);

  // Deterministic child session path: no race when several children start at once.
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 23) + "Z";
  const uuid = Array.from({ length: 4 }, (_, i) => Math.random().toString(16).slice(2, i === 3 ? 6 : 10)).join("-");
  const childSessionFile = join(sessionDir, `${timestamp}_${uuid}.jsonl`);

  const modeHint = def.interactive ? INTERACTIVE_HINT : AUTO_EXIT_HINT;
  const summaryInstruction = def.interactive
    ? "Pass your final result to subagent_done as `message`."
    : "Your FINAL assistant message should summarize what you accomplished.";
  const identityInSystemPrompt = def.systemPromptMode && def.body;
  const roleBlock = def.body && !identityInSystemPrompt ? `\n\n${def.body}` : "";
  // Models otherwise stamp research/reports with their training-era date.
  const dateLine = `Current date: ${currentDate()}.`;
  const fullTask = `${roleBlock}\n\n${dateLine}\n\n${modeHint}\n\n${params.task}\n\n${summaryInstruction}`;

  const spec: LaunchSpec = {
    version: 2,
    name: params.name,
    agent: def.name,
    model: effectiveModel && (effectiveThinking ? `${effectiveModel}:${effectiveThinking}` : effectiveModel),
    fallbackModel: def.fallbackModel,
    systemPrompt: identityInSystemPrompt && def.body
      ? { mode: def.systemPromptMode === "replace" ? "replace" : "append", text: def.body }
      : undefined,
    tools: buildChildToolAllowlist(def.tools) ?? undefined,
    denyTools: resolveDenyTools(def),
    spawns: def.spawns !== undefined ? csv(def.spawns) : undefined,
    lead: def.lead,
    interactive: def.interactive,
    cwd,
    agentDir: agentDirEnv,
  };
  writeLaunchSpec(childSessionFile, spec);

  const artifactPath = join(artifactDir, "context", `${slug(params.name)}-${Math.random().toString(16).slice(2, 10)}.md`);
  mkdirSync(dirname(artifactPath), { recursive: true });
  writeFileSync(artifactPath, fullTask, "utf8");
  return startChild({ spec, sessionFile: childSessionFile, promptArgs: [`@${artifactPath}`], task: params.task, artifactDir });
}

const resumingSessions = new Set<string>();

/** Shared manual/fallback resume path. Auth completes before any process starts. */
async function resumeChild(spec: LaunchSpec, sessionFile: string, message: string | undefined,
  ctx: Pick<ExtensionContext, "modelRegistry" | "sessionManager">, signal = moduleAbortSignal(), task = message ?? "resumed session",
  replacingId?: string): Promise<RunningSubagent> {
  const tracked = () => [...runningSubagents.values()].some((child) => child.sessionFile === sessionFile && child.id !== replacingId);
  if (tracked() && !liveSessionPid(sessionFile) && (existsSync(`${sessionFile}.exit`) || existsSync(`${sessionFile}.status`))) {
    // The process can die just before the 1s watcher tick. Finish that watcher
    // (including cost, handover and roster cleanup) instead of rejecting recovery.
    const old = [...runningSubagents.values()].find((child) => child.sessionFile === sessionFile && child.id !== replacingId);
    await old?.completion;
  }
  if (tracked()) throw new Error("Session is still tracked as running/finishing; wait for completion or stop it first.");
  if (resumingSessions.has(sessionFile)) throw new Error("Session resume already in progress.");
  resumingSessions.add(sessionFile);
  try {
    await preflightAuth(spec.model, ctx.modelRegistry, spec.agentDir ?? agentConfigDir(), agentConfigDir());
    signal.throwIfAborted();
    if (tracked()) throw new Error("Session is already tracked by another watcher.");
    const pid = liveSessionPid(sessionFile);
    if (pid) throw new Error(`Session already open in live process ${pid}.`);
    if (nameTaken(spec.name, sessionFile, replacingId)) throw new Error(`A running subagent is already named "${spec.name}".`);
    const artifactDir = artifactDirFor(ctx.sessionManager.getSessionDir(), ctx.sessionManager.getSessionId());
    const promptArgs: string[] = [];
    if (message) {
      const file = join(artifactDir, "subagent-resume", `${slug(spec.name, "resume")}-${Date.now()}.md`);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, message, "utf8");
      promptArgs.push(`@${file}`);
    }
    writeLaunchSpec(sessionFile, spec);
    return startChild({ spec, sessionFile, promptArgs, task, artifactDir });
  } finally {
    resumingSessions.delete(sessionFile);
  }
}

/** Local calendar date, e.g. "2026-10-17 (Saturday)". */
export function currentDate(now = new Date()): string {
  const day = now.toLocaleDateString("en-US", { weekday: "long" });
  return `${now.toLocaleDateString("en-CA")} (${day})`;
}

export const AUTO_EXIT_HINT =
  "Complete your task autonomously. Ending your turn ends your run and returns your last message as the result, " +
  "unless your own subagents/tmux runs are still running (their results wake you). " +
  "Never end your turn to report progress, coordinate, or say you are continuing. " +
  "If the parent must act or decide, call caller_ping, then end your turn: you stay alive and the reply arrives as your next message.";

export const INTERACTIVE_HINT =
  "Complete your task. When finished, call subagent_done with your result; that ends your run. " +
  "Ending a turn without it leaves you idle in your own tmux session, where the user may talk to you. " +
  "If the parent must act or decide, call caller_ping, then end your turn: the reply arrives as your next message.";

/** Poll a launched child to completion, extract its summary, close its window/session. */
async function watchSubagent(
  running: RunningSubagent,
  signal: AbortSignal,
): Promise<SubagentResult> {
  const { name, task, surface, startTime, sessionFile } = running;

  try {
    const result = await pollForExit(surface, AbortSignal.any([signal, moduleAbortSignal()]), {
      interval: 1000,
      sessionFile,
      onTick: () => observeRunningSubagent(running),
    });

    const elapsed = Math.floor((Date.now() - startTime) / 1000);
    const fallback = result.errorMessage
      ? `Subagent error: ${result.errorMessage}`
      : result.exitCode !== 0
        ? `Sub-agent exited with code ${result.exitCode}`
        : result.reason === "closed"
          ? "Sub-agent closed without calling subagent_done."
          : "Sub-agent exited without output";
    const actualSessionFile = resolveSessionFile(sessionFile, join(agentConfigDir(), "sessions"));
    const spec = readLaunchSpec(sessionFile);
    if (actualSessionFile !== sessionFile && spec && !readLaunchSpec(actualSessionFile)) writeLaunchSpec(actualSessionFile, spec);
    let summary = result.summary ?? (existsSync(actualSessionFile)
      ? (findLastAssistantMessage(getNewEntries(actualSessionFile, 0), !result.errorMessage) ?? fallback)
      : fallback);
    if (result.handedOverWindows?.length) {
      summary += `\n\nHanded tmux windows to you: ${result.handedOverWindows.join(", ")}. ` +
        "These runs remain alive; use tmux read/stop with these names. Completion snapshots will arrive automatically.";
    }

    // Parent may itself be a non-interactive child. Register transferred runs
    // before releasing the pending-child blocker, not at the next 2s sweep.
    const adoptWindows = (globalThis as any)[Symbol.for("pi-tmux/adopt-windows")] as (() => void) | undefined;
    adoptWindows?.();
    return {
      name,
      task,
      summary,
      sessionFile: actualSessionFile,
      exitCode: result.exitCode,
      elapsed,
      ...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
    };
  } catch (err: any) {
    // Aborts come from stop (child already closed) or reload/shutdown (the
    // shutdown cascade decides by tags); never close the child here.
    const elapsed = Math.floor((Date.now() - startTime) / 1000);
    if (signal.aborted) {
      return { name, task, summary: "Subagent cancelled.", exitCode: 1, elapsed, error: "cancelled", sessionFile };
    }
    return {
      name,
      task,
      summary: `Subagent error: ${err?.message ?? String(err)}`,
      exitCode: 1,
      elapsed,
      error: err?.message ?? String(err),
      sessionFile: resolveSessionFile(sessionFile, join(agentConfigDir(), "sessions")),
    };
  }
}

export function resolveResultPresentation(
  result: Pick<SubagentResult, "exitCode" | "elapsed" | "summary" | "sessionFile" | "errorMessage">,
  name: string,
): string {
  const sessionRef = result.sessionFile
    ? `\n\nSession: ${result.sessionFile}\nResume: pi --session ${result.sessionFile}`
    : "";

  if (result.errorMessage) {
    return (
      `Sub-agent "${name}" failed after ${formatElapsed(result.elapsed)} ` +
      `(provider/agent error — auto-retry exhausted).\n\nError: ${result.errorMessage}\n\n` +
      `${result.summary}${sessionRef}`
    );
  }
  return result.exitCode !== 0
    ? `Sub-agent "${name}" failed (exit code ${result.exitCode}).\n\n${result.summary}${sessionRef}`
    : `Sub-agent "${name}" completed (${formatElapsed(result.elapsed)}).\n\n${result.summary}${sessionRef}`;
}

/** Wire the background watcher: results steer back into this session (pings come through the room). */
function trackSubagent(pi: ExtensionAPI, running: RunningSubagent) {
  const abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, moduleAbortSignal()]);
  running.abortController = abort;
  startWidgetRefresh();
  startStatusRefresh(pi);

  running.completion = watchSubagent(running, abort.signal)
    .then(async (result) => {
      if (signal.aborted || running.stopRequested) return;
      if (result.exitCode !== 0 || result.errorMessage) {
        const runs = ownedWindows("@pi_name", running.surface, true);
        if (runs.length) result.summary += `\n\nLive runs still owned by failed child (owner ${running.surface}${running.sessionId ? `, session ${running.sessionId}` : ""}):\n` +
          runs.map((run) => `• ${run.tag}: pane ${run.paneId}; command ${run.command}`).join("\n") +
          "\nChild surface retained. Ownership/control was NOT transferred; recover or clean up manually in tmux.";
        else closeChild(running);
      } else closeChild(running);
      // Per run (fallback resume = new run): this leg's cost lands even if the next leg fails.
      try { recordRunUsage(pi, { ...running, sessionFile: result.sessionFile ?? running.sessionFile }, latestCtx); } catch {}
      const recoverySessionFile = result.sessionFile ?? running.sessionFile;
      const saved = readLaunchSpec(recoverySessionFile) ?? readLaunchSpec(running.sessionFile);
      const retryAccess = !!result.errorMessage && isRetryableModelAccessError(result.errorMessage) && !saved?.modelAccessRetryUsed;
      const switchModel = !!result.errorMessage && isProviderRefusal(result.errorMessage) && !!saved?.fallbackModel && !saved.fallbackUsed;
      if (saved && (retryAccess || switchModel) && latestCtx) {
        // Consume budget durably before any await: reload/manual resume cannot retry twice.
        const attempted = retryAccess ? { ...saved, modelAccessRetryUsed: true }
          : { ...saved, fallbackUsed: true, fallbackFrom: saved.model };
        writeLaunchSpec(recoverySessionFile, attempted);
        if (recoverySessionFile !== running.sessionFile) writeLaunchSpec(running.sessionFile, attempted);
        try {
          // closeChild signals termination; wait for the actual writer to leave /proc.
          const deadline = Date.now() + 5000;
          while (liveSessionPid(running.sessionFile) && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 50));
            signal.throwIfAborted();
          }
          const next = await resumeChild({ ...attempted, model: retryAccess ? saved.model : saved.fallbackModel }, recoverySessionFile, "continue", latestCtx, signal, running.task, running.id);
          runningSubagents.delete(running.id);
          trackSubagent(pi, next);
          updateWidget();
          return; // Only the final attempt delivers completion.
        } catch (error) {
          if (signal.aborted || running.stopRequested) return;
          result.summary += `\n\n${retryAccess ? "Model-access retry" : `Fallback to ${saved.fallbackModel}`} could not start: ${error instanceof Error ? error.message : String(error)}`;
        }
      }
      if (saved?.modelAccessRetryUsed) result.summary += "\n\nTemporary model-access verification retried once in the same session/model.";
      if (saved?.fallbackUsed && saved.fallbackFrom && saved.model !== saved.fallbackFrom) {
        result.summary += `\n\nModel switch: ${saved.fallbackFrom} → ${saved.model} (provider refusal; automatic fallback used once).`;
      }
      runningSubagents.delete(running.id);
      updateWidget();

      pi.sendMessage(
        {
          customType: "subagent_result",
          content: resolveResultPresentation(result, running.name),
          display: true,
          details: {
            name: running.name,
            task: running.task,
            agent: running.agent,
            exitCode: result.exitCode,
            elapsed: result.elapsed,
            sessionFile: result.sessionFile,
            ...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
          },
        },
        { triggerTurn: true, deliverAs: "steer" },
      );
      // After delivery: a crash in between re-adopts and re-delivers, never loses it.
      endMember(running, result.exitCode !== 0 || result.errorMessage ? "failed" : "done", result.summary);
    })
    .catch((err) => {
      if (signal.aborted || running.stopRequested) return;
      runningSubagents.delete(running.id);
      updateWidget();
      pi.sendMessage(
        {
          customType: "subagent_result",
          content: `Sub-agent "${running.name}" error: ${err?.message ?? String(err)}`,
          display: true,
          details: { name: running.name, task: running.task, error: err?.message },
        },
        { triggerTurn: true, deliverAs: "steer" },
      );
      endMember(running, "failed", err?.message ?? String(err));
    });
}

// ── Target resolution ──

export function resolveTarget(
  running: Map<string, RunningSubagent>,
  ref: string | undefined,
): { running: RunningSubagent } | { error: string } {
  const wanted = ref?.trim();
  if (!wanted) return { error: "Provide a running subagent id or exact display name." };

  const byId = running.get(wanted);
  if (byId) return { running: byId };

  const matches = [...running.values()].filter((child) => child.name === wanted);
  if (matches.length === 1) return { running: matches[0] };
  if (matches.length === 0) return { error: `No running subagent with id or name "${wanted}".` };
  return {
    error: `Ambiguous subagent name "${wanted}". Matches: ${matches.map((c) => `${c.name} [${c.id}]`).join(", ")}`,
  };
}

// ── Tool ──

const ACTIONS = ["launch", "list", "status", "interrupt", "stop", "resume"] as const;

const SubagentParams = Type.Object({
  action: Type.Optional(
    Type.Unsafe<(typeof ACTIONS)[number]>({
      type: "string",
      enum: [...ACTIONS],
      description:
        "launch (default) spawns a child; list shows agent definitions you may launch; " +
        "status shows running and recently finished children; interrupt cancels a child's current turn; " +
        "stop kills a child and returns its last output; resume restarts a finished child session.",
    }),
  ),
  name: Type.Optional(
    Type.String({
      description:
        "launch: required, unique among running children; it is the child's room address and window label. " +
        "resume: optional rename (default: original name). interrupt/stop: may be used instead of id",
    }),
  ),
  task: Type.Optional(Type.String({ description: "launch: required, self-contained task prompt" })),
  agent: Type.Optional(Type.String({ description: "launch: required agent definition name (see action list)" })),
  cwd: Type.Optional(Type.String({ description: "Working directory for the child; picks up that folder's config" })),
  id: Type.Optional(Type.String({ description: "interrupt/stop: running child id or exact name" })),
  message: Type.Optional(Type.String({ description: "resume: optional prompt sent on restart" })),
  sessionPath: Type.Optional(Type.String({ description: "resume: required child session .jsonl path" })),
});

type SubagentToolParams = Static<typeof SubagentParams>;

function reply(text: string, details?: unknown, isError?: boolean) {
  return { content: [{ type: "text" as const, text }], details, isError };
}

function placement(running: RunningSubagent): string {
  return running.tmuxSession ? `in its own tmux session "${running.tmuxSession}"` : "in a tmux window";
}

const LAUNCH_CONTRACT =
  "Launching is fire-and-forget: the call returns immediately with an acknowledgement. " +
  "When the child finishes, the harness AUTOMATICALLY steers its result back and wakes you. " +
  "DO NOT poll, sleep, tail logs, or re-check status to detect completion. " +
  "DO NOT fabricate or assume results. After launching, end your turn or work on other independent tasks.";

/**
 * Children are found by tmux tags, not memory, so ones orphaned by an
 * earlier /reload are covered too. Reload keeps them (the process lives on).
 */
export function cascadeShutdown(reason: string): void {
  if (reason === "reload" || !isTmuxAvailable()) return;
  for (const window of ownedWindows("@pi_subagent")) closeWindow(window.paneId);
  for (const session of ownedSessions()) killSession(session);
}

/** Snapshot for the next module: plain data only, no watcher or stop state. */
export function reloadHandoff(children: Iterable<RunningSubagent>): RunningSubagent[] {
  return [...children].map(({ abortController: _a, stopRequested: _s, ...rest }) => ({ ...rest }));
}

/** Re-watch children handed off by the module this one replaced. Gone ones are dropped. */
function adoptHandoff(pi: ExtensionAPI): void {
  const g = globalThis as any;
  const parked = g[RELOAD_HANDOFF_KEY] as RunningSubagent[] | undefined;
  delete g[RELOAD_HANDOFF_KEY];
  if (!parked?.length || !isTmuxAvailable()) return;
  const lost: Array<Pick<RunningSubagent, "id" | "name" | "sessionFile">> = [];
  for (const running of parked) {
    if (runningSubagents.has(running.id)) continue;
    if (!isPaneAlive(running.surface) && !liveSessionPid(running.sessionFile) && !existsSync(`${running.sessionFile}.exit`)) {
      lost.push(running);
      continue;
    }
    // Known completion sidecars still deliver normally.
    runningSubagents.set(running.id, running);
    trackSubagent(pi, running);
  }
  reportLost(pi, lost);
}

function reportLost(pi: ExtensionAPI, lost: Array<Pick<RunningSubagent, "id" | "name" | "sessionFile">>): void {
  if (!lost.length) return;
  const lines = lost.map((member) => {
    const diagnostic = `Exit code ${readStatusSidecar(member.sessionFile)} (-1 = unknown).\n${silentDeath(member.sessionFile)}`;
    endMember(member, "lost", diagnostic);
    return `• ${member.name}\n  Resume: pi --session ${shellEscape(member.sessionFile)}\n` +
      `  Or tmux_subagent({ action: "resume", sessionPath: ${JSON.stringify(member.sessionFile)}, message: "continue" })\n${diagnostic}`;
  });
  pi.sendMessage({ customType: "subagent_lost", content: `Lost subagents (no live pane/process):\n${lines.join("\n\n")}`, display: true, details: { lost } },
    { triggerTurn: true, deliverAs: "steer" });
}

/**
 * After this process restarted (crash, `pi --continue`), re-watch room members
 * still marked running so their results are not lost. A member whose
 * window/session this pane no longer owns gets a dead pane id: pollForExit then
 * reports it from its sidecars instead of watching a reused, unrelated pane.
 */
function adoptRoomMembers(pi: ExtensionAPI): void {
  if (!hostRoom || !isTmuxAvailable()) return;
  const ownedPanes = new Set(ownedWindows("@pi_subagent").map((w) => w.paneId));
  const sessions = new Set(ownedSessions());
  const lost: Array<Pick<RunningSubagent, "id" | "name" | "sessionFile">> = [];
  for (const member of readMembers(hostRoom)) {
    if (member.status !== "running" || runningSubagents.has(member.id)) continue;
    const owned = member.sessionId ? sessions.has(member.sessionId) : ownedPanes.has(member.surface);
    if ((!owned || !isPaneAlive(member.surface)) && !liveSessionPid(member.sessionFile) && !existsSync(`${member.sessionFile}.exit`)) {
      lost.push(member);
      continue;
    }
    const running: RunningSubagent = {
      id: member.id,
      name: member.name,
      task: member.task,
      agent: member.agent,
      surface: owned ? member.surface : "%-1",
      sessionId: owned ? member.sessionId : undefined,
      tmuxSession: member.tmuxSession,
      startTime: member.startedAt,
      sessionFile: member.sessionFile,
      activityFile: member.activityFile,
      interactive: member.interactive,
      awaitingReply: false,
      idleSteeredFor: null,
      statusState: createStatusState({ startTimeMs: member.startedAt }),
    };
    runningSubagents.set(running.id, running);
    trackSubagent(pi, running);
  }
  reportLost(pi, lost);
}

let hostInboxDrain: (() => void) | undefined;

/** Child → host room messages (incl. caller_ping) steer into this session. */
function startHostInbox(pi: ExtensionAPI): void {
  const g = globalThis as any;
  clearInterval(g[HOST_INBOX_INTERVAL_KEY]);
  const room = hostRoom;
  if (!room) return;
  const drain = () => {
    try {
      drainInbox(room, HOST, (messages) => {
        for (const message of messages) {
          const child = [...runningSubagents.values()].find((c) => c.name === message.from);
          if (message.ping && child) child.awaitingReply = true;
        }
        pi.sendMessage(
          {
            customType: "room_message",
            content: messages.map(formatRoomMessage).join("\n\n---\n\n"),
            display: true,
            details: { inboxIds: messages.map((m) => m.inboxId), messages },
          },
          { triggerTurn: true, deliverAs: "steer" },
        );
      });
    } catch {}
  };
  hostInboxDrain = drain;
  g[HOST_INBOX_INTERVAL_KEY] = setInterval(drain, 1000);
  g[HOST_INBOX_INTERVAL_KEY].unref?.();
}

function roomScopes(): Scopes {
  return { self: process.env.PI_SUBAGENT_NAME ?? HOST, up: process.env.PI_ROOM, own: hostRoom ?? undefined };
}

/** The one agent-to-agent channel: parent, siblings, own children. Registered in every process. */
function registerRoomTool(pi: ExtensionAPI): void {
  // Each process publishes activity for both addresses: its host and its parent-room membership.
  const tools = new Map<string, { name: string; startedAt: number }>();
  let busy = false;
  let waiting = false;
  const publish = () => {
    const scopes = roomScopes();
    const activity = { busy, waiting, tools: [...tools.values()] };
    try { if (scopes.own) publishRoomActivity(scopes.own, HOST, activity); } catch {}
    try { if (scopes.up) publishRoomActivity(scopes.up, scopes.self, activity); } catch {}
  };
  const acknowledge = (ctx: ExtensionContext) => {
    const scopes = roomScopes();
    if (scopes.own) acknowledgePersistedInbox(scopes.own, HOST, () => ctx.sessionManager.getEntries());
    if (scopes.up) acknowledgePersistedInbox(scopes.up, scopes.self, () => ctx.sessionManager.getEntries());
  };
  pi.on("session_start", (_event, ctx) => {
    acknowledge(ctx);
    const scopes = roomScopes();
    if (scopes.own) releaseInbox(scopes.own, HOST);
    if (scopes.up) releaseInbox(scopes.up, scopes.self);
    waiting = scopes.up ? isRoomWaiting(scopes.up, scopes.self) : false;
    hostInboxDrain?.();
    busy = !ctx.isIdle(); tools.clear(); publish();
  });
  // Polling alone misses fast tools; queue steering before the next provider request.
  pi.on("tool_execution_end", () => hostInboxDrain?.());
  pi.on("turn_end", () => hostInboxDrain?.());
  pi.on("before_provider_request", (_event, ctx) => acknowledge(ctx));
  pi.on("before_agent_start", () => { busy = true; waiting = false; publish(); });
  pi.on("agent_settled", (_event, ctx) => {
    acknowledge(ctx);
    busy = false;
    tools.clear();
    const scopes = roomScopes();
    if (scopes.own) releaseInbox(scopes.own, HOST);
    if (scopes.up) releaseInbox(scopes.up, scopes.self);
    publish();
  });
  pi.on("tool_execution_start", (event) => {
    tools.set(event.toolCallId, { name: event.toolName, startedAt: Date.now() });
    busy = true;
    publish();
  });
  pi.on("tool_execution_end", (event) => { tools.delete(event.toolCallId); publish(); });
  pi.registerTool({
    name: "room",
    label: "Room",
    description: ROOM_TOOL_DESCRIPTION,
    promptSnippet: `room: message your parent ("${HOST}"), sibling agents, or your subagents; "members" lists them`,
    parameters: Type.Object({
      action: Type.Unsafe<"members" | "send" | "wait">({
        type: "string",
        enum: ["members", "send", "wait"],
        description: "members lists who you can reach; send queues a message; wait suppresses idle nags until your next turn",
      }),
      to: Type.Optional(
        Type.String({ description: `send: required; exact agent name from members, "${HOST}", or "all"` }),
      ),
      message: Type.Optional(Type.String({ description: "send: required message body" })),
    }),
    async execute(_toolCallId, params) {
      const scopes = roomScopes();
      if (params.action === "members") return reply(formatRoster(scopes), { to: [] as string[] });
      if (params.action === "wait") {
        waiting = true; publish();
        return reply("Marked deliberately waiting until your next turn. This does not keep a non-interactive child alive; use caller_ping when blocked on your parent.", { waiting: true });
      }
      if (!params.to || !params.message) throw new Error("send requires `to` and `message`.");
      const targets = sendRoom(scopes, params.to, params.message);
      // A message to a child answers its caller_ping.
      for (const t of targets) {
        if (t.room !== scopes.own) continue;
        for (const c of runningSubagents.values()) if (c.name === t.to) c.awaitingReply = false;
      }
      const names = targets.map((t) => t.to);
      return reply(`${targets.map(roomDeliveryStatus).join("\n")}. Do not wait for a reply; continue your task.`, { to: names });
    },
    renderCall(args, theme) {
      const a = args as { action?: string; to?: string; message?: string };
      const head = `${theme.fg("toolTitle", theme.bold("room"))} ${theme.fg("accent", a.action ?? "")}`;
      const to = a.to ? theme.fg("muted", ` → ${a.to}`) : "";
      const body = a.message ? `\n${theme.fg("dim", a.message.split("\n")[0].slice(0, 120))}` : "";
      return new Text(head + to + body, 0, 0);
    },
  });

  pi.registerMessageRenderer("room_message", (message, _options, theme) => {
    const d = message.details as { from?: string; body?: string; broadcast?: boolean; messages?: import("./room.ts").RoomMessage[] } | undefined;
    if (!d) return undefined;
    // `content` carries the agent-facing envelope (ids, reply hint); the user sees sender + body only.
    const messages = d.messages ?? [{ from: d.from ?? "?", to: "", body: d.body ?? "", ts: 0, broadcast: d.broadcast }];
    const box = new Box(1, 1, (text: string) => theme.bg("customMessageBg", text));
    const cards = messages.map((m) => {
      const target = m.broadcast ? " → all" : m.to && m.to !== HOST ? ` → ${m.to}` : "";
      const time = m.ts ? ` ${new Date(m.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : "";
      const icon = m.ping ? theme.fg("warning", "?") : theme.fg("accent", "✉");
      const tag = m.ping ? theme.fg("warning", " needs help") : "";
      return `${icon} ${theme.fg("toolTitle", theme.bold(m.from))}${theme.fg("dim", target)}${tag}${theme.fg("dim", time)}\n${m.body}`;
    });
    box.addChild(new Text(cards.join("\n\n"), 0, 0));
    return box;
  });
}

export default function tmuxSubagentsExtension(pi: ExtensionAPI) {
  // tmux-indicator keeps the tab "running" while any child is live.
  registerBackgroundActivity("subagents", () => runningSubagents.size);
  pi.on("session_start", (event, ctx) => {
    latestCtx = ctx;
    hostRoom = roomDir(ctx.sessionManager.getSessionId());
    acknowledgePersistedInbox(hostRoom, HOST, () => ctx.sessionManager.getEntries());
    releaseInbox(hostRoom, HOST);
    if (!process.env.PI_SUBAGENT_SESSION && event.reason !== "reload") {
      try {
        pruneRooms();
      } catch {}
    }
    startHostInbox(pi);
    // session_shutdown can fire without the process dying (session switch in
    // the same pid); a controller aborted there would leave every later watch
    // born dead, so replace it when a session starts.
    const g = globalThis as any;
    if ((g[POLL_ABORT_KEY] as AbortController | undefined)?.signal.aborted) {
      g[POLL_ABORT_KEY] = new AbortController();
    }
    if (event.reason === "reload") adoptHandoff(pi);
    else {
      delete g[RELOAD_HANDOFF_KEY];
      adoptRoomMembers(pi);
    }
  });

  pi.on("session_shutdown", (event) => {
    if (event.reason === "reload") (globalThis as any)[RELOAD_HANDOFF_KEY] = reloadHandoff(runningSubagents.values());
    clearInterval(widgetInterval ?? undefined);
    clearInterval(statusInterval ?? undefined);
    widgetInterval = null;
    statusInterval = null;
    (globalThis as any)[WIDGET_INTERVAL_KEY] = null;
    (globalThis as any)[STATUS_INTERVAL_KEY] = null;
    ((globalThis as any)[POLL_ABORT_KEY] as AbortController | undefined)?.abort();
    clearInterval((globalThis as any)[HOST_INBOX_INTERVAL_KEY]);
    hostInboxDrain = undefined;
    for (const child of runningSubagents.values()) {
      child.stopRequested = true;
      child.abortController?.abort();
      // cascadeShutdown kills them on every non-reload shutdown.
      if (event.reason !== "reload") endMember(child, "stopped", "Parent session ended.");
    }
    runningSubagents.clear();
    cascadeShutdown(event.reason);
  });

  registerRoomTool(pi);

  // Parents deny this tool to children via PI_DENY_TOOLS (agent `spawning: false`).
  const deniedTools = new Set(csv(process.env.PI_DENY_TOOLS));
  if (deniedTools.has("tmux_subagent")) return;

  pi.registerTool({
    name: "tmux_subagent",
    label: "Subagent",
    description:
      "Spawn and manage sub-agents in tmux. A child opens as a detached window in your tmux session; " +
      "agents marked lead get their own new tmux session, own it, and can spawn their own children there. " +
      `Omit action (or use action "launch") with name+task+agent to spawn one. ${LAUNCH_CONTRACT} ` +
      'Other actions: "list" (agent definitions you may launch), "status" (running + recently finished children), ' +
      '"interrupt" (cancel a child turn), "stop" (kill a child), "resume" (restart a finished child session). ' +
      "To message a running child, use the room tool.",
    promptSnippet:
      "Spawn sub-agents in tmux with tmux_subagent({ name, task, agent }). " + LAUNCH_CONTRACT,
    parameters: SubagentParams,
    executionMode: "sequential",

    async execute(_toolCallId, params: SubagentToolParams, _signal, _onUpdate, ctx) {
      const action = params.action ?? "launch";

      if (action === "list") {
        const spawnable = allowedSpawns();
        const list = discoverAgentDefinitions().filter((agent) => !spawnable || spawnable.has(agent.name));
        if (list.length === 0) return reply("No agent definitions you may launch.", { agents: [] });
        const lines = list.map((a) => {
          const tools = a.tools ? `tools: ${a.tools}` : `tools: defaults${a.denyTools ? ` minus ${a.denyTools}` : ""}`;
          const traits = [a.lead && "own tmux session", a.interactive && "interactive"].filter(Boolean).join(", ");
          return `• ${a.name}${a.model ? ` [${a.model}]` : ""}${a.description ? ` — ${a.description}` : ""} (${tools}${traits ? `; ${traits}` : ""})`;
        });
        return reply(lines.join("\n"), { agents: list });
      }

      if (action === "status") {
        const now = Date.now();
        const children = [...runningSubagents.values()];
        const finished = hostRoom ? readMembers(hostRoom).filter((m) => m.status !== "running").slice(-10) : [];
        const finishedText = finished.length
          ? `\n\nFinished (latest ${finished.length}):\n` +
            finished
              .map((m) => `• ${m.name}${m.agent ? ` (${m.agent})` : ""} — ${m.status}: ${(m.result ?? "").split("\n")[0].slice(0, 160)}\n  session: ${m.sessionFile}`)
              .join("\n")
          : "";
        if (children.length === 0) return reply(`No running subagents.${finishedText}`, { children: [], finished });
        const rows = children.map((child) => {
          observeRunningSubagent(child, now);
          const snapshot = classifyStatus(child.statusState, now);
          return {
            id: child.id,
            name: child.name,
            agent: child.agent,
            tmuxSession: child.tmuxSession,
            kind: snapshot.kind,
            elapsed: snapshot.elapsedText,
            sessionFile: child.sessionFile,
          };
        });
        const text = rows
          .map((row) =>
            `• ${row.name} [${row.id}]${row.agent ? ` (${row.agent})` : ""}${row.tmuxSession ? ` @${row.tmuxSession}` : ""} — ${row.kind}, ${row.elapsed}`)
          .join("\n");
        return reply(text + finishedText, { children: rows, finished });
      }

      if (action === "interrupt" || action === "stop") {
        const resolved = resolveTarget(runningSubagents, params.id ?? params.name);
        if ("error" in resolved) return reply(resolved.error, { error: resolved.error }, true);
        const child = resolved.running;

        if (action === "interrupt") {
          const now = Date.now();
          observeRunningSubagent(child, now);
          try {
            sendEscape(child.surface);
          } catch (error: any) {
            const message = `Failed to interrupt "${child.name}": ${error?.message ?? String(error)}`;
            return reply(message, { error: message }, true);
          }
          child.statusState = forceStatusAfterInterrupt(child.statusState, now);
          updateWidget();
          return reply(`Interrupt requested for "${child.name}".`, {
            id: child.id,
            name: child.name,
            status: "interrupt_requested",
          });
        }

        child.stopRequested = true;
        child.abortController?.abort();
        closeChild(child);
        runningSubagents.delete(child.id);
        updateWidget();

        let summary = "No output captured.";
        try {
          if (existsSync(child.sessionFile)) {
            summary = findLastAssistantMessage(getNewEntries(child.sessionFile, 0)) ?? summary;
          }
        } catch {}
        try { recordRunUsage(pi, child, ctx); } catch {}
        endMember(child, "stopped", summary);
        return reply(`Stopped "${child.name}". Last output:\n\n${summary}`, {
          id: child.id,
          name: child.name,
          status: "stopped",
          sessionFile: child.sessionFile,
        });
      }

      if (!isTmuxAvailable()) {
        return reply(`Subagents need tmux. ${tmuxSetupHint()}`, { error: "tmux not available" }, true);
      }
      if (!ctx.sessionManager.getSessionFile()) {
        return reply("No session file. Start pi with a persistent session.", { error: "no session file" }, true);
      }

      let running: RunningSubagent;
      if (action === "resume") {
        if (!params.sessionPath) return reply("Missing sessionPath for resume.", { error: "missing sessionPath" }, true);
        const requestedPath = resolve(ctx.cwd, params.sessionPath);
        params.sessionPath = resolveSessionFile(requestedPath, join(agentConfigDir(), "sessions"));
        if (params.sessionPath !== requestedPath && !readLaunchSpec(params.sessionPath)) {
          const legacySpec = readLaunchSpec(requestedPath);
          if (legacySpec) writeLaunchSpec(params.sessionPath, legacySpec);
        }
        if (!existsSync(params.sessionPath)) {
          return reply(`Session file not found: ${params.sessionPath}`, { error: "session not found" }, true);
        }
        const livePid = liveSessionPid(params.sessionPath);
        if (livePid) {
          const tracked = [...runningSubagents.values()].find((c) => c.sessionFile === params.sessionPath);
          const hint = tracked ? ` It is your running child "${tracked.name}" [${tracked.id}]: message it with the room tool instead.` : "";
          return reply(
            `Session ${params.sessionPath} is already open in live process ${livePid}; a second process would corrupt it.${hint}`,
            { error: "session already running" },
            true,
          );
        }

        // Re-apply the role the session was launched with.
        const saved = readLaunchSpec(params.sessionPath);
        if (!saved) {
          return reply(
            `No usable launch spec beside ${params.sessionPath} (not a subagent session, or launched by an older version). Launch a new subagent instead.`,
            { error: "no launch spec" },
            true,
          );
        }
        const refusal = spawnRefusal(saved.agent, allowedSpawns());
        if (refusal) return reply(refusal, { error: "spawn not allowed" }, true);
        const spec: LaunchSpec = {
          ...saved,
          name: params.name ?? saved.name,
          // Resumer's own denies still apply: resume must not escape them.
          denyTools: resolveDenyTools({ denyTools: saved.denyTools.join(",") }),
        };
        if (nameTaken(spec.name, params.sessionPath)) {
          return reply(`A running subagent is already named "${spec.name}". Pass another name.`, { error: "name taken" }, true);
        }
        try {
          running = await resumeChild(spec, params.sessionPath, params.message, ctx);
        } catch (error: any) {
          const message = `Resume failed: ${error?.message ?? String(error)}`;
          return reply(message, { error: message }, true);
        }
        trackSubagent(pi, running);
        return reply(`Session "${running.name}" resumed ${placement(running)}. ${LAUNCH_CONTRACT}`, {
          id: running.id,
          name: running.name,
          sessionPath: params.sessionPath,
          tmuxSession: running.tmuxSession,
          launchScriptFile: running.launchScriptFile,
          status: "started",
        });
      }

      // launch
      if (!params.name || !params.task || !params.agent) {
        return reply(
          "Missing name, task or agent. Provide all three to launch (see action list for agents), or set action to list/status/interrupt/stop/resume.",
          { error: "missing name, task or agent" },
          true,
        );
      }

      const refusal = spawnRefusal(params.agent, allowedSpawns());
      if (refusal) return reply(refusal, { error: "spawn not allowed" }, true);
      // Names address room members, so they must be unique among running children.
      if (nameTaken(params.name, "")) {
        return reply(`A running subagent is already named "${params.name}". Pick another name.`, { error: "name taken" }, true);
      }

      try {
        running = await launchSubagent(
          { name: params.name, task: params.task, agent: params.agent, cwd: params.cwd },
          {
            sessionManager: ctx.sessionManager as LaunchContext["sessionManager"],
            cwd: ctx.cwd,
            inheritedModel: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
            inheritedThinking: ctx.thinkingLevel,
            modelRegistry: ctx.modelRegistry,
          },
        );
      } catch (error: any) {
        const message = `Launch failed: ${error?.message ?? String(error)}`;
        return reply(message, { error: message }, true);
      }
      trackSubagent(pi, running);

      return reply(
        `Sub-agent "${params.name}" launched ${placement(running)} and is running in the background. ${LAUNCH_CONTRACT}`,
        {
          id: running.id,
          name: params.name,
          task: params.task,
          agent: params.agent,
          model: running.model,
          tmuxSession: running.tmuxSession,
          sessionFile: running.sessionFile,
          launchScriptFile: running.launchScriptFile,
          status: "started",
        },
      );
    },

    renderCall(args, theme) {
      const partial = args as Record<string, unknown>;
      const action = typeof partial.action === "string" ? partial.action : "launch";
      const name = typeof partial.name === "string" && partial.name ? partial.name : undefined;
      const target = name ?? (typeof partial.id === "string" ? partial.id : undefined);

      if (action !== "launch") {
        return new Text(
          `${theme.fg("accent", "▸")} ${theme.fg("toolTitle", theme.bold(target ?? action))}${theme.fg("dim", ` — ${action}`)}`,
          0,
          0,
        );
      }

      const agent =
        typeof partial.agent === "string" && partial.agent ? theme.fg("dim", ` (${partial.agent})`) : "";
      const cwdHint = typeof partial.cwd === "string" && partial.cwd ? theme.fg("dim", ` in ${partial.cwd}`) : "";
      let text = "▸ " + theme.fg("toolTitle", theme.bold(target ?? "(unnamed)")) + agent + cwdHint;

      // renderCall runs while arguments stream in, so keep the task preview short.
      const task = typeof partial.task === "string" ? partial.task : "";
      if (task) {
        const firstLine = task.split("\n").find((line: string) => line.trim()) ?? "";
        const preview = firstLine.length > 100 ? firstLine.slice(0, 100) + "…" : firstLine;
        if (preview) text += "\n" + theme.fg("toolOutput", preview);
        const totalLines = task.split("\n").length;
        if (totalLines > 1) text += theme.fg("muted", ` (${totalLines} lines)`);
      }
      return new Text(text, 0, 0);
    },

    renderResult(result, _opts, theme) {
      const details = result.details as any;
      if (details?.status === "started") {
        return new Text(
          `${theme.fg("accent", "▸")} ${theme.fg("toolTitle", theme.bold(details.name ?? "subagent"))}${theme.fg("dim", " — started")}`,
          0,
          0,
        );
      }
      if (details?.status) {
        return new Text(
          `${theme.fg("accent", "▸")} ${theme.fg("toolTitle", theme.bold(details.name ?? details.id ?? "subagent"))}${theme.fg("dim", ` — ${details.status.replace(/_/g, " ")}`)}`,
          0,
          0,
        );
      }
      const first = result.content[0] as { text?: string } | undefined;
      return new Text(theme.fg("dim", typeof first?.text === "string" ? first.text : ""), 0, 0);
    },
  });

  pi.registerMessageRenderer("subagent_result", (message, options, theme) => {
    const details = message.details as any;
    if (!details) return undefined;

    return {
      invalidate() {},
      render(width: number): string[] {
        const name = details.name ?? "subagent";
        const exitCode = details.exitCode ?? 0;
        const errorMessage = typeof details.errorMessage === "string" ? details.errorMessage : "";
        const failed = exitCode !== 0 || !!errorMessage;
        const elapsed = details.elapsed != null ? formatElapsed(details.elapsed) : "?";
        const bgFn = (text: string) => theme.bg(failed ? "toolErrorBg" : "toolSuccessBg", text);
        const icon = failed ? theme.fg("error", "✗") : theme.fg("success", "✓");
        const status = errorMessage
          ? "failed (provider/agent error)"
          : failed
            ? `failed (exit ${exitCode})`
            : "completed";
        const agentTag = details.agent ? theme.fg("dim", ` (${details.agent})`) : "";
        const header = `${icon} ${theme.fg("toolTitle", theme.bold(name))}${agentTag} ${theme.fg("dim", "—")} ${status} ${theme.fg("dim", `(${elapsed})`)}`;

        const raw = typeof message.content === "string" ? message.content : "";
        const summary = raw
          .replace(/\n\nSession: .+\nResume: .+$/, "")
          .replace(`Sub-agent "${name}" completed (${elapsed}).\n\n`, "")
          .replace(`Sub-agent "${name}" failed (exit code ${exitCode}).\n\n`, "");

        const contentLines = [header];
        if (options.expanded) {
          if (summary) for (const line of summary.split("\n")) contentLines.push(line.slice(0, width - 6));
          if (details.sessionFile) {
            contentLines.push("", theme.fg("dim", `Session: ${details.sessionFile}`));
            contentLines.push(theme.fg("dim", `Resume:  pi --session ${details.sessionFile}`));
          }
        } else {
          if (summary) {
            const lines = summary.split("\n");
            for (const line of lines.slice(0, 5)) contentLines.push(theme.fg("dim", line.slice(0, width - 6)));
            if (lines.length > 5) contentLines.push(theme.fg("muted", `… ${lines.length - 5} more lines`));
          }
          contentLines.push(theme.fg("muted", options.keyHint("app.tools.expand", "to expand")));
        }

        const box = new Box(1, 1, bgFn);
        box.addChild(new Text(contentLines.join("\n"), 0, 0));
        return ["", ...box.render(width)];
      },
    };
  });

  pi.registerMessageRenderer("subagent_status", (message, options, theme) => {
    const details = message.details as any;
    const lines: string[] = Array.isArray(details?.lines) ? details.lines : [];
    const overflow = typeof details?.overflow === "number" ? details.overflow : 0;
    if (lines.length === 0 && overflow === 0) return undefined;

    return {
      invalidate() {},
      render(width: number): string[] {
        const lineWidth = Math.max(0, width - 6);
        const contentLines = [
          `${theme.fg("accent", "•")} ${theme.fg("toolTitle", theme.bold("Subagent status"))}`,
          ...lines.map((line) => theme.fg("dim", truncateToWidth(line, lineWidth))),
        ];
        if (overflow > 0) contentLines.push(theme.fg("muted", `+${overflow} more running.`));
        if (!options.expanded) contentLines.push(theme.fg("muted", options.keyHint("app.tools.expand", "to expand")));

        const box = new Box(1, 1, (text: string) => theme.bg("customMessageBg", text));
        box.addChild(new Text(contentLines.join("\n"), 0, 0));
        return ["", ...box.render(width)];
      },
    };
  });

  pi.registerMessageRenderer("subagent_ping", (message, options, theme) => {
    const details = message.details as any;
    if (!details) return undefined;

    return {
      invalidate() {},
      render(width: number): string[] {
        const name = details.name ?? "subagent";
        const agentTag = details.agent ? theme.fg("dim", ` (${details.agent})`) : "";
        const header = `${theme.fg("accent", "?")} ${theme.fg("toolTitle", theme.bold(name))}${agentTag} ${theme.fg("dim", "— needs help")}`;
        const contentLines = [header];

        if (options.expanded) {
          contentLines.push("", details.message ?? "");
          if (details.sessionFile) contentLines.push("", theme.fg("dim", `Session: ${details.sessionFile}`));
        } else {
          contentLines.push(theme.fg("dim", (details.message ?? "").split("\n")[0].slice(0, width - 10)));
          contentLines.push(theme.fg("muted", options.keyHint("app.tools.expand", "to expand")));
        }

        const box = new Box(1, 1, (text: string) => theme.bg("toolSuccessBg", text));
        box.addChild(new Text(contentLines.join("\n"), 0, 0));
        return ["", ...box.render(width)];
      },
    };
  });
}
