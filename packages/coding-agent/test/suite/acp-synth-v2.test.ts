import { spawn } from "node:child_process";
import { once } from "node:events";
import {
	accessSync,
	constants,
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { ndJsonStream } from "@agentclientprotocol/sdk";
import {
	type CreateElicitationRequest,
	type CreateElicitationResponse,
	client,
	SessionUpdate,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { convertToLlm, isInsertedUserInput } from "../../src/core/messages.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import acpExtension, { registerAgent } from "../../src/extensions/acp/index.ts";
import { unseenHistory, unsentUserInputs } from "../../src/extensions/acp/resume.ts";
import { acpV1 } from "../../src/extensions/acp/v1.ts";
import { acpV2 } from "../../src/extensions/acp/v2.ts";
import roger from "../../src/extensions/roger/index.ts";
import { createHarness, createTestUiContext, getAssistantTexts, getUserTexts } from "./harness.ts";

// Cross-repo integration. Point this at an explicit Roger build; ordinary Pi unit tests need no Rust binary.
const binary = process.env.PI_ACP_TEST_ROGER_SYNTH_BIN;
const peer = fileURLToPath(new URL("../fixtures/acp-synth-v1-agent.mjs", import.meta.url));
const provider = fileURLToPath(new URL("../fixtures/acp-mrtr-provider.mjs", import.meta.url));
const answer = { action: "accept", content: { seat: "aisle", count: 2 } } as const;

interface NativeTrace {
	pid: number;
	method?: string;
	sessionId?: string;
	key?: string;
	input?: string;
	protocol?: number;
	formCap?: unknown;
	formReply?: unknown;
	http?: string;
	resultType?: string;
	fixtureError?: string;
}

describe.skipIf(!binary)("Pi and the real Roger synthesized ACP2 face", () => {
	let dir: string;
	let config: string;

	beforeEach(() => {
		expect(isAbsolute(binary!)).toBe(true);
		accessSync(binary!, constants.X_OK);
		dir = mkdtempSync(join(tmpdir(), "pi-synth-acp-"));
		config = join(dir, "targets.json");
		writeFileSync(
			config,
			JSON.stringify({
				targets: [
					{
						id: "fixture",
						harness_label: "Controlled ACP1",
						adapter: "acp",
						acp_version: 1,
						transport: "local",
						command: [process.execPath, peer, dir],
						models: [{ id: "fixture", name: "Fixture" }],
					},
				],
			}),
		);
		vi.stubEnv("ROGER_ACP_CONFIG", config);
		vi.stubEnv("ROGER_ACP_CACHE", join(dir, "cache"));
		vi.stubEnv("PI_ACP_CODING_AGENT_DIR", dir);
	});

	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	function launchArgs(family: typeof acpV1) {
		// Catalog open adapts local v1 to v2. Use the relay directly to exercise native v1.
		return family === acpV1
			? ["acpx", "agent", "--", process.execPath, peer, dir]
			: ["acpx", "open", "acpx/fixture/fixture", "--config", config];
	}

	function trace(): NativeTrace[] {
		return readFileSync(join(dir, "native.jsonl"), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
	}

	// Form callbacks belong to the raw relay, not Roger's catalog policy.
	function relayArgs() {
		return ["acpx", "agent", "--synthesize", "--", process.execPath, peer, dir];
	}

	async function raw(
		args: string[],
		form: (request: CreateElicitationRequest, signal: AbortSignal) => Promise<CreateElicitationResponse>,
	) {
		const child = spawn(binary!, args, { stdio: ["pipe", "pipe", "pipe"] });
		let diagnostic = "";
		child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
			diagnostic += chunk;
		});
		const frames: SessionUpdate[] = [];
		const conn = client({ name: "pi-synthesis-conformance" })
			.onRequest("elicitation/create", ({ params, signal }) => form(params, signal))
			.onNotification("session/update", ({ params }) => {
				frames.push(params.update);
			})
			.connect(
				ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>),
			);
		const { agent } = conn;
		const options = () => ({ cancellationSignal: AbortSignal.timeout(5000), stopWaitingOnCancel: true });
		const exit = Promise.withResolvers<void>();
		child.once("close", () => exit.resolve());
		const close = async () => {
			child.stdin.end();
			conn.close();
			const kill = setTimeout(() => child.kill(), 1000);
			await exit.promise;
			clearTimeout(kill);
		};
		try {
			const init = await agent
				.request(
					"initialize",
					{
						protocolVersion: 2,
						info: { name: "observer", version: "1" },
						capabilities: { elicitation: { form: {} } },
					},
					options(),
				)
				.catch(async (error: unknown) => {
					await close();
					return { error: String(error), diagnostic };
				});
			expect(init, diagnostic).toMatchObject({
				protocolVersion: 2,
				capabilities: { session: { mcp: { acp: {} } } },
			});
			const { sessionId } = await agent.request("session/new", { cwd: dir, mcpServers: [] }, options());
			return {
				frames,
				close,
				cancel: () => agent.notify("session/cancel", { sessionId }),
				prompt: (text: string, idempotencyKey: string) =>
					agent.request(
						"session/prompt",
						{
							sessionId,
							idempotencyKey,
							prompt: [{ type: "text", text }],
						},
						options(),
					),
			};
		} catch (error) {
			await close();
			throw error;
		}
	}

	it("catalog open converts an unexpected form to visible choices without a UI round trip", async () => {
		let asked = false;
		const acp = await raw(launchArgs(acpV2), async () => {
			asked = true;
			return { action: "decline" };
		});
		try {
			await acp.prompt("unexpected form", "nonmodal");
			await vi.waitFor(() => expect(acp.frames.at(-1)).toMatchObject({ state: "idle", stopReason: "end_turn" }));
			expect(asked).toBe(false);
			expect(acp.frames.filter(SessionUpdate.isStateUpdate).map((s) => s.state)).toEqual(["running", "idle"]);
			expect(acp.frames).toContainEqual(
				expect.objectContaining({
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: expect.stringMatching(/Choose seats[\s\S]*window[\s\S]*aisle/) },
				}),
			);
			expect(
				trace()
					.filter((frame) => frame.formReply)
					.map((frame) => frame.formReply),
			).toEqual([{ action: "cancel" }]);
		} finally {
			await acp.close();
		}
	});

	it("correlates the receipt, blocked form, idle and keyed duplicates with one native insertion", async () => {
		const entered = Promise.withResolvers<CreateElicitationRequest>();
		const release = Promise.withResolvers<CreateElicitationResponse>();
		const acp = await raw(relayArgs(), (params) => {
			entered.resolve(params);
			return release.promise;
		});
		try {
			const first = await acp.prompt("form", "same-input");
			const form = await entered.promise;
			expect(form).toMatchObject({ mode: "form", requestedSchema: { required: ["seat", "count"] } });
			const echo = () => acp.frames.filter((frame) => frame.sessionUpdate === "user_message");
			const states = () => acp.frames.filter(SessionUpdate.isStateUpdate);
			await vi.waitFor(() => expect(states().at(-1)).toMatchObject({ state: "requires_action" }));
			expect(echo()).toMatchObject([{ messageId: first.messageId, content: [{ type: "text", text: "form" }] }]);
			expect(await acp.prompt("form", "same-input")).toEqual(first);
			expect(states().map((state) => state.state)).toEqual(["running", "requires_action"]);
			const queued = acp.prompt("queued", "held-input");
			const twin = acp.prompt("queued", "held-input");
			release.resolve(answer);
			const [inserted, duplicate] = await Promise.all([queued, twin]);
			expect(duplicate).toEqual(inserted);
			expect(inserted.messageId).not.toBe(first.messageId);
			await vi.waitFor(() => expect(states().filter((state) => state.state === "idle")).toHaveLength(2));
			expect(await acp.prompt("form", "same-input")).toEqual(first);
			expect(echo()).toMatchObject([
				{ messageId: first.messageId, content: [{ type: "text", text: "form" }] },
				{ messageId: inserted.messageId, content: [{ type: "text", text: "queued" }] },
			]);
			expect(states().map((state) => state.state)).toEqual([
				"running",
				"requires_action",
				"running",
				"idle",
				"running",
				"idle",
			]);
			const native = trace();
			const prompts = native.filter((frame) => frame.method === "session/prompt");
			expect(prompts.map((frame) => frame.input)).toEqual(["form", "queued"]);
			for (const prompt of prompts) expect(prompt).not.toHaveProperty("key");
			expect(native.filter((frame) => frame.formReply).map((frame) => frame.formReply)).toEqual([answer]);
		} finally {
			release.resolve({ action: "cancel" });
			await acp.close();
		}
	});

	it("cancels the matching reverse form and takes the native cancelled idle", async () => {
		const pending = Promise.withResolvers<AbortSignal>();
		const acp = await raw(relayArgs(), async (_form, signal) => {
			const cancelled = Promise.withResolvers<CreateElicitationResponse>();
			signal.addEventListener("abort", () => cancelled.resolve({ action: "cancel" }), { once: true });
			pending.resolve(signal);
			return cancelled.promise;
		});
		try {
			await acp.prompt("cancel form", "cancel-form");
			const signal = await pending.promise;
			await acp.cancel();
			await vi.waitFor(() => expect(acp.frames.at(-1)).toMatchObject({ state: "idle", stopReason: "cancelled" }));
			expect(signal.aborted).toBe(true);
			expect(
				trace()
					.filter((frame) => frame.formReply)
					.map((frame) => frame.formReply),
			).toEqual([{ action: "cancel" }]);
		} finally {
			await acp.close();
		}
	});

	it("does not treat a same-session usage snapshot as insertion before a native rejection", async () => {
		const acp = await raw(launchArgs(acpV2), async () => ({ action: "cancel" }));
		try {
			await expect(acp.prompt("invalid", "unused")).rejects.toMatchObject({ code: -32602 });
			expect(acp.frames).toContainEqual({ sessionUpdate: "usage_update", used: 12, size: 1000 });
			expect(acp.frames.map((frame) => frame.sessionUpdate)).not.toContain("user_message");
			expect(acp.frames.map((frame) => frame.sessionUpdate)).not.toContain("state_update");
			const accepted = await acp.prompt("fresh", "unused");
			expect(accepted.messageId).toBeTruthy();
			await vi.waitFor(() => expect(acp.frames.at(-1)).toMatchObject({ state: "idle", stopReason: "end_turn" }));
		} finally {
			await acp.close();
		}
	});

	it.each([
		{ label: "native ACP1", family: acpV1 },
		{ label: "synthesized ACP2", family: acpV2 },
	])(
		"$label: consumes the HTTP MCP bridge and form in Pi, then cancels, reuses, and reattaches",
		async ({ family }) => {
			writeFileSync(join(dir, "secret"), "the local scratch marker");
			writeFileSync(
				join(dir, "mcp.json"),
				JSON.stringify({
					mcpServers: {
						checks: {
							command: process.execPath,
							args: [provider, dir, "form"],
						},
					},
				}),
			);
			const manager = SessionManager.create(dir, join(dir, "disk"));
			const start = async (sessionManager: SessionManager) => {
				const harness = await createHarness({
					sessionManager,
					extensionFactories: [
						(pi) => {
							registerAgent(pi, family, "synth", {
								command: binary!,
								args: family === acpV1 ? launchArgs(family) : relayArgs(),
								modelId: "fixture",
								cwd: dir,
								mcpOverAcp: ["checks"],
							});
						},
					],
				});
				const actions = ["seat", "aisle", "count", "submit"];
				await harness.session.bindExtensions({
					mode: "tui",
					uiContext: createTestUiContext({
						select: async (_title, rows) => {
							const expected = actions.shift();
							return rows.find((row) => row.toLowerCase().includes(expected!));
						},
						input: async () => "2",
					}),
				});
				const { session } = harness;
				await session.setModel(session.modelRuntime.getModel(family.provider, "synth")!);
				return harness;
			};
			const close = async (harness: Awaited<ReturnType<typeof start>>) => {
				await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
				harness.cleanup();
			};
			const pi = await start(manager);
			try {
				await pi.session.prompt("bridge");
				expect(getAssistantTexts(pi), JSON.stringify(pi.session.messages.at(-1))).toEqual([
					"the local scratch marker",
				]);
				const turn = pi.session.prompt("hold");
				await vi.waitFor(() =>
					expect(pi.eventsOfType("message_update")).toContainEqual(
						expect.objectContaining({
							assistantMessageEvent: expect.objectContaining({ type: "text_delta", delta: "waiting" }),
						}),
					),
				);
				await pi.session.abort();
				await turn;
				expect(pi.session.messages.at(-1)).toMatchObject({ stopReason: "aborted" });
				await pi.session.prompt("follow-up");
				expect(getAssistantTexts(pi).at(-1)).toBe("echo:follow-up");
				const native = trace();
				// The peer selects v1 on the first offer. It needs the legacy capability spelling on that offer.
				expect(native.filter((frame) => frame.method === "initialize").map((frame) => frame.protocol)).toEqual([
					family === acpV1 ? 1 : 2,
				]);
				expect(native.filter((frame) => frame.formCap).map((frame) => frame.formCap)).toEqual([
					family === acpV1 ? { form: {} } : { form: {}, url: {} },
				]);
				expect(native.filter((frame) => frame.method === "session/set_config_option")).toHaveLength(1);
				expect(native.filter((frame) => frame.method === "session/new")).toHaveLength(1);
				expect(native.filter((frame) => frame.method === "session/close")).toHaveLength(0);
				expect(native.filter((frame) => frame.formReply).map((frame) => frame.formReply)).toEqual([answer]);
				expect(native.filter((frame) => frame.http).map((frame) => [frame.http, frame.resultType])).toEqual([
					["tools/list", "complete"],
					["tools/call", "input_required"],
					["tools/call", "complete"],
				]);
				expect(
					readFileSync(join(dir, "provider.jsonl"), "utf8")
						.split("\n")
						.filter((line) => line.includes('"read":true')),
				).toHaveLength(1);
			} finally {
				await close(pi);
			}
			const restarted = await start(SessionManager.open(manager.getSessionFile()!));
			try {
				await restarted.session.prompt("reattached");
				expect(getAssistantTexts(restarted).at(-1)).toBe("echo:reattached");
				const native = trace();
				const prompts = native.filter((frame) => frame.method === "session/prompt");
				expect(prompts.map((frame) => frame.input)).toEqual(["bridge", "hold", "follow-up", "reattached"]);
				expect(new Set(prompts.map((frame) => frame.sessionId)).size).toBe(1);
				expect(new Set(prompts.slice(0, 3).map((frame) => frame.pid)).size).toBe(1);
				expect(prompts[3].pid).not.toBe(prompts[0].pid);
				expect(native.filter((frame) => frame.method === "session/resume")).toHaveLength(1);
			} finally {
				await close(restarted);
			}
		},
	);

	async function managed(
		steering: boolean,
		check: (h: Awaited<ReturnType<typeof createHarness>>, notices: string[]) => Promise<void>,
	) {
		if (steering) {
			const spec = JSON.parse(readFileSync(config, "utf8"));
			spec.targets[0].managed_v1_steering = true;
			spec.targets[0].command.push("--steering");
			writeFileSync(config, JSON.stringify(spec));
		}
		const state = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "pi-m-"));
		vi.stubEnv("HOME", state);
		vi.stubEnv("XDG_CONFIG_HOME", join(state, "config"));
		vi.stubEnv("XDG_CACHE_HOME", join(state, "cache"));
		vi.stubEnv("XDG_STATE_HOME", state);
		vi.stubEnv("ROGER_ACP_OWNER_EPOCH", undefined);
		const key = "fixture/fixture";
		const owners = join(state, "roger-acp", "owner");
		const owner = spawn(binary!, ["acpx", "owner", "--key", key], { stdio: "ignore", timeout: 15_000 });
		const finished = once(owner, "close");
		try {
			await vi.waitFor(
				() => {
					const [slot] = readdirSync(owners);
					expect(existsSync(join(owners, slot, "sock"))).toBe(true);
				},
				{ timeout: 5000 },
			);
			const notices: string[] = [];
			const h = await createHarness({
				sessionManager: SessionManager.create(dir, join(dir, "disk")),
				extensionFactories: [
					acpExtension,
					(pi) => {
						pi.on("input", (event) =>
							event.text === "transform" ? { action: "transform", text: "early" } : undefined,
						);
						registerAgent(pi, acpV2, "managed", {
							command: binary!,
							args: ["acpx", "open", "--managed", key],
							cwd: dir,
							piTools: [],
							start: "select",
						});
					},
				],
			});
			try {
				await h.session.bindExtensions({
					mode: "tui",
					uiContext: createTestUiContext({ notify: (text) => notices.push(text) }),
				});
				await h.session.setModel(h.session.modelRuntime.getModel("ACPx", "managed")!);
				await check(h, notices);
			} finally {
				await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
				h.cleanup();
			}
			expect((await finished)[0]).toBe(0);
			expect(trace().flatMap((frame) => frame.method ?? [])).toEqual([
				"initialize",
				"session/new",
				"session/set_config_option", // The managed key selects the fixture model.
				"session/prompt",
				...(steering ? ["session/prompt"] : []),
				"session/close",
			]);
		} finally {
			if (owner.exitCode === null && owner.signalCode === null) owner.kill();
			await finished;
			rmSync(state, { recursive: true, force: true });
		}
	}

	it("runs a managed no-loan session through Pi's strict ACPv2 client", async () => {
		await managed(false, async (h, notices) => {
			await h.session.prompt("/acpx-options");
			expect(notices.at(-1)).not.toContain("Steering:");
			await h.session.prompt("managed input");
			expect(getAssistantTexts(h)).toEqual(["echo:managed input"]);
		});
	}, 20_000);

	it.each(["early", "late", "reject"])(
		"steers a running managed turn once: %s reply",
		async (kind) => {
			await managed(true, async (h, notices) => {
				await h.session.prompt("/acpx-options");
				expect(notices.at(-1)).toContain("Steering: one text instruction");
				const first = h.session.prompt("hold");
				try {
					await vi.waitFor(() => expect(trace().some((frame) => frame.input === "hold")).toBe(true));
					if (kind === "early") await h.session.prompt("transform", { streamingBehavior: "steer" });
					else expect(await h.session.steer(kind)).toBe("handled");
					expect(h.session.pendingMessageCount).toBe(0);
					expect(
						trace()
							.filter((frame) => frame.method === "session/prompt")
							.map((frame) => frame.input),
					).toEqual(["hold", kind]);
					await first;
					const accepted = kind !== "reject";
					expect(getUserTexts(h)).toEqual(accepted ? ["hold", kind] : ["hold"]);
					expect(getAssistantTexts(h)).toEqual([accepted ? `waiting + ${kind}` : "waiting"]);
					if (!accepted) expect(notices.join(" ")).toContain("steer refused");
					const messages = h.sessionManager.getBranch().flatMap((e) => (e.type === "message" ? [e.message] : []));
					expect(messages.map((m) => m.role)).toEqual(
						accepted ? ["system", "user", "user", "assistant"] : ["system", "user", "assistant"],
					);
					expect(messages.filter(isInsertedUserInput)).toHaveLength(accepted ? 1 : 0);
					if (!accepted) return;
					expect(convertToLlm([messages[2]])[0]).not.toHaveProperty("piInputDelivery");
					expect(unseenHistory(h.sessionManager)).toContain(`[User]: hold`);
					expect(unseenHistory(h.sessionManager)).toContain(`[User]: ${kind}`);
					// Simulate a crash at the exact user append, before assistant or checkpoint.
					const lines = readFileSync(h.sessionManager.getSessionFile()!, "utf8").trim().split("\n");
					const at = lines.findIndex((line) => JSON.parse(line).message?.piInputDelivery === "inserted");
					expect(at).toBeGreaterThan(0);
					const copy = join(dir, "interrupted.jsonl");
					writeFileSync(copy, `${lines.slice(0, at + 1).join("\n")}\n`);
					const restored = SessionManager.open(copy);
					const next = { role: "user", content: "third", timestamp: Date.now() } as const;
					restored.appendMessage(next);
					const pending = restored.buildSessionProjection().messages.filter((m) => m.role === "user");
					expect(unsentUserInputs(restored, pending)).toEqual([next]);
					expect(unseenHistory(restored)).toBe("");
				} finally {
					if (h.session.isStreaming) await h.session.abort();
					await first;
				}
			});
		},
		20_000,
	);

	it("opens an opted-in picker model on its own binding and summarizes outside the owner", async () => {
		const spec = JSON.parse(readFileSync(config, "utf8"));
		spec.targets[0].managed_v1_steering = true;
		spec.targets[0].command.push("--steering");
		writeFileSync(config, JSON.stringify(spec));
		symlinkSync(binary!, join(dir, "roger"));
		vi.stubEnv("PATH", `${dir}:${dirname(binary!)}:${process.env.PATH}`);
		vi.stubEnv("ROGER_ACP_OWNER_EPOCH", undefined);
		const state = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "pi-p-"));
		vi.stubEnv("HOME", state);
		vi.stubEnv("XDG_STATE_HOME", state);
		vi.stubEnv("XDG_CONFIG_HOME", join(state, "config"));
		vi.stubEnv("XDG_CACHE_HOME", join(state, "cache"));
		const notices: string[] = [];
		const h = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [acpExtension, roger],
		});
		try {
			const { session } = h;
			await session.bindExtensions({
				mode: "tui",
				uiContext: createTestUiContext({ notify: (text) => notices.push(text) }),
			});
			await session.setModel(session.modelRuntime.getModel("ACPx", "fixture/fixture")!);
			await session.prompt("/acpx-options");
			expect(notices.at(-1)).toContain("Steering: one text instruction");
			const first = session.prompt("hold");
			await vi.waitFor(() => expect(trace().some((frame) => frame.input === "hold")).toBe(true));
			expect(await session.steer("picture", [{ type: "image", data: "AA==", mimeType: "image/png" }])).toBe(
				"handled",
			);
			expect(notices.at(-1)).toContain("text only");
			expect(await session.steer("early")).toBe("handled");
			await first;
			await session.prompt("next");
			expect(getUserTexts(h)).toEqual(["hold", "early", "next"]);
			const result = await session.compact("summary-marker");
			expect(result.summary).toContain("summary-marker");
			const prompts = trace().filter((f) => f.method === "session/prompt");
			expect(prompts.slice(0, 3).map((f) => f.input)).toEqual(["hold", "early", "next"]);
			expect(prompts).toHaveLength(4);
			expect(prompts[3].pid).not.toBe(prompts[0].pid);
			expect(prompts[3].sessionId).not.toBe(prompts[0].sessionId);
		} finally {
			if (h.session.isStreaming) await h.session.abort();
			await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			h.cleanup();
			rmSync(state, { recursive: true, force: true });
		}
	}, 20_000);

	it("uses a v1 mode, conditional reasoning effort and the guest's /compact through ACPx", async () => {
		const notices: string[] = [];
		const h = await createHarness({
			extensionFactories: [
				acpExtension,
				(pi) =>
					void registerAgent(pi, acpV2, "guest", {
						command: binary!,
						args: ["acpx", "agent", "--synthesize", "--", process.execPath, peer, dir, "--controls"],
						cwd: dir,
						modelId: "fixture",
						start: "select",
						piTools: [],
					}),
			],
		});
		try {
			await h.session.bindExtensions({
				mode: "tui",
				uiContext: createTestUiContext({ notify: (text) => notices.push(text) }),
			});
			await h.session.setModel(h.session.modelRuntime.getModel("ACPx", "guest")!);
			await h.session.prompt("/acpx-options mode deny");
			await h.session.prompt("/acpx-options thought_level high");
			await h.session.prompt("/acpx-options");
			expect(notices.at(-1)).toMatch(/model: fixture[\s\S]*mode: deny[\s\S]*thought_level: high/);
			expect(h.session.messages).toEqual([]);
			await h.session.prompt("/acpx-command compact");
			await vi.waitFor(() => expect(getAssistantTexts(h)).toEqual(["echo:/compact"]));
			expect(trace().flatMap((row) => row.method ?? [])).toEqual([
				"initialize",
				"session/new",
				"session/set_config_option",
				"session/set_mode",
				"session/set_config_option",
				"session/prompt",
			]);
		} finally {
			await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			h.cleanup();
		}
	});

	it.each([acpV1, acpV2])("$name: compacts through Roger with an independent native session", async (family) => {
		const h = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) =>
					void registerAgent(pi, family, "synth", {
						command: binary!,
						args: launchArgs(family),
						modelId: "fixture",
						cwd: dir,
					}),
			],
		});
		try {
			await h.session.setModel(h.session.modelRuntime.getModel(family.provider, "synth")!);
			await h.session.prompt("marker-a");
			await h.session.prompt("marker-b");
			expect(h.eventsOfType("compaction_start")).toEqual([]);
			const result = await h.session.compact("marker-c");
			expect(result.summary).toContain("marker-a");
			expect(result.summary).toContain("marker-c");
			const frames = trace();
			const prompts = frames.filter((f) => f.method === "session/prompt");
			expect(prompts).toHaveLength(3);
			expect(prompts[2].sessionId).not.toBe(prompts[0].sessionId);
			expect(frames.filter((f) => f.method === "session/close").map((f) => f.sessionId)).toEqual([
				prompts[2].sessionId,
			]);
			expect(frames.filter((f) => f.method === "initialize")).toHaveLength(1);
		} finally {
			await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			h.cleanup();
		}
	});
	it.each([false, true])(
		"opens the agent default without a model setter or prompt (gained models: %s)",
		async (online) => {
			symlinkSync(binary!, join(dir, "roger"));
			vi.stubEnv("PATH", `${dir}:${dirname(binary!)}:${process.env.PATH}`);
			writeFileSync(
				config,
				JSON.stringify({
					targets: [
						{
							id: "guest",
							harness_label: "Mode only",
							transport: "local",
							command: [process.execPath, peer, dir, "--mode-only"],
						},
					],
				}),
			);
			writeFileSync(join(dir, "roger.json"), JSON.stringify({ defaultPiTools: [], autoDiscover: false }));
			const notices: string[] = [];
			const h = await createHarness({ extensionFactories: [acpExtension, roger] });
			try {
				const { session } = h;
				await session.bindExtensions({
					mode: "tui",
					uiContext: createTestUiContext({ notify: (text) => notices.push(text) }),
				});
				await session.modelRuntime.refreshPickerModels(new AbortController().signal);
				const route = session.modelRuntime.getModel("ACPx", "@agent/guest");
				expect(route).toMatchObject({ name: "Agent default" });
				// A stale fallback must not select a real model called "default" when setup gains choices.
				if (online) writeFileSync(join(dir, "online"), "1");
				await session.setModel(route!);
				await session.prompt("/acpx-options mode deny");
				await session.prompt("/acpx-options");
				expect(notices.at(-1)).toBe(`${online ? "model: fixture (default, fixture)\n" : ""}mode: deny (ask, deny)`);
				expect(session.messages).toEqual([]);
				const methods = trace().flatMap((row) => row.method ?? []);
				expect(methods).toContain("session/set_mode");
				expect(methods).not.toContain("session/set_config_option");
				expect(methods).not.toContain("session/set_model");
				expect(methods).not.toContain("session/prompt");
				if (!online) return;

				// Refresh alone keeps the selected route. An explicit literal pick is a different selection.
				const runtime = session.modelRuntime;
				await runtime.refreshPickerModels(new AbortController().signal);
				expect(runtime.isExplicitOnly(runtime.getModel("ACPx", "@agent/guest")!)).toBe(true);
				await session.prompt("/acpx-options");
				expect(notices.at(-1)).toContain("model: fixture");
				expect(trace().some((frame) => frame.method === "session/set_config_option")).toBe(false);
				await session.setModel(runtime.getModel("ACPx", "guest/default")!);
				await session.prompt("/acpx-options");
				expect(notices.at(-1)).toContain("model: default");
				expect(trace().filter((frame) => frame.method === "session/set_config_option")).toHaveLength(1);
				expect(session.messages).toEqual([]);
			} finally {
				await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
				h.cleanup();
			}
		},
	);

	it("registers the real Roger wire v1 catalog row under ACPx without probing the agent", async () => {
		symlinkSync(binary!, join(dir, "roger"));
		vi.stubEnv("PATH", `${dir}:${dirname(binary!)}:${process.env.PATH}`);
		const pi = await createHarness({ extensionFactories: [roger] });
		try {
			const runtime = pi.session.modelRuntime;
			expect(runtime.getModel("ACPx", "fixture/fixture")).toMatchObject({ provider: "ACPx", id: "fixture/fixture" });
			expect(runtime.getModels("roger")).toEqual([]);
			expect(runtime.getModels("ACP1")).toEqual([]);
			expect(runtime.getModels("ACP2")).toEqual([]);
			expect(() => trace()).toThrow(/ENOENT/);
		} finally {
			pi.cleanup();
		}
	});
});
