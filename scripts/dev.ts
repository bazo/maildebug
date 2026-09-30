#!/usr/bin/env bun
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";

import { resolveDevControlSocketPath } from "./dev-control/protocol";
import type { DevControlResult, DevControlState, DevControlStatus } from "./dev-control/protocol";
import { startDevControlServer, type DevControlServerHandle } from "./dev-control/server";

/**
 * maildebug's dev supervisor: builds and runs the Go server (SMTP + HTTP API),
 * keeps the Vite UI dev server running across Go restarts, and serves the
 * dev-control socket so an agent can drive a restart (`bun run dev:restart`)
 * without the user's involvement — see `scripts/dev-control/` and
 * `scripts/dev-cli.ts` for the client side.
 *
 * Ported from StorePilot's `scripts/dev.ts` (itself from brain-core's
 * dev-control supervisor). Replaces running `task server` (air) and
 * `task client` (vite) in two terminals: this single process supervises both,
 * and a restart only ever touches the Go side.
 *
 * Deliberately NOT a file watcher (no chokidar): restarts are always explicit,
 * either the developer's Ctrl-C-and-rerun today, or an agent's `dev:restart`
 * from here on.
 */

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const UI_DIR = path.join(REPO_ROOT, "ui");
const UI_DIST_DIR = path.join(UI_DIR, "dist");
const BUILD_DIR = path.join(REPO_ROOT, ".maildebug-devbuild");
const MAX_LOG_LINES = 400;
const READY_POLL_MS = 300;
const KILL_GRACE_MS = 5_000;
const INITIAL_BOOT_TIMEOUT_MS = 30_000;

// main.go reads these MAILDEBUG_-prefixed vars itself (via its own dotenv
// loading); the supervisor only needs them to know where to poll for
// readiness. When run through `task dev` (recommended), Taskfile's own
// `dotenv: ["maildebug.env", ".env"]` has already exported them here too.
const API_PORT = Number(process.env.MAILDEBUG_API_PORT ?? 8100);
const SMTP_PORT = Number(process.env.MAILDEBUG_SMTP_PORT ?? 1025);

function run(cmd: string[], opts: { cwd?: string } = {}): Promise<number> {
	const proc = Bun.spawn(cmd, {
		cwd: opts.cwd ?? REPO_ROOT,
		stdout: "inherit",
		stderr: "inherit",
		stdin: "ignore",
	});
	return proc.exited;
}

async function pumpLines(
	stream: ReadableStream<Uint8Array> | null,
	onLine: (line: string) => void,
): Promise<void> {
	if (!stream) {
		return;
	}
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	try {
		for (;;) {
			const { value, done } = await reader.read();
			if (done) {
				break;
			}
			buffer += decoder.decode(value, { stream: true });
			const lines = buffer.split("\n");
			buffer = lines.pop() ?? "";
			for (const line of lines) {
				onLine(line);
			}
		}
		if (buffer) {
			onLine(buffer);
		}
	} catch {
		// Stream destroyed under us (process killed) — nothing left to read.
	}
}

type GoChild = ReturnType<typeof Bun.spawn>;

/** Drops build outputs from earlier generations; the current one is kept. */
function cleanupOldBuilds(currentGeneration: number): void {
	let entries: string[];
	try {
		entries = readdirSync(BUILD_DIR);
	} catch {
		return;
	}
	const keep = `maildebug-${currentGeneration}`;
	for (const entry of entries) {
		if (entry !== keep) {
			try {
				rmSync(path.join(BUILD_DIR, entry), { force: true });
			} catch {
				// Best effort; a leaked build artifact is not worth failing a restart over.
			}
		}
	}
}

async function buildBinary(
	generation: number,
): Promise<{ ok: true; path: string } | { ok: false; message: string }> {
	mkdirSync(BUILD_DIR, { recursive: true });
	const binPath = path.join(BUILD_DIR, `maildebug-${generation}`);
	// main.go embeds ui/dist (`//go:embed ui/dist`); the directory must exist
	// (checked/populated once in main() below) or this fails to compile.
	const proc = Bun.spawn(["go", "build", "-o", binPath, "."], {
		cwd: REPO_ROOT,
		stdout: "pipe",
		stderr: "pipe",
		env: process.env,
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	if (exitCode !== 0) {
		const message = `${stdout}${stderr}`.trim() || `go build exited with code ${exitCode}`;
		return { ok: false, message };
	}
	return { ok: true, path: binPath };
}

class Supervisor {
	state: DevControlState = "booting";
	generation = 0;
	readonly startedAt = Date.now();
	lastRestartReason: string | null = null;
	goChild: GoChild | null = null;
	logs: string[] = [];
	/** Serializes restarts so two overlapping requests never race the same port/binary. */
	private queue: Promise<void> = Promise.resolve();
	private restartInFlight = false;

	private log(line: string): void {
		this.logs.push(line);
		if (this.logs.length > MAX_LOG_LINES) {
			this.logs.shift();
		}
		console.log(`[maildebug] ${line}`);
	}

	status(): DevControlStatus {
		return {
			state: this.state,
			generation: this.generation,
			pid: process.pid,
			goPid: this.goChild?.pid ?? null,
			apiPort: API_PORT,
			smtpPort: SMTP_PORT,
			viteRunning: viteChild !== null && viteChild.exitCode === null,
			uptimeMs: Date.now() - this.startedAt,
			lastRestartReason: this.lastRestartReason,
		};
	}

	private async waitForReady(timeoutMs: number, child: GoChild): Promise<boolean> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (child.exitCode !== null) {
				return false; // the process died before it ever answered
			}
			try {
				// Cheapest route that proves the HTTP API (and the bbolt storage it
				// opens before serving anything) is actually up — main.go has no
				// dedicated health endpoint.
				const res = await fetch(`http://127.0.0.1:${API_PORT}/messages?maxPerPage=1`, {
					signal: AbortSignal.timeout(1_000),
				});
				if (res.ok) {
					return true;
				}
			} catch {
				// Not listening yet.
			}
			await Bun.sleep(READY_POLL_MS);
		}
		return false;
	}

	private async killGo(): Promise<void> {
		const child = this.goChild;
		if (!child) {
			return;
		}
		this.goChild = null;
		child.kill("SIGTERM");
		const exited = await Promise.race([
			child.exited.then(() => true),
			Bun.sleep(KILL_GRACE_MS).then(() => false),
		]);
		if (!exited) {
			child.kill("SIGKILL");
			await child.exited;
		}
	}

	/** The actual boot attempt; `restart()` is the serializing wrapper callers use. */
	private async boot(reason: string | undefined, timeoutMs: number): Promise<DevControlResult> {
		const startedBoot = Date.now();
		this.generation += 1;
		const generation = this.generation;
		if (reason) {
			this.lastRestartReason = reason;
		}
		this.logs = [];
		this.state = "booting";

		const built = await buildBinary(generation);
		if (!built.ok) {
			// A build failure never touches whatever is already serving — no downtime
			// from a typo. (On the very first boot there is nothing to preserve.)
			this.state = this.goChild ? "ready" : "shutdown";
			const logs = built.message.split("\n").slice(-40);
			return { ok: false, code: "boot-failed", message: built.message, logs };
		}

		await this.killGo();

		const child = Bun.spawn([built.path], {
			cwd: REPO_ROOT,
			stdout: "pipe",
			stderr: "pipe",
			env: process.env,
		});
		this.goChild = child;
		void pumpLines(child.stdout as ReadableStream<Uint8Array> | null, (l) => this.log(l));
		void pumpLines(child.stderr as ReadableStream<Uint8Array> | null, (l) => this.log(l));

		const ready = await this.waitForReady(timeoutMs, child);
		cleanupOldBuilds(generation);

		if (!ready) {
			const crashed = child.exitCode !== null;
			if (!crashed) {
				child.kill("SIGKILL");
			}
			this.goChild = null;
			this.state = "shutdown";
			return {
				ok: false,
				code: crashed ? "boot-failed" : "timeout",
				exitCode: child.exitCode ?? undefined,
				message: crashed
					? `maildebug exited with code ${child.exitCode}`
					: `timed out waiting for http://127.0.0.1:${API_PORT}/messages`,
				logs: this.logs.slice(-40),
			};
		}

		this.state = "ready";
		return {
			ok: true,
			apiPort: API_PORT,
			smtpPort: SMTP_PORT,
			generation,
			durationMs: Date.now() - startedBoot,
		};
	}

	/**
	 * `force` queues behind an in-flight restart instead of racing it; without it,
	 * a second request while one is running is rejected as `busy` rather than
	 * silently piling up.
	 */
	async restart(req: {
		reason?: string;
		wait: boolean;
		timeoutMs: number;
		force: boolean;
	}): Promise<DevControlResult> {
		if (this.restartInFlight && !req.force) {
			return { ok: false, code: "busy", message: "a restart is already in progress" };
		}
		const previous = this.queue;
		let result: DevControlResult;
		const run = previous.then(async () => {
			this.restartInFlight = true;
			try {
				result = await this.boot(req.reason, req.timeoutMs);
			} finally {
				this.restartInFlight = false;
			}
		});
		this.queue = run.catch(() => {});
		await run;
		return result!;
	}

	stop(): void {
		if (this.state === "stopping") {
			return;
		}
		this.state = "stopping";
		void (async () => {
			await this.killGo();
			viteChild?.kill("SIGTERM");
			controlHandle?.close();
			// Let the ack/ready frame reach the client before the process (and its
			// socket) disappears out from under the write.
			await Bun.sleep(150);
			process.exit(0);
		})();
	}
}

let viteChild: GoChild | null = null;
let controlHandle: DevControlServerHandle | null = null;
const supervisor = new Supervisor();

async function main(): Promise<void> {
	mkdirSync(BUILD_DIR, { recursive: true });

	if (!existsSync(UI_DIST_DIR)) {
		// main.go's `//go:embed ui/dist` fails to compile if the directory is
		// missing outright — a fresh clone needs one real build even though Vite
		// (not the embedded copy) serves the UI for the rest of this session.
		console.log("[dev] ui/dist missing — building once so `go build` can embed it");
		await run(["bun", "run", "build"], { cwd: UI_DIR });
	}

	console.log("[dev] starting vite (:5173)");
	viteChild = Bun.spawn(["bunx", "vite"], {
		cwd: UI_DIR,
		stdout: "inherit",
		stderr: "inherit",
		stdin: "ignore",
	});

	const socketPath = resolveDevControlSocketPath({ cwd: REPO_ROOT });
	controlHandle = await startDevControlServer({
		socketPath,
		app: "maildebug",
		cwd: REPO_ROOT,
		handlers: {
			status: () => supervisor.status(),
			restart: (req) => supervisor.restart(req),
			stop: () => supervisor.stop(),
		},
		log: (message) => console.log(`[dev] ${message}`),
	});
	if (controlHandle.path) {
		console.log(`[dev] control socket: ${controlHandle.path}`);
	}

	const initial = await supervisor.restart({
		wait: true,
		timeoutMs: INITIAL_BOOT_TIMEOUT_MS,
		force: true,
	});
	if (!initial.ok) {
		console.error(`[dev] initial boot failed: ${initial.message ?? initial.code}`);
	} else {
		console.log(
			`[dev] maildebug ready — SMTP :${initial.smtpPort}, HTTP API :${initial.apiPort}`,
		);
	}

	const shutdown = () => supervisor.stop();
	process.on("SIGINT", shutdown);
	process.on("SIGTERM", shutdown);
}

await main();
