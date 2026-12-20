import { isUpstreamFailure } from "@/lib/upstream-finish-reason.js";

import { bufferedSseData, getStreamError } from "./extract-sse-event-data.js";

import type { ToolCall } from "./types.js";

interface Choice {
	content: string;
	refusal: string;
	reasoning: string;
	tools: Map<number, Omit<ToolCall, "index">>;
	finishReason: string | null;
}

export function collapseChatSse(text: string) {
	const choices = new Map<number, Choice>();
	let id = "";
	let model = "";
	let created = 0;
	let usage: unknown;
	let error: unknown;
	for (const payload of bufferedSseData(text)) {
		let chunk;
		try {
			chunk = JSON.parse(payload);
		} catch {
			error ??= {
				type: "upstream_error",
				code: "invalid_stream_chunk",
				message: "Invalid JSON in upstream stream",
			};
			continue;
		}
		if (!chunk || typeof chunk !== "object") {
			continue;
		}
		id ||= chunk.id ?? "";
		model ||= chunk.model ?? "";
		created ||= chunk.created ?? 0;
		usage = chunk.usage ?? usage;
		error ??=
			getStreamError(chunk) ??
			(chunk.error || chunk.response?.error || undefined);
		const parts =
			Array.isArray(chunk.choices) && chunk.choices.length > 0
				? chunk.choices
				: chunk.finish_reason || chunk.delta
					? [chunk]
					: [];
		for (const [position, part] of parts.entries()) {
			const index = part?.index ?? position;
			const choice: Choice = choices.get(index) ?? {
				content: "",
				refusal: "",
				reasoning: "",
				tools: new Map(),
				finishReason: null,
			};
			choices.set(index, choice);
			if (isUpstreamFailure(choice.finishReason)) {
				continue;
			}
			const delta = part?.delta;
			choice.content += delta?.content ?? "";
			choice.refusal += typeof delta?.refusal === "string" ? delta.refusal : "";
			choice.reasoning += delta?.reasoning ?? delta?.reasoning_content ?? "";
			choice.finishReason = part?.finish_reason ?? choice.finishReason;
			for (const tc of delta?.tool_calls ?? []) {
				const toolIndex = tc.index ?? 0;
				const call: Omit<ToolCall, "index"> = choice.tools.get(toolIndex) ?? {
					id: "",
					type: "function",
					function: { name: "", arguments: "" },
				};
				call.id = tc.id ?? call.id;
				call.function.name = tc.function?.name ?? call.function.name;
				call.function.arguments += tc.function?.arguments ?? "";
				choice.tools.set(toolIndex, call);
			}
		}
	}
	return {
		id,
		model,
		created,
		object: "chat.completion",
		choices: [...choices]
			.sort(([a], [b]) => a - b)
			.map(([index, choice]) => ({
				index,
				message: {
					role: "assistant",
					content: choice.content || null,
					...(choice.refusal && { refusal: choice.refusal }),
					...(choice.reasoning && { reasoning: choice.reasoning }),
					...(choice.tools.size > 0 && {
						tool_calls: [...choice.tools]
							.sort(([a], [b]) => a - b)
							.map(([, tool]) => tool),
					}),
				},
				finish_reason:
					choice.finishReason ??
					(choice.content.trim() ||
					choice.refusal.trim() ||
					choice.reasoning.trim() ||
					choice.tools.size
						? "stop"
						: null),
			})),
		...(usage ? { usage } : {}),
		...(error ? { error } : {}),
	};
}
