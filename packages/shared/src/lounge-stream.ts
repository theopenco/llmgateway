import Decimal from "decimal.js";

export interface ReplyUsage {
	inputTokens?: number;
	cachedInputTokens?: number;
	outputTokens?: number;
	totalCost?: number;
	steps?: number;
	pricedSteps?: number;
}
function usageNumber(value: unknown) {
	return typeof value === "number" && Number.isFinite(value)
		? value
		: undefined;
}
export function readReplyUsage(value: unknown): ReplyUsage | undefined {
	if (!isRecord(value)) {
		return undefined;
	}
	const usage = {
		inputTokens: usageNumber(value.inputTokens),
		cachedInputTokens: usageNumber(value.cachedInputTokens),
		outputTokens: usageNumber(value.outputTokens),
		totalCost: usageNumber(value.totalCost),
		steps: usageNumber(value.steps),
		pricedSteps: usageNumber(value.pricedSteps),
	};
	return Object.values(usage).some((number) => number !== undefined)
		? usage
		: undefined;
}
export function stepUsage(part: {
	providerMetadata?: unknown;
	usage: {
		inputTokens?: number;
		inputTokenDetails?: { cacheReadTokens?: number };
		outputTokens?: number;
	};
}): ReplyUsage {
	const provider = isRecord(part.providerMetadata)
		? part.providerMetadata.llmgateway
		: undefined;
	const usage =
		isRecord(provider) && isRecord(provider.usage) ? provider.usage : undefined;
	const details = usage?.promptTokensDetails;
	return {
		inputTokens: usageNumber(usage?.promptTokens) ?? part.usage.inputTokens,
		cachedInputTokens:
			(isRecord(details) ? usageNumber(details.cachedTokens) : undefined) ??
			part.usage.inputTokenDetails?.cacheReadTokens,
		outputTokens:
			usageNumber(usage?.completionTokens) ?? part.usage.outputTokens,
		totalCost: usageNumber(usage?.cost),
	};
}
export function addStepUsage(
	previous: ReplyUsage | undefined,
	step: ReplyUsage,
): ReplyUsage {
	const sum = (left?: number, right?: number) =>
		left === undefined && right === undefined
			? undefined
			: new Decimal(left ?? 0).plus(right ?? 0).toNumber();
	return {
		inputTokens: sum(previous?.inputTokens, step.inputTokens),
		cachedInputTokens: sum(previous?.cachedInputTokens, step.cachedInputTokens),
		outputTokens: sum(previous?.outputTokens, step.outputTokens),
		totalCost: sum(previous?.totalCost, step.totalCost),
		steps: (previous?.steps ?? (previous ? 1 : 0)) + 1,
		pricedSteps:
			(previous?.pricedSteps ?? (previous?.totalCost === undefined ? 0 : 1)) +
			(step.totalCost === undefined ? 0 : 1),
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

export interface GatewaySourceCitation {
	url: string;
	title?: string;
}

// The gateway surfaces web search results as OpenAI-style `url_citation`
// annotations, which the AI SDK provider does not forward as source parts
// when streaming — so they are captured here from the raw SSE side-channel.
export function extractUrlCitations(value: unknown): GatewaySourceCitation[] {
	if (!isRecord(value) || !Array.isArray(value.choices)) {
		return [];
	}

	const citations: GatewaySourceCitation[] = [];
	for (const choice of value.choices) {
		if (!isRecord(choice)) {
			continue;
		}
		for (const container of [choice.delta, choice.message]) {
			if (!isRecord(container) || !Array.isArray(container.annotations)) {
				continue;
			}
			for (const annotation of container.annotations) {
				if (
					!isRecord(annotation) ||
					annotation.type !== "url_citation" ||
					!isRecord(annotation.url_citation)
				) {
					continue;
				}
				const url =
					typeof annotation.url_citation.url === "string"
						? annotation.url_citation.url
						: undefined;
				if (url) {
					citations.push({
						url,
						title:
							typeof annotation.url_citation.title === "string"
								? annotation.url_citation.title
								: undefined,
					});
				}
			}
		}
	}

	return citations;
}

export function inspectGatewayStream(
	onEvent: (value: unknown) => void,
): TransformStream<Uint8Array, Uint8Array> {
	const decoder = new TextDecoder();
	let buffer = "";
	const parse = (events: string[]) => {
		for (const event of events) {
			const data = event
				.split(/\r?\n/)
				.filter((line) => line.startsWith("data:"))
				.map((line) => line.slice(5).trimStart())
				.join("\n");
			if (!data || data === "[DONE]") {
				continue;
			}
			let parsed: unknown;
			try {
				parsed = JSON.parse(data);
			} catch {
				// The provider still receives malformed events and handles their errors.
				continue;
			}
			onEvent(parsed);
		}
	};
	return new TransformStream({
		transform(chunk, controller) {
			buffer += decoder.decode(chunk, { stream: true });
			const events = buffer.split(/\r?\n\r?\n/);
			buffer = events.pop() ?? "";
			parse(events);
			controller.enqueue(chunk);
		},
		flush() {
			buffer += decoder.decode();
			if (buffer) {
				parse([buffer]);
			}
		},
	});
}

export function withSseKeepalive(
	body: ReadableStream<Uint8Array | string>,
	intervalMs: number,
): ReadableStream<Uint8Array> {
	const encoder = new TextEncoder();
	const reader = body.getReader();
	let keepaliveTimer: ReturnType<typeof setInterval> | undefined;

	return new ReadableStream<Uint8Array>({
		start(controller) {
			keepaliveTimer = setInterval(() => {
				try {
					controller.enqueue(encoder.encode(": ping\n\n"));
				} catch {
					// Stream already closed, clean up.
					clearInterval(keepaliveTimer);
				}
			}, intervalMs);

			// Read upstream chunks in a loop and forward them.
			void (async () => {
				try {
					while (true) {
						const { done, value } = await reader.read();
						if (done) {
							clearInterval(keepaliveTimer);
							controller.close();
							return;
						}
						controller.enqueue(
							typeof value === "string" ? encoder.encode(value) : value,
						);
					}
				} catch (err) {
					clearInterval(keepaliveTimer);
					controller.error(err);
				}
			})();
		},
		cancel() {
			clearInterval(keepaliveTimer);
			void reader.cancel();
		},
	});
}

export const LOUNGE_STREAM_INTERRUPTED_MESSAGE =
	"The response was interrupted before it finished. Please try again.";

export function endStreamOnError<T>(
	stream: ReadableStream<T>,
	toErrorChunk: (error: unknown) => T,
): ReadableStream<T> {
	const reader = stream.getReader();
	let cancelled = false;
	return new ReadableStream<T>({
		async pull(controller) {
			let result: ReadableStreamReadResult<T>;
			try {
				result = await reader.read();
			} catch (error) {
				if (!cancelled) {
					controller.enqueue(toErrorChunk(error));
					controller.close();
				}
				return;
			}
			if (cancelled) {
				return;
			}
			if (result.done) {
				controller.close();
			} else {
				controller.enqueue(result.value);
			}
		},
		cancel(reason) {
			cancelled = true;
			return reader.cancel(reason);
		},
	});
}
