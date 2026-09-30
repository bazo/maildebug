#!/usr/bin/env bun
import path from "node:path";

import { DEV_CONTROL_EXIT, sendDevControlRequest } from "./dev-control/client";
import type { DevControlOutcome } from "./dev-control/client";
import { resolveDevControlSocketPath } from "./dev-control/protocol";

/**
 * `bun run dev:restart` / `dev:status` / `dev:stop` — the non-interactive control
 * surface for `scripts/dev.ts`, maildebug's dev supervisor. For coding agents:
 * restarting the Go server no longer needs the user at the keyboard.
 *
 * Deliberately does NOT start a server when none is running: an agent silently
 * spawning a dev server that outlives its session is worse than a clear
 * "nothing is listening" exit code.
 */

interface CommonArgs {
	cwd: string;
	socketPath: string;
	json: boolean;
}

function flagValue(args: string[], name: string): string | undefined {
	const inline = args.find((a) => a.startsWith(`${name}=`));
	if (inline) {
		return inline.slice(name.length + 1);
	}
	const index = args.indexOf(name);
	if (index !== -1 && index + 1 < args.length && !args[index + 1]!.startsWith("-")) {
		return args[index + 1];
	}
	return undefined;
}

function parseCommon(args: string[]): CommonArgs {
	// scripts/dev-cli.ts lives one level below the checkout root; the control
	// socket path is keyed by that root regardless of where `bun` was invoked from.
	const cwd = path.resolve(import.meta.dirname, "..");
	const explicitSocket = flagValue(args, "--socket");
	return {
		cwd,
		socketPath: explicitSocket ?? resolveDevControlSocketPath({ cwd }),
		json: args.includes("--json"),
	};
}

function reportNonResponse(
	outcome: Exclude<DevControlOutcome, { kind: "response" }>,
	common: CommonArgs,
): number {
	if (common.json) {
		console.log(JSON.stringify(outcome));
	}
	switch (outcome.kind) {
		case "not-running":
			if (!common.json) {
				console.error(`✖ no dev server running (looked for ${common.socketPath})`);
			}
			return DEV_CONTROL_EXIT.notRunning;
		case "protocol-mismatch":
			if (!common.json) {
				console.error(
					`✖ the running dev server speaks a different control protocol (v${outcome.hello.protocol}) — restart it by hand`,
				);
			}
			return DEV_CONTROL_EXIT.usage;
		case "transport-error":
			if (!common.json) {
				console.error(`✖ control socket error: ${outcome.message}`);
			}
			return DEV_CONTROL_EXIT.timeout;
	}
}

function exitCodeForError(code: string): number {
	switch (code) {
		case "boot-failed":
			return DEV_CONTROL_EXIT.bootFailed;
		case "timeout":
		case "busy":
			return DEV_CONTROL_EXIT.timeout;
		case "shutting-down":
			return DEV_CONTROL_EXIT.notRunning;
		default:
			return DEV_CONTROL_EXIT.usage;
	}
}

async function devRestart(args: string[]): Promise<never> {
	const common = parseCommon(args);
	const wait = !args.includes("--no-wait");
	const timeoutMs = Number(flagValue(args, "--timeout") ?? 60_000);
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		console.error("✖ --timeout must be a positive number of milliseconds");
		process.exit(DEV_CONTROL_EXIT.usage);
	}

	const outcome = await sendDevControlRequest({
		socketPath: common.socketPath,
		// Give the transport a little slack over the server-side wait so the
		// server's own timeout wins the race and reports the better error.
		timeoutMs: wait ? timeoutMs + 5_000 : 10_000,
		request: {
			id: "1",
			type: "restart",
			reason: flagValue(args, "--reason"),
			wait,
			timeoutMs,
			force: args.includes("--force"),
		},
		onAck: () => {
			if (!common.json) {
				console.log("🔄 restarting maildebug…");
			}
		},
	});

	if (outcome.kind !== "response") {
		process.exit(reportNonResponse(outcome, common));
	}

	const frame = outcome.frame;
	if (common.json) {
		console.log(JSON.stringify(frame));
	}
	if (frame.type === "ready") {
		if (!common.json) {
			console.log(
				wait
					? `✓ maildebug ready in ${(frame.durationMs / 1000).toFixed(1)}s (SMTP :${frame.smtpPort}, HTTP :${frame.apiPort})`
					: "✓ restart requested",
			);
		}
		process.exit(DEV_CONTROL_EXIT.ok);
	}
	if (frame.type === "error") {
		if (!common.json) {
			console.error(`✖ ${frame.message ?? frame.code}`);
			if (frame.logs?.length) {
				console.error("--- last log lines ---");
				for (const line of frame.logs) {
					console.error(line);
				}
			}
		}
		process.exit(exitCodeForError(frame.code));
	}
	process.exit(DEV_CONTROL_EXIT.usage);
}

async function devStatus(args: string[]): Promise<never> {
	const common = parseCommon(args);
	const outcome = await sendDevControlRequest({
		socketPath: common.socketPath,
		timeoutMs: 10_000,
		request: { id: "1", type: "status" },
	});

	if (outcome.kind !== "response") {
		process.exit(reportNonResponse(outcome, common));
	}
	const frame = outcome.frame;
	if (frame.type !== "status") {
		console.error(`✖ unexpected response: ${frame.type}`);
		process.exit(DEV_CONTROL_EXIT.usage);
	}
	if (common.json) {
		console.log(JSON.stringify(frame));
		process.exit(DEV_CONTROL_EXIT.ok);
	}
	console.log(`maildebug: ${frame.state}`);
	console.log(`  supervisor pid  ${frame.pid}`);
	console.log(`  go server pid   ${frame.goPid ?? "—"} (generation ${frame.generation})`);
	console.log(`  smtp port       ${frame.smtpPort}`);
	console.log(`  http api port   ${frame.apiPort}`);
	console.log(`  vite            ${frame.viteRunning ? "running" : "not running"}`);
	console.log(`  uptime          ${(frame.uptimeMs / 1000).toFixed(1)}s`);
	console.log(`  last restart    ${frame.lastRestartReason ?? "—"}`);
	process.exit(DEV_CONTROL_EXIT.ok);
}

async function devStop(args: string[]): Promise<never> {
	const common = parseCommon(args);
	const outcome = await sendDevControlRequest({
		socketPath: common.socketPath,
		timeoutMs: 10_000,
		request: { id: "1", type: "stop" },
		terminalOnAck: true,
	});

	if (outcome.kind !== "response") {
		process.exit(reportNonResponse(outcome, common));
	}
	if (common.json) {
		console.log(JSON.stringify(outcome.frame));
	} else {
		console.log("✓ maildebug shutting down (Go server and Vite both stop)");
	}
	process.exit(DEV_CONTROL_EXIT.ok);
}

const [command, ...rest] = process.argv.slice(2);
switch (command) {
	case "restart":
		await devRestart(rest);
		break;
	case "status":
		await devStatus(rest);
		break;
	case "stop":
		await devStop(rest);
		break;
	default:
		console.error(`usage: bun scripts/dev-cli.ts <restart|status|stop> [options]`);
		process.exit(DEV_CONTROL_EXIT.usage);
}
