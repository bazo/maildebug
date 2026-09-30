import { createHash } from "node:crypto";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Wire contract for maildebug's dev-server control socket: the Bun supervisor
 * (`scripts/dev.ts`, the server side) and `bun run dev:restart|dev:status|dev:stop`
 * (`scripts/dev-cli.ts`, the client side).
 *
 * Ported from StorePilot's `scripts/dev-control/protocol.ts` (itself ported from
 * brain-core's `src/cli/dev-control/protocol.ts`) rather than imported — maildebug
 * is its own repo with no brainz/storepilot dependency, and the protocol is a
 * handful of small, dependency-free files. Kept free of heavy imports for the same
 * reason as the original: the client is a one-shot CLI invocation that must not
 * pull in anything beyond node/bun builtins just to write one JSON line.
 */

/** Bumped on any incompatible frame change; mismatches are reported, not guessed at. */
export const DEV_CONTROL_PROTOCOL_VERSION = 1;

/** Supervisor lifecycle state, as reported by `status`. */
export type DevControlState = "booting" | "ready" | "stopping" | "shutdown";

export type DevControlErrorCode =
	| "boot-failed"
	| "timeout"
	| "shutting-down"
	| "busy"
	| "bad-request"
	| "unsupported-protocol";

// --- Frames -----------------------------------------------------------------

export interface DevControlHello {
	type: "hello";
	protocol: number;
	pid: number;
	app: string;
	cwd: string;
}

export type DevControlRequest =
	| {
			id: string;
			type: "restart";
			reason?: string;
			wait?: boolean;
			timeoutMs?: number;
			force?: boolean;
	  }
	| { id: string; type: "status" }
	| { id: string; type: "stop" }
	| { id: string; type: "ping" };

export interface DevControlStatus {
	state: DevControlState;
	generation: number;
	pid: number;
	/** The currently running `maildebug` binary's pid, or null. */
	goPid: number | null;
	apiPort: number;
	smtpPort: number;
	/** Whether the separate Vite dev server (kept alive across Go restarts) is up. */
	viteRunning: boolean;
	uptimeMs: number;
	lastRestartReason: string | null;
}

/** Outcome of a restart request — the payload behind `ready` / `error` frames. */
export type DevControlResult =
	| { ok: true; apiPort: number; smtpPort: number; generation: number; durationMs: number }
	| {
			ok: false;
			code: DevControlErrorCode;
			exitCode?: number;
			message?: string;
			/** Last log lines from the boot attempt, for a failure report without a log hunt. */
			logs?: string[];
	  };

export type DevControlResponse =
	| DevControlHello
	| { id: string; type: "ack"; state: DevControlState; generation: number }
	| ({ id: string; type: "ready" } & Extract<DevControlResult, { ok: true }>)
	| ({ id: string; type: "error" } & Extract<DevControlResult, { ok: false }>)
	| ({ id: string; type: "status" } & DevControlStatus)
	| { id: string; type: "pong" };

// --- Socket path ------------------------------------------------------------

/** Control frames are tiny; anything approaching this is a confused client. */
export const MAX_LINE_BUFFER_BYTES = 64 * 1024;

/** Keep the whole path well under macOS's 104-byte sun_path limit. */
const MAX_SLUG_LENGTH = 20;

function canonicalCwd(cwd: string): string {
	try {
		return realpathSync(cwd);
	} catch {
		// A cwd that can't be resolved still yields a stable key; both sides
		// compute it the same way, which is all that matters.
		return path.resolve(cwd);
	}
}

/**
 * Per-uid parent directory for control sockets. Deliberately NOT a fixed name
 * directly in /tmp: a world-writable /tmp lets another user pre-create the path
 * and intercept, and two users on the same machine would collide.
 */
export function devControlSocketDir(): string {
	const uid = typeof process.getuid === "function" ? process.getuid() : 0;
	// NOT os.tmpdir(): on macOS that is a per-user /var/folders/xx/…/T path around
	// 50 characters long, which together with the app slug and hash overruns the
	// 104-byte sun_path limit. /tmp exists on every unix and is short; the 0700
	// per-uid subdir below is what provides the isolation.
	const base = existsSync("/tmp") ? "/tmp" : os.tmpdir();
	return path.join(base, `maildebug-dev-${uid}`);
}

export function ensureDevControlSocketDir(): string {
	const dir = devControlSocketDir();
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	return dir;
}

/**
 * Deterministic socket path for a maildebug checkout. Client and server both
 * derive it from the REAL path — on macOS `/tmp` is a symlink to `/private/tmp`,
 * so skipping realpath makes an agent invoking from a symlinked cwd miss the
 * running server entirely.
 */
export function resolveDevControlSocketPath(opts: {
	cwd: string;
	env?: Record<string, string | undefined>;
}): string {
	const explicit = (opts.env ?? process.env).MAILDEBUG_DEV_SOCKET;
	if (explicit) {
		return explicit;
	}
	const resolved = canonicalCwd(opts.cwd);
	const slug =
		path
			.basename(resolved)
			.toLowerCase()
			.replace(/[^a-z0-9-]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, MAX_SLUG_LENGTH) || "app";
	const hash = createHash("sha1").update(resolved).digest("hex").slice(0, 8);
	return path.join(devControlSocketDir(), `${slug}-${hash}-dev.sock`);
}

// --- Codec ------------------------------------------------------------------

export function encodeFrame(frame: DevControlRequest | DevControlResponse): string {
	return `${JSON.stringify(frame)}\n`;
}

export interface LineDecoder {
	push(chunk: string): void;
}

/**
 * Newline-delimited line splitter with a bounded buffer. A peer that never
 * sends a newline would otherwise grow the buffer without bound.
 */
export function createLineDecoder(opts: {
	onLine: (line: string) => void;
	onOverflow: () => void;
	maxBytes?: number;
}): LineDecoder {
	const maxBytes = opts.maxBytes ?? MAX_LINE_BUFFER_BYTES;
	let buffer = "";
	return {
		push(chunk: string) {
			buffer += chunk;
			if (buffer.length > maxBytes) {
				buffer = "";
				opts.onOverflow();
				return;
			}
			const lines = buffer.split("\n");
			buffer = lines.pop() ?? "";
			for (const line of lines) {
				if (line.trim()) {
					opts.onLine(line);
				}
			}
		},
	};
}

/** Structural check for a client frame — the server trusts nothing off the wire. */
export function parseRequest(line: string): DevControlRequest | null {
	let value: unknown;
	try {
		value = JSON.parse(line);
	} catch {
		return null;
	}
	if (typeof value !== "object" || value === null) {
		return null;
	}
	const frame = value as Record<string, unknown>;
	if (typeof frame.id !== "string" || typeof frame.type !== "string") {
		return null;
	}
	switch (frame.type) {
		case "restart":
			return {
				id: frame.id,
				type: "restart",
				reason: typeof frame.reason === "string" ? frame.reason : undefined,
				wait: frame.wait !== false,
				timeoutMs: typeof frame.timeoutMs === "number" ? frame.timeoutMs : undefined,
				force: frame.force === true,
			};
		case "status":
			return { id: frame.id, type: "status" };
		case "stop":
			return { id: frame.id, type: "stop" };
		case "ping":
			return { id: frame.id, type: "ping" };
		default:
			return null;
	}
}

export function parseResponse(line: string): DevControlResponse | null {
	let value: unknown;
	try {
		value = JSON.parse(line);
	} catch {
		return null;
	}
	if (typeof value !== "object" || value === null || !("type" in value)) {
		return null;
	}
	return value as DevControlResponse;
}
