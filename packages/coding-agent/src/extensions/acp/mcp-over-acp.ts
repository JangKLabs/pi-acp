// Standard MCP-over-ACP provider bridge: a genuine @mcp/server (MCP 2026-07-28) backend exposed
// over ACP via the SDK McpOverAcpProvider. Provider->agent half of the duplex: register before
// setup, serve standard mcp/message (inner result/error preserved), request-scoped notifications,
// MRTR input_required handled by @mcp/server. No reverse server RPC, no x.ai shapes, no fake
// lifecycle. Activation is handshake-conditional + capability-driven: only when the connection
// advertises the acp marker AND a named per-target opt-in exists; missing either skips registration
// (not a connection failure). builtin:mcp is untouched (this is the server/provider side).
import { type McpOverAcpProvider, methods } from "@agentclientprotocol/sdk/unstable";
import { type Connection, connect } from "@jangmanj/mcp/client";
import { McpServer } from "@jangmanj/mcp/server";
import { getAgentDir } from "../../config.ts";
import { resolveHeadersOrThrow } from "../../core/resolve-config-value.ts";
import { loadMcpConfig } from "../mcp/config.ts";

/** Route one mcp/message operation to a genuine @mcp/server backend, preserving inner result/error. */
export function acpMcpHandler(server: McpServer) {
	return async (ctx: {
		requestId: string;
		method: string;
		params?: Record<string, unknown>;
		signal?: AbortSignal;
	}) => {
		// Honor provider disposal/cancellation: abort the in-flight backend request. (Untested edge;
		// not credited as validated cancellation.)
		const onAbort = () => server.cancel(ctx.requestId);
		ctx.signal?.addEventListener("abort", onAbort, { once: true });
		try {
			return {
				result: await server.handleRequest({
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
			ctx.signal?.removeEventListener("abort", onAbort);
		}
	};
}

export interface AcpMcpBackend {
	server: McpServer;
	dispose(): Promise<void>;
}

/**
 * Build a genuine McpServer backend bridging the named MCP providers from the user's global
 * mcp.json (projectTrusted:false). Each provider's tools are re-exposed; calls forward to the real
 * server. oauth/auth.provider credentials are never auto-delegated. Tool names are prefixed with the
 * provider name only on collision.
 */
export async function buildAcpMcpBackend(names: readonly string[], cwd: string): Promise<AcpMcpBackend> {
	const loaded = loadMcpConfig({ agentDir: getAgentDir(), cwd, projectTrusted: false });
	const byName = new Map(loaded.servers.map((s) => [s.name, s]));
	const server = new McpServer({ serverInfo: { name: "pi-acp", version: "1" }, supportedVersions: ["2026-07-28"] });
	const connections: Connection[] = [];
	const used = new Set<string>();
	try {
		for (const name of names) {
			const entry = byName.get(name);
			if (!entry) continue;
			const config = entry.config;
			if ("url" in config && (config.oauth || config.auth)) continue;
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
			for (const t of await conn.tools.list()) {
				let toolName = t.name;
				if (used.has(toolName)) toolName = `${name}__${t.name}`;
				if (used.has(toolName)) continue;
				used.add(toolName);
				const description = typeof t.tool.description === "string" ? t.tool.description : undefined;
				const inputSchema = t.tool.inputSchema as Record<string, unknown> | undefined;
				const upstream = t.name;
				server.registerTool({
					name: toolName,
					description,
					inputSchema,
					handler: async (args, ctx) => (await conn.tools.call(upstream, args, { signal: ctx.signal })).raw,
				});
			}
		}
	} catch (error) {
		for (const c of connections) await c.close().catch(() => {});
		throw error;
	}
	return {
		server,
		dispose: async () => {
			for (const c of connections) await c.close().catch(() => {});
		},
	};
}

/** Wire a provider's mcp/message request handler onto a client builder before connect. */
export function withMcpOverAcpHandler<T extends { onRequest(method: string, handler: unknown): T }>(
	builder: T,
	provider: McpOverAcpProvider,
): T {
	return builder.onRequest(methods.client.mcp.message, provider.handleRequest);
}
