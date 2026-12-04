import { execFileSync } from "node:child_process";
import { setTimeout } from "node:timers/promises";

interface ProcessInfo {
	pid: number;
	parent: number;
	group: number;
	session: number;
	started: string;
}

function processes(): ProcessInfo[] {
	return execFileSync("ps", ["-eo", "pid=,ppid=,pgid=,sid=,lstart="], { encoding: "utf8", timeout: 5000 })
		.trim().split("\n").map((line) => {
			const [pid, parent, group, session, ...started] = line.trim().split(/\s+/);
			return { pid: Number(pid), parent: Number(parent), group: Number(group), session: Number(session), started: started.join(" ") };
		});
}

/** Include reparented jobs in the pane's session, plus descendants with their own sessions. */
export async function terminatePaneProcesses(paneId: string): Promise<void> {
	const root = Number(execFileSync("tmux", ["display-message", "-p", "-t", paneId, "#{pane_pid}"], { encoding: "utf8", timeout: 5000 }).trim());
	if (!Number.isInteger(root) || root <= 1 || root === process.pid) throw new Error(`Unsafe pane PID: ${root}`);
	const initial = processes();
	const pane = initial.find((p) => p.pid === root);
	if (!pane) return;
	const own = initial.find((p) => p.pid === process.pid);
	if (pane.session === own?.session) throw new Error("Refusing to terminate Pi's process session");
	const tracked = new Map<number, ProcessInfo>();
	function collect(list: ProcessInfo[]) {
		for (const p of list) {
			if (p.pid === root || (pane!.session === root && p.session === root)) tracked.set(p.pid, p);
		}
		let changed: boolean;
		do {
			changed = false;
			for (const p of list) {
				if (!tracked.has(p.pid) && tracked.has(p.parent)) {
					tracked.set(p.pid, p);
					changed = true;
				}
			}
		} while (changed);
	}
	function signal(list: ProcessInfo[], sig: NodeJS.Signals) {
		const live = list.filter((p) => tracked.get(p.pid)?.started === p.started && p.pid !== process.pid);
		const groups = new Set(live.filter((p) => p.pid === p.group && p.group !== own?.group).map((p) => p.group));
		const send = (pid: number) => {
			try { process.kill(pid, sig); } catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
			}
		};
		for (const group of groups) send(-group);
		// A descendant can share an external process group. Never signal that group.
		for (const p of live) if (!groups.has(p.group)) send(p.pid);
	}
	collect(initial);
	signal(initial, "SIGTERM");
	await setTimeout(500);
	const remaining = processes();
	collect(remaining);
	// Freeze before killing so a waiting shell cannot start its next command.
	signal(remaining, "SIGSTOP");
	signal(remaining, "SIGKILL");
}
