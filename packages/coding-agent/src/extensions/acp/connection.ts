/** Shared stdio/Roger transport and lifetime for one live ACP virtual model. */
import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { ndJsonStream, type SendRequestOptions, type Stream } from "@agentclientprotocol/sdk";
import type { AcpResponse } from "./response.ts";

export interface Launch {
	command: string;
	args: string[];
	cwd: string;
	modelId?: string;
}

export interface AcpFamily {
	provider: string;
	name: string;
	env: string;
	connect(stream: Stream): AcpClient;
}

interface AcpClient {
	close(error?: unknown): void;
	start(target: Pick<Launch, "cwd" | "modelId">, options: SendRequestOptions): Promise<AcpSession>;
}

interface AcpSession {
	prompt(text: string, response: AcpResponse): Promise<string | null | undefined>;
	cancel(): Promise<void>;
	dispose(): void;
}

export class AcpConnection {
	private readonly client: AcpClient;
	private readonly child;
	private readonly launch: Launch;
	private session?: AcpSession;

	constructor(family: AcpFamily, launch: Launch) {
		const child = spawn(launch.command, launch.args, { stdio: ["pipe", "pipe", "inherit"] });
		this.child = child;
		this.launch = launch;
		// Node's web stream declarations differ from the DOM's BYOB signatures. With
		// no encoding set, stdout emits Buffer (Uint8Array) chunks.
		const input = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>;
		this.client = family.connect(ndJsonStream(Writable.toWeb(child.stdin), input));
		child.on("error", (error) => this.client.close(error));
		child.stdin.on("error", (error) => this.client.close(error));
	}

	async prompt(text: string, response: AcpResponse, signal?: AbortSignal): Promise<void> {
		signal?.throwIfAborted();
		if (!this.session) {
			const deadline = AbortSignal.timeout(30_000);
			this.session = await this.client.start(this.launch, {
				cancellationSignal: signal ? AbortSignal.any([signal, deadline]) : deadline,
				stopWaitingOnCancel: true,
			});
		}
		const session = this.session;
		signal?.throwIfAborted();
		let cancelDeadline: NodeJS.Timeout | undefined;
		const cancel = () => {
			void session.cancel().catch(() => this.close());
			cancelDeadline = setTimeout(() => this.close(), 1500);
		};
		signal?.addEventListener("abort", cancel, { once: true });
		try {
			const stopReason = await session.prompt(text, response);
			signal?.throwIfAborted();
			response.finish(stopReason);
		} finally {
			clearTimeout(cancelDeadline);
			signal?.removeEventListener("abort", cancel);
		}
	}

	close(): void {
		this.session?.dispose();
		this.client.close();
		if (this.child.killed || this.child.exitCode !== null || !this.child.pid) return;
		this.child.kill();
		const timeout = setTimeout(() => this.child.kill("SIGKILL"), 1500);
		timeout.unref();
		this.child.once("exit", () => clearTimeout(timeout));
	}
}
