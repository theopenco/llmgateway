import { assertResponseOk } from "@/api/errors";
import { gatewayFetch } from "@/api/gateway-fetch";
import { xhrStreamFetch } from "@/api/xhr-stream";
import { config } from "@/config";

import { LOUNGE_SOURCE } from "@llmgateway/shared/lounge-source";

import { ensureGatewayKey } from "./gateway-key";
import { parseDelta } from "./sse";

import type { CompletionDelta } from "./sse";
import type { TurnOptions } from "@/api/reply";
import type { ChatSettings } from "@/lib/preferences";

export { clearGatewayKey, ensureGatewayKey } from "./gateway-key";

export interface Message {
	role: "user" | "assistant" | "system";
	content:
		| string
		| Array<
				| { type: "text"; text: string }
				| { type: "image_url"; image_url: { url: string } }
				| { type: "input_audio"; input_audio: { data: string; format: string } }
				| { type: "file"; file: { filename: string; file_data: string } }
		  >;
}

export async function streamCompletion({
	projectId,
	model,
	messages,
	signal,
	onDelta,
	settings,
	options,
	requestId,
}: {
	projectId: string;
	model: string;
	messages: Message[];
	signal: AbortSignal;
	onDelta: (delta: CompletionDelta) => void;
	settings?: ChatSettings;
	options?: TurnOptions;
	/** Names the request in the gateway's log, so a report can find it. */
	requestId?: string;
}): Promise<void> {
	const token = await ensureGatewayKey(projectId);
	if (signal.aborted) {
		throw new Error("Response stopped.");
	}
	const send = gatewayFetch(
		projectId,
		xhrStreamFetch((payload) => {
			const delta = parseDelta(payload);
			if (delta) {
				onDelta(delta);
			}
		}),
	);
	const response = await send(
		new Request(`${config.gatewayUrl}/chat/completions`, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json",
				"x-source": LOUNGE_SOURCE,
				...(model.includes("/") && { "x-no-fallback": "true" }),
				...(requestId && { "x-request-id": requestId }),
			},
			signal,
			body: JSON.stringify({
				model,
				messages,
				stream: true,
				stream_options: { include_usage: true },
				...(options?.fast && { service_tier: "priority" }),
				temperature: settings?.temperature,
				max_tokens: settings?.maxTokens,
				...(settings?.reasoningEffort &&
					settings.reasoningEffort !== "auto" && {
						reasoning_effort: settings.reasoningEffort,
					}),
				...(settings?.webSearch && { web_search: true }),
			}),
		}),
	);
	await assertResponseOk(response);
}
