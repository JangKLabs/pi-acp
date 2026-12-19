import type { SendRequestOptions } from "@agentclientprotocol/sdk";
import { type ClientContext, SessionConfigOption } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { AcpSessionOptions } from "./connection.ts";

type ConfigOptions = SessionConfigOption[] | null | undefined;

/** Keep the peer's advertised choices and readbacks together for one ACP session. */
export class AcpSessionSelectors {
	private readonly agent: ClientContext;
	private readonly sessionId: string;
	private options: ConfigOptions;
	private selectedModel?: string;

	constructor(agent: ClientContext, sessionId: string, options: ConfigOptions) {
		this.agent = agent;
		this.sessionId = sessionId;
		this.options = options;
	}

	update(options: ConfigOptions): void {
		this.options = options;
	}

	async selectModel(id: string, options: SendRequestOptions): Promise<void> {
		const model = this.selector("model");
		// A route may pin no model while the guest offers none to choose from.
		if (!model) {
			if (id === "default") return;
			throw new Error("ACPv2 agent did not provide a model selector");
		}
		if (model.currentValue !== id) {
			await this.set(model.configId, id, options);
			if (
				!this.options?.some(
					(o) => o.configId === model.configId && SessionConfigOption.isSelect(o) && o.currentValue === id,
				)
			)
				throw new Error(`ACPv2 agent did not select ${id}`);
		}
		this.selectedModel = id;
	}

	async configure(config: NonNullable<AcpSessionOptions["config"]>, options: SendRequestOptions): Promise<void> {
		this.checkModel();
		// A mode change can reset reasoning defaults or replace the available levels.
		for (const key of ["mode", "thought_level", "speed"] as const) {
			const value = config[key];
			if (value === undefined) continue;
			const selector = this.selector(key);
			if (
				!selector ||
				selector.configId === "model" ||
				selector.configId === this.selector("model")?.configId ||
				!selector.options.some((entry) =>
					"value" in entry ? entry.value === value : entry.options.some((choice) => choice.value === value),
				)
			)
				throw new Error(`ACPv2 ${key}: ${JSON.stringify(value)} is not offered`);
			if (selector.currentValue === value) continue;
			await this.set(selector.configId, value, options);
			this.confirm(key, value);
			this.checkModel();
		}
		// The last reply can also replace a choice we already applied, speed after the others included.
		if (config.mode !== undefined) this.confirm("mode", config.mode);
		if (config.thought_level !== undefined) this.confirm("thought_level", config.thought_level);
	}

	private selector(category: string) {
		const option = this.options?.find((entry) => (entry.category ?? entry.configId) === category);
		return option && SessionConfigOption.isSelect(option) ? option : undefined;
	}

	private async set(configId: string, value: string, options: SendRequestOptions): Promise<void> {
		const result = await this.agent.request(
			"session/set_config_option",
			{ sessionId: this.sessionId, configId, type: "id", value },
			options,
		);
		this.options = result.configOptions;
	}

	private confirm(key: string, value: string): void {
		if (this.selector(key)?.currentValue !== value)
			throw new Error(`ACPv2 ${key}: peer did not confirm ${JSON.stringify(value)}`);
	}

	private checkModel(): void {
		if (this.selectedModel !== undefined && this.selector("model")?.currentValue !== this.selectedModel)
			throw new Error("ACPv2 session options no longer match the selected model");
	}
}
