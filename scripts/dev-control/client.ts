import { connect } from "node:net";

import {
	createLineDecoder,
	DEV_CONTROL_PROTOCOL_VERSION,
	encodeFrame,
	parseResponse,
} from "./protocol";
import type { DevControlHello, DevControlRequest, DevControlResponse } from "./protocol";

/** Exit codes, mirroring brain-core's `brain dev:restart` so agents can branch the same way. */
export const DEV_CONTROL_EXIT = {
	ok: 0,
	bootFailed: 1,
	usage: 2,
	notRunning: 3,
	timeout: 4,
} as const;

export type DevControlOutcome =
	| { kind: "response"; hello: DevControlHello; frame: DevControlResponse }
	| { kind: "not-running" }
	| { kind: "protocol-mismatch"; hello: DevControlHello }
	| { kind: "transport-error"; message: string };

/**
 * One-shot request/response over the control socket.
 *
 * Sends a single frame and resolves on the first terminal frame for that id —
 * `ack` is informational and deliberately not terminal, so a `restart --wait`
 * stays connected until `ready` or `error` arrives.
 */
export function sendDevControlRequest(opts: {
	socketPath: string;
	request: DevControlRequest;
	/** Overall ceiling; the server's own timeout should fire first. */
	timeoutMs: number;
	onAck?: (frame: Extract<DevControlResponse, { type: "ack" }>) => void;
	/**
	 * Treat `ack` as the final answer. Needed for `stop`, where the server tears
	 * itself down right after acknowledging and the connection dies before any
	 * further frame could arrive.
	 */
	terminalOnAck?: boolean;
}): Promise<DevControlOutcome> {
	return new Promise((resolve) => {
		let settled = false;
		let hello: DevControlHello | null = null;

		const socket = connect(opts.socketPath);
		const finish = (outcome: DevControlOutcome) => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			socket.destroy();
			resolve(outcome);
		};

		const timer = setTimeout(() => {
			finish({ kind: "transport-error", message: `timed out after ${opts.timeoutMs}ms` });
		}, opts.timeoutMs);

		socket.on("error", (err: NodeJS.ErrnoException) => {
			// ENOENT (no socket file) and ECONNREFUSED (stale file, dead owner)
			// are the same answer to the caller: nothing is running here.
			if (err.code === "ENOENT" || err.code === "ECONNREFUSED") {
				finish({ kind: "not-running" });
				return;
			}
			finish({ kind: "transport-error", message: err.message });
		});

		socket.on("close", () => {
			finish({ kind: "transport-error", message: "connection closed before a response" });
		});

		const decoder = createLineDecoder({
			onLine: (line) => {
				const frame = parseResponse(line);
				if (!frame) {
					return;
				}
				if (frame.type === "hello") {
					hello = frame;
					if (frame.protocol !== DEV_CONTROL_PROTOCOL_VERSION) {
						finish({ kind: "protocol-mismatch", hello: frame });
						return;
					}
					socket.write(encodeFrame(opts.request));
					return;
				}
				if (!hello || frame.id !== opts.request.id) {
					return;
				}
				if (frame.type === "ack") {
					opts.onAck?.(frame);
					if (opts.terminalOnAck) {
						finish({ kind: "response", hello, frame });
					}
					return;
				}
				finish({ kind: "response", hello, frame });
			},
			onOverflow: () => finish({ kind: "transport-error", message: "response too large" }),
		});

		socket.on("data", (chunk) => decoder.push(chunk.toString()));
	});
}
