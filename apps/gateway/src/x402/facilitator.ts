import { z } from "zod";

import { raceClientAbort } from "@/lib/client-abort.js";

import { assertSafeUserUrl } from "@llmgateway/shared";
import { fetchSafeUserUrl } from "@llmgateway/shared/url-safety-node";

export const network = "eip155:8453";
export const asset = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const timeoutSeconds = 120;
const address = z
	.string()
	.regex(/^0x[0-9a-fA-F]{40}$/)
	.refine((value) => !/^0x0{40}$/.test(value));
const hash = z
	.string()
	.regex(/^0x[0-9a-fA-F]{64}$/)
	.refine((value) => !/^0x0{64}$/.test(value));
const seconds = z.string().regex(/^(0|[1-9][0-9]{0,9})$/);
const units = z.string().regex(/^[1-9][0-9]{0,7}$/);

const signature = z.strictObject({
	x402Version: z.literal(2),
	resource: z.object({
		url: z.string(),
		description: z.string().optional(),
		mimeType: z.string().optional(),
	}),
	accepted: z.strictObject({
		scheme: z.literal("exact"),
		network: z.literal(network),
		asset: z.literal(asset),
		amount: units,
		payTo: address,
		maxTimeoutSeconds: z.literal(timeoutSeconds),
		extra: z.strictObject({
			name: z.literal("USD Coin"),
			version: z.literal("2"),
			quoteId: z.string().regex(/^[0-9a-f]{32}$/),
			nonce: hash,
			validBefore: seconds,
		}),
	}),
	payload: z.strictObject({
		signature: z.string().regex(/^0x[0-9a-fA-F]{130}$/),
		authorization: z.strictObject({
			from: address,
			to: address,
			value: units,
			validAfter: seconds,
			validBefore: seconds,
			nonce: hash,
		}),
	}),
});

export type PaymentPayload = z.infer<typeof signature>;
export type Requirements = PaymentPayload["accepted"];

export function encodePayment(value: unknown) {
	return Buffer.from(JSON.stringify(value)).toString("base64");
}

export function decodePayment(header: string) {
	if (header.length > 8192 || !/^[A-Za-z0-9+/]+={0,2}$/.test(header)) {
		return null;
	}
	try {
		const bytes = Buffer.from(header, "base64");
		if (bytes.toString("base64") !== header) {
			return null;
		}
		return signature.safeParse(JSON.parse(bytes.toString("utf8"))).data ?? null;
	} catch {
		return null;
	}
}

export function paymentConfig() {
	const payTo = address.safeParse(process.env.X402_PAY_TO);
	const url = process.env.X402_FACILITATOR_URL;
	if (process.env.X402_ENABLED !== "true" || !url || !payTo.success) {
		return null;
	}
	try {
		const base = assertSafeUserUrl(url);
		if (
			base.username ||
			base.password ||
			base.href.includes("?") ||
			base.href.includes("#")
		) {
			return null;
		}
		return { baseUrl: base.href.replace(/\/+$/, ""), payTo: payTo.data };
	} catch {
		return null;
	}
}

const verification = z.object({
	isValid: z.boolean(),
	payer: address.optional(),
});
const settlement = z.object({
	success: z.literal(true),
	network: z.literal(network),
	transaction: hash,
	payer: address,
	amount: units.optional(),
	asset: address.optional(),
	payTo: address.optional(),
	nonce: hash.optional(),
});

async function readResult(
	response: Response,
	signal: AbortSignal,
): Promise<unknown> {
	const reader = response.body?.getReader();
	if (!reader || response.status !== 200) {
		if (reader) {
			void reader.cancel();
		}
		throw new Error("Facilitator request failed");
	}
	const stop = () => {
		void reader.cancel();
	};
	signal.addEventListener("abort", stop, { once: true });
	try {
		const chunks: Uint8Array[] = [];
		let size = 0;
		for (;;) {
			signal.throwIfAborted();
			const { done, value } = await reader.read();
			if (done) {
				signal.throwIfAborted();
				return JSON.parse(Buffer.concat(chunks).toString("utf8"));
			}
			size += value.byteLength;
			if (size > 16 * 1024) {
				stop();
				throw new Error("Oversized facilitator response");
			}
			chunks.push(value);
		}
	} finally {
		signal.removeEventListener("abort", stop);
	}
}

async function post(
	baseUrl: string,
	operation: "verify" | "settle",
	paymentPayload: PaymentPayload,
	requestSignal?: AbortSignal,
) {
	const timeout = AbortSignal.timeout(operation === "verify" ? 5000 : 30000);
	const signal = requestSignal
		? AbortSignal.any([timeout, requestSignal])
		: timeout;
	const controller = new AbortController();
	signal.throwIfAborted();
	const request = fetchSafeUserUrl(`${baseUrl}/${operation}`, {
		method: "POST",
		signal: controller.signal,
		redirect: "error",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			x402Version: 2,
			paymentPayload,
			paymentRequirements: paymentPayload.accepted,
		}),
	}).then(async (response) => await readResult(response, signal));
	return await raceClientAbort(request, signal, controller);
}

export async function verifyPayment(
	baseUrl: string,
	payment: PaymentPayload,
	signal: AbortSignal,
) {
	const result = verification.parse(
		await post(baseUrl, "verify", payment, signal),
	);
	return (
		result.isValid &&
		result.payer?.toLowerCase() ===
			payment.payload.authorization.from.toLowerCase()
	);
}

export async function settlePayment(baseUrl: string, payment: PaymentPayload) {
	// Once submitted, finish recording the transfer even if the client disconnects.
	const result = await post(baseUrl, "settle", payment);
	if (
		z
			.object({
				success: z.literal(false),
				transaction: z.literal("").optional(),
			})
			.safeParse(result).success
	) {
		return null;
	}
	const receipt = settlement.parse(result);
	if (
		receipt.payer.toLowerCase() !==
			payment.payload.authorization.from.toLowerCase() ||
		(receipt.amount !== undefined &&
			receipt.amount !== payment.accepted.amount) ||
		(receipt.payTo !== undefined &&
			receipt.payTo.toLowerCase() !== payment.accepted.payTo.toLowerCase()) ||
		(receipt.asset !== undefined &&
			receipt.asset.toLowerCase() !== asset.toLowerCase()) ||
		(receipt.nonce !== undefined &&
			receipt.nonce.toLowerCase() !== payment.payload.authorization.nonce)
	) {
		throw new Error("Mismatched settlement");
	}
	return receipt.transaction.toLowerCase();
}
