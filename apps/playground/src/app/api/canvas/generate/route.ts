import { streamText } from "ai";

import { canvasStreamFailure } from "@/lib/canvas-stream";
import { describeGatewayError } from "@/lib/gateway-error";
import { getUser } from "@/lib/getUser";
import { DEFAULT_CANVAS_MODEL } from "@/lib/model-preferences";
import { missingKeyMessage, resolvePlaygroundKey } from "@/lib/playground-key";
import { readJsonBody } from "@/lib/read-json-body";

import { createLLMGateway } from "@llmgateway/ai-sdk-provider";
import { catalog } from "@llmgateway/canvas/catalog";
import { deferDownloadsToGateway } from "@llmgateway/shared/ai-sdk-download";
import { forwardedIpHeaders } from "@llmgateway/shared/client-ip";
import { getGatewayApiBaseUrl } from "@llmgateway/shared/gateway-url";
import { LOUNGE_SOURCE } from "@llmgateway/shared/lounge-source";

export const maxDuration = 300;

interface CanvasGenerateBody {
	prompt: string;
	model?: string;
}

export async function POST(req: Request) {
	const bodyPromise = readJsonBody<CanvasGenerateBody>(req);
	const user = await getUser();

	if (!user) {
		return new Response(JSON.stringify({ error: "Unauthorized" }), {
			status: 401,
		});
	}

	const bodyResult = await bodyPromise;
	if (!bodyResult.ok) {
		return new Response(JSON.stringify({ error: "Invalid JSON" }), {
			status: 400,
		});
	}
	const body = bodyResult.body;
	const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
	const model = typeof body.model === "string" ? body.model.trim() : undefined;
	const systemPrompt = catalog.prompt();

	if (!prompt) {
		return new Response(JSON.stringify({ error: "Missing prompt" }), {
			status: 400,
		});
	}

	const headerApiKey = req.headers.get("x-llmgateway-key")?.trim() || undefined;

	const finalApiKey = headerApiKey || (await resolvePlaygroundKey(req));

	if (!finalApiKey) {
		return new Response(JSON.stringify({ error: missingKeyMessage(req) }), {
			status: 400,
		});
	}

	const llmgateway = createLLMGateway({
		apiKey: finalApiKey,
		baseURL: getGatewayApiBaseUrl(),
		headers: {
			...forwardedIpHeaders(req.headers),
			"x-source": LOUNGE_SOURCE,
		},
	});

	const selectedModel = model || DEFAULT_CANVAS_MODEL;

	const result = streamText({
		experimental_download: deferDownloadsToGateway,
		model: llmgateway.chat(
			selectedModel as Parameters<typeof llmgateway.chat>[0],
		),
		instructions: systemPrompt,
		messages: [{ role: "user", content: prompt }],
		abortSignal: req.signal,
	});

	// A plain text stream has no error channel, so a failed generation used to
	// arrive as an empty 200. Wait for the first text: a failure before it is
	// answered with its status and message, and no text at all is an error.
	const parts = result.fullStream[Symbol.asyncIterator]();
	let firstText = "";
	while (!firstText) {
		const { done, value } = await parts.next();
		if (done) {
			return Response.json(
				{
					error:
						"The model returned an empty canvas. Try again or pick another model.",
				},
				{ status: 502 },
			);
		}
		if (value.type === "error") {
			const { message, status } = describeGatewayError(
				value.error,
				"Canvas generation failed",
			);
			return Response.json({ error: message }, { status });
		}
		if (value.type === "text-delta") {
			firstText = value.text;
		}
	}

	const encoder = new TextEncoder();
	return new Response(
		new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode(firstText));
			},
			async pull(controller) {
				for (;;) {
					const { done, value } = await parts.next();
					if (done) {
						controller.close();
						return;
					}
					// A later failure must not read as a complete spec, and the
					// status is already sent, so the message ends the stream.
					if (value.type === "error") {
						const { message } = describeGatewayError(
							value.error,
							"Canvas generation failed",
						);
						controller.enqueue(encoder.encode(canvasStreamFailure(message)));
						controller.close();
						return;
					}
					if (value.type === "text-delta") {
						controller.enqueue(encoder.encode(value.text));
						return;
					}
				}
			},
			async cancel() {
				await parts.return?.();
			},
		}),
		{ headers: { "Content-Type": "text/plain; charset=utf-8" } },
	);
}
