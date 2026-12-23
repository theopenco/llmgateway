import type { Provider } from "@llmgateway/models";

/**
 * Extracts content from streaming data based on provider format
 */
export function extractContent(data: any, provider: Provider): string {
	switch (provider) {
		case "google-ai-studio":
		case "google-vertex":
		case "quartz": {
			const parts = data.candidates?.[0]?.content?.parts ?? [];
			const contentParts = parts.filter((part: any) => !part.thought);
			return contentParts.map((part: any) => part.text).join("") ?? "";
		}
		case "anthropic":
		case "vertex-anthropic":
		case "azure-anthropic":
			if (data.type === "content_block_delta" && data.delta?.text) {
				return data.delta.text;
			} else if (data.delta?.text) {
				return data.delta.text;
			}
			return "";
		default: {
			// OpenAI format. Sum content across every choice so multi-choice
			// streams (n > 1) accumulate into the logging buffer instead of
			// silently dropping indices > 0.
			const choices = Array.isArray(data.choices) ? data.choices : [];
			let combined = "";
			for (const choice of choices) {
				const content = choice?.delta?.content;
				if (typeof content === "string") {
					combined += content;
				}
			}
			return combined;
		}
	}
}

/**
 * Text and refusal together, for token estimates and logs; the API keeps
 * them in separate fields. Content alone (null included) without a refusal.
 */
export function withRefusal(
	content: string,
	refusal: string | null | undefined,
): string;
export function withRefusal(
	content: string | null | undefined,
	refusal: string | null | undefined,
): string | null;
export function withRefusal(
	content: string | null | undefined,
	refusal: string | null | undefined,
): string | null {
	if (!refusal) {
		return content ?? null;
	}
	return content ? `${content}\n\n${refusal}` : refusal;
}

/**
 * Extracts `delta.refusal` text from an OpenAI-format streaming chunk.
 */
export function extractRefusal(data: unknown): string {
	const choices = (data as { choices?: unknown } | null)?.choices;
	if (!Array.isArray(choices)) {
		return "";
	}
	let combined = "";
	for (const choice of choices) {
		const refusal = (choice as { delta?: { refusal?: unknown } } | null)?.delta
			?.refusal;
		if (typeof refusal === "string") {
			combined += refusal;
		}
	}
	return combined;
}
