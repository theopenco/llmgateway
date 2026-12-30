import {
	convertToModelMessages,
	type Experimental_DownloadFunction,
	isFileUIPart,
	isReasoningFileUIPart,
	isStepCount,
	safeValidateUIMessages,
	streamText,
	tool,
	type UIMessage,
} from "ai";
import { Document, type DocumentData } from "flexsearch";
import { z } from "zod";

import { source } from "@/lib/source";

import { createLLMGateway } from "@llmgateway/ai-sdk-provider";
import {
	forwardedIpHeaders,
	getClientIpFromHeaders,
} from "@llmgateway/shared/client-ip";
import { getGatewayApiBaseUrl } from "@llmgateway/shared/gateway-url";

export const runtime = "nodejs";
export const maxDuration = 300;

// Ask AI is public, anonymous and spends LLM credits on every call, so it
// gets per-IP limits plus a global circuit breaker (per-IP buckets alone are
// defeated by rotating addresses). The docs app has no Redis and the
// standalone Next server runs as a single instance, so an in-memory sliding
// window is sufficient.
const BURST_LIMIT_MAX = 3;
const BURST_LIMIT_WINDOW_MS = 20_000;
const HOURLY_LIMIT_MAX = 30;
const HOURLY_LIMIT_WINDOW_MS = 60 * 60 * 1000;
const GLOBAL_HOURLY_LIMIT_MAX = 300;
const MAX_MESSAGES = 50;

// Hard cap on tracked buckets so an attacker rotating IPs can't grow the map
// with the attack rate: the least-recently-used bucket is evicted as soon as
// the cap is exceeded (an evicted bucket simply starts fresh). Each check
// re-inserts its key, so insertion order doubles as recency order.
const MAX_TRACKED_KEYS = 10_000;
const rateLimitHits = new Map<string, number[]>();

function isAllowed(key: string, max: number, windowMs: number): boolean {
	const now = Date.now();
	const hits = (rateLimitHits.get(key) ?? []).filter((t) => now - t < windowMs);
	rateLimitHits.delete(key);
	rateLimitHits.set(key, hits);
	if (hits.length >= max) {
		return false;
	}
	hits.push(now);
	while (rateLimitHits.size > MAX_TRACKED_KEYS) {
		const oldest = rateLimitHits.keys().next().value;
		if (oldest === undefined) {
			break;
		}
		rateLimitHits.delete(oldest);
	}
	return true;
}

// The global bucket lives outside the evictable map so key churn can never
// push it out. Timestamps are appended in order, so expiry trims the front.
const globalHits: number[] = [];

function isGlobalAllowed(max: number, windowMs: number): boolean {
	const now = Date.now();
	let first = globalHits[0];
	while (first !== undefined && now - first >= windowMs) {
		globalHits.shift();
		first = globalHits[0];
	}
	if (globalHits.length >= max) {
		return false;
	}
	globalHits.push(now);
	return true;
}

interface CustomDocument extends DocumentData {
	url: string;
	title: string;
	description: string;
	content: string;
}

export type ChatUIMessage = UIMessage<
	never,
	{
		client: {
			location: string;
		};
	}
>;

// Built lazily on first search: indexing reads every docs page, which should
// not run at import time (nor when the route only ever answers 503 because
// Ask AI is unconfigured). An eager module-scope promise would also be an
// unhandled rejection if indexing fails before the first request.
let searchServerPromise: Promise<Document<CustomDocument>> | undefined;

function getSearchServer(): Promise<Document<CustomDocument>> {
	searchServerPromise ??= createSearchServer().catch((error: unknown) => {
		searchServerPromise = undefined;
		throw error;
	});
	return searchServerPromise;
}

async function createSearchServer() {
	const search = new Document<CustomDocument>({
		document: {
			id: "url",
			index: ["title", "description", "content"],
			store: true,
		},
	});

	const docs = await chunkedAll(source.getPages(), async (page) => {
		if (!("getText" in page.data)) {
			return null;
		}

		return {
			title: page.data.title,
			description: page.data.description,
			url: page.url,
			content: await page.data.getText("processed"),
		} as CustomDocument;
	});

	for (const doc of docs) {
		if (doc) {
			search.add(doc);
		}
	}

	return search;
}

// Chunks the inputs, not pre-started promises — mapping to promises up front
// would put the whole corpus in flight at once and the chunking would only
// stagger the awaits.
async function chunkedAll<I, O>(
	items: I[],
	fn: (item: I) => Promise<O>,
): Promise<O[]> {
	const SIZE = 50;
	const out: O[] = [];
	for (let i = 0; i < items.length; i += SIZE) {
		out.push(...(await Promise.all(items.slice(i, i + SIZE).map(fn))));
	}
	return out;
}

const systemPrompt = [
	"You are the LLM Gateway documentation assistant. You only answer questions about LLM Gateway — the unified API gateway for multiple LLM providers — and its products.",
	"Use the `search` tool to retrieve relevant docs context before answering. The tool returns raw JSON results from the documentation; ground your answer in those results.",
	"Cite sources as markdown links using the document `url` field when available.",
	"Be concise and helpful. If the question is not related to LLM Gateway, politely decline and suggest asking about LLM Gateway instead.",
	"If you cannot find the answer in the search results, say you do not know and point the user to https://docs.llmgateway.io or contact@llmgateway.io.",
].join("\n");

// Defense in depth: never fetch a URL from a message server-side. The SDK
// calls this on every request, with an empty list for text-only prompts.
const refuseDownload: Experimental_DownloadFunction = async (files) => {
	if (files.length > 0) {
		throw new Error("Ask AI does not download message URLs");
	}
	return [];
};

export type SearchTool = typeof searchTool;

const searchTool = tool({
	description:
		"Search the LLM Gateway docs content and return raw JSON results.",
	inputSchema: z.object({
		query: z.string(),
		limit: z.number().int().min(1).max(100).default(10),
	}),
	async execute({ query, limit }: { query: string; limit: number }) {
		const search = await getSearchServer();
		return await search.searchAsync(query, {
			limit,
			merge: true,
			enrich: true,
		});
	},
});

export async function POST(req: Request) {
	const apiKey = process.env.DOCS_AI_SUPPORT_CHAT_API_KEY;
	if (!apiKey) {
		return Response.json(
			{ error: "Ask AI is not configured" },
			{ status: 503 },
		);
	}

	// Narrower windows first so a blocked request doesn't consume the wider
	// quotas; the global bucket last so per-IP rejections don't eat into it.
	const ip = getClientIpFromHeaders(req.headers) ?? "unknown";
	if (!isAllowed(`burst:${ip}`, BURST_LIMIT_MAX, BURST_LIMIT_WINDOW_MS)) {
		return Response.json(
			{
				error:
					"You're sending messages too quickly. Please wait a few seconds and try again.",
			},
			{ status: 429 },
		);
	}
	if (!isAllowed(`hour:${ip}`, HOURLY_LIMIT_MAX, HOURLY_LIMIT_WINDOW_MS)) {
		return Response.json(
			{ error: "Too many messages. Please try again later." },
			{ status: 429 },
		);
	}

	// Start building the search index now so a cold instance indexes while the
	// body is parsed and the model takes its first step, instead of adding the
	// whole build to the first `search` tool call's latency. The tool call
	// re-awaits the memoized promise; a failed build resets the memo, is
	// logged here, and surfaces again on the tool call's own attempt.
	void getSearchServer().catch((error: unknown) => {
		// eslint-disable-next-line no-console -- the docs app has no logger
		console.error("Docs search index prewarm failed:", error);
	});

	const llmgateway = createLLMGateway({
		apiKey,
		baseURL: getGatewayApiBaseUrl(),
		headers: {
			...forwardedIpHeaders(req.headers),
			"x-source": "docs-ask-ai",
		},
	});

	// The whole conversation is validated before the global bucket so malformed
	// requests from rotating addresses cannot drain the shared allowance.
	const body = (await req.json().catch(() => null)) as {
		messages?: unknown;
	} | null;
	if (Array.isArray(body?.messages) && body.messages.length > MAX_MESSAGES) {
		return Response.json(
			{ error: "Too many messages in conversation" },
			{ status: 400 },
		);
	}
	const validated = await safeValidateUIMessages<ChatUIMessage>({
		messages: body?.messages,
	});
	// Ask AI is text-only. File parts carry arbitrary URLs that the AI SDK
	// would fetch from inside the cluster (SSRF), so reject them outright.
	// System messages are server-only; streamText fails on them mid-stream.
	if (
		!validated.success ||
		validated.data.some(
			(message) =>
				message.role === "system" ||
				message.parts.some(
					(part) => isFileUIPart(part) || isReasoningFileUIPart(part),
				),
		)
	) {
		return Response.json({ error: "Invalid conversation" }, { status: 400 });
	}

	if (!isGlobalAllowed(GLOBAL_HOURLY_LIMIT_MAX, HOURLY_LIMIT_WINDOW_MS)) {
		return Response.json(
			{
				error:
					"Ask AI is experiencing unusually high volume. Please try again later.",
			},
			{ status: 429 },
		);
	}

	const result = streamText({
		model: llmgateway.chat("auto"),
		stopWhen: isStepCount(5),
		tools: {
			search: searchTool,
		},
		instructions: systemPrompt,
		messages: await convertToModelMessages<ChatUIMessage>(validated.data, {
			convertDataPart(part) {
				if (part.type === "data-client") {
					return {
						type: "text",
						text: `[Client Context: ${JSON.stringify(part.data)}]`,
					};
				}
				return undefined;
			},
		}),
		toolChoice: "auto",
		experimental_download: refuseDownload,
	});

	return result.toUIMessageStreamResponse();
}
