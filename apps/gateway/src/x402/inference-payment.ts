import { createHmac, randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { Decimal } from "decimal.js";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { calculateDataStorageCost } from "@/lib/logs.js";

import { calculateCosts } from "@llmgateway/actions";
import { models, type ModelDefinition } from "@llmgateway/models";
import { getGatewayPublicBaseUrl } from "@llmgateway/shared";
import { getApiKeyHashSecret } from "@llmgateway/shared/api-key-hash";

import {
	asset,
	decodePayment,
	encodePayment,
	network,
	paymentConfig,
	timeoutSeconds,
} from "./facilitator.js";
import { prepareInferenceFunding } from "./settlement.js";

import type { Requirements } from "./facilitator.js";
import type { PaymentAccount } from "./settlement.js";

const textChat = z.strictObject({
	model: z.string().max(256),
	messages: z
		.array(
			z.strictObject({
				role: z.enum(["system", "user", "assistant", "developer"]),
				content: z.string().max(65536),
			}),
		)
		.min(1)
		.max(128),
	max_tokens: z.number().int().min(1).max(8192),
	stream: z.literal(false).optional(),
	temperature: z.number().optional(),
	top_p: z.number().optional(),
});

export function prepareInferencePayment(body: unknown, eligible: boolean) {
	const config = paymentConfig();
	if (!config) {
		throw new HTTPException(403, { message: "x402 payments are not enabled" });
	}
	const parsed = textChat.safeParse(body);
	if (!eligible || !parsed.success) {
		throw new HTTPException(400, {
			message:
				"x402 requires a credits project, a direct provider/model, non-streaming text messages and max_tokens (1–8192)",
		});
	}
	const request = JSON.stringify(parsed.data);
	const bytes = Buffer.byteLength(request);
	if (bytes > 65536) {
		throw new HTTPException(413, { message: "x402 chat exceeds 64 KiB" });
	}
	return { ...config, request, bytes, maxTokens: parsed.data.max_tokens };
}

type PreparedPayment = ReturnType<typeof prepareInferencePayment>;
interface Inference {
	model: string;
	provider: string;
	region: string | null;
	retentionLevel: "retain" | "none" | null;
}

async function quoteAmount(
	prepared: PreparedPayment,
	account: PaymentAccount,
	inference: Inference,
) {
	// Reserve conservatively for text framing and the requested output ceiling.
	// The regular billing worker debits actual usage, not this estimate.
	const { bytes, maxTokens } = prepared;
	const { model, provider, region, retentionLevel } = inference;
	const definition: ModelDefinition | undefined = models.find(
		(m) => m.id === model,
	);
	if (
		definition?.providers.some(
			(mapping) =>
				mapping.providerId === provider &&
				(mapping.peakPricing || mapping.regions?.some((r) => r.peakPricing)),
		)
	) {
		throw new HTTPException(400, {
			message: "x402 does not support time-based pricing",
		});
	}
	const costs = await calculateCosts(
		model,
		provider,
		region,
		bytes,
		maxTokens,
		null,
		undefined,
		null,
		0,
		undefined,
		0,
		null,
		account.organizationId,
	);
	if (!costs.totalCost || costs.totalCost <= 0) {
		throw new HTTPException(400, { message: "x402 requires a priced model" });
	}
	const storage = calculateDataStorageCost(
		bytes,
		0,
		maxTokens,
		0,
		retentionLevel,
	);
	const amount = new Decimal(costs.totalCost)
		.plus(storage)
		.mul(1_000_000)
		.ceil();
	if (!amount.isFinite() || amount.gt(10_000_000)) {
		throw new HTTPException(400, {
			message: "Request exceeds the x402 payment limit",
		});
	}
	return amount.toFixed(0);
}

export async function authorizeInferencePayment(
	prepared: PreparedPayment,
	account: PaymentAccount,
	inference: Inference,
	logId: string,
	request: Request,
) {
	const { baseUrl, payTo } = prepared;
	const header = request.headers.get("payment-signature");
	const payment = header === null ? null : decodePayment(header);
	const now = Math.floor(Date.now() / 1000);
	const validBefore =
		payment?.accepted.extra.validBefore ?? String(now + timeoutSeconds);
	const quoteId =
		payment?.accepted.extra.quoteId ?? randomBytes(16).toString("hex");
	if (
		(header !== null && !payment) ||
		Number(validBefore) > now + timeoutSeconds
	) {
		throw new HTTPException(402, {
			message: "Invalid or expired x402 signature",
		});
	}
	const amount = await quoteAmount(prepared, account, inference);
	const resource = {
		url: new URL("/v1/chat/completions", getGatewayPublicBaseUrl()).href,
		description:
			"Chat inference prepayment. Actual usage is debited once; unused funds remain organization credits.",
		mimeType: "application/json",
	};
	// The resource and extra fields are not signed by EIP-3009. Commit to them
	// in the signed nonce, so another valid same-price quote cannot use this proof.
	const headers = Array.from(request.headers).filter(([name]) =>
		/^(?:x-llmgateway-|x-session-|session[-_]id$|origin$|x-source$|http-referer$|x-title$)/.test(
			name,
		),
	);
	const nonce =
		"0x" +
		createHmac("sha256", getApiKeyHashSecret())
			.update("x402-chat:v1:")
			.update(
				JSON.stringify([
					account,
					inference,
					prepared.request,
					headers,
					new URL(request.url).search,
					baseUrl,
					resource.url,
					network,
					asset,
					payTo,
					amount,
					quoteId,
					validBefore,
				]),
			)
			.digest("hex");
	const requirements: Requirements = {
		scheme: "exact",
		network,
		asset,
		payTo,
		amount,
		maxTimeoutSeconds: timeoutSeconds,
		extra: { name: "USD Coin", version: "2", quoteId, nonce, validBefore },
	};
	if (!payment) {
		return {
			required: encodePayment({
				x402Version: 2,
				resource,
				accepts: [requirements],
			}),
		} as const;
	}
	const auth = payment.payload.authorization;
	if (
		!isDeepStrictEqual(payment.accepted, requirements) ||
		payment.resource.url !== resource.url ||
		auth.nonce !== nonce ||
		auth.to.toLowerCase() !== payTo.toLowerCase() ||
		auth.value !== amount ||
		auth.validBefore !== validBefore ||
		Number(auth.validAfter) >= now
	) {
		throw new HTTPException(402, {
			message: "Payment does not match this chat quote",
		});
	}
	const fund = await prepareInferenceFunding(
		account,
		logId,
		baseUrl,
		{ ...payment, resource, accepted: requirements },
		request.signal,
	);
	return {
		fund: async () => {
			const funded = await fund();
			return {
				credits: funded.credits,
				receipt: encodePayment({
					success: true,
					transaction: funded.transaction,
					network,
					payer: auth.from,
					amount,
				}),
			};
		},
	} as const;
}
