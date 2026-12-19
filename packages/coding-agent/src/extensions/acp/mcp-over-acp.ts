// Standard MCP-over-ACP provider bridge: a genuine @mcp/server (MCP 2026-07-28) backend exposed
// over ACP via the SDK McpOverAcpProvider. Provider->agent half of the duplex: register before
// setup, serve standard mcp/message (inner result/error preserved), request-scoped notifications.
// MRTR is a faithful passthrough: the upstream provider owns the state machine. An interim
// (input_required) is returned to the agent unchanged (requestState/inputRequests); the agent's
// continuation (requestState/inputResponses, fresh requestId) is forwarded to the same upstream
// unchanged. Progress is bridged per hop: upstream onProgress under the upstream token, re-emitted
// to the agent under the agent's own token via the SDK request-scoped notify. No reverse server
// RPC, no x.ai shapes, no fake lifecycle. Activation is handshake-conditional + capability-driven:
// only when the connection advertises the acp marker AND a named per-target opt-in exists; missing
// either skips registration (not a connection failure). builtin:mcp is untouched.
import { AsyncLocalStorage } from "node:async_hooks";
import { type McpOverAcpProvider, methods } from "@agentclientprotocol/sdk/unstable";
import { type Connection, connect, unwrapOutcome } from "@jangmanj/mcp/client";
import { type ExtensionCapabilities, META_CLIENT_CAPABILITIES, type ProgressEvent } from "@jangmanj/mcp/core";
import { McpServer } from "@jangmanj/mcp/server";
import { getAgentDir } from "../../config.ts";
import { resolveHeadersOrThrow } from "../../core/resolve-config-value.ts";
import { loadMcpConfig } from "../mcp/config.ts";
import { loadMcpRuntime } from "../mcp/runtime.lazy.ts";
import type { McpAccess } from "./connection.ts";

type Notify = (method: string, params?: Record<string, unknown> | null) => Promise<void>;

/** The ACP notification bridge for one in-flight mcp/message request. */
interface RequestBridge {
	notify: Notify;
	/** The agent's progressToken for this request, if it supplied one. */
	token?: string | number;
}

export interface AcpMcpBackend {
	server: McpServer;
	/** Per-request bridges keyed by the inner JSON-RPC id (the SDK requestId). */
	readonly bridges: Map<string | number, RequestBridge>;
	/** Forward an MRTR continuation to the named upstream unchanged; the upstream owns the state. */
	resume(
		params: Record<string, unknown>,
		ctx: { requestId: string | number; signal?: AbortSignal },
	): Promise<Record<string, unknown>>;
	dispose(): Promise<void>;
}

/** An Error carrying a JSON-RPC code, mapped to an inner MCP error by acpMcpHandler. */
function rpcError(code: number, message: string, data?: unknown): Error {
	return Object.assign(new Error(message), { code, ...(data !== undefined ? { data } : {}) });
}

/** Upstream onProgress that re-emits each update to the agent under the agent's own token. */
function upstreamProgress(bridge: RequestBridge | undefined): { onProgress?: (p: ProgressEvent) => void } {
	if (!bridge || bridge.token === undefined) return {};
	const { notify, token } = bridge;
	return {
		onProgress: (p) => {
			void notify("notifications/progress", {
				progressToken: token,
				progress: p.progress,
				...(p.total !== undefined ? { total: p.total } : {}),
				...(p.message !== undefined ? { message: p.message } : {}),
			}).catch(() => {});
		},
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// MCP 2026-07-28: elicitation: {} means form only, as does an omitted request mode.
function declaresForm(meta: unknown): boolean {
	const caps = isRecord(meta) ? meta[META_CLIENT_CAPABILITIES] : undefined;
	const elicitation = isRecord(caps) ? caps.elicitation : undefined;
	return isRecord(elicitation) && (isRecord(elicitation.form) || Object.keys(elicitation).length === 0);
}

function isFormRequest(request: unknown): boolean {
	if (!isRecord(request) || request.method !== "elicitation/create" || !isRecord(request.params)) return false;
	return request.params.mode === undefined || request.params.mode === "form";
}

// @jangmanj/mcp rebuilds reserved _meta from connection extensions at send time. Scope the
// declaration to this call, including queued sends, without changing concurrent calls on the connection.
const formSupport = new AsyncLocalStorage<boolean>();

/** An mrtr-interim outcome as the MCP result to return to the agent, unchanged. */
function interimResult(
	outcome: { requestState?: string; inputRequests?: Record<string, unknown> },
	formDeclared: boolean,
): Record<string, unknown> {
	if (
		outcome.inputRequests !== undefined &&
		(!formDeclared || !Object.values(outcome.inputRequests).every(isFormRequest))
	) {
		return {
			resultType: "complete",
			isError: true,
			content: [{ type: "text", text: "upstream requested input outside the negotiated form capability" }],
		};
	}
	return {
		resultType: "input_required",
		...(outcome.requestState !== undefined ? { requestState: outcome.requestState } : {}),
		...(outcome.inputRequests !== undefined ? { inputRequests: outcome.inputRequests } : {}),
	};
}

/** Route one mcp/message operation to the backend, preserving inner result/error. */
export function acpMcpHandler(backend: AcpMcpBackend) {
	return async (ctx: {
		requestId: string;
		method: string;
		params?: Record<string, unknown>;
		signal?: AbortSignal;
		notify: Notify;
	}) => {
		const meta = (ctx.params?._meta ?? {}) as Record<string, unknown>;
		// MCP 2026-07-28 reserves the unprefixed _meta.progressToken (basic/index#_meta,
		// patterns/progress). Read it first; tolerate the prefixed io.modelcontextprotocol/progressToken
		// that @jangmanj/mcp 0.22.0 emits. Re-emit progress under the same token value.
		const rawToken = meta.progressToken ?? meta["io.modelcontextprotocol/progressToken"];
		const token =
			typeof rawToken === "string" && rawToken.length > 0
				? rawToken
				: typeof rawToken === "number" && Number.isSafeInteger(rawToken)
					? rawToken
					: undefined;
		backend.bridges.set(ctx.requestId, { notify: ctx.notify, token });
		// Honor provider disposal/cancellation: abort the in-flight backend request.
		const onAbort = () => backend.server.cancel(ctx.requestId);
		ctx.signal?.addEventListener("abort", onAbort, { once: true });
		try {
			const params = ctx.params;
			// MRTR continuation: the server layer strips top-level requestState/inputResponses,
			// so route them to the upstream here, unchanged.
			if (
				ctx.method === "tools/call" &&
				params &&
				(params.requestState !== undefined || params.inputResponses !== undefined)
			) {
				return { result: await backend.resume(params, { requestId: ctx.requestId, signal: ctx.signal }) };
			}
			return {
				result: await backend.server.handleRequest({
					jsonrpc: "2.0",
					id: ctx.requestId,
					method: ctx.method,
					params: ctx.params,
				}),
			};
		} catch (error) {
			const err = error as { code?: number; message?: string; data?: unknown };
			return {
				error: {
					code: typeof err.code === "number" ? err.code : -32603,
					message: err.message ?? String(error),
					...(err.data !== undefined ? { data: err.data } : {}),
				},
			};
		} finally {
			backend.bridges.delete(ctx.requestId);
			ctx.signal?.removeEventListener("abort", onAbort);
		}
	};
}

/** Credentials stay in Pi's HTTP transport. Only tool descriptions and results cross ACP. */
export async function buildAcpMcpBackend(
	names: readonly string[],
	cwd: string,
	access?: McpAccess,
): Promise<AcpMcpBackend> {
	const loaded = loadMcpConfig({ agentDir: getAgentDir(), cwd, projectTrusted: access?.projectTrusted ?? false });
	const byName = new Map(loaded.servers.map((s) => [s.name, s]));
	const server = new McpServer({ serverInfo: { name: "pi-acp", version: "1" }, supportedVersions: ["2026-07-28"] });
	const connections: { close(): Promise<void> }[] = [];
	const bridges = new Map<string | number, RequestBridge>();
	const routes = new Map<string, { conn: Connection; name: string }>();
	const used = new Set<string>();
	try {
		for (const name of names) {
			const entry = byName.get(name);
			if (!entry) continue;
			const config = entry.config;
			if (config.enabled === false) continue;
			if (
				"url" in config &&
				(config.oauth ||
					config.auth ||
					!Object.keys(config.headers ?? {}).some((key) => key.toLowerCase() === "authorization"))
			) {
				const runtime = await loadMcpRuntime();
				const client = new runtime.McpServerConnection({
					entry,
					cwd,
					credentials: new runtime.McpOAuthCredentialStore(),
					providerToken: access?.providerToken,
					createTransport: runtime.createDefaultTransport,
					onTools: () => {},
				});
				connections.push(client);
				await client.getClient();
				for (const tool of client.tools) {
					const localName = used.has(tool.name) ? `${name}__${tool.name}` : tool.name;
					if (used.has(localName)) continue;
					used.add(localName);
					server.registerTool({
						name: localName,
						description: tool.description,
						inputSchema: tool.inputSchema,
						handler: async (args, ctx) => {
							if (!isRecord(args)) throw rpcError(-32602, "Expected tool arguments");
							try {
								return await client.callTool(tool.name, args, { signal: ctx.signal });
							} catch {
								throw rpcError(-32603, "Upstream MCP call failed");
							}
						},
					});
				}
				continue;
			}
			const conn =
				"url" in config
					? await connect({
							http: {
								url: config.url,
								extraHeaders: resolveHeadersOrThrow(config.headers, `ACP MCP "${name}"`),
							},
							events: false,
							tasks: false,
							skills: false,
						})
					: await connect({
							stdio: { command: config.command, args: config.args, cwd: config.cwd, env: config.env },
							events: false,
							tasks: false,
							skills: false,
						});
			connections.push(conn);
			conn.client.use({
				id: "elicitation",
				capabilities: (): ExtensionCapabilities => (formSupport.getStore() ? { elicitation: { form: {} } } : {}),
			});
			for (const t of await conn.tools.list()) {
				let toolName = t.name;
				if (used.has(toolName)) toolName = `${name}__${t.name}`;
				if (used.has(toolName)) continue;
				used.add(toolName);
				const description = typeof t.tool.description === "string" ? t.tool.description : undefined;
				const inputSchema = t.tool.inputSchema as Record<string, unknown> | undefined;
				const upstream = t.name;
				routes.set(toolName, { conn, name: upstream });
				server.registerTool({
					name: toolName,
					description,
					inputSchema,
					handler: async (args, ctx) => {
						const bridge = bridges.get(ctx.requestId);
						// Full mode: ops preserves the mrtr-interim outcome the simple API throws on.
						const form = declaresForm(ctx.meta);
						const outcome = await formSupport.run(form, () =>
							conn.ops.tools.call(upstream, args, { signal: ctx.signal, ...upstreamProgress(bridge) }),
						);
						if (outcome.kind === "mrtr-interim") return interimResult(outcome, form);
						if (outcome.kind === "tool-isError") return outcome.result;
						return unwrapOutcome(outcome).raw;
					},
				});
			}
		}
	} catch (error) {
		for (const c of connections) await c.close().catch(() => {});
		throw error;
	}
	return {
		server,
		bridges,
		resume: async (params, ctx) => {
			const name = params.name;
			if (typeof name !== "string") throw rpcError(-32602, "tool name required");
			const route = routes.get(name);
			if (!route) throw rpcError(-32602, `unknown tool: ${name}`);
			const bridge = bridges.get(ctx.requestId);
			const form = declaresForm(params._meta);
			const outcome = await formSupport.run(form, () =>
				route.conn.client.request<Record<string, unknown>>(
					"tools/call",
					{ ...params, name: route.name },
					{ signal: ctx.signal, ...upstreamProgress(bridge) },
				),
			);
			switch (outcome.kind) {
				case "ok":
					return outcome.value;
				case "tool-isError":
					return outcome.result;
				case "mrtr-interim":
					return interimResult(outcome, form);
				case "jsonrpc-error":
					throw rpcError(outcome.code, outcome.message, outcome.data);
				case "cancelled":
					throw rpcError(-32800, "request cancelled");
				default:
					throw rpcError(-32603, `upstream ${outcome.kind}`);
			}
		},
		dispose: async () => {
			for (const c of connections) await c.close().catch(() => {});
		},
	};
}

/** Wire a provider's mcp/message request handler onto a client builder before connect. */
export function withMcpOverAcpHandler<T extends { onRequest(method: string, handler: unknown): T }>(
	builder: T,
	provider: McpOverAcpProvider,
	blocked?: () => boolean,
): T {
	return builder.onRequest(methods.client.mcp.message, (request: Parameters<typeof provider.handleRequest>[0]) => {
		if (blocked?.()) throw rpcError(-32601, "MCP unavailable during summary");
		return provider.handleRequest(request);
	});
}
