import { mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
	createLineDecoder,
	encodeFrame,
	parseRequest,
	parseResponse,
	resolveDevControlSocketPath,
} from "../protocol";

describe("resolveDevControlSocketPath", () => {
	it("is stable for the same checkout directory", () => {
		const cwd = mkdtempSync(path.join(os.tmpdir(), "maildebug-sock-"));
		expect(resolveDevControlSocketPath({ cwd, env: {} })).toBe(
			resolveDevControlSocketPath({ cwd, env: {} }),
		);
	});

	it("differs per checkout directory", () => {
		const a = mkdtempSync(path.join(os.tmpdir(), "maildebug-sock-a-"));
		const b = mkdtempSync(path.join(os.tmpdir(), "maildebug-sock-b-"));
		expect(resolveDevControlSocketPath({ cwd: a, env: {} })).not.toBe(
			resolveDevControlSocketPath({ cwd: b, env: {} }),
		);
	});

	it("resolves symlinked directories to the same socket", () => {
		// The case this exists for: on macOS /tmp is a symlink to /private/tmp, so a
		// client invoked from the symlinked path must still find the server.
		const base = mkdtempSync(path.join(os.tmpdir(), "maildebug-sock-link-"));
		const real = path.join(base, "real-app");
		const link = path.join(base, "linked-app");
		mkdirSync(real);
		symlinkSync(real, link);

		expect(resolveDevControlSocketPath({ cwd: link, env: {} })).toBe(
			resolveDevControlSocketPath({ cwd: real, env: {} }),
		);
	});

	it("stays inside the unix sun_path limit", () => {
		const cwd = mkdtempSync(path.join(os.tmpdir(), `maildebug-${"x".repeat(60)}-`));
		expect(resolveDevControlSocketPath({ cwd, env: {} }).length).toBeLessThan(100);
	});

	it("honours MAILDEBUG_DEV_SOCKET verbatim", () => {
		expect(
			resolveDevControlSocketPath({
				cwd: "/anywhere",
				env: { MAILDEBUG_DEV_SOCKET: "/x/y.sock" },
			}),
		).toBe("/x/y.sock");
	});
});

describe("createLineDecoder", () => {
	it("reassembles frames split across chunks", () => {
		const onLine = vi.fn();
		const decoder = createLineDecoder({ onLine, onOverflow: vi.fn() });

		decoder.push('{"id":"1",');
		decoder.push('"type":"ping"}\n{"id":"2","type":"status"}\n');

		expect(onLine).toHaveBeenNthCalledWith(1, '{"id":"1","type":"ping"}');
		expect(onLine).toHaveBeenNthCalledWith(2, '{"id":"2","type":"status"}');
	});

	it("rejects a peer that never sends a newline", () => {
		const onOverflow = vi.fn();
		const decoder = createLineDecoder({ onLine: vi.fn(), onOverflow, maxBytes: 32 });

		decoder.push("x".repeat(33));

		expect(onOverflow).toHaveBeenCalledOnce();
	});
});

describe("parseRequest", () => {
	it("defaults restart to waiting", () => {
		expect(parseRequest('{"id":"1","type":"restart"}')).toEqual({
			id: "1",
			type: "restart",
			reason: undefined,
			wait: true,
			timeoutMs: undefined,
			force: false,
		});
	});

	it.each(['{"id":"1","type":"nope"}', '{"type":"restart"}', "not json", "null", '"a string"'])(
		"rejects %s",
		(line) => {
			expect(parseRequest(line)).toBeNull();
		},
	);
});

describe("encodeFrame / parseResponse", () => {
	it("round-trips", () => {
		const frame = { id: "1", type: "pong" } as const;
		const encoded = encodeFrame(frame);
		expect(encoded.endsWith("\n")).toBe(true);
		expect(parseResponse(encoded.trim())).toEqual(frame);
	});

	it("rejects garbage", () => {
		expect(parseResponse("{oops")).toBeNull();
	});
});
