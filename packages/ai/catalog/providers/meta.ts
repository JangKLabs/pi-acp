import type { OpenAIResponsesCompat } from "../../src/types.ts";
import { defineProvider, modelsDevModels, withInputLimits } from "../define.ts";

const BASE_URL = "https://api.meta.ai/v1";
const META_RESPONSES_COMPAT: OpenAIResponsesCompat = {
	supportsLongCacheRetention: false,
	supportsStrictMode: false,
	supportsMidConvoSystemMessages: true,
	supportsToolSearch: true,
};

export default defineProvider({
	id: "meta",
	models: (ctx) =>
		modelsDevModels(ctx, "meta", {
			api: "openai-responses",
			baseUrl: BASE_URL,
			compat: META_RESPONSES_COMPAT,
			defaultContextWindow: 1007997,
			defaultMaxTokens: 128000,
		}),
	finalize: (model) => {
		withInputLimits(model, { images: { maxPerRequest: 50 } });
	},
});
