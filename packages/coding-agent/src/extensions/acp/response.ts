/** Project remote messages into Pi content. Remote tool activity is not a request to run a local tool. */

import { randomUUID } from "node:crypto";
import {
	type Api,
	type AssistantMessage,
	createAssistantMessageEventStream,
	type Model,
	type ObservedToolCall,
	type TextContent,
	type ThinkingContent,
	type ToolCall,
	type Usage,
} from "@earendil-works/pi-ai";
import { Observations } from "./observation.ts";

type Block = TextContent | ThinkingContent;

export class AcpResponse {
	private output = createAssistantMessageEventStream();
	private message: AssistantMessage;
	private readonly model: Model<Api>;
	private readonly answers = new Map<string, { block: TextContent; index: number }>();
	private readonly thoughts = new Map<string, { block: ThinkingContent; index: number }>();
	private readonly closedThoughts = new Map<string, ThinkingContent[]>();

	private settled = false;
	private readonly owner = randomUUID();
	readonly observations = new Observations((tool, previous) => this.publish(tool, previous));
	private readonly onLate: (owner: string, tool: ObservedToolCall, previous?: ObservedToolCall) => void;
	private readonly charged: (sessionId: string, messageId: string) => boolean;
	readonly showUsage: (message?: string) => void;

	constructor(
		model: Model<Api>,
		onLate: AcpResponse["onLate"],
		charged: AcpResponse["charged"],
		showUsage: (message?: string) => void,
	) {
		this.onLate = onLate;
		this.charged = charged;
		this.showUsage = (message) => {
			if (!this.settled) showUsage(message);
		};
		this.model = model;
		this.message = this.startMessage();
	}

	get stream() {
		return this.output;
	}

	private startMessage(): AssistantMessage {
		const message: AssistantMessage = {
			role: "assistant",
			observationId: this.owner,
			api: this.model.api,
			provider: this.model.provider,
			model: this.model.id,
			timestamp: Date.now(),
			content: [],
			stopReason: "pending",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		};
		this.output.push({ type: "start", partial: message });
		return message;
	}

	/** Yield to Pi's normal tool pipeline and buffer ACP output for the continuation. */
	yieldTool(toolCall: ToolCall): void {
		if (this.settled) throw new Error("ACP turn has already settled");
		this.finishBlocks();
		const partial = this.message;
		const contentIndex = partial.content.push(toolCall) - 1;
		this.output.push({ type: "toolcall_start", contentIndex, partial });
		this.output.push({ type: "toolcall_end", contentIndex, toolCall, partial });
		partial.stopReason = "toolUse";
		this.output.push({ type: "done", reason: "toolUse", message: partial });
		this.output.end();
		this.output = createAssistantMessageEventStream();
		this.message = this.startMessage();
	}

	/** A peer can signal reasoning without sending any text. */
	startThinking(id: string): void {
		if (this.settled || this.thoughts.has(id) || this.closedThoughts.has(id)) return;
		this.openThought(id);
	}

	private openThought(id: string) {
		const block: ThinkingContent = { type: "thinking", thinking: "" };
		const index = this.message.content.push(block) - 1;
		const entry = { block, index };
		this.thoughts.set(id, entry);
		// Keep the event's block addressable after finishBlocks removes empty transcript entries.
		this.stream.push({ type: "thinking_start", contentIndex: index, partial: { ...this.message } });
		return entry;
	}

	write(id: string, kind: Block["type"], text: string, mode: "append" | "replace"): void {
		if (this.settled) return;
		const partial = this.message;
		// Key entities by (type, id): a thought and an answer may share one messageId.
		if (kind === "text") this.endThinking();
		let entry = kind === "text" ? this.answers.get(id) : this.thoughts.get(id);
		if (kind === "thinking" && mode === "replace") {
			// A v2 snapshot covers the whole ID, even across a tool boundary. Correct
			// completed segments in place without starting another timed interval.
			const closed = this.closedThoughts.get(id) ?? [];
			// Keep unchanged prefixes in their original slots. A rewrite need not
			// share the old boundaries (which may now split a Unicode character).
			for (const part of closed) {
				if (!entry && part === closed.at(-1)) {
					part.thinking = text;
					return;
				}
				if (text.startsWith(part.thinking)) text = text.slice(part.thinking.length);
				else part.thinking = "";
			}
		}
		if (!entry) {
			if (!text) return;
			if (kind === "thinking") {
				entry = this.openThought(id);
			} else {
				const index = partial.content.length;
				entry = { block: { type: kind, text: "" }, index };
				this.answers.set(id, entry);
				partial.content.push(entry.block);
				this.stream.push({ type: "text_start", contentIndex: index, partial });
			}
		}
		const { block, index } = entry;
		const before = block.type === "text" ? block.text : block.thinking;
		const after = mode === "append" ? before + text : text;
		if (after === before) return;
		if (block.type === "text") block.text = after;
		else block.thinking = after;
		// Full updates replace, not append. Pi renders the corrected partial on non-prefix edits.
		const delta = mode === "append" ? text : after.startsWith(before) ? after.slice(before.length) : "";
		this.stream.push({ type: `${kind}_delta`, contentIndex: index, delta, partial });
	}

	private publish(tool: ObservedToolCall, previous?: ObservedToolCall): void {
		if (this.settled) {
			this.onLate(this.owner, tool, previous);
			return;
		}
		this.endThinking();
		const partial = this.message;
		const items = partial.observedTools ?? [];
		partial.observedTools = items.some((t) => t.key === tool.key)
			? items.map((t) => (t.key === tool.key ? tool : t))
			: [...items, tool];
		this.stream.push({ type: "observed_tools", tool, previous, partial: { ...partial } });
	}
	setContext(context: NonNullable<AssistantMessage["contextUsage"]>): void {
		const prior = this.message.contextUsage;
		if (prior?.used === context.used && prior?.size === context.size && prior?.cost === context.cost) {
			// Even counts-only responses must not be mistaken for context occupancy.
			this.message.contextUsage ??= context;
			return;
		}
		this.message.contextUsage = context;
		this.stream.push({ type: "context_usage", context, partial: { ...this.message } });
	}
	settleUsage(usage: Usage, sessionId: string, messageId: string): void {
		if (this.settled || this.charged(sessionId, messageId)) return;
		this.message.usage = usage;
		this.message.workReceipt = { sessionId, messageId };
	}

	endThinking(onlyId?: string): void {
		for (const [id, { block, index }] of this.thoughts) {
			if (onlyId !== undefined && id !== onlyId) continue;
			this.thoughts.delete(id);
			this.stream.push({
				type: "thinking_end",
				contentIndex: index,
				content: block.thinking,
				partial: { ...this.message },
			});
			const closed = this.closedThoughts.get(id) ?? [];
			closed.push(block);
			this.closedThoughts.set(id, closed);
		}
	}

	private finishBlocks(): void {
		this.endThinking();
		for (const { block, index } of this.answers.values()) {
			this.stream.push({ type: "text_end", contentIndex: index, content: block.text, partial: this.message });
		}
		this.answers.clear();
		this.closedThoughts.clear();
		// A snapshot shorter than a closed prefix blanks that segment. The
		// message that remains holds only the thought the peer still stands behind.
		this.message.content = this.message.content.filter(
			(block) => !(block.type === "thinking" && block.thinking === ""),
		) as typeof this.message.content;
	}

	finish(stopReason: string | null | undefined): void {
		if (this.settled) return;
		if (stopReason === "refusal") {
			this.fail("The agent declined to continue.", false);
			return;
		}
		if (stopReason === "cancelled") {
			this.fail("Cancelled", true);
			return;
		}
		this.settled = true;
		// idle ends foreground work even when the stop reason is omitted, null, or unknown.
		this.finishBlocks();
		const reason = stopReason?.startsWith("max_") ? "length" : "stop";
		this.message.stopReason = reason;
		this.stream.push({ type: "done", reason, message: this.message });
		this.stream.end();
	}

	fail(error: unknown, aborted: boolean): void {
		if (this.settled) return;
		this.settled = true;
		this.finishBlocks();
		const reason = aborted ? "aborted" : "error";
		this.message.stopReason = reason;
		this.message.retryable = false;
		this.message.errorMessage = error instanceof Error ? error.message : String(error);
		this.stream.push({ type: "error", reason, error: this.message });
		this.stream.end();
	}
}
