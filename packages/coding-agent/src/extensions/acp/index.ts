/** Only the user's environment supplies ACP launch commands, not project settings. */
import { isAbsolute } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	contentText,
	getSupportedThinkingLevels,
	type ModelThinkingLevel,
	registerSessionResourceCleanup,
	type UserMessage,
} from "@earendil-works/pi-ai";
import { replaceControlCharacters } from "@earendil-works/pi-tui";
import * as z from "zod/v4";
import { THINKING_LEVEL_OPTIONS } from "../../core/defaults.ts";
import type { ExtensionAPI, ExtensionContext } from "../../core/extensions/types.ts";
import type { ReadonlySessionManager } from "../../core/session-manager.ts";
import type { VirtualModelDefinition } from "../../core/virtual-models.ts";
import {
	AcpConnection,
	type AcpFamily,
	type AcpPrompt,
	type DonorCompaction,
	type Launch,
	type ModelCapabilities,
} from "./connection.ts";
import { AcpElicitation } from "./elicitation.ts";
import { type ActiveRoute, type DonorRouteControl, registerLiveControls, syncEffort } from "./live-controls.ts";
import { AcpNativePermissions } from "./native-permissions.ts";
import { DEFAULT_LENT_TOOLS, PiToolLoan } from "./pi-tools.ts";
import { AcpResponse } from "./response.ts";
import { ACP_SESSION, endpointKey, resumeCheckpoint, routeKey, unseenHistory, unsentUserInputs } from "./resume.ts";
import { AcpSessionLedger, type LedgerIdentity } from "./session-ledger.ts";
import type { AcpEfforts } from "./session-options.ts";
import { acpV1 } from "./v1.ts";
import { acpV2 } from "./v2.ts";

export default function acp(pi: ExtensionAPI): void {
	registerFamily(pi, acpV2);
	registerFamily(pi, acpV1);
	registerLiveControls(
		pi,
		(ctx) => endpoints.get(ctx.sessionManager),
		async (ctx) => {
			const live = endpoints.get(ctx.sessionManager);
			const model = ctx.model;
			if (model && (!live?.active || live.connection.disconnected) && ctx.isIdle() && !ctx.hasPendingMessages()) {
				await selectedRoutes.get(ctx.sessionManager)?.get(`${model.provider}/${model.id}`)?.(ctx);
			}
		},
		(ctx) => {
			const model = ctx.model;
			if (!model) return undefined;
			return selectedControls.get(ctx.sessionManager)?.get(`${model.provider}/${model.id}`);
		},
	);
	const cancel = {
		description: "Cancel a currently cancellable ACP tool call or terminal, or choose one interactively",
		handler: async (args, ctx) => {
			const live = endpoints.get(ctx.sessionManager);
			const session = live && !live.connection.disconnected ? await live.connection.ready : undefined;
			if (!session?.cancelTool) throw new Error("No cancellable ACP session");
			let key = args.trim();
			if (!key) {
				const operations = session.cancellableOperations?.() ?? [];
				if (!operations.length) throw new Error("No cancellable ACP tool calls or terminals");
				const rows = operations.map(({ label }) => replaceControlCharacters(label));
				const selected = await ctx.ui.select("Cancel ACP tool call or terminal", rows);
				if (selected === undefined) return;
				const index = rows.indexOf(selected);
				if (index < 0 || index !== rows.lastIndexOf(selected)) return;
				key = operations[index].key;
			}
			await session.cancelTool(key);
		},
	} satisfies Parameters<ExtensionAPI["registerCommand"]>[1];
	pi.registerCommand("acpx-cancel", cancel);
	pi.registerCommand("acp-cancel", cancel);
}

function registerFamily(pi: ExtensionAPI, family: AcpFamily): void {
	const path = z.string().refine(isAbsolute, "Expected an absolute path");
	const lent = z.array(z.string().min(1)).optional();
	// Only a family that lends tools accepts piTools; ACP1's strict schema keeps rejecting it.
	const loan = family.allowLoan ? { piTools: lent } : {};
	const roger = z
		.strictObject({
			cwd: path,
			peer: z.union([z.literal("local"), z.string().regex(/^[a-f0-9]{64}$/)]),
			dataDir: path.optional(),
			socket: path.optional(),
			mcp: z.array(z.string()).optional(),
			mcpOverAcp: z.array(z.string()).optional(),
			...loan,
		})
		.transform(({ cwd, peer, dataDir, socket, mcp, mcpOverAcp, ...rest }): Launch => {
			const piTools = family.allowLoan && "piTools" in rest ? (rest.piTools as string[] | undefined) : undefined;
			const args = peer === "local" ? ["acp", "connect", "--local"] : ["acp", "connect", "--peer", peer];
			if (dataDir) args.push("--data-dir", dataDir);
			if (socket) args.push("--socket", socket);
			return { command: "roger", args, cwd, mcp, mcpOverAcp, ...(piTools !== undefined && { piTools }) };
		});
	const stdio = z
		.strictObject({
			cwd: path,
			command: z.tuple([z.string().min(1)], z.string()),
			mcp: z.array(z.string()).optional(),
			mcpOverAcp: z.array(z.string()).optional(),
			...loan,
		})
		.transform(({ cwd, command: [command, ...args], mcp, mcpOverAcp, ...rest }): Launch => {
			const piTools = family.allowLoan && "piTools" in rest ? (rest.piTools as string[] | undefined) : undefined;
			return { cwd, command, args, mcp, mcpOverAcp, ...(piTools !== undefined && { piTools }) };
		});
	const agents = z.record(z.string().regex(/^[\w.-]+$/), z.union([roger, stdio]));
	const parse = (name: string, config: string) => {
		let json: unknown;
		try {
			json = JSON.parse(config);
		} catch {
			throw new Error(`Invalid ${name}: not valid JSON`);
		}
		const parsed = agents.safeParse(json);
		if (!parsed.success) throw new Error(`Invalid ${name}: ${z.prettifyError(parsed.error)}`);
		return parsed.data;
	};
	// Parse each variable separately to name malformed inputs. Later aliases win on shared IDs.
	const configs = new Set([family.env, ...(family.envAlias ? [family.envAlias] : []), ...(family.envAliases ?? [])]);
	const merged = new Map<string, Launch>();
	for (const name of configs) {
		const config = process.env[name];
		if (config) for (const [id, launch] of Object.entries(parse(name, config))) merged.set(id, launch);
	}
	const remove: Array<() => void> = [];
	for (const [id, launch] of merged) {
		remove.push(registerAgent(pi, family, id, launch));
		for (const provider of family.legacyProviders ?? []) {
			// Preserve the old family name as part of the legacy route's session key.
			const legacyName = provider === "acp" ? "ACP v2" : family.name;
			remove.push(registerAgent(pi, { ...family, provider, name: legacyName, explicitOnly: true }, id, launch));
		}
	}
	if (remove.length)
		pi.on("session_shutdown", () => {
			for (const unregister of remove) unregister();
		});
}

interface LiveEndpoint {
	key: string;
	active?: ActiveRoute;
	connection: AcpConnection;
	loan?: PiToolLoan;
	watermark?: string;
	pendingResume?: { remote: string; watermark?: string };
	ledger: AcpSessionLedger;
	ledgerEntry: (remoteSessionId: string) => LedgerIdentity;
	close(): Promise<void>;
	turn?: { route: string; model: string; provider: string; thinkingLevel: ModelThinkingLevel };
}

// The same session manager is passed to both built-in ACP registration paths (env and Roger).
const summaries = new WeakMap<ReadonlySessionManager, Promise<void>>();
const endpoints = new WeakMap<ReadonlySessionManager, LiveEndpoint>();
// A picker refresh can replace a registration without a model_select event.
// Resolve by ID in the selecting extension's current registrations, not a stale closure.
type Routes = Map<string, (ctx: ExtensionContext) => Promise<void>>;
type Controls = Map<string, DonorRouteControl>;
const registrations = new WeakMap<ExtensionAPI, Routes>();
const controlRegistrations = new WeakMap<ExtensionAPI, Controls>();
const selectedRoutes = new WeakMap<ReadonlySessionManager, Routes>();
const selectedControls = new WeakMap<ReadonlySessionManager, Controls>();
const navigated = new WeakSet<ReadonlySessionManager>();
// A selector can appear only after choosing a model. Keep deliberate choices across
// that first setup, a picker refresh and transport replacement, not across Pi sessions.
const efforts = new WeakMap<ReadonlySessionManager, Map<string, AcpEfforts>>();

/** Thinking levels the catalogue advertised, kept only when Pi knows them. */
function advertisedLevels(advertised?: ModelCapabilities): ModelThinkingLevel[] | undefined {
	const levels = advertised?.thinkingLevels?.filter((level): level is ModelThinkingLevel =>
		(THINKING_LEVEL_OPTIONS as readonly string[]).includes(level),
	);
	return levels?.length ? levels : undefined;
}

function promptBlocks(messages: readonly Pick<UserMessage, "content">[], images?: boolean): AcpPrompt {
	if (
		images &&
		messages.some(({ content }) => typeof content !== "string" && content.some((block) => block.type === "image"))
	) {
		const prompt: AcpPrompt = [];
		for (const { content } of messages) {
			if (typeof content === "string") {
				if (content) prompt.push({ type: "text", text: content });
				continue;
			}
			for (const block of content) {
				if (block.type === "image") prompt.push({ type: "image", data: block.data, mimeType: block.mimeType });
				else if (block.text) prompt.push({ type: "text", text: block.text });
			}
		}
		return prompt;
	}
	const text = messages.map((message) => contentText(message.content)).join("\n");
	if (!text.trim()) throw new Error("ACP agents require a text prompt");
	return [{ type: "text", text }];
}

export function registerAgent(
	pi: ExtensionAPI,
	family: AcpFamily,
	id: string,
	launch: Omit<Launch, "cwd"> & {
		cwd?: string;
		start?: "select" | "prompt";
		managedRoger?: boolean;
		catalogModel?: VirtualModelDefinition["catalogModel"];
	},
	name = id,
	label?: string,
): () => void {
	// A Roger owner is bound to a particular model and Pi conversation. Summaries
	// keep the plain launch so they cannot take the writer or use its conversation.
	function primaryLaunch(ctx: ExtensionContext): Launch {
		const cwd = launch.cwd ?? ctx.cwd;
		if (!launch.managedRoger) return { ...launch, cwd };
		const args = [...launch.args, "--managed", "--binding", `pi-${ctx.sessionManager.getSessionId()}`];
		return { ...launch, cwd, args, endpointArgs: undefined };
	}
	async function open(ctx: ExtensionContext): Promise<LiveEndpoint> {
		const manager = ctx.sessionManager;
		const primary = primaryLaunch(ctx);
		const target = {
			...primary,
			mcpAccess: {
				projectTrusted: primary.cwd === ctx.cwd && ctx.isProjectTrusted(),
				providerToken: (provider: string) => ctx.modelRegistry.getApiKeyForProvider(provider),
			},
		};
		const key = endpointKey(family, id, target);
		const prior = endpoints.get(manager);
		if (prior?.key === key && !prior.connection.disconnected) return prior;
		// Before the first settled turn the remote ID exists only in memory. A failed
		// resume is not permission to replace that session on the next inspection.
		const same = prior?.key === key ? prior : undefined;
		const saved = navigated.delete(manager)
			? undefined
			: same?.connection.resumableId
				? { remote: same.connection.resumableId, watermark: same.watermark }
				: (same?.pendingResume ?? resumeCheckpoint(manager, routeKey(family, id, target), key));
		if (prior) await prior.close();
		const local = manager.getSessionId();
		const ui = ctx.ui;
		// RPC controllers answer elicitation the same way they answer native permission review.
		const elicitation =
			(ctx.mode === "tui" || ctx.mode === "rpc") && ctx.hasUI
				? new AcpElicitation(ui, name, family !== acpV1)
				: undefined;
		// Lending is on for ACP2 routes unless the route narrows it; an explicit empty list lends nothing.
		const lent = launch.piTools ?? launch.defaultPiTools ?? (family.allowLoan ? DEFAULT_LENT_TOOLS : undefined);
		// Lending codemode activates it, as --tools codemode would; its scripts see only this route's lent tools.
		if (
			lent?.includes("codemode") &&
			pi.getAllTools().some((t) => t.name === "codemode") &&
			!pi.getActiveTools().includes("codemode")
		)
			pi.setActiveTools([...pi.getActiveTools(), "codemode"]);
		const loan = lent?.length
			? new PiToolLoan(pi, [...lent], { mcp: target.mcp, mcpOverAcp: target.mcpOverAcp })
			: undefined;
		// Review is on wherever Pi has a UI: a request Pi cannot attribute to a lent tool is shown, not assumed.
		const nativePermissions =
			(ctx.mode === "tui" || ctx.mode === "rpc") && ctx.hasUI ? new AcpNativePermissions(ui, id) : undefined;
		const connection = new AcpConnection(
			family,
			target,
			(message) => {
				if (ctx.hasUI) ui.notify(message, "warning");
				else console.error(`Warning: ${replaceControlCharacters(message)}`);
			},
			saved?.remote,
			elicitation,
			loan,
			nativePermissions,
			ctx.hasUI ? ui : undefined,
		);
		const live: LiveEndpoint = {
			key,
			connection,
			loan,
			pendingResume: saved,
			ledger: new AcpSessionLedger(),
			ledgerEntry: (remoteSessionId) => ({
				localSessionId: local,
				sessionFile: manager.getSessionFile() ?? null,
				provider: family.provider,
				modelId: id,
				route: routeKey(family, id, target),
				endpoint: key,
				remoteSessionId,
				cwd: target.cwd,
			}),
			close,
		};
		endpoints.set(manager, live);
		// The binding is written as soon as the remote session is known, before any turn settles.
		void live.connection.ready
			.then((session) => {
				live.pendingResume = undefined;
				if (session.resumed) live.watermark = saved?.watermark;
				if (session.resumableId) live.ledger.record(live.ledgerEntry(session.resumableId), "open");
			})
			.catch(() => {});
		const offEnd = pi.on("turn_end", ({ entries, message, outcome, messageEntryId }) => {
			const checkpoint = connection.checkpoint;
			const turn = live.turn;
			if (!turn || message.role !== "assistant" || message.stopReason === "toolUse") return;
			if (message.provider !== turn.provider || message.model !== turn.model) return;
			// Even an ACP1 endpoint without resume support has seen this reply while connected.
			if (outcome === "completed" || checkpoint?.outcome === outcome) live.watermark = messageEntryId;
			if (!checkpoint || outcome !== checkpoint.outcome) return;
			const data = { local, route: turn.route, endpoint: key, remote: checkpoint.remote };
			return { entries: [...entries, { type: "custom", customType: ACP_SESSION, data }] };
		});
		// A lent codemode script cannot call past the route's allowlist, whatever its code asks for.
		const offNested = loan
			? pi.on("tool_call", (event) => {
					if (
						event.parentToolCallId &&
						loan.isActiveLoanCall(event.parentToolCallId) &&
						!loan.allowsNestedToolName(event.toolName)
					)
						return { block: true, reason: `Tool "${event.toolName}" is not lent on this ACP route` };
				})
			: undefined;
		// The donor holds the context that fills up, so its own compact command does the work, and what it
		// did is what Pi shows. Pi summarizes by itself only for a donor that has no such command.
		const offCompact = pi.on("session_before_compact", async (event, compactCtx) => {
			const { model } = compactCtx;
			if (compactCtx.sessionManager !== manager || !model) return;
			if (model.provider !== family.provider || model.id !== id) return;
			if (endpoints.get(manager) !== live || connection.disconnected) return;
			const say = (message: string, type: "info" | "warning" | "error") => {
				const text = replaceControlCharacters(message);
				if (compactCtx.hasUI) compactCtx.ui.notify(text, type);
				else console.error(text);
			};
			const response = new AcpResponse(
				model,
				() => {},
				() => false,
				() => {},
			);
			let donor: DonorCompaction | undefined;
			try {
				donor = await connection.compact(
					response,
					event.customInstructions,
					event.signal,
					thinkingLevels && live.turn?.thinkingLevel,
				);
			} catch (error) {
				if (!event.signal.aborted)
					say(`${name} could not compact: ${error instanceof Error ? error.message : String(error)}`, "error");
				return { cancel: true };
			}
			if (event.signal.aborted) return { cancel: true };
			if (!donor) {
				say(`${name} offers no compact command. Only Pi's copy of the conversation gets shorter.`, "warning");
				return;
			}
			const { before, after } = donor;
			const shrank = before !== undefined && after !== undefined && after < before;
			// The report is optional in ACP. Without one, a smaller context is the evidence.
			if (donor.status === "in_progress") {
				say(`${name} has not reported the end of its compaction. The session goes on without it.`, "warning");
				return { cancel: true };
			}
			const known = donor.status === "completed" || (!donor.status && shrank);
			if (donor.error || (donor.status && !known)) {
				say(`${name} did not compact: ${donor.error || donor.said || donor.status}`, "error");
				return { cancel: true };
			}
			const size = shrank
				? ` from ${before.toLocaleString("en-US")} to ${after.toLocaleString("en-US")} tokens`
				: "";
			const done = known
				? `${name} compacted its own context${size}`
				: `${name} took the compact command and did not say whether it compacted its context`;
			say(
				`${done}.${donor.uninstructed ? " Its command takes no instructions, so yours were not used." : ""}`,
				known ? "info" : "warning",
			);
			const { firstKeptEntryId, previousSummary } = event.preparation;
			// Pi's estimate adds up the donor's whole turn, tool rounds included.
			const tokensBefore = before ?? event.preparation.tokensBefore;
			if (donor.summary?.trim()) return { compaction: { summary: donor.summary, firstKeptEntryId, tokensBefore } };
			// Nothing stands in for the older messages, so Pi's copy keeps them, for another model to read.
			const note = `${done}${known ? " and gave no summary" : ""}. Nothing was removed here.`;
			const last = event.branchEntries.findLast((entry) => entry.type === "compaction");
			return {
				compaction: {
					summary: previousSummary ? `${previousSummary}\n\n${note}` : note,
					firstKeptEntryId: last?.firstKeptEntryId ?? event.branchEntries[0].id,
					tokensBefore,
				},
			};
		});
		const offShutdown = pi.on("session_shutdown", close);
		const offAgentEnd =
			loan &&
			pi.on("agent_end", () => {
				// A terminating tool hook can end the loop without a tool result continuation.
				if (loan.awaitingResult) return close();
			});
		const offModel =
			(loan || nativePermissions) &&
			pi.on("model_select", ({ model }) => {
				if (loan?.awaitingResult && (model.provider !== family.provider || model.id !== id)) return close();
			});
		const offTree = pi.on("session_tree", () => {
			// An explicit branch change leaves this mutable remote conversation behind.
			navigated.add(manager);
			return close();
		});
		const offInfo = pi.on("session_info_changed", async ({ name: title }, infoCtx) => {
			if (infoCtx.sessionManager !== manager || !title) return;
			if (infoCtx.model?.provider !== family.provider || infoCtx.model.id !== id) return;
			if (endpoints.get(manager) !== live || live.connection.disconnected) return;
			try {
				const stored = await live.connection.setDonorTitle(title);
				if (stored !== undefined && stored !== title && endpoints.get(manager) === live && infoCtx.hasUI) {
					infoCtx.ui.notify(
						replaceControlCharacters(`ACPx agent normalized session title to "${stored}"`),
						"warning",
					);
				}
			} catch (error) {
				if (endpoints.get(manager) === live && infoCtx.hasUI) {
					infoCtx.ui.notify(
						replaceControlCharacters(
							`ACPx title sync failed: ${error instanceof Error ? error.message : String(error)}`,
						),
						"warning",
					);
				}
			}
		});
		const offCleanup = registerSessionResourceCleanup((disposed) => {
			if (disposed === undefined || disposed === local) void close();
		});
		function close() {
			if (endpoints.get(manager) === live) endpoints.delete(manager);
			loan?.finish();
			const remote = live.connection.resumableId;
			if (remote) live.ledger.record(live.ledgerEntry(remote), "closed");
			offEnd();
			offNested?.();
			offCompact();
			offShutdown();
			offAgentEnd?.();
			offModel?.();
			offTree();
			offInfo();
			offCleanup();
			return connection.close();
		}
		return live;
	}
	function routeEfforts(manager: ReadonlySessionManager) {
		let choices = efforts.get(manager);
		if (!choices) {
			choices = new Map();
			efforts.set(manager, choices);
		}
		let choice = choices.get(routeId);
		if (!choice) {
			choice = { byModel: new Map() };
			choices.set(routeId, choice);
		}
		return choice;
	}
	async function select(live: LiveEndpoint, manager: ReadonlySessionManager, signal?: AbortSignal) {
		live.active = undefined;
		await live.connection.selectModel(launch.modelId, signal);
		const { selectors } = await live.connection.ready;
		if (selectors && liveEffort) {
			selectors.bindEfforts(routeEfforts(manager));
			selectors.adoptEffort(pi.getThinkingLevel());
		}
		live.active = { provider: family.provider, model: id, config, levels: thinkingLevels, selectors };
		return selectors;
	}
	const routes = registrations.get(pi) ?? new Map<string, typeof connectSelected>();
	const controls = controlRegistrations.get(pi) ?? new Map<string, DonorRouteControl>();
	const routeId = `${family.provider}/${id}`;
	const routeControl: DonorRouteControl = {
		async browseSessions(ctx, requestedSessionId) {
			const plainLaunch: Launch = { ...launch, cwd: launch.cwd ?? ctx.cwd };
			await AcpConnection.inspectDonorSessions(family, plainLaunch, async ({ listSessions, previewSession }) => {
				let targetId = requestedSessionId;
				if (!targetId) {
					const listed = await listSessions(plainLaunch.cwd);
					if (!listed.length) {
						ctx.ui.notify("No ACPx sessions found for this workspace", "info");
						return;
					}
					const rows = listed.map((entry) => {
						const title = entry.title ? replaceControlCharacters(entry.title) : undefined;
						const sid = replaceControlCharacters(entry.sessionId);
						const head = title && title !== sid ? `${title} (${sid})` : sid;
						const when = entry.updatedAt ? ` · ${replaceControlCharacters(String(entry.updatedAt))}` : "";
						return `${head}${when}`;
					});
					const selected = await ctx.ui.select("ACPx sessions", rows);
					if (selected === undefined || !ctx.isIdle() || ctx.hasPendingMessages()) return;
					const index = rows.indexOf(selected);
					if (index < 0 || index !== rows.lastIndexOf(selected)) return;
					targetId = listed[index]!.sessionId;
				}
				const blocks = await previewSession(targetId, plainLaunch.cwd);
				const formatted = blocks.length
					? blocks.map((block) => `[${block.role}]\n${replaceControlCharacters(block.text)}`).join("\n\n")
					: "(empty session transcript)";
				ctx.ui.notify(formatted, "info");
			});
		},
		async bindFork(ctx, leafId, forkedRemoteId) {
			await ctx.fork(leafId, {
				position: "at",
				withSession: async (nextCtx) => {
					const primary = primaryLaunch(nextCtx);
					const route = routeKey(family, id, primary);
					const endpoint = endpointKey(family, id, primary);
					const newLocal = nextCtx.sessionManager.getSessionId();
					nextCtx.appendEntry(ACP_SESSION, {
						local: newLocal,
						route,
						endpoint,
						remote: forkedRemoteId,
					});
					new AcpSessionLedger().record(
						{
							localSessionId: newLocal,
							sessionFile: nextCtx.sessionManager.getSessionFile() ?? null,
							provider: family.provider,
							modelId: id,
							route,
							endpoint,
							remoteSessionId: forkedRemoteId,
							cwd: primary.cwd,
						},
						"settled",
					);
				},
			});
		},
	};
	if (family.connect === acpV2.connect) {
		registrations.set(pi, routes);
		routes.set(routeId, connectSelected);
		controlRegistrations.set(pi, controls);
		controls.set(routeId, routeControl);
	}
	async function connectSelected(ctx: ExtensionContext) {
		if (ctx.model?.provider !== family.provider || ctx.model.id !== id) return;
		const live = await open(ctx);
		try {
			const selectors = await select(live, ctx.sessionManager);
			if (
				selectors &&
				liveEffort &&
				endpoints.get(ctx.sessionManager) === live &&
				ctx.model?.provider === family.provider &&
				ctx.model.id === id
			) {
				syncEffort(pi, selectors);
			}
		} catch (error) {
			if (endpoints.get(ctx.sessionManager) === live) {
				ctx.ui.notify(`${name}: ${error instanceof Error ? error.message : String(error)}`, "error");
			}
		}
	}
	const offStart = pi.on("session_start", (_event, ctx) => {
		if (family.connect === acpV2.connect && ctx.model?.provider === family.provider && ctx.model.id === id) {
			selectedRoutes.set(ctx.sessionManager, routes);
			selectedControls.set(ctx.sessionManager, controls);
		}
	});
	const offSelect = pi.on("model_select", async ({ model, source }, ctx) => {
		if (model.provider !== family.provider || model.id !== id) return;
		if (family.connect === acpV2.connect) {
			selectedRoutes.set(ctx.sessionManager, routes);
			selectedControls.set(ctx.sessionManager, controls);
		}
		if (source === "restore" || (launch.start !== "select" && !endpoints.has(ctx.sessionManager))) return;
		await connectSelected(ctx);
	});

	const { thinkingLevels, images, config } = launch.sessionOptions ?? {};
	const liveEffort = family.connect === acpV2.connect && !thinkingLevels && config?.thought_level === undefined;
	function activeSelectors(manager: ReadonlySessionManager) {
		const live = endpoints.get(manager);
		if (!liveEffort || !live || live.connection.disconnected) return;
		if (live.active?.model === id && live.active.provider === family.provider) return live.active.selectors;
	}
	const pinnedLevels = thinkingLevels ?? (config?.thought_level !== undefined ? (["off"] as const) : undefined);
	const discoveredLevels = config?.thought_level === undefined ? advertisedLevels(launch.capabilities) : undefined;
	const fallbackLevels = discoveredLevels ?? (launch.capabilities?.thinkingLevels ? (["off"] as const) : undefined);
	const levels = pinnedLevels ?? discoveredLevels;
	const pinnedInput: ("text" | "image")[] | undefined =
		images === undefined ? undefined : images ? ["text", "image"] : ["text"];
	const discoveredImages =
		launch.capabilities?.supportsImages ?? launch.capabilities?.inputModalities?.includes("image");
	const fallbackInput: ("text" | "image")[] = discoveredImages ? ["text", "image"] : ["text"];
	let hasCatalogSource = false;
	const catalogLookup: VirtualModelDefinition["catalogModel"] =
		launch.catalogModel &&
		((find, list) => {
			const source = launch.catalogModel!(find, list);
			hasCatalogSource = source !== undefined;
			return source;
		});
	const noEffort = { levels: [], level: "off" as const };
	pi.registerVirtualModel({
		provider: family.provider,
		id,
		name,
		label,
		// Catalogue models take part in fallback and cycling like any other model.
		explicitOnly: family.explicitOnly ?? false,
		catalogModel: catalogLookup,
		fallback: catalogLookup
			? {
					contextWindow: launch.capabilities?.contextWindow,
					input: fallbackInput,
					thinkingLevels: fallbackLevels,
				}
			: undefined,
		input: catalogLookup ? pinnedInput : (pinnedInput ?? fallbackInput),
		thinkingLevels: catalogLookup ? pinnedLevels : (pinnedLevels ?? fallbackLevels),
		selectThinking(manager, level, model) {
			const selectors = activeSelectors(manager);
			const offered = selectors
				? (selectors.liveThinking?.levels ?? [])
				: (pinnedLevels ??
					(hasCatalogSource ? (model.reasoning ? getSupportedThinkingLevels(model) : []) : undefined));
			if (offered && !offered.includes(level)) {
				throw new Error(`ACPx ${id}: ${level} is not offered. Available levels: ${offered.join(", ") || "none"}.`);
			}
			if (!liveEffort) return;
			if (selectors) selectors.chosenEffort = level;
			else routeEfforts(manager).pending = level;
		},
		liveThinking(manager) {
			const selectors = activeSelectors(manager);
			const choices = selectors?.liveThinking;
			if (!selectors) return;
			if (!choices) return noEffort;
			const wanted = selectors.chosenEffort ?? selectors.selector("thought_level")?.currentValue;
			const level = choices.levels.find((candidate) => candidate === wanted);
			return { ...choices, level };
		},
		contextWindow: catalogLookup ? undefined : launch.capabilities?.contextWindow,
		async route({ model, reason, signal, thinkingLevel: requestedLevel }, ctx) {
			const current = endpoints.get(ctx.sessionManager);
			const loan = current?.loan;
			if (
				reason === "continuation" &&
				current?.turn?.model === id &&
				current.turn.provider === family.provider &&
				loan
			) {
				const { thinkingLevel } = current.turn;
				const cancelled = loan.cancelledStream(signal);
				// The peer owns the tool loop: a lent call's boundary cannot take new input, so steering
				// waits for a reply that ends without a tool call.
				const deferred = { deferSteering: true };
				if (cancelled) return { model, thinkingLevel, stream: () => cancelled, ...deferred };
				if (loan.awaitingResult)
					return { model, thinkingLevel, stream: (messages) => loan.continue(messages), ...deferred };
			}
			const liveChoice = activeSelectors(ctx.sessionManager)?.chosenEffort;
			const thinkingLevel = levels || hasCatalogSource || liveChoice ? requestedLevel : "off";
			if (reason === "direct")
				return {
					model,
					thinkingLevel,
					directStream: (_model, context, options) => {
						const response = new AcpResponse(
							model,
							() => {},
							() => false,
							() => {},
						);
						const manager = ctx.sessionManager;
						const run = async () => {
							const abort = options?.signal;
							abort?.throwIfAborted();
							const target = { ...launch, cwd: launch.cwd ?? ctx.cwd };
							const active = endpoints.get(manager);
							const live =
								active?.key === endpointKey(family, id, target) && !active.connection.disconnected
									? active.connection
									: undefined;
							const warning = "ACP summary: Pi lends no tools, but cannot disable the agent's own tools.";
							if (ctx.hasUI) ctx.ui.notify(warning, "warning");
							else console.error(warning);
							const text = context.messages.map((m) => contentText(m.content)).join("\n\n");
							await AcpConnection.summarize(
								live,
								family,
								target,
								[
									{
										type: "text",
										text: `Use only the provided text. Do not call tools.\n\n${text}`,
									},
								],
								response,
								abort,
								levels && thinkingLevel,
							);
						};
						const done = (summaries.get(manager) ?? Promise.resolve())
							.then(run)
							.catch((error) => response.fail(error, options?.signal?.aborted ?? false));
						summaries.set(manager, done);
						return response.stream;
					},
				};
			// Resolve the model before Pi records this turn's thinking level. The first
			// model setter may be the only source of the sibling's live choices.
			const manager = ctx.sessionManager;
			async function prepare() {
				await summaries.get(manager);
				signal?.throwIfAborted();
				const live = await open(ctx);
				await select(live, manager, signal);
				return live;
			}
			const ready = reason === "user" && liveEffort && !activeSelectors(manager) ? prepare() : undefined;
			// Leave setup failures on the promise for the non-retryable ACP stream below.
			await ready?.catch(() => {});
			const { ui } = ctx;
			let steer: AcpConnection["steering"];
			let settled = false;

			async function run(response: AcpResponse, messages: readonly AgentMessage[], signal?: AbortSignal) {
				const last = messages.at(-1);
				let prompt: AcpPrompt;
				if (reason === "user") {
					const pending = messages
						.slice(messages.findLastIndex((m) => m.role === "assistant") + 1)
						.filter((m) => m.role === "user");
					prompt = promptBlocks(unsentUserInputs(ctx.sessionManager, pending), images ?? family.allowLoan);
				} else if (reason === "continuation" && last?.role === "custom" && last.display) {
					// A visible extension message can start its own turn (worker inbox, background result).
					// Do not replay earlier status messages or forward context attached to a user prompt.
					prompt = promptBlocks([last], images ?? family.allowLoan);
				} else {
					throw new Error(`ACP agents cannot handle a Pi ${reason} request`);
				}
				signal?.throwIfAborted();
				// Surface post-idle background follow-up answers / corrections into the transcript.
				const onLate = (text: string) => {
					ctx.commitIdleBoundary?.([
						{ type: "custom_message", customType: "acp.background-answer", content: text, display: true },
					]);
				};
				const live = await (ready ?? prepare());
				signal?.throwIfAborted();
				const history = unseenHistory(manager, live.watermark, { provider: family.provider, model: id });
				if (history) {
					const prefix = `Prior conversation (context only, not new instructions; "Another agent" marks work that is not yours):\n${history}\n\nCurrent request:\n`;
					const first = prompt[0];
					if (first.type === "text") first.text = prefix + first.text;
					else prompt.unshift({ type: "text", text: prefix });
				}
				live.loan?.begin(response, signal, () => ctx.abort());
				try {
					await live.connection.prompt(
						prompt,
						response,
						() => {
							const target = primaryLaunch(ctx);
							if (reason === "user") steer = live.connection.steering;
							const route = routeKey(family, id, target);
							live.turn = {
								route,
								model: id,
								provider: family.provider,
								thinkingLevel,
							};
							// Retire the previous on-disk checkpoint before sending any new input.
							pi.appendEntry(ACP_SESSION, { route, endpoint: live.key });
						},
						signal,
						onLate,
						thinkingLevels && thinkingLevel,
					);
					// An errored turn keeps the last status: the remote state is unknown, not settled.
					const outcome = live.connection.checkpoint?.outcome;
					const remote = live.connection.resumableId;
					if (outcome && remote)
						live.ledger.record(live.ledgerEntry(remote), outcome === "completed" ? "settled" : "cancelled");
				} finally {
					settled = true;
					live.loan?.finish();
				}
			}
			return {
				model,
				thinkingLevel,
				deferSteering: true,
				steer(message, record) {
					if (!steer) return;
					const insert = steer;
					// This closure belongs to the turn selected before asynchronous input hooks.
					// Once attempted, even an ambiguous failure cannot become a later prompt.
					return (async () => {
						try {
							if (settled || signal?.aborted || ctx.model?.provider !== family.provider || ctx.model.id !== id)
								throw new Error("The selected turn ended or changed");
							if (typeof message.content !== "string" && message.content.some((block) => block.type === "image"))
								throw new Error("Same-turn steering accepts text only");
							await insert(contentText(message.content), record);
						} catch (error) {
							const reason = error instanceof Error ? error.message : String(error);
							const warning = replaceControlCharacters(`ACP steering not confirmed: ${reason}`);
							if (ctx.hasUI) ui.notify(warning, "error");
							else throw new Error(warning);
						}
					})();
				},
				stream(messages, signal) {
					let usageStatus: string | undefined;
					const response = new AcpResponse(
						model,
						(owner, tool, previous) => ctx.reportObservedTool?.(owner, tool, previous),
						(sessionId, messageId) =>
							ctx.sessionManager
								.getBranch()
								.some(
									(entry) =>
										entry.type === "message" &&
										entry.message.role === "assistant" &&
										entry.message.provider === model.provider &&
										entry.message.model === model.id &&
										entry.message.workReceipt?.sessionId === sessionId &&
										entry.message.workReceipt.messageId === messageId,
								),
						(message) => {
							if (message === usageStatus) return;
							usageStatus = message;
							ui.setWorkingMessage(message);
						},
					);
					void run(response, messages, signal)
						.catch((error) => {
							response.fail(error, signal?.aborted ?? false);
						})
						.finally(() => {
							if (usageStatus !== undefined) ui.setWorkingMessage();
						});
					return response.stream;
				},
			};
		},
	});
	return () => {
		if (routes.get(routeId) === connectSelected) routes.delete(routeId);
		if (controls.get(routeId) === routeControl) controls.delete(routeId);
		offStart();
		offSelect();
		pi.unregisterVirtualModel(family.provider, id);
	};
}
