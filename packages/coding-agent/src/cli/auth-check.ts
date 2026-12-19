import type { CredentialStore } from "@earendil-works/pi-ai";
import { createEventBus } from "../core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../core/extensions/loader.ts";
import { resolveCliModel } from "../core/model-resolver.ts";
import { ModelRuntime } from "../core/model-runtime.ts";
import { InMemoryCodingAgentModelsStore } from "../core/models-store.ts";
import acp from "../extensions/acp/index.ts";
import { acpV1 } from "../extensions/acp/v1.ts";
import { acpV2 } from "../extensions/acp/v2.ts";
import roger from "../extensions/roger/index.ts";
import type { Args } from "./args.ts";
import { AuthCommandError, getAuthCredential, validateAuthCommandArgs } from "./auth-command.ts";

export type AuthCheckStatus = "ready" | "not_ready" | "invalid";
export type AuthCheckReason =
	| "model_not_found"
	| "provider_not_found"
	| "credentials_not_configured"
	| "credential_not_available"
	| "invalid_state";

export interface AuthCheckResult {
	status: AuthCheckStatus;
	provider: string;
	reason?: AuthCheckReason;
	authType?: "api_key" | "oauth";
}

/** Check exact startup routes, not fuzzy matches or the CLI's custom model fallback.
 * Only the built-in factories run: no project extensions, session start, probes or donor login. */
async function checkAcpModel(provider: string, id: string): Promise<AuthCheckResult> {
	const runtime = createExtensionRuntime();
	// Direct agent IDs cannot contain a slash; Roger keys start with <target>/.
	await loadExtensionFromFactory(id.includes("/") ? roger : acp, process.cwd(), createEventBus(), runtime);
	const found = runtime.pendingVirtualModelRegistrations.some(
		({ definition }) => definition.provider === provider && definition.id === id,
	);
	return found ? { status: "ready", provider } : { status: "not_ready", provider, reason: "model_not_found" };
}

export async function checkProviderAuth(
	args: Args,
	modelRuntime: ModelRuntime,
	options: { refresh: boolean } = { refresh: false },
): Promise<AuthCheckResult> {
	const { provider: cliProvider, model: cliModel } = validateAuthCommandArgs(args, "check");
	let provider = cliProvider;
	if (cliModel) {
		const prefix = cliProvider ?? cliModel.split("/", 1)[0];
		if (
			(cliProvider || cliModel.includes("/")) &&
			(prefix === acpV2.provider || acpV2.legacyProviders?.includes(prefix) || prefix === acpV1.provider) &&
			!modelRuntime.getProvider(prefix)
		) {
			const id = cliModel.startsWith(`${prefix}/`) ? cliModel.slice(prefix.length + 1) : cliModel;
			return checkAcpModel(prefix, id);
		}
		const resolved = resolveCliModel({ cliProvider, cliModel, modelRuntime });
		if (resolved.error || !resolved.model) {
			throw new AuthCommandError(resolved.error ?? `Unable to resolve model "${cliModel}"`);
		}
		provider = resolved.model.provider;
	}
	if (!provider) throw new AuthCommandError("Unable to resolve an auth provider");
	if (modelRuntime.getError()) {
		return { status: "invalid", provider, reason: "invalid_state" };
	}
	if (!modelRuntime.getProvider(provider)) {
		return { status: "not_ready", provider, reason: "provider_not_found" };
	}
	try {
		const auth = await modelRuntime.checkAuth(provider);
		if (!auth) return { status: "not_ready", provider, reason: "credentials_not_configured" };
		if (options.refresh && !(await modelRuntime.getAuth(provider))) {
			return { status: "not_ready", provider, reason: "credentials_not_configured" };
		}
		return { status: "ready", provider, authType: auth.type };
	} catch {
		return { status: "invalid", provider, reason: "invalid_state" };
	}
}

export async function getProviderCredential(
	providerId: string,
	modelRuntime: ModelRuntime,
	credentials: CredentialStore,
	options: { refresh: boolean },
): Promise<string | undefined> {
	// A keyless ACP route has no Pi provider credential, even if an old entry remains on disk.
	if (!modelRuntime.getProvider(providerId)) return undefined;
	const credential = await credentials.read(providerId);
	if (!options.refresh && credential?.type === "oauth") return credential.access;
	return getAuthCredential(await modelRuntime.getAuth(providerId));
}

export async function createAuthCheckModelRuntime(credentials: CredentialStore): Promise<ModelRuntime> {
	return ModelRuntime.create({
		credentials,
		modelsStore: new InMemoryCodingAgentModelsStore(),
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
}
