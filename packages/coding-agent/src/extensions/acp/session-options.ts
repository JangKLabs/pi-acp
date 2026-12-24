import type { SendRequestOptions } from "@agentclientprotocol/sdk";
import { type ClientContext, SessionConfigOption } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { THINKING_LEVEL_OPTIONS } from "../../core/defaults.ts";
import type { AcpSessionOptions } from "./connection.ts";

type ConfigOptions = SessionConfigOption[] | null | undefined;
type ConfigValue = { type: "id"; value: string } | { type: "boolean"; value: boolean };

/** The SDK's frozen wire format has no tag on grouped versus flat entries. */
export function selectChoices(option: NonNullable<ReturnType<AcpSessionSelectors["selector"]>>) {
	return option.options.flatMap((entry) => ("value" in entry ? [entry] : entry.options));
}

/** Common values of boolean-like speed selectors. */
const fastValues: Record<string, boolean> = { true: true, fast: true, on: true, false: false, off: false };

/** A single route can follow the agent's model instead of naming one. */
export interface AcpEfforts {
	pending?: ModelThinkingLevel;
	byModel: Map<string | undefined, string>;
}

/** Keep the peer's advertised choices and readbacks together for one ACP session. */
export class AcpSessionSelectors {
	private readonly agent: ClientContext;
	private readonly sessionId: string;
	private options: ConfigOptions;
	private selectedModel?: string;
	private efforts = new Map<string | undefined, string>();
	private projection?: { levels: ModelThinkingLevel[]; nativeLevel?: string };

	constructor(agent: ClientContext, sessionId: string, options: ConfigOptions) {
		this.agent = agent;
		this.sessionId = sessionId;
		this.options = options;
	}

	update(options: ConfigOptions): void {
		this.options = options;
		this.projection = undefined;
	}

	get liveThinking() {
		if (this.projection) return this.projection;
		const option = this.selector("thought_level");
		if (!option) return undefined;
		const choices = selectChoices(option);
		const levels = THINKING_LEVEL_OPTIONS.filter((level) => choices.some((c) => c.value === level));
		const nativeLevel = levels.some((level) => level === option.currentValue) ? undefined : option.currentValue;
		this.projection = { levels, nativeLevel };
		return this.projection;
	}

	/** Bind a cold choice only after the model setter has confirmed the native ID. */
	bindEfforts(choices: AcpEfforts): void {
		this.efforts = choices.byModel;
		if (choices.pending !== undefined) {
			this.chosenEffort = choices.pending;
			choices.pending = undefined;
		}
	}

	/** A donor on "default" has no level set: the one Pi shows applies, as for any other model. */
	adoptEffort(shown: ModelThinkingLevel): void {
		const option = this.selector("thought_level");
		if (option?.currentValue !== "default" || this.efforts.has(this.selector("model")?.currentValue)) return;
		if (selectChoices(option).some((choice) => choice.value === shown)) this.chosenEffort = shown;
	}

	get chosenEffort(): string | undefined {
		// A Pi default clamped to an earlier catalog must not replace a native-only level.
		return this.efforts.get(this.selector("model")?.currentValue) ?? this.liveThinking?.nativeLevel;
	}

	set chosenEffort(value: string) {
		this.efforts.set(this.selector("model")?.currentValue, value);
	}

	async selectModel(id: string, options: SendRequestOptions): Promise<void> {
		const model = this.selector("model");
		// A route may pin no model while the guest offers none to choose from.
		if (!model) {
			if (id === "default") return;
			throw new Error("ACPv2 agent did not provide a model selector");
		}
		if (model.currentValue !== id) {
			await this.set(model.configId, { type: "id", value: id }, options);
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
		for (const key of ["mode", "thought_level"] as const) {
			const value = config[key];
			if (value === undefined) continue;
			const selector = this.selector(key);
			if (
				!selector ||
				selector.configId === "model" ||
				selector.configId === this.selector("model")?.configId ||
				!selectChoices(selector).some((choice) => choice.value === value)
			)
				throw new Error(`ACPv2 ${key}: ${JSON.stringify(value)} is not offered`);
			if (selector.currentValue === value) continue;
			await this.set(selector.configId, { type: "id", value }, options);
			this.confirm(key, value);
			this.checkModel();
		}
		if (config.speed !== undefined) await this.setSpeed(config.speed, options);
		// The last reply can also replace a choice we already applied, speed after the others included.
		if (config.mode !== undefined) this.confirm("mode", config.mode);
		if (config.thought_level !== undefined) this.confirm("thought_level", config.thought_level);
	}

	/** Fast mode is a boolean on some peers and a two-value select on others; either way read the value back. */
	private async setSpeed(speed: string | boolean, options: SendRequestOptions): Promise<void> {
		const selector =
			this.options?.find((entry) => (entry.category ?? entry.configId) === "speed") ??
			this.options?.find((entry) => entry.configId === "speed");
		if (!selector) throw new Error("ACPv2 speed is not offered");
		const wanted = typeof speed === "boolean" ? speed : fastValues[speed.toLowerCase()];
		if (SessionConfigOption.isBoolean(selector)) {
			if (wanted === undefined) throw new Error(`ACPv2 speed: ${JSON.stringify(speed)} is not a fast-mode value`);
			if (selector.currentValue === wanted) return;
			await this.set(selector.configId, { type: "boolean", value: wanted }, options);
			const current = this.options?.find((entry) => entry.configId === selector.configId);
			if (!current || !SessionConfigOption.isBoolean(current) || current.currentValue !== wanted)
				throw new Error(`ACPv2 speed: peer did not confirm ${wanted}`);
			return;
		}
		if (!SessionConfigOption.isSelect(selector)) throw new Error("ACPv2 speed is not a choice");
		const choices = selectChoices(selector);
		const value =
			choices.find((entry) => entry.value === speed) ??
			choices.find((entry) => wanted !== undefined && fastValues[entry.value] === wanted);
		if (!value && wanted === undefined)
			throw new Error(`ACPv2 speed: ${JSON.stringify(speed)} is not a fast-mode value`);
		if (!value) throw new Error(`ACPv2 speed: ${JSON.stringify(speed)} is not offered`);
		if (selector.currentValue === value.value) return;
		await this.set(selector.configId, { type: "id", value: value.value }, options);
		this.confirm("speed", value.value);
	}

	selector(category: string) {
		const option = this.options?.find((entry) => (entry.category ?? entry.configId) === category);
		return option && SessionConfigOption.isSelect(option) ? option : undefined;
	}

	private async set(configId: string, value: ConfigValue, options: SendRequestOptions): Promise<void> {
		const result = await this.agent.request(
			"session/set_config_option",
			{ sessionId: this.sessionId, configId, ...value },
			options,
		);
		this.update(result.configOptions);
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
