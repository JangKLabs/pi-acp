/** Also embedded in the standalone HTML viewer, which cannot import Pi modules. */
export const MODEL_PROVIDER_LABELS: ReadonlyMap<string, string> = new Map([
	["acp", "ACPx"],
	["acpx", "ACPx"],
	["acp-v1", "ACPx"],
]);

/** Display only: keep registered provider IDs for selection, settings and session keys. */
export function getModelProviderLabel(provider: string): string {
	return MODEL_PROVIDER_LABELS.get(provider) ?? provider;
}

/** Format a stored provider/model key without splitting slashes inside the model ID. */
export function getModelKeyLabel(key: string): string {
	const slash = key.indexOf("/");
	return slash < 0 ? key : getModelProviderLabel(key.slice(0, slash)) + key.slice(slash);
}
