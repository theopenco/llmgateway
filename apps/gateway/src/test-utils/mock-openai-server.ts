import { readFileSync } from "node:fs";

import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";

import { readFixtureImageDataUrl } from "./image-fixture.js";

import type { Context } from "hono";

// Create a mock OpenAI API server
export const mockOpenAIServer = new Hono();

// Sample response for chat completions
const sampleChatCompletionResponse = {
	id: "chatcmpl-123",
	object: "chat.completion",
	created: Math.floor(Date.now() / 1000),
	model: "gpt-4o-mini",
	choices: [
		{
			index: 0,
			message: {
				role: "assistant",
				content:
					"Hello! I'm a mock response from the test server. How can I help you today?",
			},
			finish_reason: "stop",
		},
	],
	usage: {
		prompt_tokens: 10,
		completion_tokens: 20,
		total_tokens: 30,
	},
};

// Sample error response
const sampleErrorResponse = {
	error: {
		message:
			"The server had an error processing your request. Sorry about that!",
		type: "server_error",
		param: null,
		code: "internal_server_error",
	},
};
const sample500ErrorResponse = sampleErrorResponse;

// Helper to extract delay from message content (e.g., "TRIGGER_TIMEOUT_500" -> 500ms)
function extractTimeoutDelay(content: string): number | null {
	const match = content.match(/TRIGGER_TIMEOUT_(\d+)/);
	if (match) {
		return parseInt(match[1], 10);
	}
	if (
		content.includes("TRIGGER_TIMEOUT") &&
		!content.includes("TRIGGER_TIMEOUT_FAIL_ONCE")
	) {
		// Default to 5 seconds if no specific delay is provided
		return 5000;
	}
	return null;
}

// Helper to extract a specific HTTP status code from message content
// e.g., "TRIGGER_STATUS_429" -> { statusCode: 429, errorResponse: {...} }
function extractStatusCodeTrigger(
	content: string,
): { statusCode: number; errorResponse: object } | null {
	// Azure's 400 for a deployment that has no quota left.
	if (content.includes("TRIGGER_NO_QUOTA_400")) {
		return {
			statusCode: 400,
			errorResponse: {
				error: {
					message: "Insufficient quota available for instant inference.",
				},
			},
		};
	}
	const match = content.match(/TRIGGER_STATUS_(\d{3})/);
	if (!match) {
		return null;
	}
	const statusCode = parseInt(match[1], 10);

	const errorResponses: Record<number, object> = {
		429: {
			error: {
				message: "Rate limit exceeded. Please retry after 1 second.",
				type: "rate_limit_error",
				param: null,
				code: "rate_limit_exceeded",
			},
		},
		401: {
			error: {
				message: "Incorrect API key provided.",
				type: "authentication_error",
				param: null,
				code: "invalid_api_key",
			},
		},
		403: {
			error: {
				message: "You do not have access to this resource.",
				type: "permission_error",
				param: null,
				code: "forbidden",
			},
		},
		404: {
			error: {
				message: "The model 'nonexistent-model' does not exist.",
				type: "invalid_request_error",
				param: "model",
				code: "model_not_found",
			},
		},
		400: {
			error: {
				message: "Invalid request: malformed input.",
				type: "invalid_request_error",
				param: null,
				code: "invalid_request",
			},
		},
		503: {
			error: {
				message: "The server is temporarily unavailable.",
				type: "server_error",
				param: null,
				code: "service_unavailable",
			},
		},
	};

	return {
		statusCode,
		errorResponse: errorResponses[statusCode] || {
			error: {
				message: `Mock error with status ${statusCode}`,
				type: "server_error",
				param: null,
				code: `error_${statusCode}`,
			},
		},
	};
}

function getResponsesApiUserMessage(input: unknown): string {
	if (!Array.isArray(input)) {
		return "";
	}

	const userItem = [...input]
		.reverse()
		.find(
			(item) =>
				item &&
				typeof item === "object" &&
				"role" in item &&
				item.role === "user",
		);
	if (!userItem || typeof userItem !== "object" || !("content" in userItem)) {
		return "";
	}

	const { content } = userItem;
	if (typeof content === "string") {
		return content;
	}
	if (!Array.isArray(content)) {
		return "";
	}

	return content
		.map((part) => {
			if (
				part &&
				typeof part === "object" &&
				"type" in part &&
				part.type === "input_text" &&
				"text" in part &&
				typeof part.text === "string"
			) {
				return part.text;
			}
			return "";
		})
		.filter(Boolean)
		.join(" ");
}

export function buildAwsEventStreamMessage(
	eventType: string,
	payload: Record<string, unknown>,
): Uint8Array {
	const encoder = new TextEncoder();
	const headerName = encoder.encode(":event-type");
	const headerValue = encoder.encode(eventType);
	const payloadBytes = encoder.encode(JSON.stringify(payload));
	const headersLength = 1 + headerName.length + 1 + 2 + headerValue.length;
	const totalLength = 12 + headersLength + payloadBytes.length + 4;
	const message = new Uint8Array(totalLength);
	const view = new DataView(message.buffer);

	view.setUint32(0, totalLength, false);
	view.setUint32(4, headersLength, false);
	view.setUint32(8, 0, false);

	let offset = 12;
	message[offset] = headerName.length;
	offset += 1;
	message.set(headerName, offset);
	offset += headerName.length;
	message[offset] = 7;
	offset += 1;
	view.setUint16(offset, headerValue.length, false);
	offset += 2;
	message.set(headerValue, offset);
	offset += headerValue.length;
	message.set(payloadBytes, offset);

	return message;
}

function buildAwsEventStream(
	events: Array<{ eventType: string; payload: Record<string, unknown> }>,
): Uint8Array {
	const messages = events.map(({ eventType, payload }) =>
		buildAwsEventStreamMessage(eventType, payload),
	);
	const totalLength = messages.reduce(
		(sum, message) => sum + message.length,
		0,
	);
	const combined = new Uint8Array(totalLength);
	let offset = 0;

	for (const message of messages) {
		combined.set(message, offset);
		offset += message.length;
	}

	return combined;
}

function extractMockVideoImage(value: unknown):
	| {
			bytesBase64Encoded: string;
			mimeType: string;
	  }
	| undefined {
	const imageUrl =
		typeof value === "string"
			? value
			: value && typeof value === "object"
				? typeof (value as Record<string, unknown>).image_url === "string"
					? ((value as Record<string, unknown>).image_url as string)
					: undefined
				: undefined;

	if (!imageUrl) {
		return undefined;
	}

	const dataUrlMatch = imageUrl.match(/^data:([^;]+);base64,(.+)$/);
	if (!dataUrlMatch) {
		return undefined;
	}

	return {
		mimeType: dataUrlMatch[1],
		bytesBase64Encoded: dataUrlMatch[2],
	};
}

async function extractMockVideoFileImage(file: File): Promise<{
	bytesBase64Encoded: string;
	mimeType: string;
}> {
	const bytes = await file.arrayBuffer();
	return {
		bytesBase64Encoded: Buffer.from(bytes).toString("base64"),
		mimeType: file.type || "image/png",
	};
}

interface MockChatMessage {
	role: string;
	content: string;
}

function isMockChatMessage(value: unknown): value is MockChatMessage {
	if (!value || typeof value !== "object") {
		return false;
	}

	const message = value as Record<string, unknown>;
	return (
		typeof message.role === "string" && typeof message.content === "string"
	);
}

function getMockChatMessages(messages: unknown): MockChatMessage[] {
	return Array.isArray(messages) ? messages.filter(isMockChatMessage) : [];
}

function hasUserMessageTrigger(
	messages: MockChatMessage[],
	trigger: string,
): boolean {
	return messages.some(
		(message) => message.role === "user" && message.content.includes(trigger),
	);
}

// Counter for TRIGGER_FAIL_ONCE - tracks how many times a request with this
// trigger has been received. First request fails with 500, subsequent succeed.
// NOTE: This is module-level mutable state shared across all tests using this server.
// Each test that relies on TRIGGER_FAIL_ONCE must call resetFailOnceCounter()
// in its beforeEach to avoid cross-test interference.
let failOnceCounter = 0;
let currentMockServerUrl = "";
let videoCounter = 0;

// Checkpoint waiters let tests synchronize with the mock reaching a specific
// point inside a request (e.g. the partial body of a hang trigger has been
// flushed to the socket) instead of guessing with fixed sleeps, which flake on
// slow CI runners. Register the waiter BEFORE issuing the request, then await
// it to know the gateway's upstream request has verifiably reached that point.
const mockCheckpointWaiters = new Map<string, Array<() => void>>();

export function waitForMockCheckpoint(name: string): Promise<void> {
	return new Promise((resolve) => {
		const waiters = mockCheckpointWaiters.get(name) ?? [];
		waiters.push(resolve);
		mockCheckpointWaiters.set(name, waiters);
	});
}

function notifyMockCheckpoint(name: string) {
	const waiters = mockCheckpointWaiters.get(name);
	if (waiters) {
		mockCheckpointWaiters.delete(name);
		for (const resolve of waiters) {
			resolve();
		}
	}
}

export function resetMockCheckpoints() {
	mockCheckpointWaiters.clear();
}

interface MockVideoJobState {
	id: string;
	object: "video";
	model: string;
	status: string;
	progress: number;
	firstFrame?: {
		bytesBase64Encoded: string;
		mimeType: string;
	};
	lastFrame?: {
		bytesBase64Encoded: string;
		mimeType: string;
	};
	referenceImages?: Array<{
		bytesBase64Encoded: string;
		mimeType: string;
		referenceType: string;
	}>;
	referenceVideoUrls?: string[];
	imageUrls?: string[];
	generationType?: string;
	requestBody?: unknown;
	size?: string;
	duration?: number;
	ratio?: string;
	resolution?: string;
	width?: number;
	height?: number;
	generateAudio?: boolean;
	storageUri?: string;
	created_at: number;
	completed_at: number | null;
	expires_at: number | null;
	error: { code?: string; message: string } | null;
	content?: Array<{
		type: "video";
		url: string;
		mime_type: string;
	}>;
}

interface MockWebhookDelivery {
	name: string;
	headers: Record<string, string>;
	body: unknown;
}

const videoJobs = new Map<string, MockVideoJobState>();
const videoStatusResponses = new Map<
	string,
	{ status: number; body: Record<string, unknown> }
>();
const webhookDeliveries: MockWebhookDelivery[] = [];
const webhookStatuses = new Map<string, number>();

function getMockVideoSizeMetadata(size: unknown): {
	size: string;
	resolution: string;
	width: number;
	height: number;
} {
	switch (size) {
		case "848x480":
			return {
				size,
				resolution: "480p",
				width: 848,
				height: 480,
			};
		case "720x1280":
			return {
				size,
				resolution: "720p",
				width: 720,
				height: 1280,
			};
		case "1920x1080":
			return {
				size,
				resolution: "1080p",
				width: 1920,
				height: 1080,
			};
		case "1080x1920":
			return {
				size,
				resolution: "1080p",
				width: 1080,
				height: 1920,
			};
		case "3840x2160":
			return {
				size,
				resolution: "4k",
				width: 3840,
				height: 2160,
			};
		case "2160x3840":
			return {
				size,
				resolution: "4k",
				width: 2160,
				height: 3840,
			};
		case "1792x1024":
			return {
				size,
				resolution: "hd",
				width: 1792,
				height: 1024,
			};
		case "1024x1792":
			return {
				size,
				resolution: "hd",
				width: 1024,
				height: 1792,
			};
		case "1280x720":
		default:
			return {
				size: "1280x720",
				resolution: "720p",
				width: 1280,
				height: 720,
			};
	}
}

function getMockVertexVideoSizeMetadata(
	resolution: unknown,
	aspectRatio: unknown,
): {
	size: string;
	resolution: string;
	width: number;
	height: number;
} {
	if (resolution === "4k") {
		return aspectRatio === "9:16"
			? getMockVideoSizeMetadata("2160x3840")
			: getMockVideoSizeMetadata("3840x2160");
	}

	if (resolution === "1080p") {
		return aspectRatio === "9:16"
			? getMockVideoSizeMetadata("1080x1920")
			: getMockVideoSizeMetadata("1920x1080");
	}

	return aspectRatio === "9:16"
		? getMockVideoSizeMetadata("720x1280")
		: getMockVideoSizeMetadata("1280x720");
}

export function resetFailOnceCounter() {
	failOnceCounter = 0;
}

export function resetMockVideoState() {
	videoCounter = 0;
	videoAsset = undefined;
	videoJobs.clear();
	videoStatusResponses.clear();
	webhookDeliveries.length = 0;
	webhookStatuses.clear();
}

export function setMockVideoStatus(
	videoId: string,
	status: MockVideoJobState["status"],
	overrides: Partial<MockVideoJobState> = {},
) {
	const current = videoJobs.get(videoId);
	if (!current) {
		throw new Error(`Mock video job ${videoId} not found`);
	}

	const next: MockVideoJobState = {
		...current,
		status,
		progress: status === "completed" ? 100 : current.progress,
		completed_at:
			status === "completed"
				? Math.floor(Date.now() / 1000)
				: current.completed_at,
		error:
			status === "failed"
				? {
						message: "Mock video generation failed",
					}
				: null,
		...overrides,
	};

	if (status === "completed" && !next.content) {
		next.content = [
			{
				type: "video",
				url: `${currentMockServerUrl}/mock-assets/${videoId}`,
				mime_type: "video/mp4",
			},
		];
	}

	videoJobs.set(videoId, next);
}

export function getMockVideo(videoId: string): MockVideoJobState | undefined {
	return videoJobs.get(videoId);
}

export function getMockVideos(): MockVideoJobState[] {
	return [...videoJobs.values()];
}

const mockAudioAssets = new Map<string, Uint8Array<ArrayBuffer>>();

export function setMockAudioAsset(format: string, bytes: Uint8Array) {
	mockAudioAssets.set(format, new Uint8Array(bytes));
}

export function resetMockAudioState() {
	mockAudioAssets.clear();
}

let videoAsset: Uint8Array<ArrayBuffer> | undefined;

export function setMockVideoAsset(bytes: Uint8Array) {
	videoAsset = new Uint8Array(bytes);
}

export function setMockVideoStatusResponse(
	videoId: string,
	status: number,
	body: Record<string, unknown>,
) {
	videoStatusResponses.set(videoId, { status, body });
}

export function setMockWebhookStatus(name: string, status: number) {
	webhookStatuses.set(name, status);
}

export function getMockWebhookDeliveries(name?: string): MockWebhookDelivery[] {
	return webhookDeliveries.filter((delivery) =>
		name ? delivery.name === name : true,
	);
}

// Helper to delay response
/** Refusal text the mock returns for TRIGGER_REFUSAL. */
export const MOCK_REFUSAL = "I'm sorry, but I can't help with that request.";

/** Text the mock sends beside the refusal for TRIGGER_MIXED_*. */
export const MOCK_MIXED_TEXT = "Here is what I can share.";

type MockMessagePart =
	| { type: "refusal"; refusal: string }
	| { type: "output_text"; text: string; annotations: unknown[] };

// Responses API message parts for a refusal trigger, in the model's order.
function mockRefusalParts(userMessage: string): MockMessagePart[] | null {
	const refusal: MockMessagePart = { type: "refusal", refusal: MOCK_REFUSAL };
	const text: MockMessagePart = {
		type: "output_text",
		text: MOCK_MIXED_TEXT,
		annotations: [],
	};
	if (userMessage.includes("TRIGGER_MIXED_REFUSAL_FIRST")) {
		return [refusal, text];
	}
	if (userMessage.includes("TRIGGER_MIXED_TEXT_FIRST")) {
		return [text, refusal];
	}
	return userMessage.includes("TRIGGER_REFUSAL") ? [refusal] : null;
}

// Splits the refusal into two deltas so tests see it reassembled.
function splitMockRefusal(): [string, string] {
	const middle = Math.floor(MOCK_REFUSAL.length / 2);
	return [MOCK_REFUSAL.slice(0, middle), MOCK_REFUSAL.slice(middle)];
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => {
		setTimeout(resolve, ms);
	});
}

// Handle OpenAI Responses API endpoint (for gpt-5 and other models with supportsResponsesApi)
const responsePaths = ["/v1/responses", "/openai/v1/responses"];
mockOpenAIServer.on("POST", responsePaths, async (c) => {
	const body = await c.req.json();

	// Get the user's message to include in the response. Used for both the error
	// triggers below and the echoed assistant content. Responses-API input
	// content is an array of parts, so extract the text rather than calling
	// `.includes` on the raw content (which would miss array-form messages).
	const userMessage = getResponsesApiUserMessage(body.input);
	const timeoutDelay = extractTimeoutDelay(userMessage);
	if (timeoutDelay) {
		await delay(timeoutDelay);
	}
	const reasoning = userMessage.includes("TRIGGER_REASONING")
		? "Let me think about this step by step."
		: undefined;

	// Check if this request should trigger an error response
	const statusTrigger = extractStatusCodeTrigger(userMessage);
	if (statusTrigger) {
		c.status(statusTrigger.statusCode as any);
		return c.json(statusTrigger.errorResponse);
	}

	if (userMessage.includes("TRIGGER_ERROR")) {
		c.status(500);
		return c.json(sampleErrorResponse);
	}

	// Mirrors the chat-completions handler so retry/fallback behaviour can be
	// exercised on the Responses API too (the surface OpenAI's newer models are
	// served on). Shares the same module-level counter, so a test using it must
	// call resetFailOnceCounter() first.
	if (userMessage.includes("TRIGGER_FAIL_ONCE")) {
		failOnceCounter++;
		if (failOnceCounter === 1) {
			if (userMessage.includes("TRIGGER_FAIL_ONCE_NO_QUOTA")) {
				return c.json(
					{
						error: {
							message: "Insufficient quota available for instant inference.",
						},
					},
					400,
				);
			}
			c.status(500);
			return c.json({
				error: {
					message: "Temporary server error (will succeed on retry)",
					type: "server_error",
					param: null,
					code: "internal_server_error",
				},
			});
		}
	}

	// OpenAI sheds Flex capacity with `flex_unavailable`; streaming requests
	// get it as an immediate `error` event. Standard-tier requests still pass.
	if (
		userMessage.includes("TRIGGER_FLEX_UNAVAILABLE") &&
		body.service_tier === "flex"
	) {
		const flexError = {
			type: "resource_unavailable",
			code: "flex_unavailable",
			message:
				"Flex processing is temporarily unavailable. Please try again later or use standard processing.",
			param: null,
		};
		if (body.stream === true) {
			return streamSSE(c, async (stream) => {
				await stream.writeSSE({
					data: JSON.stringify({
						type: "error",
						error: flexError,
						sequence_number: 0,
					}),
					id: "0",
				});
			});
		}
		c.status(429);
		return c.json({ error: flexError });
	}

	// Azure (and OpenAI) silently serve a premium request at standard when the
	// tier is unavailable, echoing `service_tier: "default"`. The echoed tier,
	// not the requested one, is what the gateway must bill. Models after
	// GPT-5.6 echo Fast mode as `service_tier: "fast"`.
	const servedServiceTier = userMessage.includes(
		"TRIGGER_SERVICE_TIER_DOWNGRADE",
	)
		? "default"
		: userMessage.includes("TRIGGER_SERVICE_TIER_FAST")
			? "fast"
			: body.service_tier;

	const shouldEndAfterDoneEvent = userMessage.includes(
		"TRIGGER_RESPONSES_DONE_WITHOUT_COMPLETED",
	);
	const shouldEndAfterIntermediateDoneEvent = userMessage.includes(
		"TRIGGER_RESPONSES_DONE_BEFORE_COMPLETED",
	);
	const assistantContent = `Hello! I received your message: "${userMessage}". This is a mock response from the test server.`;
	const refusalParts = mockRefusalParts(userMessage);

	if (body.stream === true) {
		return streamSSE(c, async (stream) => {
			let eventId = 0;
			const responseBase = {
				id: "resp-123",
				object: "response",
				created_at: Math.floor(Date.now() / 1000),
				model: body.model ?? "gpt-5-nano",
				...(typeof servedServiceTier === "string"
					? { service_tier: servedServiceTier }
					: {}),
			};

			await stream.writeSSE({
				data: JSON.stringify({
					type: "response.created",
					response: {
						...responseBase,
						status: "in_progress",
					},
				}),
				id: String(eventId++),
			});

			// A model refusal streams as refusal deltas, never output_text.
			if (refusalParts) {
				const partEvents = refusalParts.flatMap(
					(part, contentIndex): Array<Record<string, unknown>> => {
						const at = {
							item_id: "msg_123",
							output_index: 0,
							content_index: contentIndex,
						};
						if (part.type === "output_text") {
							return [
								{
									type: "response.content_part.added",
									...at,
									part: { ...part, text: "" },
								},
								{ type: "response.output_text.delta", ...at, delta: part.text },
								{ type: "response.output_text.done", ...at, text: part.text },
								{ type: "response.content_part.done", ...at, part },
							];
						}
						const [first, second] = splitMockRefusal();
						return [
							{
								type: "response.content_part.added",
								...at,
								part: { type: "refusal", refusal: "" },
							},
							{ type: "response.refusal.delta", ...at, delta: first },
							{ type: "response.refusal.delta", ...at, delta: second },
							{ type: "response.refusal.done", ...at, refusal: part.refusal },
							{ type: "response.content_part.done", ...at, part },
						];
					},
				);
				const refusalEvents = [
					{
						type: "response.output_item.added",
						output_index: 0,
						item: {
							type: "message",
							id: "msg_123",
							role: "assistant",
							content: [],
							status: "in_progress",
						},
					},
					...partEvents,
					{
						type: "response.output_item.done",
						output_index: 0,
						item: {
							type: "message",
							id: "msg_123",
							role: "assistant",
							content: refusalParts,
							status: "completed",
						},
					},
					{
						type: "response.completed",
						response: {
							...responseBase,
							usage: {
								input_tokens: 10,
								output_tokens: 20,
								total_tokens: 30,
							},
							status: "completed",
						},
					},
				];
				for (const [index, event] of refusalEvents.entries()) {
					await stream.writeSSE({
						data: JSON.stringify({ ...event, sequence_number: index + 1 }),
						id: String(eventId++),
					});
				}
				return;
			}

			if (reasoning) {
				await stream.writeSSE({
					data: JSON.stringify({
						type: "response.reasoning_summary_text.delta",
						delta: reasoning,
						item_id: "rs_123",
						output_index: 0,
						summary_index: 0,
						response: responseBase,
					}),
					id: String(eventId++),
				});
			}

			await stream.writeSSE({
				data: JSON.stringify({
					type: "response.content_part.added",
					content_index: 0,
					item_id: "msg_123",
					output_index: reasoning ? 1 : 0,
					part: {
						type: "output_text",
						text: assistantContent,
					},
					response: {
						...responseBase,
						status: "in_progress",
					},
					sequence_number: 0,
				}),
				id: String(eventId++),
			});

			await stream.writeSSE({
				data: JSON.stringify({
					type: "response.output_text.done",
					content_index: 0,
					item_id: "msg_123",
					output_index: reasoning ? 1 : 0,
					response: {
						...responseBase,
						status: shouldEndAfterDoneEvent ? "completed" : "in_progress",
						usage: {
							input_tokens: 10,
							output_tokens: 20,
							total_tokens: 30,
						},
					},
					sequence_number: 1,
					text: assistantContent,
				}),
				id: String(eventId++),
			});

			await stream.writeSSE({
				data: JSON.stringify({
					type: "response.content_part.done",
					content_index: 0,
					item_id: "msg_123",
					output_index: reasoning ? 1 : 0,
					part: {
						type: "output_text",
						text: assistantContent,
					},
					response: {
						...responseBase,
						status: shouldEndAfterDoneEvent ? "completed" : "in_progress",
						usage: {
							input_tokens: 10,
							output_tokens: 20,
							total_tokens: 30,
						},
					},
					sequence_number: 2,
				}),
				id: String(eventId++),
			});

			if (shouldEndAfterDoneEvent || shouldEndAfterIntermediateDoneEvent) {
				return;
			}

			if (userMessage.includes("TRIGGER_SOURCES")) {
				await stream.writeSSE({
					data: JSON.stringify({
						type: "response.output_text.annotation.added",
						annotation: {
							type: "url_citation",
							url: "https://example.com/guide",
							title: "Lounge test source",
							start_index: 0,
							end_index: 5,
						},
						response: responseBase,
					}),
					id: String(eventId++),
				});
			}

			await stream.writeSSE({
				data: JSON.stringify({
					type: "response.completed",
					response: {
						...responseBase,
						usage: {
							input_tokens: 10,
							output_tokens: 20,
							total_tokens: 30,
						},
						status: "completed",
					},
				}),
				id: String(eventId++),
			});
		});
	}

	// Create a Responses API format response
	const response = {
		id: "resp-123",
		object: "response",
		created_at: Math.floor(Date.now() / 1000),
		model: body.model ?? "gpt-5-nano",
		output: [
			...(reasoning
				? [
						{
							type: "reasoning",
							summary: [{ type: "summary_text", text: reasoning }],
						},
					]
				: []),
			{
				type: "message",
				role: "assistant",
				content: refusalParts ?? [
					{
						type: "output_text",
						text: assistantContent,
					},
				],
			},
		],
		usage: {
			input_tokens: 10,
			output_tokens: 20,
			total_tokens: 30,
		},
		...(typeof servedServiceTier === "string"
			? { service_tier: servedServiceTier }
			: {}),
		status: "completed",
	};

	return c.json(response);
});

const anthropicMessagesHandler = async (c: Context) => {
	const body = await c.req.json();
	return c.json({
		id: "msg-123",
		type: "message",
		role: "assistant",
		model: body.model ?? "claude-haiku-4-5",
		content: [
			{
				type: "text",
				text: "Hello! I'm a mock response from the test server.",
			},
		],
		stop_reason: "end_turn",
		stop_sequence: null,
		usage: {
			input_tokens: 10,
			output_tokens: 20,
		},
	});
};
mockOpenAIServer.post("/v1/messages", anthropicMessagesHandler);
// Claude on AWS Bedrock's Messages API.
mockOpenAIServer.post("/anthropic/v1/messages", anthropicMessagesHandler);

// Handle chat completions endpoint
const chatCompletionPaths = [
	"/v1/chat/completions",
	"/openai/v1/chat/completions",
	"/openai/deployments/:deployment/chat/completions",
	"/chat/completions",
	"/api/paas/v4/chat/completions",
];
mockOpenAIServer.on("POST", chatCompletionPaths, async (c) => {
	const body = await c.req.json();
	const chatMessages = getMockChatMessages(body.messages);

	// Check if this request should trigger an error response
	const shouldError = hasUserMessageTrigger(chatMessages, "TRIGGER_ERROR");

	if (shouldError) {
		c.status(500);
		return c.json(sampleErrorResponse);
	}

	// Get the user's message to include in the response
	const userMessage =
		chatMessages.find((message) => message.role === "user")?.content ?? "";

	// Check if this request should trigger a specific HTTP status code error
	const statusTrigger = extractStatusCodeTrigger(userMessage);
	if (statusTrigger) {
		// Hono's c.status() expects a narrow StatusCode union type; cast needed for dynamic status codes
		c.status(statusTrigger.statusCode as any);
		return c.json(statusTrigger.errorResponse);
	}

	// Check if this request should fail on the first attempt but succeed on retry.
	// These triggers are mutually exclusive — TRIGGER_FAIL_ONCE_404/_403 are
	// substrings of the generic TRIGGER_FAIL_ONCE, so order specific → generic.
	if (userMessage.includes("TRIGGER_FAIL_ONCE_404")) {
		failOnceCounter++;
		if (failOnceCounter === 1) {
			c.status(404);
			return c.json({
				error: {
					message: "The model 'nonexistent-model' does not exist.",
					type: "invalid_request_error",
					param: "model",
					code: "model_not_found",
				},
			});
		}
		// Subsequent requests succeed - fall through to normal response
	} else if (/TRIGGER_FAIL_ONCE_(408|424|NO_QUOTA)/.test(userMessage)) {
		failOnceCounter++;
		if (failOnceCounter === 1) {
			// Upstream conditions a provider reports with a 4xx status.
			if (userMessage.includes("TRIGGER_FAIL_ONCE_408")) {
				return c.json(
					{ error: { message: "Reading the request body timed out" } },
					408,
				);
			}
			if (userMessage.includes("TRIGGER_FAIL_ONCE_424")) {
				return c.json({ error: { message: "Failed Dependency" } }, 424);
			}
			return c.json(
				{
					error: {
						message: "Insufficient quota available for instant inference.",
					},
				},
				400,
			);
		}
		// Subsequent requests succeed - fall through to normal response
	} else if (userMessage.includes("TRIGGER_FAIL_ONCE_ANTHROPIC_ACCESS")) {
		failOnceCounter++;
		if (failOnceCounter === 1) {
			return c.json(
				{
					error: {
						message:
							"Access to Anthropic models is not allowed for this account",
						type: "invalid_request_error",
					},
				},
				400,
			);
		}
	} else if (userMessage.includes("TRIGGER_FAIL_ONCE_INVALID_KEY")) {
		failOnceCounter++;
		if (failOnceCounter === 1) {
			c.status(400);
			return c.json({
				error: {
					message: "API key not valid. Please pass a valid API key.",
					type: "authentication_error",
					param: null,
					code: "invalid_api_key",
				},
			});
		}
		// Subsequent requests succeed - fall through to normal response
	} else if (userMessage.includes("TRIGGER_FAIL_ONCE_403")) {
		failOnceCounter++;
		if (failOnceCounter === 1) {
			c.status(403);
			return c.json({
				error: {
					message:
						"Authentication failed: Please make sure your API Key is valid.",
					type: "authentication_error",
				},
			});
		}
		// Subsequent requests succeed - fall through to normal response
	} else if (userMessage.includes("TRIGGER_FAIL_ONCE")) {
		failOnceCounter++;
		if (failOnceCounter === 1) {
			if (userMessage.includes("TRIGGER_FAIL_ONCE_SLOW")) {
				await delay(400);
			}
			c.status(500);
			return c.json({
				error: {
					message: "Temporary server error (will succeed on retry)",
					type: "server_error",
					param: null,
					code: "internal_server_error",
				},
			});
		}
		// Subsequent requests succeed - fall through to normal response
	}

	if (userMessage.includes("TRIGGER_TIMEOUT_FAIL_ONCE")) {
		failOnceCounter++;
		if (failOnceCounter === 1) {
			await delay(100);
		}
	}

	// Check if this request should trigger a timeout (delay response)
	const timeoutDelay = extractTimeoutDelay(userMessage);
	if (timeoutDelay) {
		notifyMockCheckpoint("TRIGGER_TIMEOUT");
		await delay(timeoutDelay);
	}

	// Check if this request should trigger zero tokens response
	const shouldReturnZeroTokens = hasUserMessageTrigger(
		chatMessages,
		"ZERO_TOKENS",
	);
	const shouldReturnReasoning = hasUserMessageTrigger(
		chatMessages,
		"TRIGGER_REASONING",
	);
	const reasoningContent = "Let me think about this step by step.";
	const shouldTruncateStream = hasUserMessageTrigger(
		chatMessages,
		"TRIGGER_TRUNCATED_STREAM",
	);
	const shouldEndWithTrailingError = hasUserMessageTrigger(
		chatMessages,
		"TRIGGER_STREAM_TRAILING_ERROR",
	);
	const shouldFinishWithoutDone = hasUserMessageTrigger(
		chatMessages,
		"TRIGGER_FINISH_WITHOUT_DONE",
	);
	// An upstream that answers 200 but interrupts generation, e.g. SGLang.
	const finishReason = hasUserMessageTrigger(
		chatMessages,
		"TRIGGER_FINISH_ABORT",
	)
		? "abort"
		: "stop";
	const shouldReturnStreamedProviderError = hasUserMessageTrigger(
		chatMessages,
		"TRIGGER_STREAM_PROVIDER_ERROR",
	);
	const shouldReturnStreamedAuthError = hasUserMessageTrigger(
		chatMessages,
		"TRIGGER_STREAM_AUTH_ERROR",
	);
	const shouldFailOnceWithImmediateStream404 = hasUserMessageTrigger(
		chatMessages,
		"TRIGGER_STREAM_FAIL_ONCE_404",
	);
	const shouldFailOnceWithImmediateStreamServerErrorWithoutStatus =
		hasUserMessageTrigger(chatMessages, "TRIGGER_STREAM_FAIL_ONCE_NO_STATUS");
	// A model refusal: `refusal` set, `content` null, finish_reason "stop".
	const shouldRefuse = hasUserMessageTrigger(chatMessages, "TRIGGER_REFUSAL");

	const assistantContent = `Hello! I received your message: "${userMessage}". This is a mock response from the test server.`;

	// Honor the OpenAI `n` parameter for both streaming and non-streaming
	// responses. Input tokens count once; completion tokens scale by n,
	// mirroring upstream billing.
	const requestedN =
		typeof body.n === "number" && Number.isInteger(body.n) && body.n > 0
			? body.n
			: 1;

	if (hasUserMessageTrigger(chatMessages, "TRIGGER_NO_STREAM_BODY")) {
		return new Response(null, { status: 204 });
	}

	// Simulate an upstream that returns a non-OK status (500) plus a partial
	// error body, then hangs without finishing it. The gateway's res.text() on
	// the error path blocks waiting for the rest, letting a test abort the
	// client mid-read to exercise the error-body cancellation path. Checked
	// before the stream branch so streaming requests hit it too: a non-OK
	// upstream response is a plain (non-SSE) body in both modes. The trigger
	// deliberately avoids the "TRIGGER_ERROR" substring so the generic-error
	// handler above doesn't short-circuit it.
	const clientError = hasUserMessageTrigger(
		chatMessages,
		"TRIGGER_4XX_BODY_DROP",
	);
	const dropErrorBody =
		clientError || hasUserMessageTrigger(chatMessages, "TRIGGER_5XX_BODY_DROP");
	if (
		dropErrorBody ||
		hasUserMessageTrigger(chatMessages, "TRIGGER_5XX_BODY_HANG")
	) {
		const encoder = new TextEncoder();
		let sentPartialBody = false;
		const hangingErrorBody = new ReadableStream({
			pull(controller) {
				if (!sentPartialBody) {
					sentPartialBody = true;
					// Flush a partial JSON body so headers are written first.
					controller.enqueue(encoder.encode('{"error":{"message":"partial'));
					notifyMockCheckpoint("TRIGGER_5XX_BODY_HANG");
					return;
				}
				if (dropErrorBody) {
					return delay(50).then(() =>
						controller.error(new Error("simulated socket close")),
					);
				}
				// Never enqueue more and never close: the body read hangs until the
				// client disconnects.
				return new Promise<void>(() => {});
			},
		});
		return new Response(hangingErrorBody, {
			status: clientError ? 400 : 500,
			headers: { "Content-Type": "application/json" },
		});
	}

	if (body.stream === true) {
		return streamSSE(c, async (stream) => {
			let eventId = 0;

			if (hasUserMessageTrigger(chatMessages, "TRIGGER_PEEK_ABORT")) {
				await stream.writeSSE({
					data: JSON.stringify({ type: "response.created" }),
				});
				notifyMockCheckpoint("TRIGGER_PEEK_ABORT");
				await delay(1500);
				return;
			}

			if (shouldFailOnceWithImmediateStream404) {
				failOnceCounter++;
				if (failOnceCounter === 1) {
					await stream.writeSSE({
						data: JSON.stringify({
							id: "chatcmpl-err-404",
							error: {
								code: "model_not_found",
								message: "The model 'nonexistent-model' does not exist.",
								param: "model",
								type: "invalid_request_error",
								status_code: 404,
							},
						}),
						id: String(eventId++),
					});
					return;
				}
			}

			if (shouldFailOnceWithImmediateStreamServerErrorWithoutStatus) {
				failOnceCounter++;
				if (failOnceCounter === 1) {
					await stream.writeSSE({
						data: JSON.stringify({
							id: "chatcmpl-err-500",
							error: {
								code: "internal_server_error",
								message: "Temporary upstream failure.",
								param: null,
								type: "server_error",
							},
						}),
						id: String(eventId++),
					});
					return;
				}
			}

			// Role chunks: one per choice index.
			for (let index = 0; index < requestedN; index++) {
				await stream.writeSSE({
					data: JSON.stringify({
						id: "chatcmpl-123",
						object: "chat.completion.chunk",
						created: Math.floor(Date.now() / 1000),
						model: body.model ?? "gpt-4o-mini",
						choices: [
							{
								index,
								delta: { role: "assistant" },
								finish_reason: null,
							},
						],
					}),
					id: String(eventId++),
				});
			}

			if (hasUserMessageTrigger(chatMessages, "TRIGGER_BAD_SSE_JSON")) {
				await stream.writeSSE({ data: "{bad}" });
			}

			if (hasUserMessageTrigger(chatMessages, "TRIGGER_STALLED_STREAM")) {
				notifyMockCheckpoint("TRIGGER_STALLED_STREAM");
				await delay(4000);
				return;
			}

			if (shouldReturnStreamedProviderError) {
				await stream.writeSSE({
					data: JSON.stringify({
						id: "chatcmpl-err-123",
						error: {
							code: "data_inspection_failed",
							message:
								"Input data may contain inappropriate content. Please ensure that your input complies with the usage policy of DashScope LLM.",
							param: null,
							type: "data_inspection_failed",
						},
					}),
					id: String(eventId++),
				});
				return;
			}

			if (shouldReturnStreamedAuthError) {
				await stream.writeSSE({
					data: JSON.stringify({
						id: "chatcmpl-auth-err-123",
						error: {
							code: "invalid_api_key",
							message: "Incorrect API key provided.",
							param: null,
							type: "authentication_error",
						},
					}),
					id: String(eventId++),
				});
				return;
			}

			// Reasoning chunks (emitted before content, like real providers).
			if (shouldReturnReasoning) {
				for (let index = 0; index < requestedN; index++) {
					await stream.writeSSE({
						data: JSON.stringify({
							id: "chatcmpl-123",
							object: "chat.completion.chunk",
							created: Math.floor(Date.now() / 1000),
							model: body.model ?? "gpt-4o-mini",
							choices: [
								{
									index,
									delta: { reasoning: reasoningContent },
									finish_reason: null,
								},
							],
						}),
						id: String(eventId++),
					});
				}
			}

			// Content chunks: one per choice index. For n > 1 each variant tags
			// the content so the test can assert that no two choice streams
			// were merged into one buffer.
			for (let index = 0; index < requestedN; index++) {
				const choiceContent =
					requestedN > 1
						? `${assistantContent} (variant ${index + 1})`
						: assistantContent;
				const deltas = shouldRefuse
					? splitMockRefusal().map((refusal) => ({ refusal }))
					: [{ content: choiceContent }];
				for (const delta of deltas) {
					await stream.writeSSE({
						data: JSON.stringify({
							id: "chatcmpl-123",
							object: "chat.completion.chunk",
							created: Math.floor(Date.now() / 1000),
							model: body.model ?? "gpt-4o-mini",
							choices: [
								{
									index,
									delta,
									finish_reason: null,
								},
							],
						}),
						id: String(eventId++),
					});
				}
			}

			if (hasUserMessageTrigger(chatMessages, "TRIGGER_HOLD_AFTER_FAILURE")) {
				await stream.writeSSE({
					data: JSON.stringify({
						id: "chatcmpl-123",
						object: "chat.completion.chunk",
						choices: [{ index: 0, delta: {}, finish_reason: "error" }],
					}),
				});
				notifyMockCheckpoint("TRIGGER_HOLD_AFTER_FAILURE");
				await delay(2000);
				return;
			}

			if (shouldTruncateStream) {
				return;
			}

			// Mimic the Gemini API shedding Flex capacity mid-stream: a raw JSON
			// error body tail (not an SSE event), then the stream closes without a
			// finish reason or [DONE].
			if (shouldEndWithTrailingError) {
				await stream.write(
					'\r\n{\n  "error": {\n    "code": 503,\n    "message": "This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.",\n    "status": "UNAVAILABLE"\n  }\n}\n',
				);
				return;
			}

			// Finish chunks: one per choice index. The last finish chunk also
			// carries the shared usage object (input × 1, output × n) matching
			// real OpenAI streaming behavior.
			const baseUsage = sampleChatCompletionResponse.usage;
			const streamingUsage = shouldReturnZeroTokens
				? {
						prompt_tokens: 0,
						completion_tokens: 20 * requestedN,
						total_tokens: 20 * requestedN,
					}
				: (() => {
						const completionTokens = baseUsage.completion_tokens * requestedN;
						return {
							prompt_tokens: baseUsage.prompt_tokens,
							completion_tokens: completionTokens,
							total_tokens: baseUsage.prompt_tokens + completionTokens,
						};
					})();

			for (let index = 0; index < requestedN; index++) {
				const isLastChoice = index === requestedN - 1;
				await stream.writeSSE({
					data: JSON.stringify({
						id: "chatcmpl-123",
						object: "chat.completion.chunk",
						created: Math.floor(Date.now() / 1000),
						model: body.model ?? "gpt-4o-mini",
						choices: [
							{
								index,
								delta: {},
								finish_reason:
									!isLastChoice && userMessage.includes("TRIGGER_CHOICE_ERROR")
										? "error"
										: finishReason,
							},
						],
						...(isLastChoice && { usage: streamingUsage }),
					}),
					id: String(eventId++),
				});
			}

			if (shouldFinishWithoutDone) {
				return;
			}

			await stream.writeSSE({
				event: "done",
				data: "[DONE]",
				id: String(eventId++),
			});
		});
	}

	// Simulate an upstream that returns response headers (200) and a partial
	// body, then closes the socket before the body completes. The gateway's
	// res.json() then throws undici's "terminated: other side closed"
	// TypeError, exercising the non-streaming body-read failure path.
	if (hasUserMessageTrigger(chatMessages, "TRIGGER_BODY_ABORT")) {
		const encoder = new TextEncoder();
		let sentPartialBody = false;
		const abortedBody = new ReadableStream({
			pull(controller) {
				if (!sentPartialBody) {
					sentPartialBody = true;
					// Flush a partial JSON body so headers are written first.
					controller.enqueue(
						encoder.encode('{"id":"chatcmpl-123","object":"chat.completion"'),
					);
					return;
				}
				controller.error(new Error("simulated upstream socket close"));
			},
		});
		return new Response(abortedBody, {
			status: 200,
			headers: { "Content-Type": "application/json" },
		});
	}

	const delayedError = hasUserMessageTrigger(
		chatMessages,
		"TRIGGER_DELAYED_5XX",
	);
	if (
		delayedError ||
		hasUserMessageTrigger(chatMessages, "TRIGGER_DELAYED_BODY")
	) {
		const encoder = new TextEncoder();
		return new Response(
			new ReadableStream({
				async start(controller) {
					controller.enqueue(encoder.encode(" "));
					await delay(350);
					controller.enqueue(
						encoder.encode(
							JSON.stringify(
								delayedError
									? sampleErrorResponse
									: sampleChatCompletionResponse,
							),
						),
					);
					controller.close();
				},
			}),
			{
				status: delayedError ? 500 : 200,
				headers: { "Content-Type": "application/json" },
			},
		);
	}

	if (hasUserMessageTrigger(chatMessages, "TRIGGER_NULL_BODY")) {
		return c.json(null);
	}

	// Simulate an upstream that returns response headers (200) and a partial
	// body, then hangs forever without finishing it. The gateway's res.json()
	// blocks waiting for the rest, letting a test abort the client mid-read to
	// exercise the non-streaming body-read cancellation path.
	if (hasUserMessageTrigger(chatMessages, "TRIGGER_BODY_HANG")) {
		const encoder = new TextEncoder();
		let sentPartialBody = false;
		const hangingBody = new ReadableStream({
			pull(controller) {
				if (!sentPartialBody) {
					sentPartialBody = true;
					// Flush a partial JSON body so headers are written first.
					controller.enqueue(
						encoder.encode('{"id":"chatcmpl-123","object":"chat.completion"'),
					);
					notifyMockCheckpoint("TRIGGER_BODY_HANG");
					return;
				}
				// Never enqueue more and never close: the body read hangs until the
				// client disconnects.
				return new Promise<void>(() => {});
			},
		});
		return new Response(hangingBody, {
			status: 200,
			headers: { "Content-Type": "application/json" },
		});
	}

	const baseChoice = sampleChatCompletionResponse.choices[0];
	const choices = Array.from({ length: requestedN }, (_, index) => ({
		...baseChoice,
		index,
		finish_reason: finishReason,
		message: {
			role: "assistant",
			content: shouldRefuse
				? null
				: requestedN > 1
					? `${assistantContent} (variant ${index + 1})`
					: assistantContent,
			...(shouldRefuse && { refusal: MOCK_REFUSAL }),
			...(shouldReturnReasoning && { reasoning: reasoningContent }),
			// A few random bytes standing in for a generated image.
			...(userMessage.includes("TRIGGER_IMAGE_OUTPUT") && {
				images: [
					{
						type: "image_url",
						image_url: { url: "data:image/png;base64,AQIDBA==" },
					},
				],
			}),
		},
	}));

	const baseUsage = sampleChatCompletionResponse.usage;
	const usage = shouldReturnZeroTokens
		? {
				prompt_tokens: 0,
				completion_tokens: 20 * requestedN,
				total_tokens: 20 * requestedN,
			}
		: (() => {
				const completionTokens = baseUsage.completion_tokens * requestedN;
				return {
					prompt_tokens: baseUsage.prompt_tokens,
					completion_tokens: completionTokens,
					total_tokens: baseUsage.prompt_tokens + completionTokens,
				};
			})();

	const response = {
		...sampleChatCompletionResponse,
		choices,
		usage,
		// Echo the tier the upstream served, like OpenAI and Azure do.
		// TRIGGER_SERVICE_TIER_DOWNGRADE forces the "served at standard" reply
		// they send when the requested tier is unavailable.
		...(typeof body.service_tier === "string"
			? {
					service_tier: userMessage.includes("TRIGGER_SERVICE_TIER_DOWNGRADE")
						? "default"
						: body.service_tier,
				}
			: {}),
	};

	return c.json(response);
});

mockOpenAIServer.post("/v1/moderations", async (c) => {
	const body = await c.req.json();
	const inputs = Array.isArray(body.input) ? body.input : [body.input];
	const combinedInput = inputs
		.map((item: any) =>
			typeof item === "string" ? item : JSON.stringify(item ?? null),
		)
		.join(" ");

	const timeoutDelay = extractTimeoutDelay(combinedInput);
	if (timeoutDelay) {
		await delay(timeoutDelay);
	}

	const statusTrigger = extractStatusCodeTrigger(combinedInput);
	if (statusTrigger) {
		c.status(statusTrigger.statusCode as any);
		return c.json(statusTrigger.errorResponse);
	}

	if (combinedInput.includes("TRIGGER_ERROR")) {
		c.status(500);
		return c.json(sampleErrorResponse);
	}

	const flagged = /harm|kill|attack/i.test(combinedInput);

	return c.json({
		id: "modr-123",
		model: body.model ?? "omni-moderation-latest",
		results: [
			{
				flagged,
				categories: {
					violence: flagged,
					self_harm: false,
				},
				category_scores: {
					violence: flagged ? 0.98 : 0.01,
					self_harm: 0.01,
				},
			},
		],
	});
});

mockOpenAIServer.post("/v1beta/decisions", async (c) => {
	if (!c.req.header("x-goog-api-key") || c.req.query("key")) {
		return c.json({ error: { message: "Expected API key header" } }, 401);
	}
	const { questions } = await c.req.json();
	if (questions.q1?.criteria?.c0) {
		return c.json({
			answers: {
				q0: { type: "noul", noul: 0.6 },
				q1: {
					type: "choice",
					choice: "c1",
					probabilities: { c0: 0.1, c1: 0.7, c2: 0.2 },
				},
			},
			usage: { total_input_tokens: 44, total_output_tokens: 0 },
		});
	}
	return c.json({
		answers: {
			q2: {
				type: "score",
				score: 9.5,
				confidence: 0.95,
				probabilities: { "9": 0.5, "10": 0.5 },
			},
			q1: {
				type: "choice",
				choice: "false",
				confidence: 0.8,
				probabilities: { false: 0.8, true: 0.2 },
			},
			q0: { type: "noul", noul: 0.92, confidence: 0.92 },
		},
		usage: {
			total_input_tokens: 1234,
			total_output_tokens: 12,
			total_thought_tokens: 30,
			total_tokens: 1276,
		},
	});
});

mockOpenAIServer.post("/v1/systemone", async (c) => {
	const body = await c.req.json();
	const hasBox = Object.values(
		(body.questions ?? {}) as Record<string, { type: string }>,
	).some((question) => question.type === "box");
	if (
		((body.assets && Object.keys(body.assets).length > 0) || hasBox) &&
		c.req.header("TypeSafe-Danger-Zone-Images") !== "true"
	) {
		c.status(400);
		return c.json({ error: { message: "Images are not turned on" } });
	}
	const stateText =
		typeof body.state === "string" ? body.state : JSON.stringify(body.state);

	const statusTrigger = extractStatusCodeTrigger(stateText);
	if (statusTrigger) {
		c.status(statusTrigger.statusCode as any);
		return c.json(statusTrigger.errorResponse);
	}
	// CLASSIFIER_ERROR is separate from TRIGGER_ERROR so a test can fail only
	// the classifier call while the chat completion it precedes still succeeds.
	if (
		stateText.includes("TRIGGER_ERROR") ||
		stateText.includes("CLASSIFIER_ERROR")
	) {
		c.status(500);
		return c.json(sampleErrorResponse);
	}
	if (stateText.includes("TRIGGER_FAIL_ONCE")) {
		failOnceCounter++;
		if (failOnceCounter === 1) {
			c.status(500);
			return c.json(sampleErrorResponse);
		}
	}

	// Answers are keyword-driven so tests can assert a specific verdict: a
	// harmful-looking state scores high on every noul question, and the auto
	// routing classifier is steered by EASY_TASK / HARD_TASK / PREFER_MODEL:<id>
	// and CHOOSE:<option> (any choice question offering that option).
	const harmful = /harm|kill|attack|threat/i.test(stateText);
	const easyTask = stateText.includes("EASY_TASK");
	const hardTask = stateText.includes("HARD_TASK");
	const preferredModel = /PREFER_MODEL:([^\s"\\]+)/.exec(stateText)?.[1];
	const chosenOptions = Array.from(
		String(stateText).matchAll(/CHOOSE:([^\s"\\]+)/g),
		(match) => match[1],
	);
	const answers: Record<string, unknown> = {};
	for (const [id, question] of Object.entries(
		(body.questions ?? {}) as Record<string, { type: string; criteria?: any }>,
	)) {
		if (question.type === "noul") {
			answers[id] = { type: "noul", noul: harmful ? 0.97 : 0.01 };
			continue;
		}
		if (question.type === "box") {
			answers[id] = {
				type: "box",
				box: { top: 0.25, bottom: 0.75, left: 0.25, right: 0.75 },
				confidence: 0.9,
			};
			continue;
		}
		if (question.type === "choice") {
			const options = Object.keys(question.criteria ?? {});
			const chosen = chosenOptions.find((option) => options.includes(option));
			const effortForTask =
				id === "effort"
					? hardTask
						? "high"
						: easyTask
							? "low"
							: undefined
					: undefined;
			const choice =
				chosen ??
				(preferredModel && options.includes(preferredModel)
					? preferredModel
					: (effortForTask ?? options[0]));
			answers[id] = {
				type: "choice",
				choice,
				confidence: 0.9,
				probabilities: Object.fromEntries(
					options.map((option) => [option, option === choice ? 1 : 0]),
				),
			};
			continue;
		}
		const levels: unknown[] = Array.isArray(question.criteria)
			? question.criteria
			: [];
		// Top level by default so existing score-question specs keep their answer;
		// EASY_TASK opts a state down to the bottom band, HARD_TASK wins over it.
		const score = easyTask && !hardTask ? 0 : levels.length - 1;
		answers[id] = {
			type: "score",
			score,
			confidence: 0.9,
			legend: Object.fromEntries(
				levels.map((level, index) => [String(index), String(level)]),
			),
			probabilities: Object.fromEntries(
				levels.map((_level, index) => [String(index), index === score ? 1 : 0]),
			),
		};
	}

	return c.json({
		model: body.model === "jev-latest" ? "jev-1.14.0" : body.model,
		answers,
		usage: { input_tokens: 441, output_tokens: 69 },
	});
});

// Microsoft Foundry serves Microsoft-Decision-1 behind the same System One
// shape on the resource host, so reuse the TypeSafe handler.
mockOpenAIServer.post("/providers/microsoft/v1/systemone", async (c) => {
	const forwarded = new Request(new URL("/v1/systemone", c.req.url), {
		method: "POST",
		headers: c.req.raw.headers,
		body: await c.req.text(),
	});
	return await mockOpenAIServer.fetch(forwarded);
});

// Cloudflare runs Clef by model id, with images in its own `images` array, and
// wraps answers and errors in its API envelope.
mockOpenAIServer.post("/run/@cf/cloudflare/clef-2", async (c) => {
	const body = await c.req.json();
	const envelope = (result: unknown, errors: unknown[]) => ({
		result,
		success: errors.length === 0,
		errors,
		messages: [],
	});
	const imagesValid = (body.images ?? []).every(
		(image: { content_type?: string; base64?: string }) =>
			/^image\/(png|jpeg|webp)$/.test(image.content_type ?? "") && image.base64,
	);
	if (body.model !== "clef-2" || body.assets !== undefined || !imagesValid) {
		return c.json(
			envelope({}, [{ code: 5006, message: "AiError: Bad input" }]),
			400,
		);
	}
	const response = await mockOpenAIServer.fetch(
		new Request(new URL("/v1/systemone", c.req.url), {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		}),
	);
	if (!response.ok) {
		return c.json(
			envelope({}, [{ code: 3030, message: "AiError: Clef rejected this" }]),
			response.status as 400,
		);
	}
	return c.json(envelope(await response.json(), []));
});

// Azure serves OpenAI Decisions under /openai on the resource host.
mockOpenAIServer.post("/openai/v1/decisions", async (c) => {
	const forwarded = new Request(new URL("/v1/decisions", c.req.url), {
		method: "POST",
		headers: c.req.raw.headers,
		body: await c.req.text(),
	});
	return await mockOpenAIServer.fetch(forwarded);
});

// OpenAI Decisions: POST /v1/decisions takes an ordered array of named
// predicate/choice/score questions and answers in the same order. Rejects the
// TypeSafe shape so specs prove the gateway translated the request.
mockOpenAIServer.post("/v1/decisions", async (c) => {
	const body = await c.req.json();
	// Perplexity takes the System One body here: images only as inline
	// data-URL image_url parts in `state`, and no `assets` or TypeSafe headers.
	if (body.state !== undefined && !Array.isArray(body.questions)) {
		const imageUrls = (Array.isArray(body.state) ? body.state : [])
			.filter(
				(item: unknown): item is { image_url: { url: string } } =>
					typeof item === "object" &&
					item !== null &&
					(item as { type?: unknown }).type === "image_url",
			)
			.map((item: { image_url: { url: string } }) => item.image_url.url);
		if (
			body.assets !== undefined ||
			c.req.header("TypeSafe-Danger-Zone-Images") !== undefined ||
			c.req.header("TypeSafe-Danger-Zone-Long-Context") !== undefined ||
			imageUrls.some((url: string) => !url.startsWith("data:image/"))
		) {
			c.status(400);
			return c.json({
				error: { message: "Unsupported request", type: "invalid_request" },
			});
		}
		return await mockOpenAIServer.fetch(
			new Request(new URL("/v1/systemone", c.req.url), {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
			}),
		);
	}
	if (
		!Array.isArray(body.questions) ||
		(typeof body.input !== "string" && !Array.isArray(body.input))
	) {
		c.status(400);
		return c.json({
			error: {
				message: "questions must be an array and input a string or messages",
				type: "invalid_request_error",
				param: null,
				code: null,
			},
		});
	}
	if (JSON.stringify(body.input).includes("TRIGGER_ERROR")) {
		c.status(500);
		return c.json(sampleErrorResponse);
	}

	const answers = body.questions.map(
		(question: {
			type: string;
			name?: string;
			choices?: { value: string }[];
			levels?: { label: string }[];
		}) => {
			if (question.type === "predicate") {
				return { type: "predicate", name: question.name, probability: 0.92 };
			}
			if (question.type === "choice") {
				const choices = question.choices ?? [];
				return {
					type: "choice",
					name: question.name,
					choice: choices[0]?.value,
					probabilities: choices.map((choice, index) => ({
						value: choice.value,
						probability: index === 0 ? 1 : 0,
					})),
					confidence: 0.93,
				};
			}
			if (question.type === "score") {
				const levels = question.levels ?? [];
				const score = levels.length - 1;
				return {
					type: "score",
					name: question.name,
					score,
					probabilities: levels.map((level, index) => ({
						value: index,
						label: level.label,
						probability: index === score ? 1 : 0,
					})),
					confidence: 0.55,
				};
			}
			return { type: "refusal", name: question.name ?? null };
		},
	);

	return c.json({
		model: body.model,
		answers,
		usage: {
			input_tokens: 300,
			// CACHE_HIT reports a partly cached prompt so specs can check cache billing.
			input_tokens_details: JSON.stringify(body.input).includes("CACHE_HIT")
				? { cached_tokens: 200, cache_write_tokens: 50 }
				: { cached_tokens: 0, cache_write_tokens: 0 },
			output_tokens: 0,
			output_tokens_details: { reasoning_tokens: 0 },
			total_tokens: 300,
		},
	});
});

// Perplexity Search: POST /search returns ranked results. Echoes the
// received body as `mock_request` so specs can assert what was forwarded.
mockOpenAIServer.post("/search", async (c) => {
	const body = await c.req.json();
	const queries: string[] = Array.isArray(body.query)
		? body.query
		: [String(body.query ?? "")];

	const statusTrigger = extractStatusCodeTrigger(queries.join(" "));
	if (statusTrigger) {
		c.status(statusTrigger.statusCode as any);
		return c.json(statusTrigger.errorResponse);
	}

	if (queries.some((query) => query.includes("MALFORMED_SEARCH"))) {
		return c.json({ id: "mock-search-id" });
	}

	const maxResults =
		typeof body.max_results === "number" ? body.max_results : 2;
	return c.json({
		id: "mock-search-id",
		results: Array.from({ length: maxResults }, (_, index) => ({
			title: `Result ${index + 1} for ${queries[0]}`,
			url: `https://example.com/${index + 1}`,
			snippet: `Snippet ${index + 1}`,
			date: null,
			last_updated: "2026-09-01",
		})),
		server_time: null,
		mock_request: body,
	});
});

mockOpenAIServer.post("/v1/ocr", async (c) => {
	const body = await c.req.json();
	const document = body.document ?? {};
	const documentUrl =
		typeof document.document_url === "string"
			? document.document_url
			: typeof document.image_url === "string"
				? document.image_url
				: typeof document?.image_url?.url === "string"
					? document.image_url.url
					: "";

	const statusTrigger = extractStatusCodeTrigger(documentUrl);
	if (statusTrigger) {
		c.status(statusTrigger.statusCode as any);
		return c.json(statusTrigger.errorResponse);
	}
	if (documentUrl.includes("TRIGGER_ERROR")) {
		c.status(500);
		return c.json(sampleErrorResponse);
	}

	// Allow tests to control the billed page count via the URL marker
	// "PAGES_<n>"; default to a single page.
	const pagesMatch = documentUrl.match(/PAGES_(\d+)/);
	const pageCount = pagesMatch ? Number(pagesMatch[1]) : 1;

	return c.json({
		pages: Array.from({ length: pageCount }, (_, index) => ({
			index,
			markdown: `# Mock OCR page ${index}`,
			images: [],
			dimensions: { dpi: 200, height: 1024, width: 1024 },
		})),
		model: body.model ?? "mistral-ocr-latest",
		document_annotation: null,
		usage_info: { pages_processed: pageCount, doc_size_bytes: 12345 },
	});
});

const speechPaths = ["/v1/audio/speech", "/openai/v1/audio/speech"];
mockOpenAIServer.on("POST", speechPaths, async (c) => {
	const body = await c.req.json();
	const input = typeof body.input === "string" ? body.input : "";

	const statusTrigger = extractStatusCodeTrigger(input);
	if (statusTrigger) {
		c.status(statusTrigger.statusCode as any);
		return c.json(statusTrigger.errorResponse);
	}
	if (input.includes("TRIGGER_ERROR")) {
		c.status(500);
		return c.json(sampleErrorResponse);
	}

	const format =
		typeof body.response_format === "string" ? body.response_format : "mp3";
	const contentTypes: Record<string, string> = {
		mp3: "audio/mpeg",
		opus: "audio/opus",
		aac: "audio/aac",
		flac: "audio/flac",
		wav: "audio/wav",
		pcm: "audio/pcm",
	};
	const fixture = mockAudioAssets.get(format);
	const audio = fixture
		? Buffer.from(fixture)
		: Buffer.from("MOCK_OPENAI_AUDIO");

	// gpt-4o-mini-tts requests stream_format=sse: emit audio deltas followed by a
	// done event carrying token usage, mirroring OpenAI's SSE schema.
	if (body.stream_format === "sse") {
		const half = Math.ceil(audio.length / 2);
		const delta1 = audio.subarray(0, half).toString("base64");
		const delta2 = audio.subarray(half).toString("base64");
		const usage = { input_tokens: 7, output_tokens: 42, total_tokens: 49 };
		const sse =
			`data: ${JSON.stringify({ type: "speech.audio.delta", audio: delta1 })}\n\n` +
			`data: ${JSON.stringify({ type: "speech.audio.delta", audio: delta2 })}\n\n` +
			`data: ${JSON.stringify({ type: "speech.audio.done", usage })}\n\n`;
		return c.body(sse, 200, { "Content-Type": "text/event-stream" });
	}

	return c.body(audio, 200, {
		"Content-Type": contentTypes[format] ?? "audio/mpeg",
	});
});

let lastDashScopeSpeechInput: Record<string, unknown> | undefined;

export function getLastDashScopeSpeechInput():
	Record<string, unknown> | undefined {
	return lastDashScopeSpeechInput;
}

// Alibaba DashScope non-streaming TTS (SpeechSynthesizer): the response
// carries a short-lived URL to the synthesized WAV file rather than inline
// audio, so the mock points the URL back at this server's
// /mock-dashscope-audio.wav endpoint.
mockOpenAIServer.post(
	"/api/v1/services/audio/tts/SpeechSynthesizer",
	async (c) => {
		const body = await c.req.json();
		lastDashScopeSpeechInput = body.input;
		const text =
			typeof body.input?.text === "string"
				? body.input.text
				: typeof body.input?.text_prompt === "string"
					? body.input.text_prompt
					: "";

		const statusTrigger = extractStatusCodeTrigger(text);
		if (statusTrigger) {
			c.status(statusTrigger.statusCode as any);
			return c.json(statusTrigger.errorResponse);
		}
		if (text.includes("TRIGGER_ERROR")) {
			c.status(500);
			return c.json(sampleErrorResponse);
		}

		const origin = new URL(c.req.url).origin;
		return c.json({
			output: {
				audio: {
					url: `${origin}/mock-dashscope-audio.wav${text === "TRIGGER_DELAYED_AUDIO" ? "?delay=1" : ""}`,
				},
				finish_reason: "stop",
			},
			// DashScope counts each CJK character as two billable characters and
			// reports token usage alongside; TRIGGER_NO_TOKEN_USAGE drops the
			// token counts.
			usage: {
				characters: [...text].reduce(
					(count, char) => count + (/\p{Script=Han}/u.test(char) ? 2 : 1),
					0,
				),
				...(text.includes("TRIGGER_NO_TOKEN_USAGE")
					? {}
					: { input_tokens: 12, output_tokens: 345 }),
			},
			request_id: "mock-dashscope-request-id",
		});
	},
);

mockOpenAIServer.get("/mock-dashscope-audio.wav", async (c) => {
	if (c.req.query("delay")) {
		await delay(350);
	}
	const audio = Buffer.from("MOCK_DASHSCOPE_AUDIO");
	return c.body(audio, 200, { "Content-Type": "audio/wav" });
});

// xAI speech-to-text: POST /v1/stt accepts a multipart form with the audio
// file (or a url field) and returns the transcript with word-level timestamps
// and the billed audio duration in seconds.
mockOpenAIServer.post("/v1/stt", async (c) => {
	const form = await c.req.formData();
	const file = form.get("file");
	const url = form.get("url");
	const fileName = file instanceof File ? file.name : "";
	const marker = typeof url === "string" ? url : fileName;

	const statusTrigger = extractStatusCodeTrigger(marker);
	if (statusTrigger) {
		c.status(statusTrigger.statusCode as any);
		return c.json(statusTrigger.errorResponse);
	}
	if (marker.includes("TRIGGER_ERROR")) {
		c.status(500);
		return c.json(sampleErrorResponse);
	}
	if (!(file instanceof File) && typeof url !== "string") {
		c.status(400);
		return c.json(sampleErrorResponse);
	}

	return c.json({
		text: "The balance is $167,983.15.",
		language: "English",
		duration: 3.45,
		words: [
			{ text: "The", start: 0.24, end: 0.48 },
			{ text: "balance", start: 0.48, end: 0.96 },
			{ text: "is", start: 0.96, end: 1.12 },
			{ text: "$167,983.15.", start: 1.12, end: 3.2 },
		],
	});
});

// ElevenLabs speech-to-text: POST /v1/speech-to-text takes model_id plus a file
// (or source_url) and returns Scribe's chunk shape. The response echoes the
// option fields so specs can assert what the gateway forwarded.
mockOpenAIServer.post("/v1/speech-to-text", async (c) => {
	if (!c.req.header("xi-api-key")) {
		c.status(401);
		return c.json({ detail: { status: "invalid_api_key" } });
	}
	const form = await c.req.formData();
	const file = form.get("file");
	const sourceUrl = form.get("source_url");
	const modelId = form.get("model_id");
	if (
		typeof modelId !== "string" ||
		(!(file instanceof File) && typeof sourceUrl !== "string")
	) {
		c.status(422);
		return c.json({
			detail: [{ msg: "model_id and file or source_url are required" }],
		});
	}
	const field = (name: string) => {
		const value = form.get(name);
		return typeof value === "string" ? value : null;
	};
	return c.json({
		language_code: "eng",
		language_probability: 0.99,
		text: "Hello world.",
		words: [
			{
				text: "Hello",
				start: 0.1,
				end: 0.5,
				type: "word",
				speaker_id: "speaker_0",
				logprob: 0,
			},
			{
				text: " ",
				start: 0.5,
				end: 0.6,
				type: "spacing",
				speaker_id: "speaker_0",
				logprob: 0,
			},
			{
				text: "world.",
				start: 0.6,
				end: 1.2,
				type: "word",
				speaker_id: "speaker_1",
				logprob: 0,
			},
		],
		audio_duration_secs: 7.2,
		transcription_id: "mock-transcription-id",
		mock_received: {
			model_id: modelId,
			language_code: field("language_code"),
			diarize: field("diarize"),
			no_verbatim: field("no_verbatim"),
		},
	});
});

// Gemini Transcribe: POST /v1beta/interactions with an audio input and a
// transcription_config returns a transcript step with word_info annotations.
let lastGeminiTranscriptionRequest:
	| { apiKey: string | undefined; url: string; body: Record<string, unknown> }
	| undefined;

export function getLastGeminiTranscriptionRequest() {
	return lastGeminiTranscriptionRequest;
}

mockOpenAIServer.post("/v1beta/interactions", async (c) => {
	const apiKey = c.req.header("x-goog-api-key");
	const body = await c.req.json();
	lastGeminiTranscriptionRequest = { apiKey, url: c.req.url, body };
	if (!apiKey) {
		c.status(401);
		return c.json({ error: { code: 401, message: "API key not valid" } });
	}
	return c.json({
		id: "mock-interaction-id",
		status: "completed",
		model: body.model,
		steps: [
			{
				type: "model_output",
				content: [
					{
						type: "text",
						text: "Hello world.",
						annotations: [
							{
								type: "word_info",
								text: "Hello",
								speaker: "spk:0",
								language_code: "en",
								start_offset: "0.100s",
								end_offset: "0.500s",
							},
							{
								type: "word_info",
								text: "world.",
								speaker: "spk:1",
								language_code: "en",
								start_offset: "0.600s",
								end_offset: "1.200s",
							},
						],
					},
				],
			},
		],
		usage: {
			total_input_tokens: 190,
			input_tokens_by_modality: [
				{ modality: "audio", tokens: 180 },
				{ modality: "text", tokens: 10 },
			],
			total_output_tokens: 40,
			total_tokens: 230,
		},
	});
});

// Alibaba Qwen-Audio-ASR: POST /api/v1/services/aigc/multimodal-generation/
// generation with an input_audio message returns the transcript, word
// timestamps in milliseconds and token usage. Diarization adds speaker ids.
let lastDashScopeTranscriptionRequest:
	{ authorization: string | undefined; body: Record<string, any> } | undefined;

export function getLastDashScopeTranscriptionRequest() {
	return lastDashScopeTranscriptionRequest;
}

const dashScopeImageRequests: Record<string, any>[] = [];

/** The image requests since the last call. */
export function takeDashScopeImageRequests() {
	return dashScopeImageRequests.splice(0);
}

mockOpenAIServer.post(
	"/api/v1/services/aigc/multimodal-generation/generation",
	async (c) => {
		const body = await c.req.json();
		// An image model: replay the recorded answer named in the prompt, with
		// inline pictures. After ":fail" the first image failed and is not counted,
		// after ":lost" it is missing but counted.
		const prompt: string = body.input?.messages?.[0]?.content?.at(-1)?.text;
		const batch = /MOCK_IMAGE_BATCH:([\w.-]+)(:fail|:lost)?/.exec(prompt ?? "");
		if (batch) {
			dashScopeImageRequests.push(body);
			const answer = JSON.parse(
				readFileSync(
					new URL(
						"../test-fixtures/dashscope-batch-images.json",
						import.meta.url,
					),
					"utf8",
				),
			)[batch[1]];
			if (batch[2]) {
				answer.output.choices[0].message.content.shift();
			}
			if (batch[2] === ":fail") {
				answer.usage[
					"image_count" in answer.usage ? "image_count" : "output_image_count"
				] -= 1;
			}
			for (const choice of answer.output.choices) {
				for (const item of choice.message.content) {
					item.image = readFixtureImageDataUrl();
				}
			}
			return c.json(answer);
		}
		lastDashScopeTranscriptionRequest = {
			authorization: c.req.header("Authorization"),
			body,
		};
		const diarize = body.parameters?.speaker_diarization_enabled === true;
		const sentence = {
			sentence_id: 1,
			begin_time: 100,
			end_time: 1200,
			text: "Hello world. ",
			channel_id: 0,
			sentence_end: true,
			...(diarize ? { speaker_id: 0 } : {}),
			words: [
				{
					begin_time: 100,
					end_time: 500,
					text: "Hello",
					punctuation: "",
					fixed: true,
					speaker_id: diarize ? 0 : null,
				},
				{
					begin_time: 600,
					end_time: 1200,
					text: " world",
					punctuation: ". ",
					fixed: true,
					speaker_id: diarize ? 1 : null,
				},
			],
		};
		if (body.model === "qwen-audio-4-asr") {
			return c.json({
				sentence,
				text: "Hello world. ",
				usage: { duration: 2, input_tokens: 0, output_tokens: 0 },
				request_id: "mock-dashscope-asr-request-id",
			});
		}
		return c.json({
			output: {
				sentence,
				text: "Hello world. ",
				...(diarize ? { sentences: [sentence] } : {}),
			},
			usage: {
				duration: 2,
				input_tokens: 40,
				output_tokens: 12,
				total_tokens: 52,
			},
			request_id: "mock-dashscope-asr-request-id",
		});
	},
);

// ElevenLabs text-to-speech: POST /v1/text-to-speech/{voice_id}?output_format=…
// Returns the audio already encoded; the content type is derived from the
// requested output_format query param.
let lastElevenLabsVoiceId: string | undefined;

export function getLastElevenLabsVoiceId(): string | undefined {
	return lastElevenLabsVoiceId;
}

mockOpenAIServer.post("/v1/text-to-speech/:voiceId", async (c) => {
	lastElevenLabsVoiceId = c.req.param("voiceId");
	const body = await c.req.json();
	const text = typeof body.text === "string" ? body.text : "";

	const statusTrigger = extractStatusCodeTrigger(text);
	if (statusTrigger) {
		c.status(statusTrigger.statusCode as any);
		return c.json(statusTrigger.errorResponse);
	}
	if (text.includes("TRIGGER_ERROR")) {
		c.status(500);
		return c.json(sampleErrorResponse);
	}
	if (lastElevenLabsVoiceId === "NoAccessVoiceId00000") {
		return c.json(
			{
				detail: {
					status: "voice_access_denied",
					code: "voice_access_denied",
					message: "You do not have access to this voice.",
				},
			},
			403,
		);
	}

	const outputFormat = c.req.query("output_format") ?? "mp3_44100_128";
	const contentType = outputFormat.startsWith("wav")
		? "audio/wav"
		: outputFormat.startsWith("pcm")
			? "audio/pcm"
			: outputFormat.startsWith("opus")
				? "audio/opus"
				: "audio/mpeg";
	const audio = Buffer.from("MOCK_ELEVENLABS_AUDIO");

	return c.body(audio, 200, { "Content-Type": contentType });
});

// DeepInfra rerank: POST /v1/inference/{owner}/{model} scores each document
// against the query and reports the input tokens the gateway bills on.
mockOpenAIServer.post("/v1/inference/:owner/:model", async (c) => {
	const body = await c.req.json();
	const documents: string[] = Array.isArray(body.documents)
		? body.documents
		: [];
	const queries: string[] = Array.isArray(body.queries) ? body.queries : [];
	const combinedInput = [...queries, ...documents].join(" ");

	const statusTrigger = extractStatusCodeTrigger(combinedInput);
	if (statusTrigger) {
		c.status(statusTrigger.statusCode as any);
		return c.json(statusTrigger.errorResponse);
	}

	if (combinedInput.includes("TRIGGER_ERROR")) {
		c.status(500);
		return c.json(sampleErrorResponse);
	}

	return c.json({
		scores: documents.map((_, index) => {
			const penalty = index * 0.1;
			return 1 - penalty;
		}),
		input_tokens: combinedInput.length,
	});
});

// Cohere rerank: POST /v1/rerank returns ranked results and, for token-billed
// models, the billed input tokens in meta.billed_units.
mockOpenAIServer.post("/v1/rerank", async (c) => {
	const body = await c.req.json();
	const documents: string[] = Array.isArray(body.documents)
		? body.documents
		: [];
	const combinedInput = [body.query, ...documents].join(" ");
	// Prime Intellect ids carry an org prefix; it reports usage.total_tokens.
	if (typeof body.model === "string" && body.model.startsWith("qwen/")) {
		return c.json({
			id: "mock-prime-rerank",
			model: body.model,
			results: documents.map((text, index) => {
				const penalty = index * 0.1;
				return { index, relevance_score: 1 - penalty, document: { text } };
			}),
			usage: { total_tokens: combinedInput.length },
		});
	}
	return c.json({
		id: "mock-cohere-rerank",
		results: documents.map((text, index) => {
			const penalty = index * 0.1;
			return {
				index,
				relevance_score: 1 - penalty,
				...(body.return_documents ? { document: { text } } : {}),
			};
		}),
		meta: {
			api_version: { version: "1" },
			billed_units: { input_tokens: combinedInput.length },
		},
	});
});

// Bedrock rerank (InvokeModel): only query, documents and top_n; any other
// key is a 400, and the response carries no usage.
mockOpenAIServer.post("/model/:model/invoke", async (c) => {
	const body = await c.req.json();
	const extraneous = Object.keys(body).find(
		(key) => !["query", "documents", "top_n"].includes(key),
	);
	if (extraneous) {
		c.status(400);
		return c.json({
			message: `Malformed input request: #: extraneous key [${extraneous}] is not permitted`,
		});
	}
	const documents: string[] = Array.isArray(body.documents)
		? body.documents
		: [];
	const results = documents
		.map((_, index) => {
			const penalty = index * 0.1;
			return { index, relevance_score: 1 - penalty };
		})
		.slice(0, typeof body.top_n === "number" ? body.top_n : undefined);
	return c.json({ results });
});

const embeddingPaths = ["/v1/embeddings", "/openai/v1/embeddings"];
mockOpenAIServer.on("POST", embeddingPaths, async (c) => {
	const body = await c.req.json();
	const inputs = Array.isArray(body.input) ? body.input : [body.input];
	const combinedInput = inputs
		.map((item: any) =>
			typeof item === "string" ? item : JSON.stringify(item ?? null),
		)
		.join(" ");

	const timeoutDelay = extractTimeoutDelay(combinedInput);
	if (timeoutDelay) {
		await delay(timeoutDelay);
	}

	const statusTrigger = extractStatusCodeTrigger(combinedInput);
	if (statusTrigger) {
		c.status(statusTrigger.statusCode as any);
		return c.json(statusTrigger.errorResponse);
	}

	if (combinedInput.includes("TRIGGER_ERROR")) {
		c.status(500);
		return c.json(sampleErrorResponse);
	}

	// Any request authenticated with a key whose token contains EMBED_FAIL_KEY
	// fails with 500 on every call. Unlike the global TRIGGER_FAIL_ONCE counter,
	// this is keyed on the credential, so tests can mark one specific provider
	// key as persistently unhealthy and verify health-aware key selection routes
	// subsequent requests onto the other key.
	const embeddingsAuthHeader = c.req.header("authorization") ?? "";
	if (embeddingsAuthHeader.includes("EMBED_FAIL_KEY")) {
		c.status(500);
		return c.json(sampleErrorResponse);
	}

	// First call with TRIGGER_FAIL_ONCE fails with 500, subsequent calls fall
	// through to the success path. Lets embedding key-rotation tests verify
	// that the gateway retries with another key after an upstream failure.
	if (combinedInput.includes("TRIGGER_FAIL_ONCE")) {
		failOnceCounter++;
		if (failOnceCounter === 1) {
			c.status(500);
			return c.json(sampleErrorResponse);
		}
	}

	const requestedDimensions =
		typeof body.dimensions === "number" && body.dimensions > 0
			? body.dimensions
			: 1536;
	const isTokenArray =
		Array.isArray(body.input) &&
		body.input.length > 0 &&
		body.input.every((item: unknown) => typeof item === "number");
	const items =
		Array.isArray(body.input) && !isTokenArray ? body.input.length : 1;
	// Perplexity returns base64 signed int8 vectors (1024 dims by default).
	if (body.encoding_format === "base64_int8") {
		const dims =
			typeof body.dimensions === "number" && body.dimensions > 0
				? body.dimensions
				: 1024;
		const promptTokens = combinedInput.length || 1;
		return c.json({
			object: "list",
			data: Array.from({ length: items }, (_, index) => ({
				object: "embedding",
				index,
				embedding: Buffer.from(
					Int8Array.from({ length: dims }, (__, dim) =>
						dim % 2 === 0 ? 100 - index : -50,
					).buffer,
				).toString("base64"),
			})),
			model: body.model,
			usage: {
				prompt_tokens: promptTokens,
				total_tokens: promptTokens,
				cost: { currency: "USD", input_cost: 0, total_cost: 0 },
			},
		});
	}
	const data = Array.from({ length: items }, (_, index) => ({
		object: "embedding",
		index,
		embedding: Array.from({ length: requestedDimensions }, (__, dim) => {
			const base = dim % 2 === 0 ? 0.0023 : -0.0042;
			const offset = index / 100000;
			return base + offset;
		}),
	}));

	const promptTokens = combinedInput.length || 1;

	return c.json({
		object: "list",
		data,
		model: body.model ?? "text-embedding-3-small",
		usage: {
			prompt_tokens: promptTokens,
			total_tokens: promptTokens,
		},
	});
});

function buildGoogleEmbeddingValues(
	text: string,
	dimensions: number,
	index: number,
): number[] {
	void text;
	return Array.from({ length: dimensions }, (__, dim) => {
		const base = dim % 2 === 0 ? 0.0011 : -0.0033;
		const offset = index / 100000;
		return base + offset;
	});
}

// Mirror real Google behavior: gemini-embedding-2 returns usageMetadata,
// gemini-embedding-001 does not. This lets us exercise both code paths.
function googleReturnsUsageMetadata(modelName: string): boolean {
	return modelName !== "gemini-embedding-001";
}

function googleTokensFor(text: string): number {
	// Deliberately distinct from the gateway's ceil(chars/4) fallback so
	// tests can detect when upstream usage is used vs. estimated.
	return Math.max(1, Math.floor(text.length / 5));
}

function parseGoogleAiStudioPath(
	path: string,
): { modelName: string; action: string } | null {
	const match = path.match(/^\/v1beta\/models\/([^/:]+):([^/]+)$/);
	if (!match) {
		return null;
	}
	return { modelName: match[1], action: match[2] };
}

async function handleGoogleEmbedContent(c: Context, modelName: string) {
	const body = await c.req.json();
	const text =
		typeof body?.content?.parts?.[0]?.text === "string"
			? body.content.parts[0].text
			: "";
	const statusTrigger = extractStatusCodeTrigger(text);
	if (statusTrigger) {
		c.status(statusTrigger.statusCode as any);
		return c.json(statusTrigger.errorResponse);
	}
	if (text.includes("TRIGGER_ERROR")) {
		c.status(500);
		return c.json({
			error: {
				code: 500,
				message: "Internal server error",
				status: "INTERNAL",
			},
		});
	}
	const dimensions =
		typeof body?.outputDimensionality === "number" &&
		body.outputDimensionality > 0
			? body.outputDimensionality
			: 3072;
	const response: Record<string, unknown> = {
		embedding: {
			values: buildGoogleEmbeddingValues(text, dimensions, 0),
		},
	};
	if (googleReturnsUsageMetadata(modelName)) {
		response.usageMetadata = { promptTokenCount: googleTokensFor(text) };
	}
	return c.json(response);
}

async function handleGoogleBatchEmbedContents(c: Context, modelName: string) {
	const body = await c.req.json();
	const requests = Array.isArray(body?.requests) ? body.requests : [];
	const combinedInput = requests
		.map(
			(req: any) =>
				(typeof req?.content?.parts?.[0]?.text === "string"
					? req.content.parts[0].text
					: "") ?? "",
		)
		.join(" ");
	const statusTrigger = extractStatusCodeTrigger(combinedInput);
	if (statusTrigger) {
		c.status(statusTrigger.statusCode as any);
		return c.json(statusTrigger.errorResponse);
	}
	if (combinedInput.includes("TRIGGER_ERROR")) {
		c.status(500);
		return c.json({
			error: {
				code: 500,
				message: "Internal server error",
				status: "INTERNAL",
			},
		});
	}
	const embeddings = requests.map((req: any, index: number) => {
		const text =
			typeof req?.content?.parts?.[0]?.text === "string"
				? req.content.parts[0].text
				: "";
		const dimensions =
			typeof req?.outputDimensionality === "number" &&
			req.outputDimensionality > 0
				? req.outputDimensionality
				: 3072;
		return {
			values: buildGoogleEmbeddingValues(text, dimensions, index),
		};
	});
	const response: Record<string, unknown> = { embeddings };
	if (googleReturnsUsageMetadata(modelName)) {
		response.usageMetadata = {
			promptTokenCount: requests.reduce(
				(sum: number, req: any) =>
					sum +
					googleTokensFor(
						typeof req?.content?.parts?.[0]?.text === "string"
							? req.content.parts[0].text
							: "",
					),
				0,
			),
		};
	}
	return c.json(response);
}

let lastGoogleSpeechPart: Record<string, unknown> | undefined;

export function getLastGoogleSpeechPart(): Record<string, unknown> | undefined {
	return lastGoogleSpeechPart;
}

// 44-byte RIFF/WAVE header for mono 16-bit PCM at 24 kHz.
function wavHeader(dataLength: number): Buffer {
	const header = Buffer.alloc(44);
	header.write("RIFF", 0);
	header.writeUInt32LE(36 + dataLength, 4);
	header.write("WAVE", 8);
	header.write("fmt ", 12);
	header.writeUInt32LE(16, 16);
	header.writeUInt16LE(1, 20);
	header.writeUInt16LE(1, 22);
	header.writeUInt32LE(24000, 24);
	header.writeUInt32LE(48000, 28);
	header.writeUInt16LE(2, 32);
	header.writeUInt16LE(16, 34);
	header.write("data", 36);
	header.writeUInt32LE(dataLength, 40);
	return header;
}

async function handleGoogleGenerateContent(c: Context) {
	const body = await c.req.json();
	const shouldError = body.contents?.some?.((content: any) =>
		content.parts?.some?.((part: any) =>
			part.text?.includes?.("TRIGGER_ERROR"),
		),
	);
	if (shouldError) {
		c.status(500);
		return c.json({
			error: {
				code: 500,
				message: "Internal server error",
				status: "INTERNAL",
			},
		});
	}
	// First call with TRIGGER_FAIL_ONCE fails with 500, subsequent calls
	// succeed. Uses the shared failOnceCounter (reset via resetFailOnceCounter)
	// so retry behavior can be exercised on the Gemini-format endpoint too.
	const failOnce = body.contents?.some?.((content: any) =>
		content.parts?.some?.((part: any) =>
			part.text?.includes?.("TRIGGER_FAIL_ONCE"),
		),
	);
	if (failOnce) {
		failOnceCounter++;
		if (failOnceCounter === 1) {
			c.status(500);
			return c.json({
				error: {
					code: 500,
					message: "Internal server error (fail once)",
					status: "INTERNAL",
				},
			});
		}
	}
	// Speech generation: when the caller requests AUDIO output, return an
	// inlineData audio part (base64-encoded PCM) like Gemini TTS models do.
	const responseModalities: string[] =
		body.generationConfig?.responseModalities ?? [];
	if (responseModalities.includes("AUDIO")) {
		lastGoogleSpeechPart = body.contents?.[0]?.parts?.[0];
		const speechText = lastGoogleSpeechPart?.text;
		if (speechText === "TRIGGER_NO_AUDIO") {
			return c.json({ candidates: [{ finishReason: "STOP" }] });
		}
		if (speechText === "TRIGGER_SAFETY") {
			return c.json({ promptFeedback: { blockReason: "SAFETY" } });
		}
		if (speechText === "TRIGGER_DELAYED_AUDIO") {
			return new Response(
				new ReadableStream({
					async start(controller) {
						const encoder = new TextEncoder();
						controller.enqueue(encoder.encode(" "));
						await delay(350);
						controller.enqueue(
							encoder.encode(
								JSON.stringify({
									candidates: [
										{
											content: {
												parts: [
													{
														inlineData: { mimeType: "audio/pcm", data: "AAAA" },
													},
												],
											},
											finishReason: "STOP",
										},
									],
								}),
							),
						);
						controller.close();
					},
				}),
				{ headers: { "Content-Type": "application/json" } },
			);
		}
		// 8 samples of 16-bit silence as a deterministic PCM payload.
		const pcm = Buffer.alloc(16);
		// Gemini 3.8 TTS returns a complete WAV file for unary requests.
		const isWav = c.req.path.includes("gemini-3.8-");
		const audio = isWav ? Buffer.concat([wavHeader(pcm.length), pcm]) : pcm;
		return c.json({
			candidates: [
				{
					content: {
						parts: [
							{
								inlineData: {
									mimeType: isWav
										? "audio/wav"
										: "audio/L16;codec=pcm;rate=24000",
									data: audio.toString("base64"),
								},
							},
						],
						role: "model",
					},
					finishReason: "STOP",
					index: 0,
				},
			],
			usageMetadata: {
				promptTokenCount: 5,
				candidatesTokenCount: 42,
				totalTokenCount: 47,
			},
		});
	}

	const userMessage =
		body.contents?.find?.((entry: any) => entry.role === "user")?.parts?.[0]
			?.text ?? "";

	const candidateCount =
		typeof body.generationConfig?.candidateCount === "number"
			? body.generationConfig.candidateCount
			: 1;
	if (candidateCount > 8 || candidateCount < 1) {
		c.status(400);
		return c.json({
			error: {
				code: 400,
				message:
					"* GenerateContentRequest.generation_config.candidate_count: candidate_count must be in the range [1, 8].\n",
				status: "INVALID_ARGUMENT",
			},
		});
	}
	if (candidateCount > 1) {
		// Mirror the real AI Studio quirk: candidate 0's parts contain its own
		// output followed by a verbatim copy of every other candidate's parts,
		// so tests exercise the gateway's de-duplication.
		const variantPart = (i: number) => ({
			text: `Google variant ${i + 1} for: "${userMessage}"`,
		});
		const candidates = Array.from({ length: candidateCount }, (_, i) => ({
			content: {
				parts:
					i === 0
						? [
								variantPart(0),
								...Array.from({ length: candidateCount - 1 }, (__, j) =>
									variantPart(j + 1),
								),
							]
						: [variantPart(i)],
				role: "model",
			},
			finishReason: "STOP",
			index: i,
		}));
		const candidatesTokenCount = 20 * candidateCount;
		return c.json({
			candidates,
			usageMetadata: {
				promptTokenCount: 10,
				candidatesTokenCount,
				totalTokenCount: 10 + candidatesTokenCount,
			},
		});
	}

	return c.json({
		candidates: [
			{
				content: {
					parts: [
						{
							text: `Hello! I received your message: "${userMessage}". This is a mock Google AI response.`,
						},
					],
					role: "model",
				},
				finishReason: "STOP",
				index: 0,
			},
		],
		usageMetadata: {
			promptTokenCount: 10,
			candidatesTokenCount: 20,
			totalTokenCount: 30,
		},
	});
}

mockOpenAIServer.post("/v1beta/models/:rest{.+}", async (c) => {
	const parsed = parseGoogleAiStudioPath(c.req.path);
	if (!parsed) {
		c.status(404);
		return c.json({ error: { code: 404, message: "Not found" } });
	}
	const { modelName, action } = parsed;
	if (action === "embedContent") {
		return await handleGoogleEmbedContent(c, modelName);
	}
	if (action === "batchEmbedContents") {
		return await handleGoogleBatchEmbedContents(c, modelName);
	}
	if (action === "generateContent") {
		return await handleGoogleGenerateContent(c);
	}
	c.status(404);
	return c.json({ error: { code: 404, message: "Not found" } });
});

mockOpenAIServer.post("/v1/videos", async (c) => {
	const contentType = c.req.header("content-type") ?? "";
	const isMultipart = contentType.includes("multipart/form-data");
	const body = isMultipart
		? await c.req.parseBody({ all: true })
		: await c.req.json();
	const prompt = typeof body.prompt === "string" ? body.prompt : "";
	const statusTrigger = extractStatusCodeTrigger(prompt);
	if (statusTrigger) {
		c.status(statusTrigger.statusCode as any);
		return c.json(statusTrigger.errorResponse);
	}
	videoCounter++;
	const id = `video_${videoCounter}`;
	const videoSize = getMockVideoSizeMetadata(body.size);
	const inputReferenceField = body.input_reference;
	const inputReferenceFiles = Array.isArray(inputReferenceField)
		? inputReferenceField.filter(
				(value): value is File => value instanceof File,
			)
		: inputReferenceField instanceof File
			? [inputReferenceField]
			: [];
	const firstFrame = inputReferenceFiles[0]
		? await extractMockVideoFileImage(inputReferenceFiles[0])
		: extractMockVideoImage(body.first_image ?? body.image);
	const lastFrame = inputReferenceFiles[1]
		? await extractMockVideoFileImage(inputReferenceFiles[1])
		: extractMockVideoImage(body.last_frame);
	const job: MockVideoJobState = {
		id,
		object: "video",
		model: body.model ?? "veo-3.1",
		status: "queued",
		progress: 0,
		firstFrame,
		lastFrame,
		size: videoSize.size,
		duration:
			typeof body.seconds === "string"
				? Number(body.seconds)
				: typeof body.seconds === "number"
					? body.seconds
					: 8,
		resolution: videoSize.resolution,
		width: videoSize.width,
		height: videoSize.height,
		created_at: Math.floor(Date.now() / 1000),
		completed_at: null,
		expires_at: null,
		error: null,
	};

	videoJobs.set(id, job);

	return c.json(job);
});

mockOpenAIServer.post("/v1/videos/generations", async (c) => {
	const body = await c.req.json();
	const prompt = typeof body.prompt === "string" ? body.prompt : "";
	const statusTrigger = extractStatusCodeTrigger(prompt);
	if (statusTrigger) {
		c.status(statusTrigger.statusCode as Parameters<typeof c.status>[0]);
		return c.json(statusTrigger.errorResponse);
	}
	videoCounter++;
	const id = `video_${videoCounter}`;
	const videoSize = getMockVideoSizeMetadata(body.size);
	const job: MockVideoJobState = {
		id,
		object: "video",
		model: body.model ?? "grok-imagine-video-1.5",
		status: "queued",
		progress: 0,
		firstFrame: extractMockVideoImage(body.image),
		size: videoSize.size,
		duration:
			typeof body.duration === "number"
				? body.duration
				: typeof body.duration === "string"
					? Number(body.duration)
					: 8,
		resolution: videoSize.resolution,
		width: videoSize.width,
		height: videoSize.height,
		created_at: Math.floor(Date.now() / 1000),
		completed_at: null,
		expires_at: null,
		error: null,
	};

	videoJobs.set(id, job);

	return c.json(job);
});

mockOpenAIServer.post("/contents/generations/tasks", async (c) => {
	const body = await c.req.json();
	const content = Array.isArray(body.content) ? body.content : [];
	const promptItem = content.find(
		(item: unknown): item is { text: string } =>
			!!item &&
			typeof item === "object" &&
			(item as Record<string, unknown>).type === "text",
	);
	const prompt =
		promptItem && typeof promptItem.text === "string" ? promptItem.text : "";
	const statusTrigger = extractStatusCodeTrigger(prompt);
	if (statusTrigger) {
		c.status(statusTrigger.statusCode as any);
		return c.json(statusTrigger.errorResponse);
	}

	// ModelArk rejects any ratio but "adaptive" with a Seedance 2.5/2.6 first
	// frame.
	if (
		typeof body.model === "string" &&
		(body.model.startsWith("dreamina-seedance-2-5") ||
			body.model.startsWith("dreamina-seedance-2-6")) &&
		body.ratio !== "adaptive" &&
		content.some(
			(entry: unknown) =>
				!!entry &&
				typeof entry === "object" &&
				(entry as Record<string, unknown>).role === "first_frame",
		)
	) {
		c.status(400);
		return c.json({
			error: {
				code: "InvalidParameter.TaskTypeConstraint",
				message:
					"For first-frame or first-last-frame generation, the output ratio follows the first-frame image",
				param: "ratio",
			},
		});
	}

	const parseFrameByRole = (role: string) => {
		const item = content.find(
			(entry: unknown): entry is Record<string, unknown> =>
				!!entry &&
				typeof entry === "object" &&
				(entry as Record<string, unknown>).role === role,
		);
		const url =
			item &&
			typeof item.image_url === "object" &&
			item.image_url !== null &&
			typeof (item.image_url as Record<string, unknown>).url === "string"
				? ((item.image_url as Record<string, unknown>).url as string)
				: undefined;
		if (!url) {
			return undefined;
		}
		const match = url.match(/^data:([^;]+);base64,(.*)$/);
		if (!match) {
			return undefined;
		}
		return {
			mimeType: match[1],
			bytesBase64Encoded: match[2],
		};
	};

	const referenceImages: Array<{
		mimeType: string;
		bytesBase64Encoded: string;
		referenceType: string;
	}> = [];
	for (const entry of content) {
		if (
			!entry ||
			typeof entry !== "object" ||
			(entry as Record<string, unknown>).role !== "reference_image"
		) {
			continue;
		}
		const imageUrl = (entry as Record<string, unknown>).image_url;
		const url =
			typeof imageUrl === "object" &&
			imageUrl !== null &&
			typeof (imageUrl as Record<string, unknown>).url === "string"
				? ((imageUrl as Record<string, unknown>).url as string)
				: undefined;
		const match = url?.match(/^data:([^;]+);base64,(.*)$/);
		if (!match) {
			continue;
		}
		referenceImages.push({
			mimeType: match[1],
			bytesBase64Encoded: match[2],
			referenceType: "reference_image",
		});
	}

	const referenceVideoUrls: string[] = [];
	for (const entry of content) {
		if (
			!entry ||
			typeof entry !== "object" ||
			(entry as Record<string, unknown>).role !== "reference_video"
		) {
			continue;
		}
		const videoUrl = (entry as Record<string, unknown>).video_url;
		const url =
			typeof videoUrl === "object" &&
			videoUrl !== null &&
			typeof (videoUrl as Record<string, unknown>).url === "string"
				? ((videoUrl as Record<string, unknown>).url as string)
				: undefined;
		if (url) {
			referenceVideoUrls.push(url);
		}
	}

	videoCounter++;
	const id = `bytedance_task_${videoCounter}`;
	const job: MockVideoJobState = {
		id,
		object: "video",
		model: typeof body.model === "string" ? body.model : "seedance-2-0",
		status: "queued",
		progress: 0,
		firstFrame: parseFrameByRole("first_frame"),
		lastFrame: parseFrameByRole("last_frame"),
		referenceImages: referenceImages.length > 0 ? referenceImages : undefined,
		referenceVideoUrls:
			referenceVideoUrls.length > 0 ? referenceVideoUrls : undefined,
		duration: typeof body.duration === "number" ? body.duration : undefined,
		ratio: typeof body.ratio === "string" ? body.ratio : undefined,
		resolution:
			typeof body.resolution === "string" ? body.resolution : undefined,
		requestBody: body,
		created_at: Math.floor(Date.now() / 1000),
		completed_at: null,
		expires_at: null,
		error: null,
	};

	videoJobs.set(id, job);

	return c.json({
		id,
		status: "queued",
	});
});

mockOpenAIServer.post("/api/v1/model/uploadMedia", async (c) => {
	const authHeader = c.req.header("Authorization");
	if (!authHeader?.startsWith("Bearer ")) {
		c.status(401);
		return c.json({
			error: {
				message: "Unauthorized",
			},
		});
	}

	const formData = await c.req.formData();
	const file = formData.get("file");
	if (!(file instanceof File)) {
		c.status(400);
		return c.json({
			error: {
				message: "file is required",
			},
		});
	}

	videoCounter++;
	const url = `${currentMockServerUrl}/uploads/atlascloud-media-${videoCounter}.png`;
	if (videoCounter % 2 === 0) {
		return c.json({
			data: url,
		});
	}
	return c.json({
		data: {
			temporary_url: url,
		},
	});
});

mockOpenAIServer.post("/api/v1/model/generateVideo", async (c) => {
	const body = await c.req.json();
	const prompt = typeof body.prompt === "string" ? body.prompt : "";
	const statusTrigger = extractStatusCodeTrigger(prompt);
	if (statusTrigger) {
		c.status(statusTrigger.statusCode as any);
		return c.json(statusTrigger.errorResponse);
	}

	videoCounter++;
	const id = `atlascloud_prediction_${videoCounter}`;
	const videoSize =
		body.aspect_ratio === "9:16"
			? getMockVideoSizeMetadata("720x1280")
			: getMockVideoSizeMetadata("1280x720");
	const imageUrls = [
		typeof body.image === "string" ? body.image : null,
		typeof body.end_image === "string" ? body.end_image : null,
		typeof body.image_url === "string" ? body.image_url : null,
		typeof body.end_image_url === "string" ? body.end_image_url : null,
		...(Array.isArray(body.reference_image_urls)
			? body.reference_image_urls.filter(
					(value: unknown): value is string => typeof value === "string",
				)
			: []),
	].filter((value): value is string => value !== null);
	const referenceVideoUrls = Array.isArray(body.reference_video_urls)
		? body.reference_video_urls.filter(
				(value: unknown): value is string => typeof value === "string",
			)
		: [];
	const job: MockVideoJobState = {
		id,
		object: "video",
		model: typeof body.model === "string" ? body.model : "atlascloud-video",
		status: "queued",
		progress: 0,
		imageUrls,
		referenceVideoUrls,
		requestBody: body,
		size: videoSize.size,
		duration: typeof body.duration === "number" ? body.duration : undefined,
		resolution: videoSize.resolution,
		width: videoSize.width,
		height: videoSize.height,
		generateAudio:
			typeof body.sound === "boolean"
				? body.sound
				: typeof body.audio === "boolean"
					? body.audio
					: undefined,
		created_at: Math.floor(Date.now() / 1000),
		completed_at: null,
		expires_at: null,
		error: null,
	};

	videoJobs.set(id, job);

	return c.json({
		data: {
			id,
			status: "created",
		},
	});
});

mockOpenAIServer.post("/v2/video_generation", async (c) => {
	const body = await c.req.json();
	const content: Record<string, unknown>[] = Array.isArray(body.content)
		? body.content
		: [];
	const promptItem = content.find((item) => item.type === "text");
	const prompt = typeof promptItem?.text === "string" ? promptItem.text : "";
	const statusTrigger = extractStatusCodeTrigger(prompt);
	if (statusTrigger) {
		c.status(statusTrigger.statusCode as any);
		return c.json(statusTrigger.errorResponse);
	}

	videoCounter++;
	const id = `minimax_task_${videoCounter}`;
	videoJobs.set(id, {
		id,
		object: "video",
		model: typeof body.model === "string" ? body.model : "minimax-video",
		status: "queued",
		progress: 0,
		requestBody: body,
		duration: typeof body.duration === "number" ? body.duration : undefined,
		resolution:
			typeof body.resolution === "string" ? body.resolution : undefined,
		ratio: typeof body.ratio === "string" ? body.ratio : undefined,
		created_at: Math.floor(Date.now() / 1000),
		completed_at: null,
		expires_at: null,
		error: null,
	});

	return c.json({ task_id: id });
});

mockOpenAIServer.get("/v2/query/video_generation/:id", async (c) => {
	const id = c.req.param("id");
	const job = videoJobs.get(id);
	if (!job) {
		c.status(400);
		return c.json({
			type: "error",
			error: { type: "bad_request_error", message: "invalid task_id" },
		});
	}

	return c.json({
		task: {
			id,
			model: job.model,
			status:
				job.status === "completed"
					? "succeeded"
					: job.status === "in_progress"
						? "running"
						: job.status,
			...(job.status === "completed"
				? { content: { url: `${currentMockServerUrl}/mock-assets/${id}` } }
				: {}),
			...(job.status === "failed"
				? { error: { code: "1026", message: job.error?.message } }
				: {}),
			resolution: job.resolution,
			duration: job.duration,
			ratio: job.ratio,
			task_type: "generation",
		},
	});
});

const vertexPublisherModelHandler = async (
	c: Context,
	next: () => Promise<void>,
) => {
	const vertexApiKey = c.req.query("key");
	const authHeader = c.req.header("authorization") ?? "";
	const bearerToken = authHeader.toLowerCase().startsWith("bearer ")
		? authHeader.slice(7).trim()
		: "";
	// :predict and :embedContent require an OAuth bearer (Vertex blocks API
	// keys on PredictionService). Other actions like :predictLongRunning
	// still accept the legacy ?key= query param.
	const authorized =
		vertexApiKey === "vertex-test-token" ||
		vertexApiKey === "google-test-key" ||
		bearerToken === "mock-oauth-access-token";
	if (!authorized) {
		c.status(401);
		return c.json({
			error: {
				message: "Invalid Vertex credentials",
			},
		});
	}

	const modelPath = c.req.path.split("/models/")[1] ?? "";
	const [modelName, action] = modelPath.split(":");

	if (
		action !== "predictLongRunning" &&
		action !== "fetchPredictOperation" &&
		action !== "predict" &&
		action !== "embedContent"
	) {
		// Don't consume the request body — let another route handle it (e.g.
		// :generateContent for chat tests).
		return await next();
	}

	const body = await c.req.json();

	if (action === "predictLongRunning") {
		const prompt =
			Array.isArray(body.instances) &&
			body.instances[0] &&
			typeof body.instances[0] === "object" &&
			typeof (body.instances[0] as Record<string, unknown>).prompt === "string"
				? ((body.instances[0] as Record<string, unknown>).prompt as string)
				: "";
		if (
			prompt.includes("TRIGGER_STATUS_500_VERTEX_ONLY") ||
			prompt.includes("TRIGGER_VERTEX_ONLY_500")
		) {
			c.status(500);
			return c.json(sample500ErrorResponse);
		}
		const statusTrigger = extractStatusCodeTrigger(prompt);
		if (statusTrigger) {
			c.status(statusTrigger.statusCode as any);
			return c.json(statusTrigger.errorResponse);
		}
		videoCounter++;
		const operationName = `projects/${c.req.param("project")}/locations/${c.req.param("location")}/publishers/google/models/${modelName}/operations/video_${videoCounter}`;
		const parameters =
			body.parameters && typeof body.parameters === "object"
				? body.parameters
				: {};
		const videoSize = getMockVertexVideoSizeMetadata(
			(parameters as Record<string, unknown>).resolution,
			(parameters as Record<string, unknown>).aspectRatio,
		);
		const storageUri =
			typeof (parameters as Record<string, unknown>).storageUri === "string"
				? (parameters as Record<string, unknown>).storageUri
				: undefined;
		const instance =
			Array.isArray(body.instances) &&
			body.instances[0] &&
			typeof body.instances[0] === "object"
				? (body.instances[0] as Record<string, unknown>)
				: null;
		const firstFrame =
			instance?.image && typeof instance.image === "object"
				? (instance.image as Record<string, unknown>)
				: null;
		const lastFrame =
			instance?.lastFrame && typeof instance.lastFrame === "object"
				? (instance.lastFrame as Record<string, unknown>)
				: null;
		const referenceImages = Array.isArray(instance?.referenceImages)
			? instance.referenceImages
			: [];
		const job: MockVideoJobState = {
			id: operationName,
			object: "video",
			model: modelName || "veo-3.1-generate-preview",
			status: "queued",
			progress: 0,
			firstFrame:
				typeof firstFrame?.bytesBase64Encoded === "string" &&
				firstFrame.bytesBase64Encoded.length > 0
					? {
							bytesBase64Encoded: firstFrame.bytesBase64Encoded,
							mimeType:
								typeof firstFrame.mimeType === "string" &&
								firstFrame.mimeType.length > 0
									? firstFrame.mimeType
									: "image/png",
						}
					: undefined,
			lastFrame:
				typeof lastFrame?.bytesBase64Encoded === "string" &&
				lastFrame.bytesBase64Encoded.length > 0
					? {
							bytesBase64Encoded: lastFrame.bytesBase64Encoded,
							mimeType:
								typeof lastFrame.mimeType === "string" &&
								lastFrame.mimeType.length > 0
									? lastFrame.mimeType
									: "image/png",
						}
					: undefined,
			referenceImages: referenceImages
				.map((referenceImage) => {
					if (
						!referenceImage ||
						typeof referenceImage !== "object" ||
						!("image" in referenceImage)
					) {
						return null;
					}

					const image =
						(referenceImage as Record<string, unknown>).image &&
						typeof (referenceImage as Record<string, unknown>).image ===
							"object"
							? ((referenceImage as Record<string, unknown>).image as Record<
									string,
									unknown
								>)
							: null;
					if (
						typeof image?.bytesBase64Encoded !== "string" ||
						image.bytesBase64Encoded.length === 0
					) {
						return null;
					}

					const referenceType =
						typeof (referenceImage as Record<string, unknown>).referenceType ===
						"string"
							? ((referenceImage as Record<string, unknown>)
									.referenceType as string)
							: "asset";

					return {
						bytesBase64Encoded: image.bytesBase64Encoded,
						mimeType:
							typeof image.mimeType === "string" && image.mimeType.length > 0
								? image.mimeType
								: "image/png",
						referenceType: referenceType.length > 0 ? referenceType : "asset",
					};
				})
				.filter(
					(
						referenceImage,
					): referenceImage is NonNullable<typeof referenceImage> =>
						referenceImage !== null,
				),
			size: videoSize.size,
			duration:
				typeof (parameters as Record<string, unknown>).durationSeconds ===
					"number" &&
				Number.isFinite((parameters as Record<string, unknown>).durationSeconds)
					? ((parameters as Record<string, unknown>).durationSeconds as number)
					: 8,
			generateAudio:
				typeof (parameters as Record<string, unknown>).generateAudio ===
				"boolean"
					? ((parameters as Record<string, unknown>).generateAudio as boolean)
					: true,
			resolution: videoSize.resolution,
			width: videoSize.width,
			height: videoSize.height,
			storageUri:
				typeof storageUri === "string"
					? `${storageUri.replace(/\/$/, "")}/output.mp4`
					: undefined,
			created_at: Math.floor(Date.now() / 1000),
			completed_at: null,
			expires_at: null,
			error: null,
		};

		videoJobs.set(operationName, job);

		return c.json({
			name: operationName,
			done: false,
		});
	}

	if (action === "embedContent") {
		const contentObj =
			body.content && typeof body.content === "object"
				? (body.content as Record<string, unknown>)
				: {};
		const parts = Array.isArray(contentObj.parts) ? contentObj.parts : [];
		const text =
			parts.length > 0 &&
			typeof parts[0] === "object" &&
			parts[0] !== null &&
			typeof (parts[0] as Record<string, unknown>).text === "string"
				? ((parts[0] as Record<string, unknown>).text as string)
				: "";
		const statusTrigger = extractStatusCodeTrigger(text);
		if (statusTrigger) {
			c.status(statusTrigger.statusCode as any);
			return c.json(statusTrigger.errorResponse);
		}
		if (text.includes("TRIGGER_ERROR")) {
			c.status(500);
			return c.json({
				error: {
					code: 500,
					message: "Internal server error",
					status: "INTERNAL",
				},
			});
		}
		const dimensions =
			typeof body.outputDimensionality === "number" &&
			body.outputDimensionality > 0
				? (body.outputDimensionality as number)
				: 3072;
		const values = buildGoogleEmbeddingValues(text, dimensions, 0);
		const tokenCount = googleTokensFor(text);
		return c.json({
			embedding: { values },
			usageMetadata: { promptTokenCount: tokenCount },
		});
	}

	if (action === "predict") {
		const instances = Array.isArray(body.instances) ? body.instances : [];
		const texts: string[] = instances.map((inst: unknown) => {
			if (inst && typeof inst === "object") {
				const content = (inst as Record<string, unknown>).content;
				return typeof content === "string" ? content : "";
			}
			return "";
		});
		const firstText = texts[0] ?? "";
		const statusTrigger = extractStatusCodeTrigger(firstText);
		if (statusTrigger) {
			c.status(statusTrigger.statusCode as any);
			return c.json(statusTrigger.errorResponse);
		}
		if (firstText.includes("TRIGGER_ERROR")) {
			c.status(500);
			return c.json({
				error: {
					code: 500,
					message: "Internal server error",
					status: "INTERNAL",
				},
			});
		}
		const parameters =
			body.parameters && typeof body.parameters === "object"
				? (body.parameters as Record<string, unknown>)
				: {};
		const dimensions =
			typeof parameters.outputDimensionality === "number" &&
			parameters.outputDimensionality > 0
				? (parameters.outputDimensionality as number)
				: 3072;
		const values = buildGoogleEmbeddingValues(firstText, dimensions, 0);
		return c.json({
			predictions: texts.map((text) => ({
				embeddings: {
					values,
					statistics: {
						truncated: false,
						token_count: googleTokensFor(text),
					},
				},
			})),
		});
	}

	if (action === "fetchPredictOperation") {
		const operationName =
			body && typeof body === "object" ? body.operationName : undefined;

		if (typeof operationName !== "string" || operationName.length === 0) {
			c.status(400);
			return c.json({
				error: {
					message: "operationName is required",
				},
			});
		}

		const job = videoJobs.get(operationName);
		if (!job) {
			c.status(404);
			return c.json({
				error: {
					message: "Operation not found",
				},
			});
		}

		if (job.status === "failed") {
			return c.json({
				name: operationName,
				done: true,
				error: {
					code: 13,
					message: "Mock Vertex generation failed",
				},
			});
		}

		if (job.status !== "completed") {
			return c.json({
				name: operationName,
				done: false,
			});
		}

		return c.json({
			name: operationName,
			done: true,
			response: {
				videos: [
					job.storageUri
						? {
								gcsUri: job.storageUri,
								mimeType: "video/mp4",
							}
						: {
								bytesBase64Encoded: Buffer.from(
									`mock-video-${operationName}`,
								).toString("base64"),
								mimeType: "video/mp4",
							},
				],
			},
		});
	}

	c.status(404);
	return c.json({
		error: {
			message: "Unsupported Google Vertex mock action",
		},
	});
};

mockOpenAIServer.post(
	"/v1/projects/:project/locations/:location/publishers/google/models/*",
	vertexPublisherModelHandler,
);
mockOpenAIServer.post(
	"/v1beta1/projects/:project/locations/:location/publishers/google/models/*",
	vertexPublisherModelHandler,
);
mockOpenAIServer.post(
	"/v1/publishers/google/models/*",
	vertexPublisherModelHandler,
);

mockOpenAIServer.get("/v1/videos/:id", async (c) => {
	const id = c.req.param("id");
	const statusResponse = videoStatusResponses.get(id);
	if (statusResponse) {
		c.status(statusResponse.status as Parameters<typeof c.status>[0]);
		return c.json(statusResponse.body);
	}
	const job = videoJobs.get(id);

	if (!job) {
		c.status(404);
		return c.json({
			error: {
				message: "Video job not found",
				code: "not_found",
			},
		});
	}

	return c.json(job);
});

mockOpenAIServer.get("/v1/videos/:id/content", async (c) => {
	const id = c.req.param("id");
	const job = videoJobs.get(id);

	if (!job) {
		c.status(404);
		return c.json({
			error: {
				message: "Video job not found",
				code: "not_found",
			},
		});
	}

	return c.json({
		url: `${currentMockServerUrl}/mock-assets/${id}`,
		mime_type: "video/mp4",
		size: job.size,
		duration: job.duration,
		resolution: job.resolution,
		width: job.width,
		height: job.height,
	});
});

mockOpenAIServer.get("/mock-gcs/:bucket/*", async (c) => {
	const bucket = c.req.param("bucket");
	const objectPath = c.req.path.replace(`/mock-gcs/${bucket}/`, "");
	const job = [...videoJobs.values()].find(
		(videoJob) =>
			typeof videoJob.storageUri === "string" &&
			videoJob.storageUri === `gs://${bucket}/${objectPath}`,
	);

	return mockVideoContentResponse(job?.id ?? objectPath, c.req.header("range"));
});

mockOpenAIServer.get("/api/v1/model/prediction/:id", async (c) => {
	const id = c.req.param("id");
	const job = videoJobs.get(id);
	if (!job) {
		c.status(404);
		return c.json({
			error: {
				message: "prediction not found",
			},
		});
	}

	return c.json({
		data: {
			id,
			status:
				job.status === "queued"
					? "created"
					: job.status === "in_progress"
						? "processing"
						: job.status,
			outputs:
				job.status === "completed"
					? [`${currentMockServerUrl}/mock-assets/${id}`]
					: [],
			error: job.status === "failed" ? job.error?.message : null,
		},
	});
});

function mockVideoContentResponse(id: string, range?: string) {
	if (videoAsset) {
		const headers = { "Content-Type": "video/mp4", "Accept-Ranges": "bytes" };
		if (range) {
			const match = /^bytes=(\d+)-(\d*)$/.exec(range);
			const start = Number(match?.[1]);
			const end = Math.min(
				Number(match?.[2] || videoAsset.length - 1),
				videoAsset.length - 1,
			);
			if (!match || start > end || start >= videoAsset.length) {
				return new Response(null, {
					status: 416,
					headers: {
						...headers,
						"Content-Range": `bytes */${videoAsset.length}`,
					},
				});
			}
			return new Response(videoAsset.slice(start, end + 1), {
				status: 206,
				headers: {
					...headers,
					"Content-Length": String(end - start + 1),
					"Content-Range": `bytes ${start}-${end}/${videoAsset.length}`,
				},
			});
		}
		return new Response(videoAsset, {
			headers: { ...headers, "Content-Length": String(videoAsset.length) },
		});
	}
	return new Response(`mock-video-${id}`, {
		headers: { "Content-Type": "video/mp4" },
	});
}

mockOpenAIServer.get("/mock-assets/:id", (c) =>
	mockVideoContentResponse(c.req.param("id"), c.req.header("range")),
);

mockOpenAIServer.post("/mock-callback/:name", async (c) => {
	const name = c.req.param("name");
	const headers = Object.fromEntries(c.req.raw.headers.entries());
	const body = await c.req.json();

	webhookDeliveries.push({
		name,
		headers,
		body,
	});

	const status = webhookStatuses.get(name) ?? 200;
	c.status(status as any);
	return c.json({
		ok: status >= 200 && status < 300,
	});
});

// Handle Google Vertex AI generateContent endpoint (Gemini models via Vertex)
const vertexGenerateContentHandler = async (c: Context) => {
	const body = await c.req.json();

	const shouldError = body.contents?.some?.((content: any) =>
		content.parts?.some?.((part: any) =>
			part.text?.includes?.("TRIGGER_ERROR"),
		),
	);

	if (shouldError) {
		c.status(500);
		return c.json({
			error: {
				code: 500,
				message: "Internal server error",
				status: "INTERNAL",
			},
		});
	}

	// Speech generation: when the caller requests AUDIO output, return an
	// inlineData audio part (base64-encoded PCM) like Gemini TTS models do.
	const vertexResponseModalities: string[] =
		body.generationConfig?.responseModalities ?? [];
	if (vertexResponseModalities.includes("AUDIO")) {
		// 8 samples of 16-bit silence as a deterministic PCM payload.
		const pcm = Buffer.alloc(16);
		return c.json({
			candidates: [
				{
					content: {
						parts: [
							{
								inlineData: {
									mimeType: "audio/L16;codec=pcm;rate=24000",
									data: pcm.toString("base64"),
								},
							},
						],
						role: "model",
					},
					finishReason: "STOP",
					index: 0,
				},
			],
			usageMetadata: {
				promptTokenCount: 5,
				candidatesTokenCount: 42,
				totalTokenCount: 47,
			},
		});
	}

	const userMessage =
		body.contents?.find?.((ct: any) => ct.role === "user")?.parts?.[0]?.text ??
		"";

	return c.json({
		candidates: [
			{
				content: {
					parts: [
						{
							text: `Hello! I received your message: "${userMessage}". This is a mock Google Vertex response.`,
						},
					],
					role: "model",
				},
				finishReason: "STOP",
				index: 0,
			},
		],
		usageMetadata: {
			promptTokenCount: 10,
			candidatesTokenCount: 20,
			totalTokenCount: 30,
		},
	});
};
mockOpenAIServer.post(
	"/v1/projects/:project/locations/:location/publishers/google/models/:model\\:generateContent",
	vertexGenerateContentHandler,
);
mockOpenAIServer.post(
	"/v1/publishers/google/models/:model\\:generateContent",
	vertexGenerateContentHandler,
);

mockOpenAIServer.post("/model/:model/converse", async (c) => {
	const body = await c.req.json();
	const userMessage = body.messages?.[0]?.content?.[0]?.text ?? "";

	if (userMessage.includes("TRIGGER_BEDROCK_HEADER_ERROR")) {
		c.header(
			"x-amzn-errormessage",
			"The text field in the ContentBlock object is blank.",
		);
		c.header("x-amzn-errortype", "ValidationException");
		c.status(400);
		return c.json({});
	}

	return c.json({
		output: {
			message: {
				role: "assistant",
				content: [{ text: `Bedrock mock response: ${userMessage}` }],
			},
		},
		stopReason: "end_turn",
		usage: {
			inputTokens: 10,
			outputTokens: 20,
			totalTokens: 30,
		},
	});
});

mockOpenAIServer.post("/model/:model/converse-stream", async (c) => {
	const body = await c.req.json();
	const userMessage = body.messages?.[0]?.content?.[0]?.text ?? "";

	if (userMessage.includes("TRIGGER_BEDROCK_HEADER_ERROR")) {
		c.header(
			"x-amzn-errormessage",
			"The text field in the ContentBlock object is blank.",
		);
		c.header("x-amzn-errortype", "ValidationException");
		c.status(400);
		return c.json({});
	}

	return new Response(
		Buffer.from(
			buildAwsEventStream([
				{
					eventType: "messageStart",
					payload: {
						role: "assistant",
					},
				},
				{
					eventType: "contentBlockDelta",
					payload: {
						contentBlockIndex: 0,
						delta: {
							text: `Bedrock mock response: ${userMessage}`,
						},
					},
				},
				{
					eventType: "messageStop",
					payload: {
						stopReason: "end_turn",
					},
				},
				{
					eventType: "metadata",
					payload: {
						usage: {
							inputTokens: 10,
							outputTokens: 20,
							totalTokens: 30,
						},
					},
				},
			]),
		),
		{
			headers: {
				"content-type": "application/vnd.amazon.eventstream",
			},
		},
	);
});

let server: any = null;

export function startMockServer(
	port = 0,
	handleRequest: (request: Request) => Response | Promise<Response> = (
		request,
	) => mockOpenAIServer.fetch(request),
	hostname?: string,
): Promise<string> {
	return new Promise((resolve) => {
		if (server) {
			resolve(currentMockServerUrl);
			return;
		}

		server = serve(
			{
				fetch: handleRequest,
				port,
				// Loopback only: the mock must not answer the local network.
				hostname: hostname ?? "127.0.0.1",
			},
			(info) => {
				const serverUrl = new URL("http://localhost");
				serverUrl.hostname = hostname ?? "localhost";
				serverUrl.port = String(info.port);
				currentMockServerUrl = serverUrl.origin;
				console.log(`Mock OpenAI server started on port ${info.port}`);
				resolve(currentMockServerUrl);
			},
		);
	});
}

export function stopMockServer() {
	if (server) {
		server.close();
		server = null;
		console.log("Mock OpenAI server stopped");
	}
}
