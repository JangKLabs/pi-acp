import type { Stream } from "@agentclientprotocol/sdk";
import { PROTOCOL_VERSION } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { getModel } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionUIContext } from "../src/core/extensions/types.ts";
import { AcpElicitation } from "../src/extensions/acp/elicitation.ts";
import { AcpResponse } from "../src/extensions/acp/response.ts";
import { acpV2 } from "../src/extensions/acp/v2.ts";
import { createTestUiContext } from "./suite/harness.ts";

const text = (text: string) => ({ type: "text" as const, text });
const b64 = (text: string) => Buffer.from(text).toString("base64");

type Frame = Stream["readable"] extends ReadableStream<infer Message> ? Message : never;
type SetupUpdate = { sessionId: string; update: Record<string, unknown> };

function fixture(setupUpdates: SetupUpdate[] = []) {
	const widgets = new Map<string, string[] | undefined>();
	const statuses = new Map<string, string | undefined>();
	const setWidget = vi.fn((key: string, content: string[] | Parameters<ExtensionUIContext["setWidget"]>[1]) => {
		if (content === undefined || Array.isArray(content)) widgets.set(key, content);
	});
	const setStatus = vi.fn((key: string, value: string | undefined) => statuses.set(key, value));
	const setWorkingMessage = vi.fn<(message?: string) => void>();
	const setTitle = vi.fn<(title: string) => void>();
	const notify = vi.fn<ExtensionUIContext["notify"]>();
	const fallback = vi.fn<(message: string) => void>();
	const select = vi.fn<ExtensionUIContext["select"]>().mockResolvedValue(undefined);
	const ui = createTestUiContext({ setWidget, setStatus, setWorkingMessage, setTitle, notify, select });
	const elicitation = new AcpElicitation(ui, "test peer");
	let input!: ReadableStreamDefaultController<Frame>;
	const sent: Frame[] = [];
	let id = 0;
	let sessions = 0;
	let eof = false;
	const send = (frame: { id?: string | number; method?: string; params?: unknown; result?: unknown }) =>
		input.enqueue({ jsonrpc: "2.0", ...frame } as Frame);
	const stream: Stream = {
		readable: new ReadableStream({
			start: (controller) => {
				input = controller;
			},
		}),
		writable: new WritableStream({
			write(frame) {
				sent.push(frame);
				if (!("method" in frame) || !("id" in frame) || frame.id === null) return;
				if (frame.method === "session/new" && sessions === 0)
					for (const params of setupUpdates) send({ method: "session/update", params });
				const result =
					frame.method === "initialize"
						? {
								protocolVersion: PROTOCOL_VERSION,
								info: { name: "test", version: "1" },
								capabilities: { session: {}, auth: { status: {} }, quota: {} },
							}
						: frame.method === "session/new"
							? { sessionId: ++sessions === 1 ? "main" : "summary" }
							: frame.method === "session/prompt"
								? { messageId: "inserted" }
								: {};
				send({ id: frame.id, result });
			},
		}),
	};
	const client = acpV2.connect(elicitation.track(stream), elicitation);
	const notification = (method: string, params: unknown) => send({ method, params });
	const request = (method: string, params: unknown) => {
		const requestId = `peer-${++id}`;
		send({ id: requestId, method, params });
		return {
			id: requestId,
			async reply() {
				return vi.waitFor(
					() => {
						const reply = sent.find((frame) => "id" in frame && frame.id === requestId && !("method" in frame));
						expect(reply).toBeDefined();
						return reply;
					},
					{ interval: 5 },
				);
			},
		};
	};
	return {
		widgets,
		statuses,
		setWidget,
		setStatus,
		setWorkingMessage,
		setTitle,
		select,
		notify,
		fallback,
		sent,
		notification,
		start: (options: { headless?: boolean; ephemeral?: boolean } = {}) =>
			client.start(
				{
					cwd: process.cwd(),
					ui: options.headless ? undefined : ui,
					notify: fallback,
					ephemeral: options.ephemeral,
				},
				{},
			),
		update: (update: Record<string, unknown>, sessionId = "main") =>
			notification("session/update", { sessionId, update }),
		// A reply to the next inbound request proves the SDK has dispatched the preceding notifications.
		flush: () => request("_test/barrier", {}).reply(),
		url: (elicitationId: string, url = "https://example.test/activate", sessionId = "main") =>
			request("elicitation/create", { sessionId, mode: "url", message: "Open\u0007 sign-in", elicitationId, url }),
		async disconnect() {
			if (!eof && !client.signal.aborted) input.close();
			eof = true;
			await client.closed;
		},
		close: () => client.close(),
	};
}

let f: ReturnType<typeof fixture>;
afterEach(() => f?.close());

describe("ACPx host projections over the SDK stream", () => {
	it("applies early setup projections only to the session confirmed by the reply", async () => {
		f = fixture([
			{ sessionId: "main", update: { sessionUpdate: "session_info_update", title: "New title" } },
			{ sessionId: "unrelated", update: { sessionUpdate: "session_info_update", title: "Wrong title" } },
		]);
		await f.start();
		expect(f.setTitle.mock.calls).toEqual([["New title"]]);
	});

	it("projects plan replacement/removal, sanitized notices and titles, and command snapshots outside turns", async () => {
		f = fixture();
		await f.start();
		f.update({
			sessionUpdate: "plan_update",
			plan: { type: "items", planId: "p", entries: [{ content: "Inspect", priority: "high", status: "completed" }] },
		});
		f.update({ sessionUpdate: "plan_update", plan: { type: "markdown", planId: "q", content: "- [ ] Review" } });
		f.update({
			sessionUpdate: "notice",
			title: "Agent\u001b title",
			description: "next\u0007step",
			severity: "warning",
		});
		f.update({ sessionUpdate: "session_info_update", title: "Design\u001b review" });
		f.update({
			sessionUpdate: "available_commands_update",
			availableCommands: [
				{ type: "command", name: "review", description: "Review" },
				{ type: "command", name: "audit", description: "Audit" },
			],
		});
		await f.flush();
		expect(f.widgets.get("acp-plan")?.join("\n")).toMatch(/\[x\] Inspect[\s\S]*\[ \] Review/);
		expect(f.notify).toHaveBeenCalledWith("Agent  title\nnext step", "warning");
		expect(f.setTitle).toHaveBeenLastCalledWith("Design  review");
		expect(f.statuses.get("acp-commands")).toMatch(/^ACPx commands .*2.*review.*audit/);
		f.update({ sessionUpdate: "plan_removed", planId: "p" });
		f.update({
			sessionUpdate: "available_commands_update",
			availableCommands: [{ type: "command", name: "new", description: "replacement" }],
		});
		f.update({ sessionUpdate: "session_info_update", title: "" });
		await f.flush();
		expect(f.widgets.get("acp-plan")?.join("\n")).not.toContain("Inspect");
		expect(f.statuses.get("acp-commands")).toMatch(/1.*new/);
		expect(f.setTitle).toHaveBeenCalledTimes(1);
		f.update({ sessionUpdate: "available_commands_update", availableCommands: [] });
		f.update({ sessionUpdate: "plan_removed", planId: "q" });
		await f.flush();
		expect(f.widgets.get("acp-plan")).toBeUndefined();
		expect(f.statuses.get("acp-commands")).toBeUndefined();
	});

	it("reduces child patches and doesn't let child activity or text settle the parent prompt", async () => {
		f = fixture();
		const session = await f.start();
		f.update({
			sessionUpdate: "subagent_update",
			sessionId: "child",
			title: "Scout",
			description: "Finding files",
			state: { state: "running" },
		});
		f.update({ sessionUpdate: "subagent_update", sessionId: "child", description: null });
		await f.flush();
		expect(f.widgets.get("acp-subagents")?.join(" ")).toMatch(/Scout.*running/);
		expect(f.widgets.get("acp-subagents")?.join(" ")).not.toContain("Finding files");
		const response = new AcpResponse(
			getModel("openai", "gpt-4o"),
			() => {},
			() => false,
			() => {},
		);
		const turn = session.prompt([text("prompt")], response);
		const settled = vi.fn();
		void turn.then(settled, settled);
		await vi.waitFor(() => expect(f.sent).toContainEqual(expect.objectContaining({ method: "session/prompt" })));
		f.update({ sessionUpdate: "user_message", messageId: "inserted", content: [text("prompt")] });
		f.update({ sessionUpdate: "state_update", state: "running" });
		f.update({ sessionUpdate: "agent_message_chunk", messageId: "child-text", content: text("child text") }, "child");
		f.update({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" }, "child");
		await f.flush();
		expect(settled).not.toHaveBeenCalled();
		expect(f.widgets.get("acp-subagents")?.join(" ")).toMatch(/Scout.*idle/);
		f.update({ sessionUpdate: "subagent_update", sessionId: "child", title: null, state: null });
		f.update({ sessionUpdate: "agent_message_chunk", messageId: "answer", content: text("parent text") });
		f.update({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
		expect(await turn).toBe("end_turn");
		response.finish("end_turn");
		expect((await response.stream.result()).content).toEqual([text("parent text")]);
		expect(f.widgets.get("acp-subagents")?.join(" ")).not.toMatch(/Scout|idle/);
	});

	it("ends a prompt that the donor took in while it was already working by itself", async () => {
		f = fixture();
		const session = await f.start();
		// Claude goes on by itself when a background sub-agent reports. It says so once, before the prompt.
		f.update({ sessionUpdate: "state_update", state: "running" });
		await f.flush();
		const response = new AcpResponse(
			getModel("openai", "gpt-4o"),
			() => {},
			() => false,
			() => {},
		);
		const settled = vi.fn();
		const turn = session.prompt([text("and?")], response);
		void turn.then(settled, settled);
		await vi.waitFor(() => expect(f.sent).toContainEqual(expect.objectContaining({ method: "session/prompt" })));
		f.update({ sessionUpdate: "user_message", messageId: "inserted", content: [text("and?")] });
		f.update({ sessionUpdate: "agent_message_chunk", messageId: "answer", content: text("both") });
		await f.flush();
		expect(settled).not.toHaveBeenCalled();
		f.update({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
		await f.flush();
		expect(settled).toHaveBeenCalledWith("end_turn");
	});

	it("decodes split UTF-8 terminal output, replaces snapshots, and sends cancel only for an active terminal", async () => {
		f = fixture();
		const session = await f.start();
		const key = { terminalId: "t" };
		f.update({
			sessionUpdate: "terminal_update",
			...key,
			command: "worker",
			capabilities: { cancel: {} },
			output: { data: b64("starting\n") },
		});
		const utf = Buffer.from("café\u0007");
		f.update({ sessionUpdate: "terminal_output_chunk", ...key, data: utf.subarray(0, 4).toString("base64") });
		f.update({ sessionUpdate: "terminal_output_chunk", ...key, data: utf.subarray(4).toString("base64") });
		await f.flush();
		expect(f.widgets.get("acp-terminals")?.join(" ")).toMatch(/t.*worker.*café/);
		expect(f.widgets.get("acp-terminals")?.join(" ")).not.toMatch(/\u0007|\ufffd/);
		await session.cancelTool!("t");
		expect(f.sent).toContainEqual(
			expect.objectContaining({ method: "terminal/cancel", params: { sessionId: "main", terminalId: "t" } }),
		);
		f.update({ sessionUpdate: "terminal_update", ...key, capabilities: null, output: { data: b64("replacement") } });
		await f.flush();
		expect(f.widgets.get("acp-terminals")?.join(" ")).toContain("replacement");
		expect(f.widgets.get("acp-terminals")?.join(" ")).not.toContain("café");
		await expect(session.cancelTool!("t")).rejects.toThrow("not cancellable");
		f.update({ sessionUpdate: "terminal_update", ...key, capabilities: { cancel: {} }, exitStatus: {} });
		await f.flush();
		expect(f.widgets.get("acp-terminals")?.join(" ")).toContain("exited");
		await expect(session.cancelTool!("t")).rejects.toThrow("not cancellable");
	});

	it("renders compaction chunks and transitions without repeating completion notifications", async () => {
		f = fixture();
		await f.start();
		const key = { compactionId: "compact" };
		f.update({ sessionUpdate: "compaction_summary_chunk", ...key, content: text("First ") });
		f.update({ sessionUpdate: "compaction_summary_chunk", ...key, content: text("second") });
		await f.flush();
		expect(f.setWorkingMessage).toHaveBeenLastCalledWith(expect.stringContaining("Compacting"));
		expect(f.widgets.get("acp-compaction")?.join(" ")).toContain("First second");
		f.update({ sessionUpdate: "compaction_update", ...key, status: "completed", summary: [text("Authoritative")] });
		f.update({ sessionUpdate: "compaction_update", ...key, status: "completed" });
		f.update({
			sessionUpdate: "compaction_update",
			compactionId: "failed",
			status: "failed",
			error: "cannot compact",
		});
		await f.flush();
		expect(f.widgets.get("acp-compaction")?.join(" ")).toContain("Authoritative");
		expect(f.widgets.get("acp-compaction")?.join(" ")).not.toContain("First");
		expect(f.setWorkingMessage).toHaveBeenLastCalledWith(undefined);
		expect(f.notify).toHaveBeenCalledTimes(2);
		expect(f.notify).toHaveBeenCalledWith(expect.stringContaining("completed"), "info");
		expect(f.notify).toHaveBeenCalledWith(expect.stringContaining("cannot compact"), "error");
	});

	it("shows auth and quota snapshots, isolates summary traffic, and clears owned UI on EOF", async () => {
		f = fixture();
		await f.start();
		f.update({ sessionUpdate: "session_info_update", title: "Main title" });
		f.update({ sessionUpdate: "plan_update", plan: { type: "markdown", planId: "p", content: "main plan" } });
		f.update({
			sessionUpdate: "available_commands_update",
			availableCommands: [{ type: "command", name: "main", description: "main command" }],
		});
		f.update({ sessionUpdate: "subagent_update", sessionId: "child" });
		f.update({ sessionUpdate: "terminal_output_chunk", terminalId: "t", data: b64("test") });
		f.update({ sessionUpdate: "compaction_update", compactionId: "live", status: "in_progress" });
		f.notification("auth/status_update", { state: "unauthenticated" });
		f.notification("auth/status_update", { state: "unauthenticated" });
		f.notification("quota/status_update", {
			pools: [{ poolId: "p", label: "Plan usage", state: "exhausted", meters: [] }],
		});
		await f.flush();
		expect(f.notify).toHaveBeenCalledTimes(1);
		expect(f.statuses.get("acp-auth")).toBe("ACPx auth: login required");
		expect(f.statuses.get("acp-quota")).toMatch(/^ACPx quota: Plan usage.*exhausted/);
		f.select.mockResolvedValueOnce("Accept (opened URL)");
		expect(await f.url("primary-open").reply()).toMatchObject({ result: { action: "accept" } });
		const before = [f.setWidget, f.setStatus, f.setTitle, f.setWorkingMessage, f.notify].map(
			(fn) => fn.mock.calls.length,
		);
		const summary = await f.start({ ephemeral: true });
		f.update({ sessionUpdate: "session_info_update", title: "Summary title" }, "summary");
		f.update({ sessionUpdate: "notice", title: "Summary notice", severity: "error" }, "summary");
		f.update(
			{ sessionUpdate: "plan_update", plan: { type: "markdown", planId: "p", content: "summary plan" } },
			"summary",
		);
		f.update({ sessionUpdate: "compaction_update", compactionId: "c", status: "completed" }, "summary");
		f.notification("auth/status_update", { state: "authenticated" });
		f.notification("quota/status_update", { pools: [] });
		f.notification("elicitation/complete", { elicitationId: "primary-open" });
		expect(await f.url("summary", "https://example.test", "summary").reply()).toMatchObject({
			error: { code: -32602 },
		});
		await summary.dispose();
		expect(
			[f.setWidget, f.setStatus, f.setTitle, f.setWorkingMessage, f.notify].map((fn) => fn.mock.calls.length),
		).toEqual(before);
		f.notification("auth/status_update", { state: "authenticated" });
		f.notification("elicitation/complete", { elicitationId: "primary-open" });
		await f.flush();
		expect(f.statuses.get("acp-auth")).toMatch(/authenticated/i);
		expect(f.notify).toHaveBeenCalledTimes(2);
		await f.disconnect();
		expect([...f.widgets.values()]).toEqual([undefined, undefined, undefined, undefined]);
		expect([...f.statuses.values()]).toEqual([undefined, undefined, undefined]);
		expect(f.setTitle).toHaveBeenLastCalledWith("");
		expect(f.setWorkingMessage).toHaveBeenLastCalledWith(undefined);
	});

	it("uses the headless notification fallback for primary notices", async () => {
		f = fixture();
		await f.start({ headless: true });
		f.update({ sessionUpdate: "notice", title: "Headless notice", severity: "info" });
		await f.flush();
		expect(f.fallback).toHaveBeenCalledWith("Headless notice");
		expect(f.notify).not.toHaveBeenCalled();
	});

	it.each([
		["Accept (opened URL)", "accept"],
		["Decline", "decline"],
		["Cancel", "cancel"],
		[undefined, "cancel"],
	])("answers URL selection %s without a content field", async (choice, action) => {
		f = fixture();
		f.select.mockResolvedValue(choice);
		await f.start();
		expect(f.sent[0]).toMatchObject({
			method: "initialize",
			params: { capabilities: { elicitation: { form: {}, url: {} } } },
		});
		expect(await f.url("url", "https://example.test/\u001bactivate").reply()).toMatchObject({ result: { action } });
		expect(await f.url("another").reply()).not.toHaveProperty("result.content");
		expect(f.select.mock.calls[0][0]).toContain("https://example.test/%1Bactivate");
		expect(f.select.mock.calls[0][0]).not.toMatch(/\u0007|\u001b/);
	});

	it("rejects unsafe URLs and unknown scopes, aborts a pending dialog once on completion, and reports completion after accept", async () => {
		f = fixture();
		await f.start();
		expect(await f.url("unsafe", "javascript:alert(1)").reply()).toMatchObject({ error: { code: -32602 } });
		expect(await f.url("stale", "https://example.test", "other").reply()).toMatchObject({ error: { code: -32602 } });
		expect(f.select).not.toHaveBeenCalled();
		f.select.mockImplementationOnce(() => new Promise(() => {}));
		const request = f.url("pending");
		await vi.waitFor(() => expect(f.select).toHaveBeenCalledTimes(1));
		const signal = f.select.mock.calls[0][2]?.signal;
		f.notification("elicitation/complete", { elicitationId: "unknown" });
		await f.flush();
		expect(signal?.aborted).toBe(false);
		f.notification("elicitation/complete", { elicitationId: "pending" });
		f.notification("elicitation/complete", { elicitationId: "pending" });
		expect(await request.reply()).toMatchObject({ result: { action: "cancel" } });
		expect(signal?.aborted).toBe(true);
		f.select.mockResolvedValueOnce("Accept (opened URL)");
		expect(await f.url("accepted").reply()).toMatchObject({ result: { action: "accept" } });
		f.notification("elicitation/complete", { elicitationId: "accepted" });
		await f.flush();
		expect(f.notify).toHaveBeenCalledTimes(2);
	});

	it("cancels URL prompts by request ID and on session disposal, without accepting a late selection", async () => {
		f = fixture();
		const session = await f.start();
		f.select.mockImplementation(() => new Promise(() => {}));
		const request = f.url("withdrawn");
		await vi.waitFor(() => expect(f.select).toHaveBeenCalledTimes(1));
		f.notification("$/cancel_request", { requestId: request.id });
		await vi.waitFor(() => expect(f.select.mock.calls[0][2]?.signal?.aborted).toBe(true));
		const second = f.url("stopping");
		await vi.waitFor(() => expect(f.select).toHaveBeenCalledTimes(2));
		await session.dispose();
		expect(await second.reply()).toMatchObject({ result: { action: "cancel" } });
		expect(f.select.mock.calls[1][2]?.signal?.aborted).toBe(true);
		f.notification("elicitation/complete", { elicitationId: "withdrawn" });
		f.notification("elicitation/complete", { elicitationId: "stopping" });
		await f.flush();
		expect(f.notify).not.toHaveBeenCalled();
	});
});
