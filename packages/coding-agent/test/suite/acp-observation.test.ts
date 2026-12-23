import { Container, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { Observations } from "../../src/extensions/acp/observation.ts";
import { AcpUsage } from "../../src/extensions/acp/usage.ts";
import { ObservedTools } from "../../src/modes/interactive/components/observed-tools.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";
import { toJsonEvent } from "../../src/modes/json-event.ts";
import { createLoanFixture as fixture } from "./acp-loan-fixture.ts";

describe("ACP observed actions", () => {
	it("uses a known same-currency baseline and discards resets and missing baselines", () => {
		const usage = new AcpUsage();
		const cost = (amount: number, currency = "USD") => usage.update({ cost: { amount, currency } });
		usage.begin();
		cost(2);
		expect(usage.complete("a", null)).toBeUndefined();
		usage.begin();
		cost(4);
		cost(4);
		expect(usage.complete("b", null)?.cost.total).toBe(2);
		usage.begin();
		cost(5, "EUR");
		expect(usage.complete("c", null)).toBeUndefined();
		usage.begin();
		cost(6, "EUR");
		expect(usage.complete("d", null)).toMatchObject({ cost: { total: 0 }, workCost: { amount: 1, currency: "EUR" } });
		usage.begin();
		cost(1, "EUR");
		expect(usage.complete("e", null)).toBeUndefined();
	});
	it("renders one safe row, follows a verified loan, and revokes cancellation and links on clears", () => {
		initTheme("dark");
		const chat = new Container();
		const local = new Container();
		const view = new ObservedTools();
		let key = "";
		const reports = new Observations((tool) => {
			key = tool.key;
			view.show(chat, tool);
		});
		const mcp = { scope: "tool", serverId: "s", serverName: "pi", toolName: "write", requestId: "r" };
		reports.report({
			toolCallId: "a",
			name: "write",
			status: "in_progress",
			capabilities: { cancel: {} },
			rawInput: { value: "\x1b[2J" },
			_meta: { "roger/mcp": mcp },
		});
		expect(reports.cancellable(key)).toBe("a");
		expect(chat.render(80).join("")).not.toContain("\x1b[2J");
		expect(chat.render(80).join("")).toContain(`/acpx-cancel ${key}`);
		reports.link("a", { serverId: "s", requestId: "r", name: "write", id: "local" });
		view.attach("local", local);
		expect(chat.render(80)).toHaveLength(0);
		expect(local.render(80)).toHaveLength(0);
		reports.report({
			toolCallId: "a",
			status: "failed",
			rawOutput: { error: "denied" },
			capabilities: null,
			_meta: { "roger/mcp": null },
		});
		expect(reports.cancellable(key)).toBeUndefined();
		expect(local.render(80)).toHaveLength(0);
		for (const width of [80, 120]) {
			const lines = chat.render(width);
			expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
			expect(lines.join("")).toContain("denied");
			expect(lines.join("")).not.toMatch(/\/acpx?-cancel/);
		}
	});
	it("carries only nonterminal observations and verified loan candidates in independent maps", () => {
		const previousReport = vi.fn();
		const currentReport = vi.fn();
		const previous = new Observations(previousReport);
		const current = new Observations(currentReport);
		const old = { serverId: "s", requestId: "old", name: "write", id: "old-local" };
		const next = { ...old, requestId: "next", id: "next-local" };
		const attribution = (requestId: string) => ({
			"roger/mcp": { scope: "tool", serverId: "s", serverName: "pi", toolName: "write", requestId },
		});
		for (const id of ["active", "ambiguous", "failed"]) {
			previous.link(id, old);
			previous.report({
				toolCallId: id,
				status: id === "failed" ? "failed" : "in_progress",
				rawOutput: { id },
				_meta: attribution(old.requestId),
			});
		}
		previous.link("ambiguous", next);
		current.continueSession(previous);
		current.report({ toolCallId: "active", title: "second turn" });
		expect(currentReport.mock.lastCall?.[0]).toMatchObject({ output: { id: "active" }, localCallId: old.id });
		previous.report({ toolCallId: "active" });
		expect(previousReport.mock.lastCall?.[0].title).toBeUndefined();
		for (const id of ["ambiguous", "failed"]) {
			current.link(id, next);
			current.report({ toolCallId: id, status: "in_progress", _meta: attribution(next.requestId) });
			expect(currentReport.mock.lastCall?.[0].localCallId).toBe(next.id);
		}
		expect(currentReport.mock.lastCall?.[0].output).toBeUndefined();
	});
	it.each(["acpx-cancel", "acp-cancel"])("/%s cancels only the advertised call, not its prompt", async (command) => {
		const f = await fixture({ loan: true, commands: true });
		try {
			await f.select();
			const { session } = f.harness;
			const prompt = session.prompt("control");
			await vi.waitFor(() =>
				expect(f.harness.eventsOfType("tool_execution_start")[0]?.observation?.cancellable).toBe(true),
			);
			const key = f.harness.eventsOfType("tool_execution_start")[0].observation?.key;
			await session.prompt(`/${command} ${key}`);
			await prompt;
			await session.prompt(`/${command} ${key}`);
			expect(f.readWire().filter((e) => e.cancelTool)).toEqual([
				{ cancelTool: { sessionId: "loan-fixture", toolCallId: "active" } },
			]);
			expect(f.readWire().filter((e) => e.cancel)).toEqual([]);
			expect(f.hook).not.toHaveBeenCalled();
		} finally {
			await f.harness.session.abort();
			await f.close();
		}
	});
	it("opens a picker for the active operation when /acpx-cancel has no key", async () => {
		const f = await fixture({ loan: true, commands: true });
		const select = vi.fn(async (_title: string, rows: string[]) => rows[0]);
		try {
			await f.select({ select });
			const { session } = f.harness;
			const prompt = session.prompt("control");
			await vi.waitFor(() =>
				expect(f.harness.eventsOfType("tool_execution_start")[0]?.observation?.cancellable).toBe(true),
			);
			await session.prompt("/acpx-cancel");
			await prompt;
			expect(select).toHaveBeenCalledWith(
				"Cancel ACP tool call or terminal",
				[expect.stringContaining("write")],
				undefined,
			);
			expect(f.readWire().filter((e) => e.cancelTool)).toEqual([
				{ cancelTool: { sessionId: "loan-fixture", toolCallId: "active" } },
			]);
			expect(f.readWire().filter((e) => e.cancel)).toEqual([]);
		} finally {
			await f.harness.session.abort();
			await f.close();
		}
	});
	it("does not dispatch a same-name donor action; streams snapshots and accounts by receipt", async () => {
		const f = await fixture({ loan: true, persist: true });
		try {
			await f.select();
			const session = f.harness.session;
			const modelWindow = session.model?.contextWindow;
			await session.prompt("inspect");
			expect(f.hook).not.toHaveBeenCalled();
			const events = f.harness.eventsOfType("tool_execution_start");
			expect(events).toHaveLength(1);
			expect(events[0].observation).toMatchObject({
				name: "write",
				cancellable: true,
				mcp: { requestId: "missing" },
			});
			const end = f.harness.eventsOfType("tool_execution_end")[0];
			expect(toJsonEvent(end)).toMatchObject({
				isError: true,
				observation: {
					input: { path: "not-local.txt" },
					output: { error: "denied" },
					locations: [{ path: "p" }],
					content: [
						{
							type: "diff",
							changes: [{ operation: "modify", path: "/p" }],
							patch: { format: "git_patch", text: "+new" },
						},
					],
				},
			});
			expect(end.observation?.mcp).toBeUndefined();
			expect(end.observation?.cancellable).toBe(false);
			expect(session.getContextUsage()).toEqual({ tokens: 70, contextWindow: 100, percent: 70 });
			expect(session.model?.contextWindow).toBe(modelWindow);
			expect(session.messages.at(-1)).toMatchObject({
				usage: { input: 7, output: 2, totalTokens: 12, cacheRead: 2 },
			});
			await vi.waitFor(() =>
				expect(session.sessionManager.buildSessionContext().messages.at(-1)).toMatchObject({
					observedTools: [{ title: "late" }],
				}),
			);
			const restored = SessionManager.open(session.sessionManager.getSessionFile()!);
			expect(restored.buildSessionContext().messages.at(-1)).toMatchObject({
				observedTools: [{ id: "observe-1", title: "late", name: "write", output: { error: "denied" } }],
			});
			await session.prompt("correction");
			const rows = session.sessionManager
				.buildSessionContext()
				.messages.flatMap((m) => (m.role === "assistant" ? (m.observedTools ?? []) : []));
			expect(rows).toMatchObject([{ name: "write", title: "late", status: "failed" }, { title: "corrected" }]);
			expect(rows[1].key).not.toBe(rows[0].key);
			expect(rows[1].output).toBeUndefined();
			expect(rows[1].status).toBeUndefined();
			await session.prompt("repeat");
			expect(session.messages.at(-1)).toMatchObject({ usage: { totalTokens: 0 } });
			await session.prompt("inspect-fallback");
			expect(session.messages.at(-1)).toMatchObject({ usage: { totalTokens: 99 } });
			// Counts recorded from live turns. Grok's input includes its cache reads; the others report them apart.
			for (const [input, output, cacheRead, cacheWrite, thought, total, uncached] of [
				[165496, 407, 163968, undefined, undefined, 165903, 1528], // grok
				[2, 137, 13852, 13884, undefined, 27875, 2], // claude
				[3308, 276, 22260, 0, 63, 25844, 3308], // codex
				[12342, 1959, 86340, 0, 1351, 100641, 12342], // agy
			]) {
				const usage = {
					inputTokens: input,
					outputTokens: output,
					cachedReadTokens: cacheRead,
					cachedWriteTokens: cacheWrite,
					thoughtTokens: thought,
					totalTokens: total,
				};
				await session.prompt(`inspect-usage ${JSON.stringify(usage)}`);
				expect(session.messages.at(-1)).toMatchObject({
					usage: { input: uncached, output, cacheRead, cacheWrite: cacheWrite ?? 0, totalTokens: total },
				});
			}
		} finally {
			await f.close();
		}
	});
	it.each(["linked-first", "linked-last"])(
		"associates %s by registration and inner request without a second execution",
		async (text) => {
			const f = await fixture({ loan: true });
			try {
				await f.select();
				await f.harness.session.prompt(text);
				expect(f.hook).toHaveBeenCalledTimes(1);
				const starts = f.harness.eventsOfType("tool_execution_start").filter((e) => !e.observation);
				expect(starts).toHaveLength(1);
				const msgs = f.harness.session.sessionManager
					.buildSessionContext()
					.messages.filter((m) => m.role === "assistant");
				expect(msgs.flatMap((m) => m.observedTools ?? [])).toMatchObject([
					{ localCallId: starts[0].toolCallId, status: "completed", output: { text: "linked" } },
				]);
				expect(msgs.map((m) => m.usage.totalTokens)).toEqual([0, 5]);
				expect(f.readWire().filter((e) => e.prompt)).toHaveLength(1);
			} finally {
				await f.close();
			}
		},
	);
});
