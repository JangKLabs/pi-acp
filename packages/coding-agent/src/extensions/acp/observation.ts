/** Match only registered in-band operations. A donor report never creates an operation. */
import { randomUUID } from "node:crypto";
import type { ObservedToolCall } from "@earendil-works/pi-ai";
import * as z from "zod/v4";

const name = z.string().min(1);
export const attribution = z
	.strictObject({
		serverId: name,
		serverName: name,
		scope: z.enum(["tool", "server"]),
		toolName: name.optional(),
		requestId: name.optional(),
	})
	.refine((v) => (v.scope === "tool" ? !!v.toolName : !v.toolName && !v.requestId));

interface Report {
	toolCallId: string;
	name?: string | null;
	title?: string | null;
	status?: string | null;
	kind?: string | null;
	rawInput?: unknown;
	rawOutput?: unknown;
	content?: readonly unknown[] | null;
	locations?: unknown[] | null;
	capabilities?: { cancel?: unknown } | null;
	_meta?: Record<string, unknown> | null;
}
interface Link {
	serverId: string;
	requestId: string;
	name: string;
	id: string;
}

function terminal(status?: string): boolean {
	return status === "completed" || status === "failed" || status === "cancelled";
}

export class Observations {
	private calls = new Map<string, ObservedToolCall>();
	private loans = new Map<string, Link | null>();
	private readonly publish: (tool: ObservedToolCall, previous?: ObservedToolCall) => void;

	constructor(publish: (tool: ObservedToolCall, previous?: ObservedToolCall) => void) {
		this.publish = publish;
	}

	/** Carry the session's row state without retaining the previous response and its UI. */
	continueSession(previous: Observations): void {
		this.calls = new Map([...previous.calls].filter(([, tool]) => !terminal(tool.status)));
		this.loans = new Map([...previous.loans].filter(([id, loan]) => loan !== null && this.calls.has(id)));
	}

	link(toolCallId: string, link: Link): void {
		// Multiple operations for one reported id are ambiguous.
		this.loans.set(toolCallId, this.loans.has(toolCallId) ? null : link);
		if (this.calls.has(toolCallId)) this.report({ toolCallId });
	}

	append(toolCallId: string, content: unknown): void {
		this.report({ toolCallId, content: [...(this.calls.get(toolCallId)?.content ?? []), content] });
	}

	report(update: Report): void {
		const id = update.toolCallId;
		const previous = this.calls.get(id);
		const tool: ObservedToolCall = previous
			? { ...previous, revision: previous.revision + 1 }
			: { id, key: randomUUID(), revision: 1 };
		for (const field of ["name", "title", "kind", "status"] as const) {
			if (update[field] !== undefined) tool[field] = update[field] ?? undefined;
		}
		if (update.rawInput !== undefined) tool.input = update.rawInput ?? undefined;
		if (update.rawOutput !== undefined) tool.output = update.rawOutput ?? undefined;
		if (update.locations !== undefined) tool.locations = update.locations ?? undefined;
		if (update.content !== undefined) tool.content = update.content ?? undefined;
		if (update.capabilities !== undefined) tool.cancellable = !!update.capabilities?.cancel;
		if (terminal(tool.status)) tool.cancellable = false;
		const claim = update._meta?.["roger/mcp"];
		if (update._meta === null || claim !== undefined) tool.mcp = attribution.safeParse(claim).data;
		// A callback can precede the first report and carry only the provider's ID.
		// Prefer the item ID, including an ambiguous link, over an alias.
		const alias = update._meta?.providerToolCallId;
		const key = typeof alias === "string" && !this.loans.has(id) && !this.calls.has(alias) ? alias : id;
		const link = this.loans.get(key);
		const m = tool.mcp;
		tool.localCallId =
			link &&
			m?.scope === "tool" &&
			m.serverName === "pi" &&
			m.serverId === link.serverId &&
			m.toolName === link.name &&
			m.requestId === link.requestId
				? link.id
				: undefined;
		if (key !== id && link && tool.localCallId) {
			// Move a verified loan once. Later patches can omit the alias.
			this.loans.set(key, null);
			this.loans.set(id, link);
		}
		this.calls.set(id, tool);
		this.publish(tool, previous);
	}

	cancellable(key: string): string | undefined {
		for (const tool of this.calls.values()) if (tool.key === key && tool.cancellable) return tool.id;
	}

	cancellableCalls(): { key: string; label: string }[] {
		return [...this.calls.values()]
			.filter((tool) => tool.cancellable)
			.map((tool) => ({
				key: tool.key,
				label: [tool.title || tool.name || tool.kind || "tool call", tool.status, tool.key]
					.filter(Boolean)
					.join(" · "),
			}));
	}
}
