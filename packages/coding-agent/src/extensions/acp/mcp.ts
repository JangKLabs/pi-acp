// Resolve explicitly opted-in HTTP MCP declarations for one ACP target. Global mcp.json only
// (projectTrusted:false): a project override is not authorization to swap the endpoint or
// credentials sent to a harness. Only explicit headers are delegated; oauth/auth.provider
// credentials are never exported automatically.
import { getAgentDir } from "../../config.ts";
import { resolveHeadersOrThrow } from "../../core/resolve-config-value.ts";
import { loadMcpConfig } from "../mcp/config.ts";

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
