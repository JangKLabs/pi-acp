import {
	type RequestPermissionRequest,
	type RequestPermissionResponse,
	RequestPermissionSubject,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { ExtensionUIContext } from "../../core/extensions/types.ts";
import { raceWithAbortSignal } from "../../utils/abort.ts";

const cancelled: RequestPermissionResponse = { outcome: { outcome: "cancelled" } };
const rejectOnce = "Reject once";
const allowOnce = "Allow once";
const previousPage = "Previous page";
const nextPage = "Next page";
const pageSize = 320;

function record(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

/** Review the guest's request, not an invocation of a Pi tool. The reader owns the session and turn scope. */
export class AcpNativePermissions {
	private readonly ui: Pick<ExtensionUIContext, "select">;
	private readonly route: string;
	private readonly names: ReadonlySet<string>;

	constructor(ui: Pick<ExtensionUIContext, "select">, route: string, names: readonly string[]) {
		this.ui = ui;
		this.route = route;
		this.names = new Set(names);
	}

	async review(params: RequestPermissionRequest, signal: AbortSignal): Promise<RequestPermissionResponse> {
		if (signal.aborted || !params.subject || !RequestPermissionSubject.isToolCall(params.subject)) return cancelled;
		const { name, title, rawInput, _meta } = params.subject.toolCall;
		const claude = record(record(_meta)?.claudeCode);
		// Claude names MCP tools only in _meta.claudeCode.toolName; Codex scopes approvals with _meta on the request.
		const candidate = name ?? (typeof claude?.toolName === "string" ? claude.toolName : undefined) ?? title;
		if (
			!candidate ||
			!this.names.has(candidate) ||
			candidate === "call_mcp_tool" ||
			candidate.startsWith("mcp_") ||
			record(params._meta)?.is_mcp_tool_approval === true ||
			typeof claude?.mcpServer === "string"
		)
			return cancelled;
		// A guest may omit arguments for a call that takes none.
		const args = rawInput === undefined || rawInput === null ? {} : rawInput;
		if (typeof args !== "object" || Array.isArray(args)) return cancelled;

		const once = (kind: "allow_once" | "reject_once") => {
			const option = params.options.find((choice) => choice.kind === kind);
			if (option && params.options.filter((choice) => choice.optionId === option.optionId).length === 1)
				return option;
		};
		const allow = once("allow_once");
		if (!allow) return cancelled;
		const reject = once("reject_once");
		// Quote non-ASCII to keep terminal controls and bidirectional text from altering the display.
		const shown = JSON.stringify(args).replace(
			/[^ -~]/g,
			(char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
		);
		const total = Math.ceil(shown.length / pageSize);
		let page = 0;
		try {
			while (!signal.aborted) {
				const last = page === total - 1;
				const choices = [rejectOnce, last ? allowOnce : nextPage];
				if (page > 0) choices.push(previousPage);
				const heading = `ACP2 ${this.route}: guest tool ${candidate}${total > 1 ? ` (${page + 1}/${total})` : ""}`;
				const choice = await raceWithAbortSignal(
					this.ui.select(`${heading}\n${shown.slice(page * pageSize, (page + 1) * pageSize)}`, choices, {
						signal,
						blockedKind: "permission",
					}),
					signal,
				);
				if (signal.aborted || !choice || !choices.includes(choice)) break;
				if (choice === nextPage) page++;
				else if (choice === previousPage) page--;
				else {
					const option = choice === allowOnce ? allow : reject;
					if (option) return { outcome: { outcome: "selected", optionId: option.optionId } };
					break;
				}
			}
		} catch {
			// A withdrawn request or unavailable UI grants nothing.
		}
		return cancelled;
	}
}
