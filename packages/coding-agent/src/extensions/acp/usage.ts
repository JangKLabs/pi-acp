/** ACP context/cost snapshots are live status, not assistant content or per-response token counts. */
import type { UsageUpdate } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { replaceControlCharacters, truncateToWidth } from "@earendil-works/pi-tui";

const count = new Intl.NumberFormat("en-US");

export class AcpUsage {
	private used?: number;
	private size?: number;
	private cost?: NonNullable<UsageUpdate["cost"]>;

	update({ used, size, cost }: UsageUpdate): string | undefined {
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
