// Resolve explicitly opted-in HTTP MCP declarations for one ACP target. Global mcp.json only
// (projectTrusted:false): a project override is not authorization to swap the endpoint or
// credentials sent to a harness. Only explicit headers are delegated; oauth/auth.provider
// credentials are never exported automatically.
import { homedir } from "node:os";
import { join } from "node:path";
import type {
	HasConnectionContext,
	McpOverAcpProvider,
	McpServerRegistration,
} from "@agentclientprotocol/sdk/unstable";
import { getAgentDir } from "../../config.ts";
import type { McpServerConfig } from "../../core/mcp-servers.ts";
import { resolveConfigValueOrThrow, resolveHeadersOrThrow } from "../../core/resolve-config-value.ts";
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

/** One entry written into a managed donor profile's `mcp_config.json`. */
export type NativeMcpServerEntry =
	| { command: string; args?: string[]; env?: Record<string, string>; disabled: false }
	| { url: string; headers?: Record<string, string>; disabled: false };

export interface NativeMcpClassification {
	/** Uniform-direct servers safe to write into a managed donor profile registry. */
	registry: { mcpServers: Record<string, NativeMcpServerEntry> };
	/** Servers kept behind Pi's pinned loan (codemode/deferred/hidden/mixed) so names stay hidden. */
	loaned: string[];
	/** Servers excluded entirely (disabled, oauth/auth.provider). */
	skipped: { name: string; reason: string }[];
}

function expandLeadingHome(command: string): string {
	return command.startsWith("~/") ? join(homedir(), command.slice(2)) : command;
}

/**
 * Partition global MCP entries for a donor whose native MCP registry displays every
 * discovered tool name uniformly (no per-tool hiding or deferred discovery).
 *
 * Only servers whose effective exposure is `direct` with NO non-`direct` `toolExposure`
 * overrides are emitted into the native registry. Every other exposure (`codemode`,
 * `deferred`, `hidden`, unset default `codemode`, or mixed `toolExposure`) stays behind
 * Pi's pinned loan so tool hiding and prompt-cache stability are preserved.
 */
export function classifyNativeMcpServers(
	entries: readonly { name: string; config: McpServerConfig }[],
): NativeMcpClassification {
	const mcpServers: Record<string, NativeMcpServerEntry> = {};
	const loaned: string[] = [];
	const skipped: { name: string; reason: string }[] = [];
	for (const { name, config } of entries) {
		if (config.enabled === false) {
			skipped.push({ name, reason: "disabled" });
			continue;
		}
		if ("url" in config && (config.oauth || config.auth)) {
			skipped.push({ name, reason: "oauth/auth.provider credentials are not delegated" });
			continue;
		}
		const exposure = config.exposure ?? "codemode";
		const hasNonDirectOverride = Object.values(config.toolExposure ?? {}).some((value) => value !== "direct");
		if (exposure !== "direct" || hasNonDirectOverride) {
			loaned.push(name);
			continue;
		}
		if ("url" in config) {
			const headers = resolveHeadersOrThrow(config.headers, `Native MCP server "${name}"`);
			mcpServers[name] = {
				url: config.url,
				...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
				disabled: false,
			};
			continue;
		}
		const env = config.env
			? Object.fromEntries(
					Object.entries(config.env).map(([key, value]) => [
						key,
						resolveConfigValueOrThrow(value, `Native MCP server "${name}" env.${key}`),
					]),
				)
			: undefined;
		mcpServers[name] = {
			command: expandLeadingHome(config.command),
			...(config.args?.length ? { args: [...config.args] } : {}),
			...(env && Object.keys(env).length > 0 ? { env } : {}),
			disabled: false,
		};
	}
	return { registry: { mcpServers }, loaned, skipped };
}

/** Resolve the native donor MCP classification from global `mcp.json` only (projectTrusted:false). */
export function resolveNativeMcpProfile(cwd: string): NativeMcpClassification {
	const loaded = loadMcpConfig({ agentDir: getAgentDir(), cwd, projectTrusted: false });
	return classifyNativeMcpServers(loaded.servers);
}

/** A native-eligible server as an ACP `session/new.mcpServers` declaration. */
export type AcpNativeMcp =
	| { type: "stdio"; name: string; command: string; args?: string[]; env?: { name: string; value: string }[] }
	| { type: "http"; name: string; url: string; headers?: { name: string; value: string }[] };

/**
 * The same classified subset in ACP wire form, for a donor that writes client declarations
 * into its own registry (`capabilities._meta.roger.nativeMcpProfile`). One classification,
 * two renderings: the registry above is the donor's file format, this is the protocol's.
 * `env` and `headers` are name/value arrays here, as ACP defines them.
 */
export function nativeMcpDeclarations(registry: NativeMcpClassification["registry"]): AcpNativeMcp[] {
	return Object.entries(registry.mcpServers).map(([name, entry]) =>
		"url" in entry
			? {
					type: "http" as const,
					name,
					url: entry.url,
					...(entry.headers && Object.keys(entry.headers).length > 0
						? { headers: Object.entries(entry.headers).map(([header, value]) => ({ name: header, value })) }
						: {}),
				}
			: {
					type: "stdio" as const,
					name,
					command: entry.command,
					...(entry.args?.length ? { args: [...entry.args] } : {}),
					...(entry.env && Object.keys(entry.env).length > 0
						? { env: Object.entries(entry.env).map(([key, value]) => ({ name: key, value })) }
						: {}),
				},
	);
}

/** Native-eligible ACP declarations from global `mcp.json` only (projectTrusted:false). */
export function resolveNativeMcpDeclarations(cwd: string): AcpNativeMcp[] {
	return nativeMcpDeclarations(resolveNativeMcpProfile(cwd).registry);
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
		/**
		 * The declarations to send with a setup request. The inputs that decide a declaration
		 * (`mcp`, `mcpOverAcp`, `caps`, `loan`) are captured here, so a held registration always
		 * matches them and is reused as it is: re-declaring the same server only mints a new
		 * `serverId`, which a donor may treat as a changed MCP block. `fresh` is for the setup
		 * that follows a rejected resume, and dispose() drops what it holds.
		 */
		async register(options?: { fresh?: boolean }) {
			const http = caps.http ? servers : [];
			if (!caps.acp) return http;
			if (mcpOverAcp?.length && (!registration || options?.fresh)) {
				await registration?.dispose();
				backend ??= await buildAcpMcpBackend(mcpOverAcp, cwd, mcpAccess);
				registration = provider.registerServer(agent, { name: "pi-acp", handler: acpMcpHandler(backend) });
			}
			if (loan && (!lent || options?.fresh)) {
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
			// Nothing survives disposal: a later register() needs fresh declarations and a fresh backend.
			lent = undefined;
			registration = undefined;
			backend = undefined;
		},
	};
}
