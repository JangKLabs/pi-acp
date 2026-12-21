import { accessSync, constants, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { createTool } from "../src/core/tools/index.ts";
import { registerAgent } from "../src/extensions/acp/index.ts";
import { acpV2 } from "../src/extensions/acp/v2.ts";
import { createHarness, getAssistantTexts } from "./suite/harness.ts";

const binary = process.env.PI_ACP_TEST_ROGER_SYNTH_BIN;
const peer = fileURLToPath(new URL("./fixtures/acp-synth-v1-agent.mjs", import.meta.url));

interface Trace {
	fixtureError?: string;
	hook?: string;
	reply?: unknown;
	report?: string;
	http?: string;
}

describe.skipIf(!binary)("Pi and Roger's hook-attributed ACP1 HTTP-MCP bridge", () => {
	it.each(["report-first", "http-first", "no-hook"])(
		"links exactly one local execution for %s only with hook evidence",
		async (order) => {
			expect(isAbsolute(binary!)).toBe(true);
			accessSync(binary!, constants.X_OK);
			const dir = mkdtempSync(join(tmpdir(), "pi-acpx-hook-"));
			const base = join(dir, "target-home");
			const marker = "marker read through the real Pi tool";
			const path = join(dir, "marker.txt");
			const config = join(dir, "targets.json");
			mkdirSync(base);
			vi.stubEnv("XDG_RUNTIME_DIR", dir);
			vi.stubEnv("XDG_STATE_HOME", dir);
			vi.stubEnv("PI_ACP_CODING_AGENT_DIR", dir);
			writeFileSync(path, marker);
			writeFileSync(
				config,
				JSON.stringify({
					targets: [
						{
							id: "fixture",
							harness_label: "Controlled HTTP-only ACP1",
							adapter: "acp",
							acp_version: 1,
							transport: "local",
							command: [process.execPath, peer, dir, "--hook-collapse"],
							models: [{ id: "fixture", name: "Fixture" }],
							hooks: {
								transport: "command",
								format: "named_event_groups",
								reply_style: "inject_system_steps",
								events: [
									{ wire_event: "SessionStart", kind: "session_start" },
									{ wire_event: "PreToolUse", kind: "tool_before" },
								],
								overlay: {
									env_key: "PI_ACP_HOOK_FIXTURE_HOME",
									base_dir: base,
									config_rel_path: "hooks.json",
									preserve_subdirs: [],
								},
							},
						},
					],
				}),
			);
			let h: Awaited<ReturnType<typeof createHarness>> | undefined;
			try {
				h = await createHarness({
					tools: [createTool("read", dir)],
					initialActiveToolNames: ["read"],
					extensionFactories: [
						(pi) =>
							void registerAgent(pi, acpV2, "synth-hook", {
								command: binary!,
								args: ["acpx", "open", "fixture/fixture", "--config", config],
								cwd: dir,
								modelId: "fixture",
								piTools: ["read"],
								sessionOptions: { systemPromptAppend: "Pi hook append marker" },
							}),
					],
				});
				const { session } = h;
				await session.setModel(session.modelRuntime.getModel(acpV2.provider, "synth-hook")!);
				await session.prompt(order);
				const trace: Trace[] = readFileSync(join(dir, "native.jsonl"), "utf8")
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line));
				expect(trace.filter((frame) => frame.fixtureError)).toEqual([]);
				expect(getAssistantTexts(h).filter(Boolean)).toEqual([marker]);
				expect(trace.filter((frame) => frame.hook === "SessionStart").map(({ reply }) => reply)).toEqual([
					{ injectSteps: [{ systemMessage: { systemMessage: "Pi hook append marker" } }] },
					{},
				]);
				expect(
					trace.flatMap(({ hook, report, http }) =>
						hook === "PreToolUse" || report || http === "tools/call" ? [hook || report || http] : [],
					),
				).toEqual(
					order === "report-first"
						? ["in_progress", "PreToolUse", "tools/call", "completed"]
						: order === "http-first"
							? ["PreToolUse", "tools/call", "completed"]
							: ["tools/call", "completed"],
				);

				const starts = h.eventsOfType("tool_execution_start");
				const [local] = starts.filter((event) => !event.observation);
				expect(starts.filter((event) => !event.observation)).toHaveLength(1);
				expect(local).toMatchObject({ toolName: "read", args: { path } });
				const assistants = session.sessionManager
					.buildSessionContext()
					.messages.filter((message) => message.role === "assistant");
				const [localCall] = assistants.flatMap((message) =>
					message.content.filter((block) => block.type === "toolCall"),
				);
				expect(localCall).toMatchObject({ id: local.toolCallId, name: "read", arguments: { path } });
				const rows = assistants.flatMap((message) => message.observedTools ?? []);
				expect(rows).toHaveLength(1);
				expect(rows[0]).toMatchObject({
					id: "collapse-call",
					status: "completed",
					mcp: { scope: "tool", serverName: "pi", toolName: "read" },
				});
				if (order === "no-hook") {
					expect(rows[0].localCallId).toBeUndefined();
					expect(rows[0].mcp?.requestId).toBeUndefined();
				} else {
					expect(rows[0].localCallId).toBe(localCall.id);
					expect(rows[0].mcp?.requestId).toMatch(/\S/);
					const observed = starts.findIndex((event) => event.observation?.id === "collapse-call");
					// A report seen after the loan decorates that execution without starting a second row.
					if (order === "report-first") {
						expect(observed).toBeGreaterThanOrEqual(0);
						expect(observed).toBeLessThan(starts.indexOf(local));
					} else expect(observed).toBe(-1);
					expect(h.eventsOfType("tool_execution_update")).toContainEqual(
						expect.objectContaining({
							toolCallId: localCall.id,
							observation: expect.objectContaining({ localCallId: localCall.id }),
						}),
					);
				}
			} finally {
				try {
					await h?.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
				} finally {
					h?.cleanup();
					rmSync(dir, { recursive: true, force: true });
					vi.unstubAllEnvs();
				}
			}
		},
	);
});
