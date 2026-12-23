/** ACPv2: correlate the inserted message with an active-to-idle transition. */
import { randomUUID } from "node:crypto";
import {
	type AvailableCommand,
	type ClientContext,
	ContentBlock,
	client,
	IdleStateUpdate,
	type InitializeResponse,
	McpOverAcpProvider,
	PROTOCOL_VERSION,
	RequestError,
	type RequestPermissionRequest,
	type RequestPermissionResponse,
	type SessionConfigOption,
	SessionUpdate,
	StateUpdate,
	type UpdateSessionNotification,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";

import { VERSION } from "../../config.ts";
import type { ExtensionUIContext } from "../../core/extensions/types.ts";
import { raceWithAbortSignal } from "../../utils/abort.ts";
import type {
	AcpFamily,
	AcpPrompt,
	AcpTarget,
	DonorCompaction,
	DonorSessionSummary,
	LateAnswer,
	PreviewBlock,
} from "./connection.ts";
import { resolveNativeMcpDeclarations, sessionTools } from "./mcp.ts";
import { withMcpOverAcpHandler } from "./mcp-over-acp.ts";
import type { AcpNativePermissions } from "./native-permissions.ts";
import { ConnectionProjections, compact, SessionProjections } from "./projections.ts";
import type { AcpResponse } from "./response.ts";
import { openSession } from "./resume.ts";
import { AcpSessionSelectors } from "./session-options.ts";
import { AcpUsage } from "./usage.ts";

const STEERING = "pi.sameTurnSteering";
const STEERING_VERSION = "messageId/1";

/**
 * A donor that writes client MCP declarations into its own managed registry advertises
 * `capabilities._meta.roger.nativeMcpProfile` (nested, unlike the flat dotted markers).
 */
function nativeMcpProfile(meta: unknown): boolean {
	return (meta as { roger?: { nativeMcpProfile?: unknown } } | null | undefined)?.roger?.nativeMcpProfile === true;
}

export const acpV2: AcpFamily = {
	provider: "ACPx",
	name: "ACPx",
	env: "PI_ACP_AGENTS",
	envAliases: ["PI_ACP_V2_AGENTS", "PI_ACP_X_AGENTS"],
	legacyProviders: ["acp", "acpx"],
	allowLoan: true,
	connect(stream, elicitation, loan, nativePermissions, toolPolicy, elicitationMode) {
		let primary: string | undefined;
		let initialized: InitializeResponse | undefined;
		let summary: SessionReader | undefined;
		let summarizing = false;
		let preview: { sessionId: string; receive: (event: SessionUpdate) => void } | undefined;
		const provider = new McpOverAcpProvider();
		let reader: SessionReader | undefined;
		let notify: ((message: string) => void) | undefined;
		let statuses: ConnectionProjections | undefined;
		let reportedHeadless = false;
		const setupUsage = new Map<string, AcpUsage>();
		let opening: UpdateSessionNotification[] | undefined;
		const app = client({ name: "pi" })
			.onRequest("session/request_permission", ({ params, signal }) => {
				if (summarizing) return { outcome: { outcome: "cancelled" as const } };
				// Only a verified tool loan answers itself; anything else goes to review, never a name veto.
				const borrowed = loan?.permission(params);
				if (borrowed?.outcome.outcome === "selected") return borrowed;
				if (!nativePermissions && !reportedHeadless) {
					notify?.("ACP permission cancelled: review requires a TUI or RPC controller");
					reportedHeadless = true;
				}
				return reader?.reviewPermission(params, signal) ?? { outcome: { outcome: "cancelled" } };
			})
			.onNotification("session/update", ({ params }) => {
				if (preview?.sessionId === params.sessionId) preview.receive(params.update);
				else if (summary?.sessionId === params.sessionId) summary.receive(params.update);
				else if (reader?.sessionId === params.sessionId) {
					if (SessionUpdate.isSubagentUpdate(params.update)) loan?.adopt(params.update.sessionId);
					reader.receive(params.update);
				} else if (reader) reader.receiveChild(params);
				else if (SessionUpdate.isUsageUpdate(params.update)) {
					const usage = setupUsage.get(params.sessionId) ?? new AcpUsage();
					usage.update(params.update);
					setupUsage.set(params.sessionId, usage);
				} else if (opening && opening.length < 128) {
					// Only UI projections are applied from this buffer, after the peer confirms the session ID.
					opening.push(params);
				}
			})
			.onNotification("auth/status_update", ({ params }) => {
				if (!summarizing) statuses?.auth(params);
			})
			.onNotification("quota/status_update", ({ params }) => {
				if (!summarizing) statuses?.quota(params);
			});
		if (elicitation) {
			app.onRequest("elicitation/create", ({ params, signal }) => {
				if (summarizing) throw RequestError.invalidParams(undefined, "Elicitation unavailable during summary");
				return elicitation.create(params, primary, signal, reader?.signal);
			});
			app.onNotification("elicitation/complete", ({ params }) => {
				if (!summarizing) elicitation.complete(params.elicitationId);
			});
		}
		const connection = withMcpOverAcpHandler(app, provider, () => summarizing).connect(stream);
		const clearUi = () => {
			statuses?.close();
			statuses = undefined;
			notify = undefined;
		};
		const stop = () => {
			// The prompt receipt may have arrived before EOF, leaving no pending RPC to reject.
			reader?.stop();
			summary?.stop();
			preview = undefined;
			primary = undefined;
			opening = undefined;
			setupUsage.clear();
			elicitation?.close();
			clearUi();
		};
		void connection.closed.then(stop);
		const { agent } = connection;
		const ensureInitialized = async (options: Parameters<ReturnType<AcpFamily["connect"]>["start"]>[1]) => {
			initialized ??= await agent.request(
				"initialize",
				{
					protocolVersion: PROTOCOL_VERSION,
					info: { name: "pi", version: VERSION },
					capabilities: {
						...elicitation?.capabilities,
						_meta: {
							[STEERING]: STEERING_VERSION,
							...(toolPolicy && { "roger.toolPolicy": toolPolicy }),
							...(elicitationMode && { "roger.elicitation": elicitationMode }),
						},
					},
				},
				options,
			);
			if (initialized.protocolVersion !== PROTOCOL_VERSION) {
				throw new Error("The peer does not support ACPv2");
			}
			return initialized;
		};
		return {
			signal: connection.signal,
			closed: connection.closed,
			close: (error) => {
				stop();
				connection.close(error);
			},
			async listSessions(cwd, options) {
				const init = await ensureInitialized(options);
				if (init.capabilities?._meta?.["roger.managed"]) {
					throw new Error("ACP session listing requires an independent, unmanaged Roger launch");
				}
				const sessions: DonorSessionSummary[] = [];
				let cursor: string | undefined;
				for (let page = 0; page < 10; page++) {
					const reply = await agent.request("session/list", { cwd, ...(cursor ? { cursor } : {}) }, options);
					for (const item of reply.sessions ?? []) {
						sessions.push({
							sessionId: item.sessionId,
							title: item.title,
							cwd: item.cwd,
							updatedAt: item.updatedAt,
						});
					}
					if (!reply.nextCursor) break;
					cursor = reply.nextCursor;
				}
				return sessions;
			},
			async previewSession(targetSessionId, cwd, options) {
				const init = await ensureInitialized(options);
				if (init.capabilities?._meta?.["roger.managed"]) {
					throw new Error("ACP session preview requires an independent, unmanaged Roger launch");
				}
				const collector = createPreviewCollector();
				preview = { sessionId: targetSessionId, receive: collector.receive };
				summarizing = true;
				try {
					await agent.request(
						"session/resume",
						{
							sessionId: targetSessionId,
							cwd,
							mcpServers: [],
							replayFrom: { type: "start" },
						},
						options,
					);
					return collector.finish();
				} finally {
					preview = undefined;
					summarizing = false;
				}
			},
			async start(target, options) {
				const { cwd, resumeId } = target;
				let sessionId: string | undefined;
				if (!target.ephemeral) {
					notify = target.notify;
					statuses = new ConnectionProjections(target.ui, notify);
				}
				const result = await ensureInitialized(options);
				// A manual managed command may attach to an existing binding, where session/new
				// means reattach. Only an independent launch may receive summary input.
				if (target.ephemeral && result.capabilities?._meta?.["roger.managed"])
					throw new Error("ACP summaries require an independent, unmanaged Roger launch");
				// Some v2 peers omit the session marker but accept session/new. Try the
				// requested setup without assuming support for any optional capabilities.
				const sessionCaps = result.capabilities?.session ?? {};
				// Images follow what the peer advertises unless the route turns them off.
				const imagePrompts = target.sessionOptions?.images !== false && !!sessionCaps.prompt?.image;
				const directories = target.sessionOptions?.additionalDirectories;
				if (directories?.length && !sessionCaps.additionalDirectories) {
					throw new Error("ACPv2 agent did not advertise capabilities.session.additionalDirectories");
				}
				const caps = sessionCaps.mcp;
				// Without in-band MCP there is nothing to lend; text prompts still work.
				let lending = target.ephemeral ? undefined : loan;
				if (lending && !caps?.acp) {
					target.notify?.("ACPv2 agent does not offer MCP over ACP; Pi tools are not lent on this route");
					lending = undefined;
				}
				// Such a donor reads its registry once, when it starts: only a session/new that is
				// the first setup request can carry native declarations. A resume (or its fallback)
				// starts the donor first, so the subset is not declared for this session; it stays
				// reachable only where the route offers Pi's loan, and a managed cascade offers none.
				const nativeSubset =
					!target.ephemeral && nativeMcpProfile(result.capabilities?._meta)
						? resolveNativeMcpDeclarations(cwd)
						: [];
				const native = resumeId ? [] : nativeSubset;
				if (nativeSubset.length && !native.length) {
					target.notify?.(
						`ACP agent takes native MCP servers only on a new session; ${nativeSubset.map((server) => server.name).join(", ")} are not declared to the donor for this session and remain reachable only where this route offers Pi's tool loan`,
					);
				}
				const tools = sessionTools(
					target,
					provider,
					agent,
					{ name: "ACP v2", http: !!caps?.http, acp: !!caps?.acp },
					lending,
				);
				// Standard setup only: the system prompt append goes where the peer advertises support.
				const append = target.sessionOptions?.systemPromptAppend;
				const setup = {
					...(directories?.length && { additionalDirectories: directories }),
					...(append && {
						systemPrompt: { mode: "append" as const, content: [{ type: "text" as const, text: append }] },
					}),
				};
				const closeSession = async () => {
					if (target.ephemeral) {
						summary?.stop();
						summary = undefined;
					} else {
						reader?.stop();
						reader = undefined;
						primary = undefined;
						clearUi();
					}
					await tools.dispose();
					if (sessionId) {
						await agent.request(
							"session/close",
							{ sessionId },
							{ cancellationSignal: AbortSignal.timeout(1500), stopWaitingOnCancel: true },
						);
					}
				};
				const dispose = () =>
					closeSession().finally(() => {
						if (target.ephemeral) summarizing = false;
					});
				if (target.ephemeral) summarizing = true;
				else opening = [];
				try {
					const session = await openSession(
						resumeId,
						tools.register,
						(sessionId, mcpServers) =>
							agent.request("session/resume", { sessionId, cwd, mcpServers, ...setup }, options),
						async (mcpServers) => {
							// The failed resume may have streamed updates for an ID the peer will reuse.
							if (resumeId && !target.ephemeral) {
								opening = [];
								setupUsage.clear();
							}
							try {
								return await agent.request(
									"session/new",
									{ cwd, mcpServers: [...mcpServers, ...native], ...setup },
									options,
								);
							} catch (error) {
								// A donor that already read its registry refuses late declarations. The
								// session still opens; the subset is not declared for it.
								if (!native.length || !(error instanceof RequestError) || error.code !== -32602) throw error;
								target.notify?.(
									`ACP agent refused native MCP servers; ${native.map((server) => server.name).join(", ")} are not declared to the donor for this session and remain reachable only where this route offers Pi's tool loan`,
								);
								return await agent.request("session/new", { cwd, mcpServers, ...setup }, options);
							}
						},
					);
					const id = session.sessionId;
					if (target.ephemeral && primary === id)
						throw new Error("ACP returned the conversation ID for a summary");
					sessionId = id;
					if (!target.ephemeral) primary = id;
					lending?.bind(id);
					const selectors = new AcpSessionSelectors(agent, sessionId, session.configOptions);
					const desired = target.sessionOptions?.config;
					const levels = target.sessionOptions?.thinkingLevels;

					// Subscribe only after setup: replay and configuration snapshots are
					// not answers to the next prompt. No replayFrom cursor is requested.
					const active = new SessionReader(
						agent,
						sessionId,
						target.ephemeral ? undefined : nativePermissions,
						(updated) => selectors.update(updated),
						setupUsage.get(id),
						target.ephemeral ? undefined : { ui: target.ui, notify },
					);
					setupUsage.clear();
					if (target.ephemeral) summary = active;
					else {
						reader = active;
						for (const params of opening ?? []) {
							if (params.sessionId !== id) active.receiveChild(params);
							else if (SessionUpdate.isConfigOptionUpdate(params.update)) {
								if (!session.configOptions) selectors.update(params.update.configOptions);
							} else if (!session.availableCommands || !SessionUpdate.isAvailableCommandsUpdate(params.update)) {
								active.project(params.update);
							}
						}
						// The reply follows any opening replay. An explicit [] clears the inventory.
						if (session.availableCommands) active.setCommands(session.availableCommands);
						opening = undefined;
					}
					const donorCaps = {
						list: true,
						fork: !!sessionCaps.fork,
						title: !!sessionCaps.title,
					};
					return {
						resumed: session.resumed,
						resumableId: id,
						selectors,
						donorCaps,
						firstCommands: active.firstCommands.promise,
						forkSession: donorCaps.fork
							? async (forkCwd, forkOptions) => {
									const forked = await agent.request(
										"session/fork",
										{ sessionId: active.sessionId, cwd: forkCwd, mcpServers: [] },
										forkOptions,
									);
									return { sessionId: forked.sessionId };
								}
							: undefined,
						setDonorTitle: donorCaps.title
							? async (title, titleOptions) => {
									const reply = await agent.request(
										"session/set_title",
										{ sessionId: active.sessionId, title },
										titleOptions,
									);
									return reply.title ?? title;
								}
							: undefined,
						steer:
							!target.ephemeral && !lending && sessionCaps._meta?.[STEERING] === STEERING_VERSION
								? (text, record) => active.steer(text, record)
								: undefined,
						get commands() {
							return active.commands;
						},
						watchCompaction: () => active.watchCompaction(),
						cancelTool: (key) => active.cancelTool(key),
						cancellableOperations: () => active.cancellableOperations(),
						imagePrompts,
						selectModel: (modelId, options) => selectors.selectModel(modelId, options),
						configure: async (options, thinkingLevel) => {
							if (levels && (thinkingLevel === undefined || !levels.includes(thinkingLevel)))
								throw new Error("ACPv2 thinking level is not in this route's thinkingLevels");
							const effort = levels ? thinkingLevel : (selectors.chosenEffort ?? thinkingLevel);
							await selectors.configure(
								{ ...desired, thought_level: desired?.thought_level ?? effort },
								options,
							);
						},
						cancel: () => agent.notify("session/cancel", { sessionId: active.sessionId }),
						dispose,
						prompt: (prompt, response, onLate, signal) => active.prompt(prompt, response, onLate, signal),
					};
				} catch (error) {
					if (!target.ephemeral) opening = undefined;
					await dispose().catch(() => {});
					throw error;
				}
			},
		};
	},
};

interface Turn {
	response: AcpResponse;
	messageId?: string;
	inserted: boolean;
	ready: PromiseWithResolvers<void>;
	steering?: Promise<void>;
	active: boolean;
	buffer: SessionUpdate[];
	nativeReview?: AbortController;
	localSignal?: AbortSignal;
	resolve: (stopReason: string | null | undefined) => void;
	reject: (error: unknown) => void;
}

/**
 * One continuous reader per session: the single consumer of session updates. During a turn
 * it projects to the response and resolves at the inserted active-to-idle transition; after
 * that it keeps applying post-idle corrections and background follow-up answers (fix 3), so
 * later updates are not dropped when the turn's stream finishes.
 */
class SessionReader {
	private readonly agent: ClientContext;
	private readonly usage: AcpUsage;
	private lastResponse?: AcpResponse;
	private compaction?: { seen: DonorCompaction; changed: () => void };
	/** A compaction that the donor began and has not ended, whoever asked for it. Until then it refuses prompts. */
	private ongoing?: PromiseWithResolvers<void>;
	private lastSign = 0;
	/** The donor's last reported state, also between turns. */
	private working = false;
	private readonly nativePermissions?: AcpNativePermissions;
	private readonly onConfig?: (options: SessionConfigOption[]) => void;
	readonly sessionId: string;
	private readonly lifetime = new AbortController();
	private readonly projections?: SessionProjections;
	private readonly ui?: ExtensionUIContext;
	readonly firstCommands = Promise.withResolvers<void>();
	private availableCommands?: AvailableCommand[];
	private turn?: Turn;
	private late?: (event: SessionUpdate) => void;
	private stopped = false;

	constructor(
		agent: ClientContext,
		sessionId: string,
		nativePermissions?: AcpNativePermissions,
		onConfig?: (options: SessionConfigOption[]) => void,
		usage = new AcpUsage(),
		projection?: Pick<AcpTarget, "ui" | "notify">,
	) {
		this.ui = projection?.ui;
		if (projection) this.projections = new SessionProjections(projection.ui, projection.notify);
		this.usage = usage;
		this.agent = agent;
		this.sessionId = sessionId;
		this.nativePermissions = nativePermissions;
		this.onConfig = onConfig;
	}

	get signal(): AbortSignal {
		return this.lifetime.signal;
	}

	cancellableOperations(): { key: string; label: string }[] {
		if (this.stopped) return [];
		return [
			...(this.lastResponse?.observations.cancellableCalls() ?? []),
			...(this.projections?.cancellableTerminals() ?? []),
		];
	}

	async cancelTool(key: string): Promise<void> {
		if (this.stopped) throw new Error("This call is not cancellable");
		const toolCallId = this.lastResponse?.observations.cancellable(key);
		if (toolCallId) await this.agent.request("tool_call/cancel", { sessionId: this.sessionId, toolCallId });
		else if (this.projections?.cancellableTerminal(key))
			await this.agent.request("terminal/cancel", { sessionId: this.sessionId, terminalId: key });
		else throw new Error("This call is not cancellable");
	}
	reviewPermission(
		params: RequestPermissionRequest,
		signal: AbortSignal,
	): Promise<RequestPermissionResponse> | undefined {
		const turn = this.turn;
		if (
			!this.nativePermissions ||
			params.sessionId !== this.sessionId ||
			!turn?.inserted ||
			!turn.active ||
			!turn.nativeReview
		)
			return;
		const signals = [signal, turn.nativeReview.signal];
		if (turn.localSignal) signals.push(turn.localSignal);
		return this.nativePermissions.review(params, AbortSignal.any(signals));
	}

	stop(): void {
		if (this.stopped) return;
		this.stopped = true;
		this.lifetime.abort();
		this.projections?.stop();
		if (this.availableCommands?.length) this.ui?.setStatus("acp-commands", undefined);
		this.availableCommands = undefined;
		this.firstCommands.resolve();
		this.turn?.nativeReview?.abort();
		this.turn?.reject(new Error("ACP session closed"));
		this.turn = undefined;
		this.late = undefined;
	}

	receiveChild({ sessionId, update }: UpdateSessionNotification): void {
		// Child updates have their own clock. Their idle/text/usage must not reach the parent's turn reader.
		if (!this.stopped && SessionUpdate.isStateUpdate(update)) this.projections?.childState(sessionId, update);
	}

	get commands(): readonly AvailableCommand[] | undefined {
		return this.availableCommands;
	}

	setCommands(commands: AvailableCommand[]): void {
		this.availableCommands = commands;
		this.firstCommands.resolve();
		const names = commands
			.slice(0, 4)
			.map(({ name }) => `/${name}`)
			.join(", ");
		this.ui?.setStatus(
			"acp-commands",
			commands.length ? compact(`ACPx commands (${commands.length}): ${names}`) : undefined,
		);
	}

	/** Wait for the donor's own report that its compaction ended. False when it fell silent instead. */
	private async compactionEnd(signal?: AbortSignal): Promise<boolean> {
		while (this.ongoing) {
			const left = this.lastSign + compactionLimits.silenceMs - Date.now();
			if (left <= 0) {
				this.ongoing = undefined;
				return false;
			}
			let timer: NodeJS.Timeout | undefined;
			const silence = new Promise<void>((resolve) => {
				timer = setTimeout(resolve, left);
			});
			try {
				await raceWithAbortSignal(Promise.race([this.ongoing.promise, silence]), signal);
			} finally {
				clearTimeout(timer);
			}
		}
		return true;
	}

	/** The returned function waits for the end of a compaction that goes on after the donor's turn. */
	watchCompaction(): (signal?: AbortSignal) => Promise<DonorCompaction> {
		const seen: DonorCompaction = { before: this.usage.snapshot().used };
		const started = Promise.withResolvers<void>();
		const changed = () => {
			if (seen.status || seen.error) started.resolve();
		};
		const watched = { seen, changed };
		this.compaction = watched;
		const shrank = () => (this.usage.snapshot().used ?? Infinity) < (seen.before ?? 0);
		return async (signal) => {
			const ended = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal;
			let grace: NodeJS.Timeout | undefined;
			try {
				if (!shrank()) {
					const late = new Promise<void>((resolve) => {
						grace = setTimeout(resolve, compactionLimits.startMs);
					});
					await raceWithAbortSignal(Promise.race([started.promise, late]), ended);
				}
				await this.compactionEnd(ended);
			} finally {
				clearTimeout(grace);
				if (this.compaction === watched) this.compaction = undefined;
			}
			seen.after = this.usage.snapshot().used;
			return seen;
		};
	}

	project(event: SessionUpdate): boolean {
		if (!this.projections) return false;
		if (SessionUpdate.isAvailableCommandsUpdate(event)) {
			this.setCommands(event.availableCommands);
			return true;
		}
		return this.projections.receive(event);
	}

	receive(event: SessionUpdate): void {
		if (SessionUpdate.isStateUpdate(event)) this.working = !StateUpdate.isIdle(event);
		this.lastSign = Date.now();
		if (SessionUpdate.isCompactionUpdate(event)) {
			if (event.error || (event.status && event.status !== "in_progress")) {
				this.ongoing?.resolve();
				this.ongoing = undefined;
			} else if (event.status) this.ongoing ??= Promise.withResolvers<void>();
		}
		if (this.compaction) {
			updateCompaction(this.compaction.seen, event);
			this.compaction.changed();
		}
		if (this.stopped || this.project(event)) return;
		if (SessionUpdate.isConfigOptionUpdate(event)) {
			this.onConfig?.(event.configOptions);
			return;
		}
		const turn = this.turn;
		if (!turn && SessionUpdate.isUsageUpdate(event)) {
			this.usage.update(event);
			return;
		}
		if (
			!turn &&
			this.lastResponse &&
			(SessionUpdate.isToolCallUpdate(event) || SessionUpdate.isToolCallContentChunk(event))
		) {
			update(this.lastResponse, event);
			return;
		}
		if (!turn) this.late?.(event);
		else if (turn.messageId === undefined) turn.buffer.push(event);
		else this.applyTurn(turn, event);
	}

	private applyTurn(turn: Turn, event: SessionUpdate): void {
		if (SessionUpdate.isUsageUpdate(event)) {
			turn.response.showUsage(this.usage.update(event, turn.messageId));
			turn.response.setContext(this.usage.snapshot());
			return;
		}
		if (SessionUpdate.isUserMessage(event) || SessionUpdate.isUserMessageChunk(event)) {
			if (event.messageId === turn.messageId) {
				turn.inserted = true;
				if (turn.active) turn.ready.resolve();
			}
			return;
		}
		// Running can precede insertion. A repeated idle snapshot may include the previous
		// turn's stop reason, even after this turn's user echo.
		if (SessionUpdate.isStateUpdate(event)) {
			if (StateUpdate.isIdle(event)) {
				if (turn.inserted && turn.active) {
					this.turn = undefined;
					// The terminal record of this receipt is the one charge for the work it covers.
					turn.response.setContext(this.usage.snapshot());
					if (turn.messageId) {
						const usage = this.usage.complete(turn.messageId, event.usage);
						if (usage) turn.response.settleUsage(usage, this.sessionId, turn.messageId);
					}
					turn.nativeReview?.abort();
					if (IdleStateUpdate.isError(event)) turn.reject(new Error(event.error?.message ?? "ACP agent failed"));
					else turn.resolve(event.stopReason);
					return;
				}
				turn.active = false;
			} else if (StateUpdate.isRunning(event) || StateUpdate.isRequiresAction(event)) {
				turn.active = true;
				if (turn.inserted) turn.ready.resolve();
			}
		}
		// Project every update; an unseen ID creates its entity.
		update(turn.response, event);
	}

	async steer(text: string, record: () => Promise<void>): Promise<void> {
		const turn = this.turn;
		if (!turn || this.stopped) throw new Error("No active ACP turn");
		if (turn.steering) throw new Error("This turn already received a steering request");
		turn.steering = turn.ready.promise.then(async () => {
			if (turn !== this.turn || !turn.messageId || !turn.active || !turn.inserted || turn.localSignal?.aborted)
				throw new Error("The ACP turn is no longer running");
			// The primary receipt pins the destination; this distinct key identifies only the insertion.
			// Like the primary prompt, wait for settlement or disconnect. A setup deadline can
			// discard a valid late receipt while the primary is still running.
			await this.agent.request("session/prompt", {
				sessionId: this.sessionId,
				idempotencyKey: randomUUID(),
				prompt: [{ type: "text", text }],
				_meta: { [STEERING]: turn.messageId },
			});
			await record();
		});
		return turn.steering;
	}

	async prompt(
		prompt: AcpPrompt,
		response: AcpResponse,
		onLate?: LateAnswer,
		signal?: AbortSignal,
	): Promise<string | null | undefined> {
		if (this.stopped) throw new Error("ACP session closed");
		this.late = undefined;
		if (this.ongoing) {
			// The donor would refuse the prompt now. What it still says about its compaction is no answer to it.
			const ended = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal;
			if (!(await this.compactionEnd(ended)))
				this.ui?.notify("The agent has not reported the end of its compaction. The prompt is sent now.", "warning");
		}
		const { promise: done, resolve, reject } = Promise.withResolvers<string | null | undefined>();
		const turn: Turn = {
			response,
			inserted: false,
			ready: Promise.withResolvers<void>(),
			// A donor that already works by itself does not say so again for this prompt.
			active: this.working,
			buffer: [],
			nativeReview: this.nativePermissions ? new AbortController() : undefined,
			localSignal: signal,
			resolve,
			reject,
		};
		this.turn = turn;
		this.usage.begin();
		if (this.lastResponse) response.observations.continueSession(this.lastResponse.observations);
		this.lastResponse = response;
		const params = {
			sessionId: this.sessionId,
			idempotencyKey: randomUUID(),
			prompt,
		};
		const insert = () => this.agent.request("session/prompt", params);
		void insert()
			.catch((error) => {
				// v2 request errors mean this submission wasn't inserted. Retry one internal failure,
				// not an ambiguous connection loss (the peer may have forgotten a live-only key).
				if (!(error instanceof RequestError) || error.code !== -32603 || signal?.aborted || this.stopped)
					throw error;
				return insert();
			})
			.then(({ messageId }) => {
				if (this.turn !== turn) return;
				turn.messageId = messageId;
				for (const event of turn.buffer) {
					if (this.turn !== turn) this.receive(event);
					else this.applyTurn(turn, event);
				}
				turn.buffer = [];
			})
			.catch(reject);
		try {
			const stopReason = await done;
			// Keep reading post-idle output for this session until the next prompt or close.
			if (onLate && !this.stopped) this.late = lateSink(onLate);
			return stopReason;
		} finally {
			if (this.turn === turn) this.turn = undefined;
			turn.nativeReview?.abort();
			turn.ready.resolve();
			// The receipt and idle can arrive in one read. Finish local insertion before the
			// assistant is committed; the caller of steer() reports any insertion failure.
			await turn.steering?.catch(() => {});
		}
	}
}

/** Accumulate post-idle public answer text and surface it on the next idle boundary. */
function lateSink(onLate: LateAnswer): (event: SessionUpdate) => void {
	let text = "";
	return (event) => {
		if (SessionUpdate.isStateUpdate(event)) {
			if (StateUpdate.isIdle(event)) {
				if (text.trim()) onLate(text);
				text = "";
			}
			return;
		}
		if (SessionUpdate.isAgentMessageChunk(event)) {
			if (ContentBlock.isText(event.content)) text += event.content.text;
		} else if (SessionUpdate.isAgentMessage(event)) {
			text =
				event.content
					?.filter(ContentBlock.isText)
					.map((c) => c.text)
					.join("") ?? "";
		}
	};
}

export const compactionLimits = {
	/** How long after its turn a donor may take to report that it began to compact. */
	startMs: 3000,
	/** How long a donor that compacts may stay silent before the session goes on without its end. */
	silenceMs: 5 * 60_000,
};

function updateCompaction(compaction: DonorCompaction, event: SessionUpdate): void {
	if (SessionUpdate.isCompactionUpdate(event)) {
		if (event.status !== undefined) compaction.status = event.status;
		if (event.error !== undefined) compaction.error = event.error;
		if (event.summary !== undefined)
			compaction.summary = event.summary
				?.filter(ContentBlock.isText)
				.map((c) => c.text)
				.join("");
	} else if (SessionUpdate.isCompactionSummaryChunk(event) && ContentBlock.isText(event.content))
		compaction.summary = (compaction.summary ?? "") + event.content.text;
}

function update(response: AcpResponse, event: SessionUpdate): void {
	if (SessionUpdate.isToolCallUpdate(event)) {
		response.observations.report(event);
	} else if (SessionUpdate.isToolCallContentChunk(event)) {
		response.observations.append(event.toolCallId, event.content);
	} else if (SessionUpdate.isAgentMessageChunk(event) || SessionUpdate.isAgentThoughtChunk(event)) {
		if (!ContentBlock.isText(event.content)) {
			if (SessionUpdate.isAgentMessageChunk(event)) response.endThinking();
			return;
		}
		const kind = event.sessionUpdate === "agent_message_chunk" ? "text" : "thinking";
		response.write(event.messageId, kind, event.content.text, "append");
	} else if (SessionUpdate.isAgentMessage(event) || SessionUpdate.isAgentThought(event)) {
		if (event.content === undefined) return;
		const kind = event.sessionUpdate === "agent_message" ? "text" : "thinking";
		const value =
			event.content
				?.filter(ContentBlock.isText)
				.map((c) => c.text)
				.join("") ?? "";
		response.write(event.messageId, kind, value, "replace");
	}
}

const MAX_PREVIEW_BLOCKS = 512;
const MAX_PREVIEW_CHARS = 256 * 1024;

function createPreviewCollector() {
	const blocks: PreviewBlock[] = [];
	let totalChars = 0;
	let truncated = false;

	const record = (role: PreviewBlock["role"], id: string | undefined, text: string, mode: "append" | "replace") => {
		if (!text || truncated) return;
		const last = blocks.at(-1);
		const sameBlock =
			last && last.role === role && ((id !== undefined && last.id === id) || (!id && mode === "append"));
		if (sameBlock) {
			if (mode === "replace") {
				totalChars += text.length - last.text.length;
				last.text = text;
			} else {
				const room = MAX_PREVIEW_CHARS - totalChars;
				if (room <= 0) {
					truncated = true;
					last.text += "\n…[preview truncated]";
					return;
				}
				const slice = text.slice(0, room);
				last.text += slice;
				totalChars += slice.length;
				if (slice.length < text.length) {
					truncated = true;
					last.text += "\n…[preview truncated]";
				}
			}
			return;
		}
		if (blocks.length >= MAX_PREVIEW_BLOCKS || totalChars >= MAX_PREVIEW_CHARS) {
			truncated = true;
			if (last) last.text += "\n…[preview truncated]";
			return;
		}
		const slice = text.slice(0, MAX_PREVIEW_CHARS - totalChars);
		totalChars += slice.length;
		blocks.push({
			role,
			id,
			text: slice.length < text.length ? `${slice}\n…[preview truncated]` : slice,
		});
		if (slice.length < text.length) truncated = true;
	};

	return {
		receive(event: SessionUpdate) {
			if (SessionUpdate.isUserMessage(event)) {
				const value =
					event.content
						?.filter(ContentBlock.isText)
						.map((c) => c.text)
						.join("") ?? "";
				record("User", event.messageId, value, "replace");
			} else if (SessionUpdate.isUserMessageChunk(event)) {
				if (ContentBlock.isText(event.content)) record("User", event.messageId, event.content.text, "append");
			} else if (SessionUpdate.isAgentThought(event)) {
				const value =
					event.content
						?.filter(ContentBlock.isText)
						.map((c) => c.text)
						.join("") ?? "";
				record("Thought", event.messageId, value, "replace");
			} else if (SessionUpdate.isAgentThoughtChunk(event)) {
				if (ContentBlock.isText(event.content)) record("Thought", event.messageId, event.content.text, "append");
			} else if (SessionUpdate.isAgentMessage(event)) {
				const value =
					event.content
						?.filter(ContentBlock.isText)
						.map((c) => c.text)
						.join("") ?? "";
				record("Agent", event.messageId, value, "replace");
			} else if (SessionUpdate.isAgentMessageChunk(event)) {
				if (ContentBlock.isText(event.content)) record("Agent", event.messageId, event.content.text, "append");
			}
		},
		finish() {
			return blocks;
		},
	};
}
