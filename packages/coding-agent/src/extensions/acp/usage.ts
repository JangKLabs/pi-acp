/** ACP context/cost snapshots are live status, not assistant content or per-response token counts. */
import type { UsageUpdate } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { Usage } from "@earendil-works/pi-ai";
import { replaceControlCharacters, truncateToWidth } from "@earendil-works/pi-tui";
import * as z from "zod/v4";

const tokens = z.number().int().nonnegative();
const work = z.object({
	inputTokens: tokens,
	outputTokens: tokens,
	totalTokens: tokens,
	cachedReadTokens: tokens.nullish(),
	cachedWriteTokens: tokens.nullish(),
	thoughtTokens: tokens.nullish(),
});
const fallback = z.object({ messageId: z.string(), usage: work });
const count = new Intl.NumberFormat("en-US");

/**
 * Pi counts cached tokens apart from input. Most agents do too, but Grok's input includes them. ACP does
 * not say which, so the total decides: it leaves no room for the cached tokens only when input holds them.
 * Thoughts may be part of the output or counted beside it.
 */
function uncachedInput(
	{ inputTokens, outputTokens, totalTokens, thoughtTokens }: z.infer<typeof work>,
	cached: number,
) {
	const rest = totalTokens - inputTokens - outputTokens;
	const included = rest !== cached && (rest === 0 || rest === thoughtTokens) && inputTokens >= cached;
	return included ? inputTokens - cached : inputTokens;
}

export class AcpUsage {
	private used?: number;
	private size?: number;
	private cost?: NonNullable<UsageUpdate["cost"]>;

	private baseline?: NonNullable<UsageUpdate["cost"]>;
	private pending?: z.infer<typeof fallback>;

	begin(): void {
		this.baseline = this.cost;
		this.pending = undefined;
	}

	snapshot() {
		return { used: this.used, size: this.size, cost: this.cost };
	}

	complete(messageId: string, terminal: unknown): Usage | undefined {
		const counts =
			work.safeParse(terminal).data ?? (this.pending?.messageId === messageId ? this.pending.usage : undefined);
		const { cost, baseline } = this;
		const delta =
			cost && baseline && cost.currency === baseline.currency && cost.amount >= baseline.amount
				? { currency: cost.currency, amount: cost.amount - baseline.amount }
				: undefined;
		if (!counts && !delta) return;
		const cacheRead = counts?.cachedReadTokens ?? 0;
		const cacheWrite = counts?.cachedWriteTokens ?? 0;
		return {
			input: counts ? uncachedInput(counts, cacheRead + cacheWrite) : 0,
			output: counts?.outputTokens ?? 0,
			cacheRead,
			cacheWrite,
			totalTokens: counts?.totalTokens ?? 0,
			thoughtTokens: counts?.thoughtTokens ?? undefined,
			workCost: delta,
			cost: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				total: delta?.currency === "USD" ? delta.amount : 0,
			},
		};
	}

	update({ used, size, cost, _meta }: UsageUpdate, receipt?: string): string | undefined {
		const record = fallback.safeParse(_meta?.["roger/workUsage"]).data;
		if (record && record.messageId === receipt) this.pending = record;
		if (
			cost !== undefined &&
			(!cost || cost.currency !== this.baseline?.currency || cost.amount < this.baseline.amount)
		)
			this.baseline = undefined;
		// ACP2 sends patches: omission keeps a field, explicit null clears it.
		if (used !== undefined) this.used = used ?? undefined;
		if (size !== undefined) this.size = size ?? undefined;
		if (cost !== undefined) this.cost = cost ?? undefined;
		const parts: string[] = [];
		if (this.used !== undefined) {
			const limit = this.size === undefined ? "" : ` / ${count.format(this.size)}`;
			parts.push(`context ${count.format(this.used)}${limit} tokens`);
		} else if (this.size !== undefined) {
			parts.push(`context window ${count.format(this.size)} tokens`);
		}
		if (this.cost) {
			const currency = truncateToWidth(replaceControlCharacters(this.cost.currency), 12);
			parts.push(`session cost ${this.cost.amount} ${currency}`);
		}
		return parts.length > 0 ? `ACP · ${parts.join(" · ")}` : undefined;
	}
}
