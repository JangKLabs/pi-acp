/** A local Roger ACP2 route backed by the loan fixture peer, with real Pi read/write tools and a policy hook. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { expect, vi } from "vitest";
import { ENV_AGENT_DIR } from "../../src/config.ts";
import type { ExtensionUIContext } from "../../src/core/extensions/types.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createTool } from "../../src/core/tools/index.ts";
import acp from "../../src/extensions/acp/index.ts";
import { createCodemodeExtension } from "../../src/extensions/codemode/index.ts";
import roger from "../../src/extensions/roger/index.ts";
import { createToolSearchExtension } from "../../src/extensions/tool-search/index.ts";
import { createHarness, createTestUiContext } from "./harness.ts";

export const BACKGROUND_BASH_TEXT =
	"Bash job bg-1234abcd is running in the background. Its result will arrive automatically; continue independent work. Use bash_jobs if progress or cancellation is needed.";

const peer = fileURLToPath(new URL("../fixtures/acp-pi-loan-agent.mjs", import.meta.url));
const row = {
	key: "fixture/fixture",
	target: "fixture",
	harness: "fixture",
	harness_label: "Fixture",
	acp_version: 2,
	model_id: "fixture",
	display_name: "Fixture",
	transport: "local",
};

export async function createLoanFixture(options: {
	loan: boolean;
	persist?: boolean;
	namespaces?: boolean;
	commands?: boolean;
	remote?: boolean;
	native?: boolean;
	thinking?: boolean;
	/** Marks the peer as a synthesized v1 target (NC-CAP-01); Pi must behave the same either way. */
	synth?: boolean;
	/** Registers Pi's codemode extension and lends the given tools (default: read and write). */
	codemode?: boolean;
	/** Registers a pending `late` namespace whose tool registers when codemode runs. */
	lateNamespace?: boolean;
	/** Registers the tool_search extension and a deferred `probe` tool it can load. */
	toolSearch?: boolean;
	/** Writes a global mcp.json with uniform-direct, codemode and disabled servers. */
	nativeConfig?: boolean;
	/** The peer advertises capabilities._meta.roger.nativeMcpProfile (implies nativeConfig). */
	nativeProfile?: boolean;
	/** The peer refuses the first session/new that carries native declarations, with -32602. */
	refuseNative?: boolean;
	/** How the peer's own /compact ends; "absent" offers no such command. */
	compact?: "completed" | "bare" | "unreported" | "later" | "endless" | "failed" | "silent" | "absent";
	/** Pi's compaction settings for `compact`; by default its own copy is always long enough to cut. */
	keepRecentTokens?: number;
	piTools?: string[];
	defaultPiTools?: string[];
	active?: string[];
	backgroundBash?: boolean;
}) {
	const lent = options.piTools ?? ["read", "write"];
	const dir = mkdtempSync(join(tmpdir(), "pi-acp-loan-"));
	vi.stubEnv(ENV_AGENT_DIR, dir);
	vi.stubEnv("PATH", `${dir}:${process.env.PATH}`);
	vi.stubEnv("PI_ACP_LOAN_FIXTURE", peer);
	vi.stubEnv("PI_ACP_LOAN_NODE", process.execPath);
	if (options.synth) vi.stubEnv("PI_ACP_LOAN_SYNTH", "1");
	if (options.compact) vi.stubEnv("PI_ACP_LOAN_COMPACT", options.compact);
	if (options.nativeProfile) vi.stubEnv("PI_ACP_LOAN_NATIVE_PROFILE", "1");
	if (options.refuseNative) vi.stubEnv("PI_ACP_LOAN_REFUSE_NATIVE", "1");
	if (options.nativeConfig || options.nativeProfile) {
		writeFileSync(
			join(dir, "mcp.json"),
			JSON.stringify({
				mcpServers: {
					notes: { command: "~/bin/notes", args: ["serve"], env: { N: "1" }, exposure: "direct" },
					web: { url: "http://127.0.0.1:9/mcp", exposure: "direct" },
					hidden_lab: { command: "lab", exposure: "codemode" },
					off: { command: "off", exposure: "direct", enabled: false },
				},
			}),
		);
	}
	writeFileSync(
		join(dir, "roger.json"),
		JSON.stringify({
			defaultPiTools: options.defaultPiTools,
			...(options.loan && { piTools: { "acp2/fixture": lent } }),
			...(options.thinking && {
				sessionOptions: { "acp2/fixture": { thinkingLevels: ["low", "medium", "high"], images: true } },
			}),
			...(options.native && {
				piNativePermissions: { "acp2/fixture": ["write_file", "call_mcp_tool", "mcp_other_write_file"] },
			}),
		}),
	);
	writeFileSync(
		join(dir, "catalog"),
		JSON.stringify({ version: 1, models: [{ ...row, transport: options.remote ? "remote" : "local" }] }),
	);
	writeFileSync(
		join(dir, "roger"),
		`#!/bin/sh
D="$PI_ACP_CODING_AGENT_DIR"
case "$*" in
  'acp list --stream') exec sed '1s/^{/{"event":"listing",/' "$D/catalog" ;;
  'acp open fixture/fixture') exec "$PI_ACP_LOAN_NODE" "$PI_ACP_LOAN_FIXTURE" "$D/wire" ;;
  *) exit 1 ;;
esac
`,
		{ mode: 0o755 },
	);
	const hook = vi.fn();
	const entered = Promise.withResolvers<void>();
	const releasePolicy = Promise.withResolvers<void>();
	const policyAborted = vi.fn();
	const lateReady = Promise.withResolvers<void>();
	let registerLateTool: (() => void) | undefined;
	const harness = await createHarness({
		sessionManager: options.persist ? SessionManager.create(dir, dir) : undefined,
		...(options.compact && {
			settings: {
				compaction: { enabled: false, keepRecentTokens: options.keepRecentTokens ?? 1, reserveTokens: 10 },
			},
		}),
		tools: [createTool("read", dir), createTool("write", dir)],
		initialActiveToolNames: options.active ?? ["write"],
		extensionFactories: [
			roger,
			...(options.commands ? [acp] : []),
			...(options.codemode ? [createCodemodeExtension()] : []),
			...(options.toolSearch ? [createToolSearchExtension()] : []),
			(pi) => {
				if (options.backgroundBash) {
					pi.registerTool({
						name: "bash",
						label: "Test bash",
						description: "Report a background job or the same stdout without a job",
						parameters: Type.Object({ command: Type.String() }),
						execute: async (_id, { command }) => ({
							content: [{ type: "text", text: BACKGROUND_BASH_TEXT }],
							details: undefined,
							...(command === "background-job" && {
								structuredContent: { status: "running", job_id: "bg-1234abcd" },
							}),
						}),
					});
				}
				if (options.toolSearch) {
					pi.registerTool({
						name: "probe",
						label: "Probe",
						description: "Probe the deferred lab instrument",
						parameters: Type.Object({}),
						exposure: "deferred",
						execute: async () => ({ content: [{ type: "text", text: "from probe" }], details: undefined }),
					});
				}
				if (options.lateNamespace) {
					pi.registerPendingNamespace(
						{ name: "late", description: "Late connecting namespace" },
						lateReady.promise,
					);
					registerLateTool = () => {
						if (!registerLateTool) return;
						registerLateTool = undefined;
						pi.registerTool({
							name: "late__ping",
							label: "Late ping",
							description: "Ping the late namespace",
							parameters: Type.Object({}),
							namespace: { name: "late", description: "Late connecting namespace" },
							exposure: "codemode",
							execute: async () => ({ content: [{ type: "text", text: "from late" }], details: undefined }),
						});
						lateReady.resolve();
					};
				}
				if (options.namespaces) {
					pi.registerPendingNamespace(
						{ name: "warming", description: "Pending namespace" },
						new Promise<void>(() => {}),
					);
					pi.registerTool({
						name: "lab__echo",
						label: "Lab echo",
						description: "Echo lab",
						parameters: Type.Object({}),
						namespace: { name: "lab", description: "Connected namespace" },
						exposure: "codemode",
						execute: async () => ({ content: [{ type: "text", text: "from lab" }], details: undefined }),
					});
				}
				pi.on("tool_call", async (event, ctx) => {
					hook(event.toolName);
					if (event.toolName === "codemode" && registerLateTool) registerLateTool();
					if (event.toolName === "write" && event.input.path === "veto.txt")
						return { block: true, reason: "Pi policy veto" };
					if (
						event.toolName === "write" &&
						(event.input.path === "remote-cancel.txt" ||
							event.input.path === "reverse-cancel.txt" ||
							event.input.path === "cancel-withdraw.txt" ||
							event.input.path === "close-withdraw.txt" ||
							event.input.path === "thinking.txt")
					) {
						const signal = ctx.signal;
						if (!signal) throw new Error("Missing Pi tool policy signal");
						signal.addEventListener("abort", policyAborted, { once: true });
						entered.resolve();
						try {
							await releasePolicy.promise;
						} finally {
							signal.removeEventListener("abort", policyAborted);
						}
					}
					if (event.toolName === "write" && event.input.path === "cancel.txt") {
						const signal = ctx.signal;
						if (!signal) throw new Error("Missing Pi tool policy signal");
						entered.resolve();
						if (!signal.aborted)
							await new Promise<void>((resolve) =>
								signal.addEventListener("abort", () => resolve(), { once: true }),
							);
						return { block: true, reason: "Pi abort reached the tool policy" };
					}
				});
				pi.on("tool_result", (event) => {
					if (options.backgroundBash && event.toolName === "bash") return;
					return { content: [...event.content, { type: "text", text: "Pi result hook" }] };
				});
			},
		],
	});
	return {
		dir,
		harness,
		hook,
		entered: entered.promise,
		releasePolicy: releasePolicy.resolve,
		policyAborted,
		readWire: () =>
			readFileSync(join(dir, "wire"), "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line)),
		async select(ui: Partial<ExtensionUIContext> | false = {}, mode: "tui" | "rpc" = "tui") {
			await harness.session.bindExtensions(
				ui === false ? { mode: "print" } : { mode, uiContext: createTestUiContext(ui) },
			);
			const model = harness.session.modelRuntime.getModel("ACPx", "fixture/fixture");
			expect(model).toBeDefined();
			await harness.session.setModel(model!);
		},
		async close() {
			await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			const wire = readFileSync(join(dir, "wire"), "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			harness.cleanup();
			rmSync(dir, { recursive: true, force: true });
			return wire;
		},
	};
}
