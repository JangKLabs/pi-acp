/** Active-session controls. Discovery metadata is not a list of commands or permission modes. */
import { AvailableCommand, AvailableCommandInput } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { replaceControlCharacters } from "@earendil-works/pi-tui";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "../../core/extensions/types.ts";
import { raceWithAbortSignal } from "../../utils/abort.ts";
import type { AcpConnection, AcpSessionOptions } from "./connection.ts";
import { unseenHistory, unsentUserCount } from "./resume.ts";
import { type AcpSessionSelectors, selectChoices } from "./session-options.ts";

export interface ActiveRoute {
	provider: string;
	model: string;
	config: AcpSessionOptions["config"];
	/** Configured allowlist, not the possibly stale discovery snapshot. */
	levels?: readonly ModelThinkingLevel[];
	selectors?: AcpSessionSelectors;
}

export interface DonorRouteControl {
	browseSessions(ctx: ExtensionCommandContext, requestedSessionId: string): Promise<void>;
	bindFork(ctx: ExtensionCommandContext, leafId: string, forkedRemoteId: string): Promise<void>;
}

/** Reflect confirmed, representable choices without changing any sibling model's catalog. */
export function syncEffort(pi: ExtensionAPI, selectors: AcpSessionSelectors) {
	const chosen = selectors.liveThinking?.levels.find((level) => level === selectors.chosenEffort);
	if (chosen) pi.setThinkingLevel(chosen);
}

type Live = { connection: AcpConnection; active?: ActiveRoute; watermark?: string };

export function registerLiveControls(
	pi: ExtensionAPI,
	lookup: (ctx: ExtensionContext) => Live | undefined,
	prepare: (ctx: ExtensionContext) => Promise<void>,
	lookupControl?: (ctx: ExtensionContext) => DonorRouteControl | undefined,
) {
	function current(ctx: ExtensionContext) {
		const live = lookup(ctx);
		if (
			!live?.active ||
			live.connection.disconnected ||
			live.active.provider !== ctx.model?.provider ||
			live.active.model !== ctx.model.id
		)
			return;
		return live;
	}

	function isBusy(ctx: ExtensionContext): boolean {
		const live = lookup(ctx);
		return !ctx.isIdle() || ctx.hasPendingMessages() || !!live?.connection.isBusy;
	}

	pi.registerCommand("acpx-options", {
		description: "Show live ACPx settings or change mode / thought_level [value]",
		handler: async (args, ctx) => {
			await prepare(ctx);
			const live = current(ctx);
			const route = live?.active;
			const session = live && (await live.connection.ready);
			const selectors = session?.selectors;
			if (!live || !route || !selectors) return ctx.ui.notify("No active ACPx session", "warning");
			const [key, ...rest] = args.trim().split(/\s+/);
			if (!key) {
				const lines: string[] = [];
				for (const category of ["model", "mode", "thought_level"]) {
					const option = selectors.selector(category);
					if (!option) continue;
					const values = selectChoices(option).map((entry) => entry.value);
					lines.push(replaceControlCharacters(`${category}: ${option.currentValue} (${values.join(", ")})`));
				}
				if (session.steer) lines.push("Steering: one text instruction during the current turn");
				return ctx.ui.notify(lines.join("\n") || "No model, mode or thought level offered", "info");
			}
			if (key !== "mode" && key !== "thought_level")
				return ctx.ui.notify("Use /acpx-options mode or /acpx-options thought_level", "warning");
			if (route.config?.[key] !== undefined) return ctx.ui.notify(`${key} is fixed by this route`, "warning");
			const option = selectors.selector(key);
			if (!option) return ctx.ui.notify(`${key} is not offered`, "warning");
			const choices = selectChoices(option);
			let value = rest.join(" ");
			if (!value) {
				const rows = choices.map((c) =>
					replaceControlCharacters(
						`${c.value}${c.name !== c.value ? ` — ${c.name}` : ""}${c.value === option.currentValue ? " (current)" : ""}`,
					),
				);
				const selected = await ctx.ui.select(replaceControlCharacters(option.name), rows);
				if (selected === undefined) return;
				const index = rows.indexOf(selected);
				if (index < 0 || index !== rows.lastIndexOf(selected)) return;
				value = choices[index].value;
			}
			if (
				!ctx.isIdle() ||
				ctx.hasPendingMessages() ||
				current(ctx)?.active !== route ||
				selectors.selector(key) !== option
			)
				return ctx.ui.notify("ACPx session busy or changed; check /acpx-options again", "warning");
			const level = key === "thought_level" ? route.levels?.find((level) => level === value) : undefined;
			if (key === "thought_level" && route.levels && !level)
				return ctx.ui.notify("Thinking level not offered by this Pi route", "warning");
			try {
				await live.connection.setOption(key, value);
				if (current(ctx)?.active !== route) return;
				if (level) pi.setThinkingLevel(level);
				else if (key === "thought_level") {
					selectors.chosenEffort = value;
					syncEffort(pi, selectors);
				}
				ctx.ui.notify(replaceControlCharacters(`${key}: ${value}`), "info");
			} catch (error) {
				ctx.ui.notify(replaceControlCharacters(error instanceof Error ? error.message : String(error)), "error");
			}
		},
	});

	pi.registerCommand("acpx-command", {
		description: "Browse ACPx commands or send a guest slash command by name",
		handler: async (args, ctx) => {
			await prepare(ctx);
			const live = current(ctx);
			const session = live && (await live.connection.ready);
			if (!live || !session?.firstCommands) return ctx.ui.notify("No active ACPx session", "warning");
			const text = args.trim().replace(/^\//, "");
			// A peer can send the first list just after setup. Only browsing waits:
			// a named command must already be offered when the user submits it.
			if (!text && !session.commands) {
				await raceWithAbortSignal(session.firstCommands, AbortSignal.timeout(1000)).catch(() => {});
				if (current(ctx) !== live) return;
			}
			const inventory = session.commands;
			if (!inventory) return ctx.ui.notify("The ACPx agent has not sent a command list yet", "info");
			const commands = inventory
				.filter(AvailableCommand.isCommand)
				.filter(
					({ name, input }) =>
						name &&
						!name.startsWith("/") &&
						!/\s/.test(name) &&
						name === replaceControlCharacters(name) &&
						(!input || AvailableCommandInput.isText(input)),
				);
			if (!text) {
				if (!commands.length) return ctx.ui.notify("No ACPx slash commands offered", "info");
				const rows = commands.map(({ name, input, description }) => {
					const hint = input && AvailableCommandInput.isText(input) ? ` ${input.hint}` : "";
					return replaceControlCharacters(`/${name}${hint} — ${description}`);
				});
				const selected = await ctx.ui.select("ACPx commands", rows);
				if (selected === undefined || current(ctx) !== live || session.commands !== inventory) return;
				const index = rows.indexOf(selected);
				if (index < 0 || index !== rows.lastIndexOf(selected)) return;
				ctx.ui.setEditorText(`/acpx-command ${commands[index].name} `);
				return;
			}
			const name = text.split(/\s/, 1)[0];
			if (!commands.some((c) => c.name === name))
				return ctx.ui.notify("Command not offered by this ACPx session", "warning");
			// Pi's history handoff prefixes text; a guest command has to start the prompt.
			if (
				!ctx.isIdle() ||
				ctx.hasPendingMessages() ||
				current(ctx) !== live ||
				unsentUserCount(ctx.sessionManager) ||
				unseenHistory(ctx.sessionManager, live.watermark)
			)
				return ctx.ui.notify("Finish the conversation handoff with a normal prompt first", "warning");
			pi.sendUserMessage(`/${text}`, { expandPromptTemplates: false });
		},
	});

	pi.registerCommand("acpx-sessions", {
		description: "List ACPx donor sessions and preview a read-only transcript without taking the active writer",
		handler: async (args, ctx) => {
			if (isBusy(ctx)) {
				return ctx.ui.notify("ACPx session is busy; finish the active turn first", "warning");
			}
			const control = lookupControl?.(ctx);
			if (!control) return ctx.ui.notify("Select an ACPx v2 route first", "warning");
			try {
				await control.browseSessions(ctx, args.trim());
			} catch (error) {
				ctx.ui.notify(replaceControlCharacters(error instanceof Error ? error.message : String(error)), "error");
			}
		},
	});

	pi.registerCommand("acpx-fork", {
		description: "Fork the ACPx conversation natively when supported, or create a labelled local fork",
		handler: async (_args, ctx) => {
			if (isBusy(ctx)) {
				return ctx.ui.notify("ACPx session is busy; finish the active turn first", "warning");
			}
			const control = lookupControl?.(ctx);
			if (!control) return ctx.ui.notify("Select an ACPx v2 route first", "warning");
			const leafId = ctx.sessionManager.getLeafId();
			if (!leafId) return ctx.ui.notify("No conversation entries to fork", "warning");
			const live = current(ctx);
			const session = live && !live.connection.disconnected ? await live.connection.ready : undefined;
			if (live && session?.donorCaps?.fork && session.forkSession) {
				let forkedRemote: string;
				try {
					({ sessionId: forkedRemote } = await live.connection.forkSession(ctx.cwd));
				} catch (error) {
					ctx.ui.notify(replaceControlCharacters(error instanceof Error ? error.message : String(error)), "error");
					return;
				}
				if (isBusy(ctx)) {
					return ctx.ui.notify("ACPx session changed while forking; fork aborted", "warning");
				}
				await control.bindFork(ctx, leafId, forkedRemote);
				return;
			}
			ctx.ui.notify(
				"ACPx agent does not advertise session/fork; creating a local fork that starts a fresh donor session with retained history.",
				"info",
			);
			await ctx.fork(leafId, { position: "at" });
		},
	});
}
