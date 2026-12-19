// Resolve explicitly opted-in HTTP MCP declarations for one ACP target. Global mcp.json only
// (projectTrusted:false): a project override is not authorization to swap the endpoint or
// credentials sent to a harness. Only explicit headers are delegated; oauth/auth.provider
// credentials are never exported automatically.
import type {
	HasConnectionContext,
	McpOverAcpProvider,
	McpServerRegistration,
} from "@agentclientprotocol/sdk/unstable";
import { getAgentDir } from "../../config.ts";
import { resolveHeadersOrThrow } from "../../core/resolve-config-value.ts";
import { loadMcpConfig } from "../mcp/config.ts";
import type { AcpTarget } from "./connection.ts";
import { type AcpMcpBackend, acpMcpHandler, buildAcpMcpBackend } from "./mcp-over-acp.ts";
import { PI_TOOL_SERVER, type PiToolLoan } from "./pi-tools.ts";

/** Standard ACP type:http MCP declaration (same wire shape Pi and Cellar use). */
export interface AcpHttpMcp {
	type: "http";
	name: string;
	url: string;
	headers: { name: string; value: string }[];
}

export interface AcpMcpResolution {
	servers: AcpHttpMcp[];
	skipped: { name: string; reason: string }[];
}

/** Resolve the allowlisted named HTTP entries from the user's global mcp.json. */
export function resolveAcpHttpMcp(names: readonly string[], cwd: string): AcpMcpResolution {
	const loaded = loadMcpConfig({ agentDir: getAgentDir(), cwd, projectTrusted: false });
	const byName = new Map(loaded.servers.map((server) => [server.name, server]));
	const servers: AcpHttpMcp[] = [];
	const skipped: { name: string; reason: string }[] = [];
	for (const name of names) {
		const entry = byName.get(name);
		if (!entry) {
			skipped.push({ name, reason: "not configured in global mcp.json" });
			continue;
		}
		const config = entry.config;
		if (!("url" in config)) {
			skipped.push({ name, reason: "not an HTTP MCP server" });
			continue;
		}
		if (config.enabled === false) {
			skipped.push({ name, reason: "disabled" });
			continue;
		}
		if (config.oauth || config.auth) {
			skipped.push({ name, reason: "oauth/auth.provider credentials are not delegated" });
			continue;
		}
		const headers = resolveHeadersOrThrow(config.headers, `ACP MCP server "${name}"`);
		servers.push({
			type: "http",
			name,
			url: config.url,
			headers: Object.entries(headers ?? {}).map(([header, value]) => ({ name: header, value })),
		});
	}
	return { servers, skipped };
}

/** Register before each setup request, retiring the previous id if resume reports a missing session. */
export function sessionTools(
	{ cwd, mcp, mcpOverAcp, notify, mcpAccess }: AcpTarget,
	provider: McpOverAcpProvider,
	agent: HasConnectionContext,
	caps: { name: string; http: boolean; acp: boolean },
	loan?: PiToolLoan,
) {
	const { servers, skipped } = mcp?.length ? resolveAcpHttpMcp(mcp, cwd) : { servers: [], skipped: [] };
	if (servers.length && !caps.http) {
		notify?.(
			`${caps.name} agent does not advertise HTTP MCP; tools unavailable: ${servers.map((s) => s.name).join(", ")}`,
		);
	}
	for (const skip of skipped) notify?.(`ACP MCP "${skip.name}" skipped: ${skip.reason}`);
	let backend: AcpMcpBackend | undefined;
	let registration: McpServerRegistration | undefined;
	let lent: McpServerRegistration | undefined;
	return {
		async register() {
			const http = caps.http ? servers : [];
			if (!caps.acp) return http;
			if (mcpOverAcp?.length) {
				await registration?.dispose();
				backend ??= await buildAcpMcpBackend(mcpOverAcp, cwd, mcpAccess);
				registration = provider.registerServer(agent, { name: "pi-acp", handler: acpMcpHandler(backend) });
			}
			if (loan) {
				await lent?.dispose();
				lent = provider.registerServer(agent, { name: PI_TOOL_SERVER, handler: loan.handle });
				loan.register(lent.declaration.serverId);
			}
			return [...http, ...(registration ? [registration.declaration] : []), ...(lent ? [lent.declaration] : [])];
		},
		async dispose() {
			await lent?.dispose().catch(() => {});
			await registration?.dispose().catch(() => {});
			await backend?.dispose().catch(() => {});
		},
	};
}
