/**
 * Tool wrappers for extension-registered tools.
 *
 * These wrappers only adapt tool execution so extension tools receive the runner context.
 * Tool call and tool result interception is handled by AgentSession via agent-core hooks.
 */

import type { AgentTool } from "@earendil-works/pi-agent-core";
import { wrapToolDefinition } from "../tools/tool-definition-wrapper.ts";
import type { ExtensionRunner } from "./runner.ts";
import type { RegisteredTool } from "./types.ts";

/**
 * Wrap a RegisteredTool into an AgentTool.
 * Uses the runner's createToolContext() for consistent context across tools and event handlers.
 */
export function wrapRegisteredTool(registeredTool: RegisteredTool, runner: ExtensionRunner): AgentTool {
	const tool = wrapToolDefinition(registeredTool.definition, (toolCallId, signal) =>
		runner.createToolContext(toolCallId, signal),
	);
	return {
		...tool,
		execute: async (toolCallId, params, signal, onUpdate) => {
			const own = runner.toolCallSignal(toolCallId);
			if (!own) return tool.execute(toolCallId, params, signal, onUpdate);
			const why = () => (own.reason instanceof Error ? own.reason.message : "This call was stopped.");
			if (own.aborted) throw new Error(`${why()} It was stopped before it began.`);
			const either = signal ? AbortSignal.any([signal, own]) : own;
			try {
				const result = await tool.execute(toolCallId, params, either, onUpdate);
				if (!own.aborted) return result;
				// The tool ended by itself, or keeps running elsewhere and says so in its own result.
				return { ...result, content: [...result.content, { type: "text", text: why() }] };
			} catch (error) {
				if (!own.aborted) throw error;
				const message = error instanceof Error ? error.message : String(error);
				throw new Error(`${message}\n\n${why()} It was stopped.`);
			}
		},
	};
}

/**
 * Wrap all registered tools into AgentTools.
 * Uses the runner's createToolContext() for consistent context across tools and event handlers.
 */
export function wrapRegisteredTools(registeredTools: RegisteredTool[], runner: ExtensionRunner): AgentTool[] {
	return registeredTools.map((tool) => wrapRegisteredTool(tool, runner));
}
