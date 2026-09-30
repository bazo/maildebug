import { randomBytes } from "node:crypto";
import { chmodSync, readlinkSync, renameSync, symlinkSync, unlinkSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";

import {
	createLineDecoder,
	DEV_CONTROL_PROTOCOL_VERSION,
	encodeFrame,
	ensureDevControlSocketDir,
	parseRequest,
} from "./protocol";
import type {
	DevControlRequest,
	DevControlResponse,
	DevControlResult,
	DevControlStatus,
} from "./protocol";

/** How long to wait for an existing socket file to prove it has a live owner. */
const PROBE_TIMEOUT_MS = 250;
/** How often a supervisor on standby checks whether the socket's owner has gone. */
const STANDBY_INTERVAL_MS = 2_000;
/** Drop connections that sit idle — a wedged client shouldn't pin resources. */
const IDLE_TIMEOUT_MS = 10 * 60_000;

export interface DevControlHandlers {
	restart(req: {
		reason?: string;
		wait: boolean;
		timeoutMs: number;
		force: boolean;
	}): Promise<DevControlResult>;
	status(): DevControlStatus;
	stop(): void;
}

export interface DevControlServerHandle {
	/**
	 * The socket path this process serves right now, or null — degraded, or on
	 * standby behind another live server for the same checkout.
	 */
	readonly path: string | null;
	close(): void;
}

/** Where a symlink points, or null when the path is missing or not a link. */
function linkTarget(linkPath: string): string | null {
	try {
		return readlinkSync(linkPath);
	} catch {
		return null;
	}
}

function removeQuietly(filePath: string): void {
	try {
		unlinkSync(filePath);
	} catch {
		// Not there.
	}
}

/** Does something answer on this socket path right now? */
function probe(socketPath: string): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = connect(socketPath);
		const done = (alive: boolean) => {
			socket.destroy();
			resolve(alive);
		};
		socket.setTimeout(PROBE_TIMEOUT_MS, () => done(false));
		socket.once("connect", () => done(true));
		socket.once("error", () => done(false));
	});
}

function listen(server: Server, socketPath: string): Promise<Error | null> {
	return new Promise((resolve) => {
		const onError = (err: Error) => {
			server.off("listening", onListening);
			resolve(err);
		};
		const onListening = () => {
			server.off("error", onError);
			resolve(null);
		};
		server.once("error", onError);
		server.once("listening", onListening);
		server.listen(socketPath);
	});
}

/**
 * Unix control socket the dev supervisor serves so other processes — chiefly
 * coding agents — can ask for a restart and learn when the server is actually
 * back, without the user's involvement.
 *
 * No auth: the socket is a 0600 file inside a 0700 per-uid directory, and it is
 * never TCP. Every failure degrades to `{ path: null }` rather than throwing — a
 * control socket that cannot start must never stop the dev server from booting.
 * A second supervisor for the same checkout stands by and takes the socket over
 * once the first one stops (see `__tests__/server.test.ts` for the scenarios
 * this guards against; ported from storepilot's `scripts/dev-control/server.ts`,
 * itself mirroring brain-core's `dev-control`).
 */
export async function startDevControlServer(opts: {
	socketPath: string;
	app: string;
	cwd: string;
	handlers: DevControlHandlers;
	log?: (message: string) => void;
	/** Standby poll interval; tests shorten it. */
	standbyIntervalMs?: number;
}): Promise<DevControlServerHandle> {
	const log = opts.log ?? ((message: string) => console.log(message));

	const server = createServer((socket: Socket) => {
		socket.setTimeout(IDLE_TIMEOUT_MS, () => socket.destroy());
		socket.on("error", () => socket.destroy());

		const send = (frame: DevControlResponse) => {
			try {
				socket.write(encodeFrame(frame));
			} catch {
				// Client hung up mid-answer; nothing to do.
			}
		};

		send({
			type: "hello",
			protocol: DEV_CONTROL_PROTOCOL_VERSION,
			pid: process.pid,
			app: opts.app,
			cwd: opts.cwd,
		});

		const ackState = () => {
			const status = opts.handlers.status();
			return { state: status.state, generation: status.generation };
		};

		const handle = (request: DevControlRequest) => {
			switch (request.type) {
				case "ping":
					send({ id: request.id, type: "pong" });
					return;
				case "status":
					send({ id: request.id, type: "status", ...opts.handlers.status() });
					return;
				case "stop":
					send({ id: request.id, type: "ack", ...ackState() });
					opts.handlers.stop();
					return;
				case "restart": {
					send({ id: request.id, type: "ack", ...ackState() });
					void opts.handlers
						.restart({
							reason: request.reason,
							wait: request.wait !== false,
							timeoutMs: request.timeoutMs ?? 60_000,
							force: request.force === true,
						})
						.then((result) => {
							if (result.ok) {
								send({ id: request.id, type: "ready", ...result });
							} else {
								send({ id: request.id, type: "error", ...result });
							}
						});
					return;
				}
			}
		};

		const decoder = createLineDecoder({
			onLine: (line) => {
				const request = parseRequest(line);
				if (!request) {
					// Don't destroy — a confused client deserves an answer.
					send({
						id: "",
						type: "error",
						ok: false,
						code: "bad-request",
						message: "unrecognised control frame",
					});
					return;
				}
				handle(request);
			},
			onOverflow: () => socket.destroy(),
		});

		socket.on("data", (chunk) => decoder.push(chunk.toString()));
	});

	server.on("error", () => {
		// Errors after listen (a client resetting mid-write) must not crash the
		// supervisor; per-socket handlers already cover the meaningful cases.
	});

	try {
		ensureDevControlSocketDir();
	} catch {
		log("⚠  Could not create the control socket directory — `dev:restart` unavailable");
		return { path: null, close: () => {} };
	}

	// Each supervisor listens on its own per-process socket; the well-known path
	// is a symlink to the owner's. `net.Server#close()` deletes its socket file by
	// NAME, whoever sits there now, so serving the shared path directly let a
	// stopping server delete the socket a successor had just created. With the
	// link, close only ever removes this process's own file, and a hand-over is
	// one atomic rename of the link.
	// pid + a random tag: unique per server even within one process (tests).
	const ownPath = `${opts.socketPath}.${process.pid}-${randomBytes(2).toString("hex")}`;
	const owned = () => linkTarget(opts.socketPath) === ownPath;

	const error = await listen(server, ownPath);
	if (error) {
		log(`⚠  Control socket unavailable (${error.message}) — \`dev:restart\` disabled`);
		return { path: null, close: () => {} };
	}
	try {
		chmodSync(ownPath, 0o600);
	} catch {
		// Best effort; the parent directory is already 0700.
	}

	/** Point the shared path at this process unless a live server already holds it. */
	const claim = async (): Promise<boolean> => {
		if (owned()) {
			return true;
		}
		if (await probe(opts.socketPath)) {
			// Something answers there. Never steal a live socket — that would
			// silently point every `dev:restart` at the wrong process.
			return false;
		}
		// Nothing answers, so a link here points at a dead server's own socket.
		const deadTarget = linkTarget(opts.socketPath);
		const tmpLink = `${ownPath}.link`;
		try {
			removeQuietly(tmpLink);
			symlinkSync(ownPath, tmpLink);
			// Atomic: replaces a dangling link, or a stale socket file left by a
			// supervisor from before the link layout.
			renameSync(tmpLink, opts.socketPath);
		} catch {
			removeQuietly(tmpLink);
			return false;
		}
		if (deadTarget) {
			removeQuietly(deadTarget); // a crashed server never removed its own file
		}
		return owned();
	};

	let closed = false;
	let attempting = false;
	let announced = await claim();
	if (!announced) {
		log(
			`⚠  Another dev server is already running for ${opts.app} — \`dev:restart\` reaches that one; this one takes the control socket over when it stops`,
		);
	}
	// Stand by rather than give up: when the other server exits, this one would
	// otherwise run on with no control socket at all.
	const standby = setInterval(() => {
		if (closed || attempting || owned()) {
			return;
		}
		attempting = true;
		void claim()
			.then((acquired) => {
				if (acquired && !announced && !closed) {
					announced = true;
					log(`✓ Control socket acquired — \`dev:restart\` now reaches this dev server`);
				}
			})
			.finally(() => {
				attempting = false;
			});
	}, opts.standbyIntervalMs ?? STANDBY_INTERVAL_MS);
	standby.unref();

	return {
		get path() {
			return owned() ? opts.socketPath : null;
		},
		close() {
			closed = true;
			clearInterval(standby);
			// Drop the link while this socket still answers, so no peer can have
			// replaced it in between (peers only claim a path nobody answers on).
			if (owned()) {
				removeQuietly(opts.socketPath);
			}
			try {
				server.close(); // removes ownPath — this process's file only
			} catch {
				// Already closed.
			}
		},
	};
}
