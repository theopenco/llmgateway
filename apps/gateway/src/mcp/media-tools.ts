import { z } from "zod";

import { logger } from "@llmgateway/logger";

import { getMcpGatewayUrl } from "./request-url.js";

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

const model = z
	.string()
	.min(1)
	.describe(
		"An active model ID for this media type from the LLM Gateway catalog.",
	);
const audio = z
	.object({
		model,
		input: z.string().min(1),
		voice: z.string().optional(),
		instructions: z.string().optional(),
		response_format: z
			.enum(["mp3", "wav", "opus", "aac", "flac", "pcm"])
			.optional(),
	})
	.strict();
const video = z
	.object({
		model,
		prompt: z.string().min(1),
		seconds: z
			.number()
			.int()
			.positive()
			.describe("Duration allowed by the chosen model."),
		size: z.string().optional(),
	})
	.strict();
const job = z
	.object({ video_id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/) })
	.strict();

export function registerMediaTools(
	server: McpServer,
	headers: Record<string, string>,
	assertGenerationAllowed: () => Promise<void>,
) {
	async function request(path: string, body?: object): Promise<CallToolResult> {
		try {
			if (body) {
				await assertGenerationAllowed();
			}
			const response = await fetch(`${getMcpGatewayUrl()}/v1/${path}`, {
				method: body ? "POST" : "GET",
				headers,
				body: body ? JSON.stringify(body) : undefined,
				redirect: "error",
				signal: AbortSignal.timeout(115_000),
			});
			if (!response.ok) {
				const error =
					response.status === 400 || response.status === 422
						? await response.json().catch(() => null)
						: null;
				const message = error?.error?.message ?? error?.message;
				if (typeof message === "string") {
					return {
						isError: true,
						content: [{ type: "text", text: message.slice(0, 500) }],
					};
				}
				if (!response.bodyUsed) {
					await response.body?.cancel();
				}
				return {
					isError: true,
					content: [
						{
							type: "text",
							text:
								"Media request failed (" +
								response.status +
								"). Check the model, parameters and key permissions.",
						},
					],
				};
			}
			if (path === "audio/speech") {
				const mimeType = response.headers
					.get("content-type")
					?.split(";")[0]
					?.trim();
				if (!mimeType?.startsWith("audio/")) {
					await response.body?.cancel();
					throw new Error("Unexpected audio format");
				}
				return {
					content: [
						{
							type: "audio",
							mimeType,
							data: Buffer.from(await response.arrayBuffer()).toString(
								"base64",
							),
						},
					],
				};
			}
			const {
				id,
				status,
				model: usedModel,
				progress,
				content,
				expires_at,
				error,
			} = await response.json();
			return {
				content: [
					{
						type: "text",
						text: JSON.stringify({
							id,
							status,
							model: usedModel,
							progress,
							error,
							content,
							expires_at,
						}),
					},
				],
			};
		} catch {
			logger.warn("MCP media request failed", {
				operation: body ? path : "videos/status",
			});
			return {
				isError: true,
				content: [
					{
						type: "text",
						text: "Could not complete the media request. Check your key, limits and job status.",
					},
				],
			};
		}
	}
	server.registerTool(
		"generate-audio",
		{
			description:
				"Generate audio from text with a speech or prompt-driven audio model. Returns an MCP audio block. Costs credits.",
			inputSchema: audio,
		},
		async (input) => await request("audio/speech", input),
	);
	server.registerTool(
		"generate-video",
		{
			description:
				"Start one billable video. Poll get-video with the returned id instead of submitting again.",
			inputSchema: video,
		},
		async (input) => await request("videos", input),
	);
	server.registerTool(
		"get-video",
		{
			description:
				"Read an existing video job with the same key. Completed jobs include a temporary content URL.",
			inputSchema: job,
			annotations: { readOnlyHint: true, idempotentHint: true },
		},
		async ({ video_id }) => await request("videos/" + video_id),
	);
}
