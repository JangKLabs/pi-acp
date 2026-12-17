/** Reviewable ACP form UI built from Pi's abortable selector and input dialogs. */
import {
	type ElicitationContentValue,
	ElicitationPropertySchema,
	type ElicitationSchema,
	MultiSelectItems,
	RequestError,
} from "@agentclientprotocol/sdk/unstable";
import { compile, type Validator } from "@earendil-works/pi-schema";
import { formats } from "@earendil-works/pi-schema/formats";
import { replaceControlCharacters, truncateToWidth } from "@earendil-works/pi-tui";
import type { ExtensionUIContext } from "../../core/extensions/types.ts";

export type FormReply =
	| { action: "accept"; content: Record<string, ElicitationContentValue> }
	| { action: "decline" }
	| { action: "cancel" };

type Choice = { label: string; value: string | boolean };
type Field = {
	key: string;
	label: string;
	description?: string | null;
	required: boolean;
	validator: Validator;
	defaultValue?: ElicitationContentValue | null;
} & ({ kind: "string" | "number" } | { kind: "single" | "multiple"; choices: Choice[] });

export async function showForm(
	ui: ExtensionUIContext,
	agent: string,
	message: string,
	schema: ElicitationSchema,
	signal: AbortSignal,
): Promise<FormReply> {
	if (signal.aborted) return { action: "cancel" };
	const fields = parseFields(schema);
	const answers = new Map<string, ElicitationContentValue>();
	for (const field of fields) {
		if (field.defaultValue != null && field.validator.check(field.defaultValue))
			answers.set(field.key, field.defaultValue);
	}
	const heading = [`ACP form · ${replaceControlCharacters(agent)}`, message, schema.title, schema.description]
		.filter((line): line is string => !!line)
		.map(replaceControlCharacters)
		.join("\n");
	let warning: string | undefined;
	while (!signal.aborted) {
		const entries = fields.map(
			(field, i) => `${i + 1}. ${field.label}${field.required ? " *" : ""}: ${preview(answers.get(field.key))}`,
		);
		const action = await ui.select(
			[heading, warning].filter(Boolean).join("\n"),
			[...entries, "Submit", "Decline", "Cancel"],
			{ signal },
		);
		if (signal.aborted || action === undefined || action === "Cancel") break;
		if (action === "Decline") return { action: "decline" };
		if (action === "Submit") {
			const missing = fields.find((field) => field.required && !answers.has(field.key));
			if (!missing) return { action: "accept", content: Object.fromEntries(answers) };
			warning = `Required: ${missing.label}`;
			continue;
		}
		const field = fields[entries.indexOf(action)];
		if (!field) break;
		const answer = await editField(ui, heading, field, answers.get(field.key), signal);
		if (answer === undefined) continue;
		if (answer === null) answers.delete(field.key);
		else answers.set(field.key, answer);
		warning = undefined;
	}
	return { action: "cancel" };
}

function preview(value: ElicitationContentValue | undefined): string {
	if (value === undefined) return "unanswered";
	const text = Array.isArray(value)
		? value.map((item) => JSON.stringify(item)).join(", ") || "(none)"
		: JSON.stringify(value);
	return truncateToWidth(replaceControlCharacters(text), 160);
}

async function editField(
	ui: ExtensionUIContext,
	heading: string,
	field: Field,
	previous: ElicitationContentValue | undefined,
	signal: AbortSignal,
): Promise<ElicitationContentValue | null | undefined> {
	const description = field.description && replaceControlCharacters(field.description);
	const title = [heading, `${field.label}${field.required ? " (required)" : ""}`, description]
		.filter(Boolean)
		.join("\n");
	let error: string | undefined;
	const selected = new Set(Array.isArray(previous) ? previous : []);
	while (!signal.aborted) {
		const prompt = error ? `${title}\n${error}` : title;
		let value: ElicitationContentValue;
		switch (field.kind) {
			case "string":
			case "number": {
				const current = previous === undefined ? "" : `\nCurrent: ${preview(previous)}`;
				const hint = field.required ? "" : "\nLeave blank to omit this field.";
				const raw = await ui.input(`${prompt}${current}${hint}`, undefined, { signal });
				if (signal.aborted || raw === undefined) return undefined;
				if (!field.required && raw === "") return null;
				value = field.kind === "string" ? raw : raw.trim() === "" ? NaN : Number(raw);
				break;
			}
			case "single":
			case "multiple": {
				const options = field.choices.map(({ label, value }, i) => {
					const mark = field.kind === "multiple" ? (selected.has(String(value)) ? "[x] " : "[ ] ") : "";
					return `${i + 1}. ${mark}${label}`;
				});
				const actions = [
					...options,
					...(field.kind === "multiple" ? ["Done"] : []),
					...(!field.required ? ["Omit field"] : []),
				];
				const choice = await ui.select(prompt, actions, { signal });
				if (signal.aborted || choice === undefined) return undefined;
				if (choice === "Omit field") return null;
				if (choice === "Done") value = [...selected];
				else {
					const option = field.choices[options.indexOf(choice)];
					if (!option) return undefined;
					if (field.kind === "multiple") {
						const item = String(option.value);
						if (!selected.delete(item)) selected.add(item);
						error = undefined;
						continue;
					}
					value = option.value;
				}
				break;
			}
		}
		if (field.validator.check(value)) return value;
		error = `Invalid answer: ${field.validator
			.errors(value)
			.map(({ message }) => message)
			.join("; ")}`;
	}
}

function parseFields(schema: ElicitationSchema): Field[] {
	const fields: Field[] = [];
	const required = new Set(schema.required ?? []);
	for (const [key, property] of Object.entries(schema.properties ?? {})) {
		const isRequired = required.delete(key);
		const known =
			ElicitationPropertySchema.isString(property) ||
			ElicitationPropertySchema.isBoolean(property) ||
			ElicitationPropertySchema.isArray(property) ||
			ElicitationPropertySchema.isNumber(property) ||
			ElicitationPropertySchema.isInteger(property);
		if (!known) {
			if (isRequired) throw RequestError.invalidParams(undefined, "Pi cannot render a required form field");
			continue;
		}
		const label = replaceControlCharacters(property.title || key) || "(unnamed field)";
		const { description, default: defaultValue } = property;
		const common = { key, label, description, required: isRequired, defaultValue };
		const badSchema = () => RequestError.invalidParams(undefined, `Invalid or unsupported schema for ${label}`);
		switch (property.type) {
			case "string": {
				// The v1 pattern is agent-supplied executable regex. Do not run it on the TUI thread.
				if (property.pattern != null || (property.enum != null && property.oneOf != null)) throw badSchema();
				const format = property.format ?? "";
				const choices =
					property.oneOf?.map(({ const: value, title, description }) => ({
						value,
						label: choiceLabel(title, description),
					})) ?? property.enum?.map((value) => ({ value, label: choiceLabel(value) }));
				if (choices?.length === 0 || (property.minLength ?? 0) > (property.maxLength ?? Infinity))
					throw badSchema();
				const validator = compile(
					{
						type: "string",
						minLength: property.minLength ?? 0,
						maxLength: property.maxLength ?? undefined,
						format,
						enum: choices?.map((choice) => choice.value),
					},
					{
						formats: {
							email: formats.email!,
							uri: formats.uri!,
							date: formats.date!,
							"date-time": formats["date-time"]!,
						},
					},
				);
				fields.push(
					choices ? { ...common, kind: "single", choices, validator } : { ...common, kind: "string", validator },
				);
				break;
			}
			case "array": {
				const { items } = property;
				const choices = MultiSelectItems.isString(items)
					? items.enum.map((value) => ({ value, label: choiceLabel(value) }))
					: MultiSelectItems.isTitled(items)
						? items.anyOf.map(({ const: value, title, description }) => ({
								value,
								label: choiceLabel(title, description),
							}))
						: undefined;
				if (
					!choices?.length ||
					(property.minItems ?? 0) >
						Math.min(property.maxItems ?? Infinity, new Set(choices.map((choice) => choice.value)).size)
				)
					throw badSchema();
				const validator = compile({
					type: "array",
					items: { type: "string", enum: choices.map((choice) => choice.value) },
					uniqueItems: true,
					minItems: property.minItems ?? 0,
					maxItems: property.maxItems ?? undefined,
				});
				fields.push({ ...common, kind: "multiple", choices, validator });
				break;
			}
			case "integer":
			case "number": {
				if ((property.minimum ?? -Infinity) > (property.maximum ?? Infinity)) throw badSchema();
				const validator = compile({
					type: property.type,
					minimum: property.minimum ?? undefined,
					maximum: property.maximum ?? undefined,
				});
				fields.push({ ...common, kind: "number", validator });
				break;
			}
			case "boolean":
				fields.push({
					...common,
					kind: "single",
					choices: [
						{ label: "Yes", value: true },
						{ label: "No", value: false },
					],
					validator: compile({ type: "boolean" }),
				});
		}
	}
	if (required.size > 0) throw RequestError.invalidParams(undefined, "Form requires an undeclared field");
	return fields;
}

function choiceLabel(title: string, description?: string | null): string {
	return replaceControlCharacters(title || '""') + (description ? ` · ${replaceControlCharacters(description)}` : "");
}
