export function areExperimentalFeaturesEnabled(): boolean {
	return process.env.PI_ACP_EXPERIMENTAL === "1";
}
