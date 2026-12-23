import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { contentText, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { registerAgent } from "../../src/extensions/acp/index.ts";
import { ACP_SESSION } from "../../src/extensions/acp/resume.ts";
import { acpV1 } from "../../src/extensions/acp/v1.ts";
import { acpV2 } from "../../src/extensions/acp/v2.ts";
import { createHarness } from "./harness.ts";

const fixture = (file: string) => fileURLToPath(new URL(`../fixtures/${file}.mjs`, import.meta.url));

describe.each([acpV1, acpV2])("$name session continuity", (family) => {
	let dir: string;
	let file: string | undefined;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pi-acp-resume-"));
		file = undefined;
		mkdirSync(join(dir, "other"));
		vi.stubEnv("PI_ACP_CODING_AGENT_DIR", dir);
		writeFileSync(
			join(dir, "mcp.json"),
			JSON.stringify({
				mcpServers: { checks: { command: process.execPath, args: [fixture("acp-mrtr-provider"), dir, "plain"] } },
			}),
		);
	});

	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	async function turn(text: string, mode = "default", next?: string, agent: "worker" | "other" = "worker") {
		const sessionManager = file ? SessionManager.open(file) : SessionManager.create(dir, join(dir, "sessions"));
		const harness = await createHarness({
			sessionManager,
			extensionFactories: [
				(pi) => {
					pi.on("turn_end", ({ entries }) => ({
						entries: [...entries, { type: "custom", customType: "other.extension", data: true }],
					}));
					for (const [id, home] of [
						["worker", dir],
						["other", join(dir, "other")],
					])
						registerAgent(pi, family, id, {
							command: process.execPath,
							args: [fixture("acp-resume-agent"), home, mode],
							cwd: dir,
							modelId: "selected",
							mcpOverAcp: ["checks"],
							start: "select",
						});
				},
			],
		});
		const { session } = harness;
		try {
			writeFileSync(join(dir, "secret"), `read ${text}`);
			await session.setModel(session.modelRuntime.getModel(family.provider, agent)!);
			await session.prompt(text);
			if (next) {
				// The first peer exited after its answer. Wait until Pi has released its MCP subprocess.
				await vi.waitFor(() => expect(readFileSync(join(dir, "provider.jsonl"), "utf8")).toContain('"eof":true'));
				writeFileSync(join(dir, "secret"), `read ${next}`);
				await session.prompt(next);
			}
			file = sessionManager.getSessionFile();
			return session.messages.at(-1);
		} finally {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			harness.cleanup();
		}
	}

	function wire(method: string, home = dir) {
		return readFileSync(join(home, "wire"), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line))
			.filter((frame) => frame.method === method)
			.map((frame) => frame.params);
	}

	it("reopens the same Pi session with new tool authority and only the new input", async () => {
		expect(await turn("one")).toMatchObject({ content: [{ text: "read one" }] });
		expect(await turn("two")).toMatchObject({ content: [{ text: "read two" }] });
		expect(wire("session/new")).toHaveLength(1);
		const [setup] = wire("session/new");
		const [resume] = wire("session/resume");
		const [first, second] = wire("session/prompt");
		expect(resume).toMatchObject({ sessionId: first.sessionId, cwd: dir });
		expect(resume.replayFrom).toBeUndefined();
		expect(resume.mcpServers[0].serverId).not.toBe(setup.mcpServers[0].serverId);
		expect(second).toMatchObject({ sessionId: first.sessionId, prompt: [{ type: "text", text: "two" }] });
		expect(wire("session/set_config_option")).toHaveLength(2);
		const branch = SessionManager.open(file!).getBranch();
		expect(branch.filter((entry) => entry.type === "custom" && entry.customType === "other.extension")).toHaveLength(
			2,
		);
		expect(wire("session/close")).toEqual([{ sessionId: first.sessionId }, { sessionId: first.sessionId }]);
	});

	if (family === acpV2)
		it.each(["user_message", "user_message_chunk"])(
			"ignores preserved replay IDs in %s without duplicating input or damaging checkpoints",
			async (kind) => {
				const mode = kind === "user_message" ? "replay_message" : "replay_chunk";
				await turn("one", mode);
				await turn("two", mode);
				await turn("three", mode);
				const prompts = wire("session/prompt");
				expect(wire("session/new")).toHaveLength(1);
				expect(wire("session/resume")).toHaveLength(2);
				expect(new Set(prompts.map((prompt) => prompt.sessionId)).size).toBe(1);
				const branch = SessionManager.open(file!).getBranch();
				const users = branch.flatMap((entry) =>
					entry.type === "message" && entry.message.role === "user" ? [contentText(entry.message.content)] : [],
				);
				expect(users).toEqual(["one", "two", "three"]);
				const checkpoints = branch.filter(
					(entry) =>
						entry.type === "custom" &&
						entry.customType === ACP_SESSION &&
						(entry.data as { remote?: string } | null)?.remote,
				);
				expect(checkpoints).toHaveLength(3);
				for (const entry of checkpoints) expect(entry).toMatchObject({ data: { remote: prompts[0].sessionId } });
			},
		);

	it("only falls back to new for a missing session at setup, not after prompt submission", async () => {
		await turn("one");
		rmSync(join(dir, "remote"));
		expect(await turn("two")).toMatchObject({ content: [{ text: "read two" }] });
		expect(wire("session/resume")).toHaveLength(1);
		expect(wire("session/new")).toHaveLength(2);
		expect(wire("session/new")[1].mcpServers[0].serverId).not.toBe(wire("session/resume")[0].mcpServers[0].serverId);
		expect(JSON.stringify(wire("session/prompt")[1].prompt)).toContain("read one");
		await turn("after recovery");
		expect(wire("session/prompt")[2].prompt).toEqual([{ type: "text", text: "after recovery" }]);
		expect(await turn("fail")).toMatchObject({ stopReason: "error", retryable: false });
		expect(wire("session/prompt")).toHaveLength(4);
		expect(wire("session/new")).toHaveLength(2);
		await turn("after failure");
		expect(JSON.stringify(wire("session/prompt").at(-1).prompt)).not.toContain("[User]: fail");
		expect(wire("session/new")).toHaveLength(3);
	});

	it("resumes after intervening native work on disk, with only the unseen suffix", async () => {
		await turn("prior");
		const manager = SessionManager.open(file!);
		manager.appendMessage({ role: "user", content: "native question", timestamp: Date.now() });
		manager.appendMessage(fauxAssistantMessage("native reply"));
		await turn("back");
		expect(wire("session/resume")).toHaveLength(1);
		const text = wire("session/prompt")[1].prompt[0].text;
		expect(text).toContain("native question");
		expect(text).toContain("native reply");
		expect(text).not.toContain("prior");
		await turn("after");
		expect(wire("session/prompt")[2].prompt).toEqual([{ type: "text", text: "after" }]);
	});
	it("returns to its own session after another agent's turns and is told once whose work they were", async () => {
		const other = (text: string) => turn(text, "default", undefined, "other");
		const last = () => wire("session/prompt").at(-1).prompt[0].text;
		await turn("one");
		await other("two");
		expect(await turn("three")).toMatchObject({ content: [{ text: "read three" }] });
		expect(wire("session/new")).toHaveLength(1);
		expect(new Set(wire("session/prompt").map((prompt) => prompt.sessionId)).size).toBe(1);
		expect(last()).toContain("[User]: two");
		expect(last()).toContain(`[Another agent, ${family.provider}/other]: read two`);
		expect(last()).not.toContain("one");
		await turn("four");
		expect(last()).toBe("four");

		// The other agent never settled this turn: only its own session is unsafe to resume.
		expect(await other("fail")).toMatchObject({ stopReason: "error" });
		await turn("five");
		expect(wire("session/new")).toHaveLength(1);
		expect(last()).toBe("five");
		await other("six");
		expect(wire("session/new", join(dir, "other"))).toHaveLength(2);
		// In a replacement session, the agent's own earlier replies stay its own.
		const handoff = wire("session/prompt", join(dir, "other")).at(-1).prompt[0].text;
		expect(handoff).toContain("[Assistant]: read two");
		expect(handoff).toContain(`[Another agent, ${family.provider}/worker]: read five`);

		// Sessions written before dispatches named their agent hold null instead.
		const lines = readFileSync(file!, "utf8").trimEnd().split("\n");
		const older = lines.map((line) => {
			const entry = JSON.parse(line);
			return entry.customType === ACP_SESSION && !entry.data?.remote
				? JSON.stringify({ ...entry, data: null })
				: line;
		});
		writeFileSync(file!, `${older.join("\n")}\n`);
		await turn("seven");
		expect(wire("session/new")).toHaveLength(1);

		// A later settled turn elsewhere does not make this agent's own unsettled turn safe.
		expect(await turn("fail")).toMatchObject({ stopReason: "error" });
		await other("eight");
		await turn("nine");
		expect(wire("session/new")).toHaveLength(2);
		expect(last()).not.toContain("fail");
	});

	it("resumes on the next prompt if the peer exited between turns", async () => {
		expect(await turn("one", "drop-idle", "two")).toMatchObject({ content: [{ text: "read two" }] });
		expect(wire("session/new")).toHaveLength(1);
		expect(wire("session/resume")).toHaveLength(1);
		expect(wire("session/prompt")).toHaveLength(2);
	});

	it("does not fall back for a different missing resource during resume", async () => {
		await turn("one", "missing-tool");
		expect(await turn("two", "missing-tool")).toMatchObject({ stopReason: "error", retryable: false });
		// Selection preflight and the first prompt both get a chance to resume, without falling back to new.
		expect(wire("session/resume")).toHaveLength(2);
		expect(wire("session/new")).toHaveLength(1);
		expect(wire("session/prompt")).toHaveLength(1);
	});

	it("does not resubmit an accepted input if Pi stopped before persisting the reply", async () => {
		await turn("one");
		await turn("accepted");
		// Simulate the persisted prefix left by a crash after session/prompt.
		const lines = readFileSync(file!, "utf8").trimEnd().split("\n");
		const reply = lines.findLastIndex((line) => JSON.parse(line).message?.role === "assistant");
		writeFileSync(file!, `${lines.slice(0, reply).join("\n")}\n`);
		await turn("next");
		expect(wire("session/new")).toHaveLength(2);
		expect(JSON.stringify(wire("session/prompt")[2].prompt)).toContain("next");
		expect(JSON.stringify(wire("session/prompt")[2].prompt)).not.toContain("accepted");
	});

	it("does not rewind a session that already advanced down a different branch", async () => {
		await turn("first");
		const tip = SessionManager.open(file!).getLeafId()!;
		await turn("second");
		const manager = SessionManager.open(file!);
		manager.branch(tip);
		manager.appendCustomEntry("branch-marker");
		await turn("different");
		expect(JSON.stringify(wire("session/prompt")[2].prompt)).toContain("read first");
		expect(JSON.stringify(wire("session/prompt")[2].prompt)).not.toContain("second");
		expect(wire("session/new")).toHaveLength(2);
		expect(wire("session/resume")).toHaveLength(1);
	});

	it("leaves the original remote conversation behind when forking a Pi session", async () => {
		await turn("one");
		file = SessionManager.forkFrom(file!, dir, join(dir, "sessions")).getSessionFile();
		expect(await turn("two")).toMatchObject({ content: [{ text: "read two" }] });
		expect(wire("session/resume")).toHaveLength(0);
		expect(wire("session/new")).toHaveLength(2);
	});

	it("does not share an id with a different launch behind the same model alias", async () => {
		await turn("one");
		await turn("two", "changed");
		expect(wire("session/resume")).toHaveLength(0);
		expect(wire("session/new")).toHaveLength(2);
	});

	if (family === acpV1) {
		it("keeps using new when the peer lacks resume support", async () => {
			await turn("one", "legacy");
			await turn("two", "legacy");
			expect(wire("session/resume")).toHaveLength(0);
			expect(wire("session/new")).toHaveLength(2);
			expect(wire("session/close")).toHaveLength(0);
		});
	}
});
