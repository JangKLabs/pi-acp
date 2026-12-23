/** Shared stdio/Roger transport and lifetime for one live ACP virtual model. */
import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { ndJsonStream, type SendRequestOptions, type Stream } from "@agentclientprotocol/sdk";
import { AvailableCommand } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionUIContext } from "../../core/extensions/types.ts";
import { raceWithAbortSignal } from "../../utils/abort.ts";
import type { AcpElicitation } from "./elicitation.ts";
import type { AcpNativePermissions } from "./native-permissions.ts";
import type { PiToolLoan } from "./pi-tools.ts";
import type { AcpResponse } from "./response.ts";
import type { AcpSessionSelectors } from "./session-options.ts";

export interface AcpSessionOptions {
	/** `speed` is the fast-mode control: a boolean or the peer's own select value ("fast", "off", ...). */
	config?: { mode?: string; thought_level?: string; speed?: string | boolean };
	systemPromptAppend?: string;
	/** Extra workspace roots the guest must accept before the session opens. */
	additionalDirectories?: string[];
	thinkingLevels?: readonly ModelThinkingLevel[];
	images?: boolean;
}

export type AcpPrompt = Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;

export interface McpAccess {
	projectTrusted: boolean;
	providerToken: (provider: string) => Promise<string | undefined>;
}
export interface Launch {
	mcpAccess?: McpAccess;
	command: string;
	args: string[];
	cwd: string;
	modelId?: string;
	/** Equivalent argv for identifying the endpoint when the launch argv includes the selected model. */
	endpointArgs?: string[];
	/** Explicitly opted-in named HTTP MCP entries (global mcp.json) delegated to this target. */
	mcp?: string[];
	/** Explicitly opted-in named MCP providers exposed over ACP type:acp (gated on negotiated acp marker). */
	mcpOverAcp?: string[];
	/** Tools lent when the route names none (`defaultPiTools` in roger.json). */
	defaultPiTools?: string[];
	/** Explicit active Pi tools lent to a direct local ACP2 model. */
	piTools?: string[];
	/** Exact native guest tool names whose requests Pi can review on direct local ACP2. */
	piNativePermissions?: string[];
	/** Consumed during Roger initialization, not an interactive reviewer. */
	toolPolicy?: { deny: string[] };
	/** Local Roger elicitation handling: cancel+render as text (default) or opt-in form/URL round-trip ("forward"). */
	elicitation?: "forward" | "text";
	/** Explicit session controls for a direct local ACP2 target. */
	sessionOptions?: AcpSessionOptions;
	/** What the catalogue says this model accepts; the live session remains the authority for setup. */
	capabilities?: ModelCapabilities;
}

export interface ModelCapabilities {
	supportsImages?: boolean;
	inputModalities?: readonly string[];
	thinkingLevels?: readonly string[];
	contextWindow?: number;
	speed?: { config_id: string; type: "boolean" | "select"; values?: string[]; current?: string | boolean };
	modes?: { id: string; name: string; description?: string }[];
}

export interface AcpFamily {
	provider: string;
	name: string;
	env: string;
	/** A second environment variable naming the same agents; its entries override `env`'s on shared IDs. */
	envAlias?: string;
	envAliases?: readonly string[];
	explicitOnly?: boolean;
	legacyProviders?: readonly string[];
	/** Whether this family's direct endpoints may lend Pi tools (`piTools`). */
	allowLoan?: boolean;
	connect(
		stream: Stream,
		elicitation?: AcpElicitation,
		loan?: PiToolLoan,
		nativePermissions?: AcpNativePermissions,
		toolPolicy?: Launch["toolPolicy"],
		elicitationMode?: Launch["elicitation"],
	): AcpClient;
}

/** Post-idle public answer surfaced to the transcript (background follow-up or correction). */
export type LateAnswer = (text: string) => void;

export interface AcpTarget extends Pick<Launch, "cwd" | "mcp" | "mcpOverAcp" | "sessionOptions" | "mcpAccess"> {
	notify?: (message: string) => void;
	ui?: ExtensionUIContext;
	resumeId?: string;
	ephemeral?: boolean;
}

export interface DonorSessionSummary {
	sessionId: string;
	title?: string | null;
	cwd?: string | null;
	updatedAt?: string | null;
}

export interface PreviewBlock {
	role: "User" | "Thought" | "Agent";
	id?: string;
	text: string;
}

export interface DonorCaps {
	list: boolean;
	fork: boolean;
	title: boolean;
}

interface AcpClient {
	readonly signal: AbortSignal;
	readonly closed: Promise<void>;
	close(error?: unknown): void;
	start(target: AcpTarget, options: SendRequestOptions): Promise<AcpSession>;
	listSessions?(cwd: string, options: SendRequestOptions): Promise<DonorSessionSummary[]>;
	previewSession?(sessionId: string, cwd: string, options: SendRequestOptions): Promise<PreviewBlock[]>;
}

/** What a donor reported about compacting its own context. ACP leaves both the report and the summary optional. */
export interface DonorCompaction {
	status?: string | null;
	summary?: string;
	error?: string | null;
	/** The size of its context, as it reports it. */
	before?: number;
	after?: number;
	/** What it answered instead of, or beside, a report. */
	said?: string;
	/** The person's instructions were left out: the command declares no input for them. */
	uninstructed?: boolean;
}

interface AcpSession {
	readonly resumed: boolean;
	readonly resumableId?: string;
	readonly imagePrompts?: boolean;
	readonly selectors?: AcpSessionSelectors;
	readonly commands?: readonly AvailableCommand[];
	readonly firstCommands?: Promise<void>;
	/** Collects what the donor reports about compaction from here on. */
	watchCompaction?(): (signal?: AbortSignal) => Promise<DonorCompaction>;
	readonly donorCaps?: DonorCaps;
	steer?(text: string, record: () => Promise<void>): Promise<void>;
	cancelTool?(key: string): Promise<void>;
	cancellableOperations?(): { key: string; label: string }[];
	forkSession?(cwd: string, options: SendRequestOptions): Promise<{ sessionId: string }>;
	setDonorTitle?(title: string, options: SendRequestOptions): Promise<string | undefined>;
	selectModel(id: string, options: SendRequestOptions): Promise<void>;
	configure?(options: SendRequestOptions, thinkingLevel?: ModelThinkingLevel): Promise<void>;
	prompt(
		prompt: AcpPrompt,
		response: AcpResponse,
		onLate?: LateAnswer,
		signal?: AbortSignal,
	): Promise<string | null | undefined>;
	cancel(): Promise<void>;
	dispose(): void | Promise<void>;
}

function connect(
	family: AcpFamily,
	launch: Launch,
	elicitation?: AcpElicitation,
	loan?: PiToolLoan,
	nativePermissions?: AcpNativePermissions,
) {
	const child = spawn(launch.command, launch.args, { stdio: ["pipe", "pipe", "inherit"] });

	// Node's web stream declarations differ from the DOM's BYOB signatures. With
	// no encoding set, stdout emits Buffer (Uint8Array) chunks.
	const input = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>;
	const stream = ndJsonStream(Writable.toWeb(child.stdin), input);
	const client = family.connect(
		elicitation?.track(stream) ?? stream,
		elicitation,
		loan,
		nativePermissions,
		launch.toolPolicy,
		launch.elicitation,
	);
	child.on("error", (error) => client.close(error));
	child.stdin.on("error", (error) => client.close(error));

	let closing: Promise<void> | undefined;
	return {
		client,
		close(mode: "graceful" | "cancel-timeout" = "graceful") {
			if (closing) return closing;
			if (!child.pid || child.exitCode !== null || child.signalCode !== null) {
				client.close();
				return Promise.resolve();
			}
			closing = new Promise<void>((resolve) => {
				// Keep reading until exit: client.close() destroys stdout, and a peer writing
				// during its EOF cleanup would get EPIPE.
				const graceful = mode === "graceful";
				const terminate = graceful ? setTimeout(() => child.kill(), 1500) : undefined;
				const kill = setTimeout(() => child.kill("SIGKILL"), graceful ? 3000 : 1500);
				child.once("exit", () => {
					clearTimeout(terminate);
					clearTimeout(kill);
					client.close();
					resolve();
				});
				if (!graceful) child.kill();
				child.stdin.end();
			});
			return closing;
		},
	};
}

export class AcpConnection {
	private readonly client: AcpClient;
	private readonly stopTransport: (mode?: "graceful" | "cancel-timeout") => Promise<void>;
	private readonly elicitation?: AcpElicitation;
	private readonly loan?: PiToolLoan;
	private session?: AcpSession;
	private pending?: Promise<unknown>;
	private titleSync?: Promise<void>;
	private selectedModel?: string;
	private closed = false;
	readonly ready: Promise<AcpSession>;
	checkpoint?: { remote: string; outcome: "completed" | "aborted" };

	constructor(
		family: AcpFamily,
		launch: Launch,
		notify: (message: string) => void,
		resumeId?: string,
		elicitation?: AcpElicitation,
		loan?: PiToolLoan,
		nativePermissions?: AcpNativePermissions,
		ui?: ExtensionUIContext,
	) {
		this.elicitation = elicitation;
		this.loan = loan;
		const transport = connect(family, launch, elicitation, loan, nativePermissions);
		this.client = transport.client;
		this.stopTransport = transport.close;
		this.ready = this.client
			.start(
				{
					cwd: launch.cwd,
					mcpAccess: launch.mcpAccess,
					mcp: launch.mcp,
					mcpOverAcp: launch.mcpOverAcp,
					sessionOptions: launch.sessionOptions,
					notify,
					ui,
					resumeId,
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
		void this.ready.catch(() => this.close());
		void this.client.closed.then(() => this.close());
	}

	get disconnected(): boolean {
		return this.closed || this.client.signal.aborted;
	}

	get isBusy(): boolean {
		return this.pending !== undefined;
	}

	get resumableId(): string | undefined {
		return this.session?.resumableId;
	}

	async forkSession(cwd: string, signal?: AbortSignal): Promise<{ sessionId: string }> {
		if (this.disconnected) throw new Error("No active ACPx session");
		const session = await raceWithAbortSignal(this.ready, signal);
		if (this.pending) throw new Error("The previous ACP request is still settling");
		if (!session.donorCaps?.fork || !session.forkSession) {
			throw new Error("ACPv2 agent does not support session/fork");
		}
		const forking = session.forkSession(cwd, setupOptions(signal));
		this.pending = forking;
		try {
			return await forking;
		} finally {
			if (this.pending === forking) this.pending = undefined;
		}
	}

	async setDonorTitle(title: string, signal?: AbortSignal): Promise<string | undefined> {
		if (this.disconnected) return undefined;
		const session = await raceWithAbortSignal(this.ready, signal);
		if (this.disconnected || !session.donorCaps?.title || !session.setDonorTitle) return undefined;
		const previous = this.titleSync;
		let stored: string | undefined;
		const run = (async () => {
			await previous?.catch(() => {});
			if (this.disconnected) return;
			stored = await session.setDonorTitle!(title, setupOptions(signal));
		})();
		this.titleSync = run;
		try {
			await run;
			return stored;
		} finally {
			if (this.titleSync === run) this.titleSync = undefined;
		}
	}

	async selectModel(id?: string, signal?: AbortSignal): Promise<void> {
		const session = await raceWithAbortSignal(this.ready, signal);
		if (!id || id === this.selectedModel) return;
		if (this.pending) throw new Error("The previous ACP turn is still settling");
		await session.selectModel(id, setupOptions(signal));
		this.selectedModel = id;
	}

	/** Only an explicitly negotiated insertion may bypass Pi's normal queue. */
	get steering() {
		return this.loan?.awaitingResult ? undefined : this.session?.steer;
	}

	async setOption(key: "mode" | "thought_level", value: string): Promise<void> {
		if (this.disconnected || !this.session?.selectors) throw new Error("No active ACPx session");
		if (this.pending) throw new Error("The previous ACP request is still settling");
		const change = this.session.selectors.configure({ [key]: value }, setupOptions());
		this.pending = change;
		try {
			await change;
		} finally {
			if (this.pending === change) this.pending = undefined;
		}
	}

	/** Ask the donor to compact its own context, by its own command. `undefined` when it offers none. */
	async compact(
		response: AcpResponse,
		instructions?: string,
		signal?: AbortSignal,
		thinkingLevel?: ModelThinkingLevel,
	): Promise<DonorCompaction | undefined> {
		const session = await raceWithAbortSignal(this.ready, signal);
		const command = session.commands?.filter(AvailableCommand.isCommand).find(({ name }) => name === "compact");
		if (!session.watchCompaction || !command) return;
		// The person can compact right after stopping a turn that the donor is still ending.
		await raceWithAbortSignal(
			Promise.resolve(this.pending).catch(() => {}),
			signal,
		);
		const reported = session.watchCompaction();
		const { checkpoint } = this;
		// Without a declared input, text after the command can mean something else. agy runs it as the next task.
		const wanted = instructions?.trim();
		const text = wanted && command.input ? `/compact ${wanted}` : "/compact";
		await this.prompt([{ type: "text", text }], response, () => {}, signal, undefined, thinkingLevel);
		this.checkpoint = checkpoint;
		const { content } = await response.stream.result();
		const said = content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
		let seen: DonorCompaction;
		try {
			seen = await reported(signal);
		} catch (error) {
			// The donor compacts on after its turn. Tell it that the person stopped this.
			if (signal?.aborted) await session.cancel().catch(() => {});
			throw error;
		}
		return {
			...seen,
			...(said.trim() && { said: said.trim() }),
			...(wanted && !command.input && { uninstructed: true }),
		};
	}

	async prompt(
		prompt: AcpPrompt,
		response: AcpResponse,
		onDispatch: () => void,
		signal?: AbortSignal,
		onLate?: LateAnswer,
		thinkingLevel?: ModelThinkingLevel,
	): Promise<void> {
		this.checkpoint = undefined;
		const session = await raceWithAbortSignal(this.ready, signal);
		await this.titleSync?.catch(() => {});
		signal?.throwIfAborted();
		if (this.pending) throw new Error("The previous ACP turn is still settling");
		if (!session.imagePrompts && prompt.some((block) => block.type === "image"))
			throw new Error("ACPv2 agent did not advertise image prompts");
		if (session.configure) {
			const configuring = session.configure(setupOptions(signal), thinkingLevel);
			this.pending = configuring;
			try {
				await configuring;
				signal?.throwIfAborted();
				if (this.disconnected) throw new Error("ACP session closed while configuring the turn");
			} finally {
				if (this.pending === configuring) this.pending = undefined;
			}
		}
		onDispatch();
		const done = session.prompt(prompt, response, onLate, signal);
		this.pending = done;
		const release = () => {
			if (this.pending === done) this.pending = undefined;
		};
		void done.then(release, release);
		let cancelDeadline: NodeJS.Timeout | undefined;
		const timedOut = Symbol("ACP cancel deadline");
		const deadline = Promise.withResolvers<typeof timedOut>();
		const cancel = () => {
			void session.cancel().catch(deadline.reject);
			cancelDeadline = setTimeout(() => deadline.resolve(timedOut), 5000);
		};
		signal?.addEventListener("abort", cancel, { once: true });
		if (signal?.aborted) cancel();
		let stopReason: string | null | undefined | typeof timedOut;
		try {
			stopReason = await Promise.race([done, deadline.promise]);
		} finally {
			clearTimeout(cancelDeadline);
			signal?.removeEventListener("abort", cancel);
		}
		if (stopReason === timedOut) {
			// Save the resumable binding for turn_end before retiring this wedged connection.
			if (session.resumableId && !this.disconnected)
				this.checkpoint = { remote: session.resumableId, outcome: "aborted" };
			void this.stopTransport("cancel-timeout");
			void this.close();
			response.finish("cancelled");
			return;
		}
		if (this.closed) throw new Error("ACP session closed before the turn settled");
		// The peer has already stopped. Abort the local tool without echoing session/cancel.
		if (stopReason === "cancelled") this.loan?.cancelPending(response);
		const aborted = signal?.aborted || stopReason === "cancelled";
		// A settled cancellation is a usable remote state, even though Pi's assistant turn was aborted.
		if (session.resumableId && (stopReason === "end_turn" || stopReason === "cancelled")) {
			this.checkpoint = { remote: session.resumableId, outcome: aborted ? "aborted" : "completed" };
		}
		response.finish(aborted ? "cancelled" : stopReason);
	}

	/** A standalone request owns a fresh session, not a conversation or ledger binding. */
	static async summarize(
		live: AcpConnection | undefined,
		family: AcpFamily,
		launch: Launch,
		prompt: AcpPrompt,
		response: AcpResponse,
		signal?: AbortSignal,
		thinkingLevel?: ModelThinkingLevel,
	) {
		signal?.throwIfAborted();
		if (live) await raceWithAbortSignal(live.ready, signal);
		if (live?.pending) throw new Error("The previous ACP request is still settling");
		let temporary: ReturnType<typeof connect> | undefined;
		const start = (client: AcpClient) =>
			// Once session/new is sent, get its ID even on cancellation so we can close it.
			client.start(
				{ cwd: launch.cwd, ephemeral: true, sessionOptions: { config: launch.sessionOptions?.config } },
				setupOptions(),
			);
		const startSummary = async () => {
			if (live) {
				try {
					return await start(live.client);
				} catch {
					// A single-session peer may reject a second session on a healthy transport.
					signal?.throwIfAborted();
				}
			}
			temporary = connect(family, launch);
			return start(temporary.client);
		};
		const run = async () => {
			const session = await startSummary();
			try {
				signal?.throwIfAborted();
				if (launch.modelId) await session.selectModel(launch.modelId, setupOptions(signal));
				await session.configure?.(setupOptions(signal), thinkingLevel);
				signal?.throwIfAborted();
				try {
					return await raceWithAbortSignal(session.prompt(prompt, response, undefined, signal), signal);
				} catch (error) {
					if (signal?.aborted) await session.cancel().catch(() => {});
					throw error;
				}
			} finally {
				await session.dispose();
			}
		};
		const done = run();
		if (live) live.pending = done;
		try {
			const reason = await done;
			response.finish(signal?.aborted ? "cancelled" : reason);
		} finally {
			if (live?.pending === done) live.pending = undefined;
			await temporary?.close();
		}
	}

	/** Browse and preview donor sessions on an independent, unmanaged connection without closing or claiming them. */
	static async inspectDonorSessions<T>(
		family: AcpFamily,
		launch: Launch,
		fn: (inspector: {
			listSessions: (cwd: string, signal?: AbortSignal) => Promise<DonorSessionSummary[]>;
			previewSession: (sessionId: string, cwd: string, signal?: AbortSignal) => Promise<PreviewBlock[]>;
		}) => Promise<T>,
	): Promise<T> {
		const temporary = connect(family, launch);
		try {
			const { client } = temporary;
			if (!client.listSessions || !client.previewSession) {
				throw new Error("Session listing is not supported on this ACP route");
			}
			const listFn = client.listSessions.bind(client);
			const previewFn = client.previewSession.bind(client);
			return await fn({
				listSessions: (cwd, signal) => listFn(cwd, setupOptions(signal)),
				previewSession: (sessionId, cwd, signal) => previewFn(sessionId, cwd, setupOptions(signal)),
			});
		} finally {
			await temporary.close();
		}
	}

	async close(): Promise<void> {
		if (this.closed) return;
		await this.titleSync?.catch(() => {});
		this.closed = true;
		this.elicitation?.close();
		try {
			await this.session?.dispose();
		} catch {
			// A disconnected or unresponsive peer cannot acknowledge session/close.
		}
		await this.stopTransport();
	}
}

function setupOptions(signal?: AbortSignal): SendRequestOptions {
	const deadline = AbortSignal.timeout(30_000);
	return {
		cancellationSignal: signal ? AbortSignal.any([signal, deadline]) : deadline,
		stopWaitingOnCancel: true,
	};
}
