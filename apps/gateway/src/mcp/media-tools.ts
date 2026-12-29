import { randomUUID } from "node:crypto";

import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { db } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

import { getMcpGatewayUrl } from "./request-url.js";

import type { ApiKey } from "@llmgateway/db";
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
	key: Pick<ApiKey, "id" | "projectId">,
) {
	async function request(path: string, body?: object): Promise<CallToolResult> {
		const signal = AbortSignal.timeout(115_000);
		let recovery: string | undefined;
		try {
			if (body) {
				try {
					await assertGenerationAllowed();
				} catch (error) {
					const reason =
						error instanceof HTTPException && error.status < 500
							? error.message
							: "Could not verify generation limits.";
					return {
						isError: true,
						content: [
							{ type: "text", text: "Generation was not submitted. " + reason },
						],
					};
				}
				signal.throwIfAborted();
			}
			const url = getMcpGatewayUrl() + "/v1/" + path;
			if (path === "videos" && body) {
				recovery = "mcp-video-" + randomUUID();
			}
			const response = await fetch(url, {
				method: body ? "POST" : "GET",
				headers: recovery ? { ...headers, "x-request-id": recovery } : headers,
				body: body ? JSON.stringify(body) : undefined,
				redirect: "error",
				signal,
			});
			if (!response.ok) {
				if (recovery && (response.status >= 500 || response.status === 408)) {
					await response.body?.cancel();
					throw new Error("Video submission unconfirmed");
				}
				const error = [400, 402, 403, 422, 429].includes(response.status)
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
			if (recovery && !id) {
				throw new Error("Missing video job ID");
			}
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
		} catch (error) {
			logger.warn("MCP media request failed", {
				type: error instanceof Error ? error.name : "unknown",
				operation: body ? path : "videos/status",
			});
			return {
				isError: true,
				content: [
					{
						type: "text",
						text: recovery
							? "Video submission outcome unknown. A job may exist and may be billed. Do not resubmit. Use get-video with video_id " +
								recovery +
								" within 24 hours."
							: "Could not complete the media request. Check your key, limits and job status.",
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
				"Read a video job in the connected project. Only the original key can use recovery IDs. Completed jobs include a temporary content URL.",
			inputSchema: job,
			annotations: { readOnlyHint: true, idempotentHint: true },
		},
		async ({ video_id }) => {
			if (!/^mcp-video-[a-f0-9-]{36}$/.test(video_id)) {
				return await request("videos/" + video_id);
			}
			const createdAt = new Date(Date.now() - 86_400_000);
			const saved = await db.query.videoJob.findFirst({
				columns: { id: true },
				where: {
					apiKeyId: key.id,
					projectId: key.projectId,
					requestId: video_id,
					createdAt: { gte: createdAt },
				},
			});
			if (!saved) {
				return {
					isError: true,
					content: [
						{
							type: "text" as const,
							text: "No job found for this key yet. Check again with the recovery ID. Do not resubmit blindly.",
						},
					],
				};
			}
			return await request("videos/" + saved.id);
		},
	);
}
