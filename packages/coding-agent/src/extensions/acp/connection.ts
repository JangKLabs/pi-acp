/** Shared stdio/Roger transport and lifetime for one live ACP virtual model. */
import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { ndJsonStream, type SendRequestOptions, type Stream } from "@agentclientprotocol/sdk";
import { raceWithAbortSignal } from "../../utils/abort.ts";
import type { AcpResponse } from "./response.ts";

export interface Launch {
	command: string;
	args: string[];
	cwd: string;
	modelId?: string;
	/** Explicitly opted-in named HTTP MCP entries (global mcp.json) delegated to this target. */
	mcp?: string[];
	/** Explicitly opted-in named MCP providers exposed over ACP type:acp (gated on negotiated acp marker). */
	mcpOverAcp?: string[];
}

export interface AcpFamily {
	provider: string;
	name: string;
	env: string;
	connect(stream: Stream): AcpClient;
}

/** Post-idle public answer surfaced to the transcript (background follow-up or correction). */
export type LateAnswer = (text: string) => void;

interface AcpClient {
	close(error?: unknown): void;
	start(
		target: Pick<Launch, "cwd" | "modelId" | "mcp" | "mcpOverAcp"> & { notify?: (message: string) => void },
		options: SendRequestOptions,
	): Promise<AcpSession>;
}

interface AcpSession {
	prompt(text: string, response: AcpResponse, onLate?: LateAnswer): Promise<string | null | undefined>;
	cancel(): Promise<void>;
	dispose(): void | Promise<void>;
}

export class AcpConnection {
	private readonly client: AcpClient;
	private readonly child;
	private session?: AcpSession;
	private closed = false;
	private readonly notify?: (message: string) => void;
	readonly ready: Promise<AcpSession>;

	constructor(family: AcpFamily, launch: Launch, notify?: (message: string) => void) {
		this.notify = notify;
		const child = spawn(launch.command, launch.args, { stdio: ["pipe", "pipe", "inherit"] });
		this.child = child;
		// Node's web stream declarations differ from the DOM's BYOB signatures. With
		// no encoding set, stdout emits Buffer (Uint8Array) chunks.
		const input = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>;
		this.client = family.connect(ndJsonStream(Writable.toWeb(child.stdin), input));
		child.on("error", (error) => this.client.close(error));
		child.stdin.on("error", (error) => this.client.close(error));
		this.ready = this.client
			.start(
				{
					cwd: launch.cwd,
					modelId: launch.modelId,
					mcp: launch.mcp,
					mcpOverAcp: launch.mcpOverAcp,
					notify: this.notify,
				},
				{
					cancellationSignal: AbortSignal.timeout(30_000),
					stopWaitingOnCancel: true,
				},
			)
			.then((session) => {
				this.session = session;
				return session;
			});
	}

	async prompt(text: string, response: AcpResponse, signal?: AbortSignal, onLate?: LateAnswer): Promise<void> {
		const session = await raceWithAbortSignal(this.ready, signal);
		signal?.throwIfAborted();
		let cancelDeadline: NodeJS.Timeout | undefined;
		const cancel = () => {
			void session.cancel().catch(() => this.close());
			cancelDeadline = setTimeout(() => this.close(), 1500);
		};
		signal?.addEventListener("abort", cancel, { once: true });
		try {
			const stopReason = await session.prompt(text, response, onLate);
			signal?.throwIfAborted();
			response.finish(stopReason);
		} finally {
			clearTimeout(cancelDeadline);
			signal?.removeEventListener("abort", cancel);
		}
	}

	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		try {
			await this.session?.dispose();
		} catch {
			// A disconnected or unresponsive peer cannot acknowledge session/close.
		}
		this.client.close();
		if (this.child.killed || this.child.exitCode !== null || !this.child.pid) return;
		this.child.kill();
		const timeout = setTimeout(() => this.child.kill("SIGKILL"), 1500);
		timeout.unref();
		this.child.once("exit", () => clearTimeout(timeout));
	}
}
