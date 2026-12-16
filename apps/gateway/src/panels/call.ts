import { z } from "@hono/zod-openapi";
import { Decimal } from "decimal.js";

import { raceClientAbort } from "@/lib/client-abort.js";
import { internalRequest } from "@/lib/internal-request.js";
import { getUnifiedFinishReason } from "@/lib/logs.js";

import { shortid } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

const count = z.number().int().min(0).max(2_147_483_647);
export const usageSchema = z.object({
	prompt_tokens: count,
	completion_tokens: count,
	total_tokens: count,
	cost: z.number().nonnegative().nullable().default(null).openapi({
		description: "Chat cost in USD, or null when not reported.",
	}),
});

export const callSchema = z.object({
	role: z.enum(["member", "analyst"]),
	model: z.string(),
	request_id: z.string(),
	status: z.number().int(),
	usage: usageSchema.nullable(),
});

type Call = z.infer<typeof callSchema>;
interface Message {
	role: "system" | "user";
	content: string;
}
interface Result {
	call: Call;
	text?: string;
	response?: Response;
}

const completionSchema = z.object({
	error: z.null().optional(),
	choices: z
		.array(
			z.object({
				finish_reason: z.string().max(64),
				message: z.object({
					role: z.literal("assistant"),
					content: z.string().max(16_384).regex(/\S/),
					refusal: z.null().optional(),
					tool_calls: z.array(z.unknown()).max(0).nullish(),
					function_call: z.null().optional(),
					images: z.array(z.unknown()).max(0).nullish(),
				}),
			}),
		)
		.length(1),
});

async function readReply(
	response: Response,
	signal: AbortSignal,
): Promise<unknown> {
	if (!response.body) {
		return null;
	}
	let bytes = 0;
	const limited = response.body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				bytes += chunk.byteLength;
				if (bytes > 512 * 1024) {
					throw new RangeError("Panel reply too large");
				}
				controller.enqueue(chunk);
			},
		}),
		{ signal },
	);
	return await new Response(limited).json();
}

export async function callModel(
	model: string,
	role: Call["role"],
	messages: Message[],
	options: {
		headers: Record<string, string>;
		maxTokens: number;
		signal: AbortSignal;
		client: AbortSignal;
	},
): Promise<Result> {
	const { signal, client, headers, maxTokens } = options;
	const controller = new AbortController();
	const call: Call = {
		role,
		model,
		request_id: shortid(40),
		status: 502,
		usage: null,
	};
	async function dispatch(): Promise<Result> {
		signal.throwIfAborted();
		// Each independent call needs its own chat RPM and in-flight slot. Do
		// not mark it as an already-counted internal adapter request.
		const response = await internalRequest("/v1/chat/completions", {
			method: "POST",
			headers: {
				...headers,
				"Content-Type": "application/json",
				"x-request-id": call.request_id,
				"x-no-cache": "true",
				"x-no-fallback": "true",
			},
			body: JSON.stringify({
				model,
				messages,
				max_tokens: maxTokens,
				stream: false,
			}),
			signal: controller.signal,
		});
		if (!response.ok) {
			await response.body?.cancel();
			return { call: { ...call, status: response.status }, response };
		}
		const body = await readReply(response, signal);
		const usage = z.object({ usage: usageSchema }).safeParse(body);
		if (!usage.success) {
			return { call, response };
		}
		const reported = { ...call, usage: usage.data.usage };
		const reply = completionSchema.safeParse(body);
		if (!reply.success) {
			return { call: reported, response };
		}
		const choice = reply.data.choices[0];
		const finish = getUnifiedFinishReason(
			choice.finish_reason,
			model.split("/")[0],
		);
		if (finish !== "completed") {
			return { call: reported, response };
		}
		return {
			call: { ...reported, status: 200 },
			text: choice.message.content,
			response,
		};
	}

	try {
		return await raceClientAbort(dispatch(), signal, controller);
	} catch {
		if (signal.aborted) {
			return { call: { ...call, status: client.aborted ? 408 : 504 } };
		}
		logger.warn("Panel chat dispatch or response read failed", {
			requestId: call.request_id,
		});
		return { call };
	}
}

export function totalUsage(calls: Call[]) {
	let cost: Decimal | null = new Decimal(0);
	const totals = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
	for (const { usage } of calls) {
		if (!usage) {
			return null;
		}
		totals.prompt_tokens += usage.prompt_tokens;
		totals.completion_tokens += usage.completion_tokens;
		totals.total_tokens += usage.total_tokens;
		cost = cost && usage.cost !== null ? cost.plus(usage.cost) : null;
	}
	return { ...totals, cost: cost?.toNumber() ?? null };
}
