// @vitest-environment node
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { sendDevControlRequest } from "../client";
import type { DevControlStatus } from "../protocol";
import { startDevControlServer, type DevControlServerHandle } from "../server";

const STATUS: DevControlStatus = {
	state: "ready",
	generation: 3,
	pid: 111,
	goPid: 222,
	apiPort: 8100,
	smtpPort: 1025,
	viteRunning: true,
	uptimeMs: 5_000,
	lastRestartReason: "manual",
};

const open: DevControlServerHandle[] = [];

function socketPath(): string {
	return path.join(mkdtempSync(path.join(os.tmpdir(), "maildebug-ctl-")), "t.sock");
}

async function start(
	overrides: {
		socketPath?: string;
		restart?: (req: {
			reason?: string;
			wait: boolean;
			timeoutMs: number;
			force: boolean;
		}) => Promise<
			| {
					ok: true;
					apiPort: number;
					smtpPort: number;
					generation: number;
					durationMs: number;
			  }
			| { ok: false; code: "boot-failed"; exitCode?: number }
		>;
		stop?: () => void;
		standbyIntervalMs?: number;
	} = {},
) {
	const handle = await startDevControlServer({
		socketPath: overrides.socketPath ?? socketPath(),
		app: "maildebug",
		cwd: "/repo/maildebug",
		handlers: {
			status: () => STATUS,
			stop: overrides.stop ?? (() => {}),
			restart:
				overrides.restart ??
				(async () => ({
					ok: true,
					apiPort: 8100,
					smtpPort: 1025,
					generation: 4,
					durationMs: 1_234,
				})),
		},
		log: () => {},
		standbyIntervalMs: overrides.standbyIntervalMs,
	});
	open.push(handle);
	return handle;
}

afterEach(() => {
	for (const handle of open.splice(0)) {
		handle.close();
	}
});

describe("startDevControlServer", () => {
	it("answers status over the socket", async () => {
		const handle = await start();
		expect(handle.path).not.toBeNull();

		const outcome = await sendDevControlRequest({
			socketPath: handle.path!,
			request: { id: "1", type: "status" },
			timeoutMs: 5_000,
		});

		expect(outcome.kind).toBe("response");
		if (outcome.kind !== "response") {
			return;
		}
		expect(outcome.hello).toMatchObject({ type: "hello", app: "maildebug" });
		expect(outcome.frame).toMatchObject({ type: "status", state: "ready", apiPort: 8100 });
	});

	it("acks a restart and then reports the result", async () => {
		const handle = await start();
		const onAck = vi.fn();

		const outcome = await sendDevControlRequest({
			socketPath: handle.path!,
			request: { id: "1", type: "restart", wait: true, timeoutMs: 5_000 },
			timeoutMs: 5_000,
			onAck,
		});

		expect(onAck).toHaveBeenCalledOnce();
		expect(outcome.kind === "response" && outcome.frame).toMatchObject({
			type: "ready",
			ok: true,
			durationMs: 1_234,
		});
	});

	it("reports a failed boot instead of hanging", async () => {
		const handle = await start({
			restart: async () => ({ ok: false, code: "boot-failed", exitCode: 1 }),
		});

		const outcome = await sendDevControlRequest({
			socketPath: handle.path!,
			request: { id: "1", type: "restart", wait: true, timeoutMs: 5_000 },
			timeoutMs: 5_000,
		});

		expect(outcome.kind === "response" && outcome.frame).toMatchObject({
			type: "error",
			code: "boot-failed",
			exitCode: 1,
		});
	});

	it("answers a malformed frame instead of dropping the client", async () => {
		const handle = await start();

		const frames = await new Promise<string[]>((resolve) => {
			const received: string[] = [];
			const socket = connect(handle.path!, () => socket.write("this is not json\n"));
			socket.on("data", (chunk) => {
				received.push(...chunk.toString().trim().split("\n"));
				if (received.length >= 2) {
					socket.destroy();
					resolve(received);
				}
			});
		});

		expect(JSON.parse(frames[1]!)).toMatchObject({ type: "error", code: "bad-request" });
	});

	it("reclaims a stale socket file", async () => {
		const stale = socketPath();
		writeFileSync(stale, "");

		const handle = await start({ socketPath: stale });
		expect(handle.path).toBe(stale);
	});

	it("never steals a socket that still has a live owner", async () => {
		const shared = socketPath();
		const first = await start({ socketPath: shared });
		expect(first.path).toBe(shared);

		const second = await start({ socketPath: shared });
		expect(second.path).toBeNull();

		// The original owner must still be answering.
		const outcome = await sendDevControlRequest({
			socketPath: shared,
			request: { id: "1", type: "ping" },
			timeoutMs: 5_000,
		});
		expect(outcome.kind === "response" && outcome.frame).toMatchObject({ type: "pong" });
	});

	it("takes the socket over when the live owner stops", async () => {
		const shared = socketPath();
		const first = await start({ socketPath: shared });
		const second = await start({ socketPath: shared, standbyIntervalMs: 20 });
		expect(second.path).toBeNull();

		first.close();
		await vi.waitFor(() => expect(second.path).toBe(shared), { timeout: 2_000 });

		const outcome = await sendDevControlRequest({
			socketPath: shared,
			request: { id: "1", type: "ping" },
			timeoutMs: 5_000,
		});
		expect(outcome.kind === "response" && outcome.frame).toMatchObject({ type: "pong" });
	});

	it("leaves a socket another server has taken over in place on close", async () => {
		const shared = socketPath();
		const first = await start({ socketPath: shared });
		// A stale-file reclaim elsewhere replaced the path with a new owner's socket.
		unlinkSync(shared);
		const second = await start({ socketPath: shared });
		expect(second.path).toBe(shared);

		first.close();
		expect(existsSync(shared)).toBe(true);
		const outcome = await sendDevControlRequest({
			socketPath: shared,
			request: { id: "1", type: "ping" },
			timeoutMs: 5_000,
		});
		expect(outcome.kind === "response" && outcome.frame).toMatchObject({ type: "pong" });
	});

	it("clears a crashed server's own socket file when taking over", async () => {
		const shared = socketPath();
		const dir = path.dirname(shared);
		// A dead owner: the shared link points at a per-process file nobody serves.
		const deadOwn = `${shared}.999-dead`;
		writeFileSync(deadOwn, "");
		symlinkSync(deadOwn, shared);

		const handle = await start({ socketPath: shared });
		expect(handle.path).toBe(shared);
		expect(existsSync(deadOwn)).toBe(false);

		handle.close();
		// Nothing of either server is left behind.
		expect(readdirSync(dir)).toEqual([]);
	});

	it("removes the socket file on close", async () => {
		const handle = await start();
		const socket = handle.path!;
		expect(existsSync(socket)).toBe(true);

		handle.close();
		expect(existsSync(socket)).toBe(false);
	});

	it("reports not-running when nothing is listening", async () => {
		const outcome = await sendDevControlRequest({
			socketPath: socketPath(),
			request: { id: "1", type: "status" },
			timeoutMs: 5_000,
		});
		expect(outcome.kind).toBe("not-running");
	});
});
