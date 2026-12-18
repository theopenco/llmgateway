import { z } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";

import { CodedHTTPException } from "@/lib/error-response.js";

import { storageRedisClient } from "@llmgateway/cache";

import {
	authorizeTraining,
	type GatewayAccess,
	type TrainingAccess,
} from "./access.js";
import { invalidResponse, openAI } from "./openai.js";
import {
	DAY_SECONDS,
	requireOwned,
	reserveSubmission,
	resourceKey,
} from "./registry.js";

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_LINES = 5000;
const MAX_LINE_BYTES = 64 * 1024;
const record = z.strictObject({
	messages: z
		.array(
			z.strictObject({
				role: z.enum(["system", "user", "assistant"]),
				content: z
					.string()
					.min(1)
					.refine(
						(value) => !value.includes("\u0000") && value.trim().length > 0,
					),
			}),
		)
		.min(2)
		.max(128),
});

export const trainingFileId = z
	.string()
	.regex(/^file-ft-[a-zA-Z0-9_-]{1,128}$/);
export const upstreamFileId = z.string().regex(/^file-[a-zA-Z0-9_-]{1,128}$/);
const receipt = z.object({
	object: z.literal("file"),
	id: upstreamFileId,
	purpose: z.literal("fine-tune"),
	created_at: z.int().positive(),
	expires_at: z.int().positive(),
	bytes: z.int().nonnegative(),
	status: z.enum(["uploaded", "processed", "error"]),
});
export const trainingFileSchema = receipt
	.extend({ id: trainingFileId, filename: z.literal("training.jsonl") })
	.openapi("FineTuningFile");

export function publicFileId(id: string) {
	return `file-ft-${id.slice(5)}`;
}

function invalidInput(message: string): never {
	throw new HTTPException(400, { message });
}

async function trainingData(file: File) {
	if (file.size > MAX_FILE_BYTES) {
		throw new HTTPException(413, {
			message: "Training files are limited to 5 MiB",
		});
	}
	if (!file.name.toLowerCase().endsWith(".jsonl") || !file.size) {
		invalidInput("Provide a nonempty .jsonl training file");
	}
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true }).decode(
			await file.arrayBuffer(),
		);
	} catch {
		invalidInput("Training files must contain UTF-8 text");
	}
	const lines = text.replace(/\r?\n$/, "").split(/\r?\n/, MAX_LINES + 1);
	if (lines.length > MAX_LINES) {
		invalidInput("Training files are limited to 5,000 examples");
	}
	for (const [index, line] of lines.entries()) {
		const message = `Invalid training example on line ${index + 1}`;
		if (Buffer.byteLength(line) > MAX_LINE_BYTES) {
			invalidInput(`${message}: limit is 64 KiB`);
		}
		let value: unknown;
		try {
			value = JSON.parse(line);
		} catch {
			invalidInput(message);
		}
		if (
			!value ||
			typeof value !== "object" ||
			!("messages" in value) ||
			!Array.isArray(value.messages) ||
			value.messages.length > 128
		) {
			invalidInput(message);
		}
		const result = record.safeParse(value);
		if (
			!result.success ||
			!result.data.messages.some(({ role }) => role === "user") ||
			result.data.messages.at(-1)?.role !== "assistant"
		) {
			invalidInput(message);
		}
		lines[index] = JSON.stringify(result.data);
	}
	const data = new File(
		[lines.join("\n"), text.endsWith("\n") ? "\n" : ""],
		"training.jsonl",
		{
			type: "application/jsonl",
		},
	);
	if (data.size > MAX_FILE_BYTES) {
		throw new HTTPException(413, {
			message: "Encoded training data exceeds 5 MiB",
		});
	}
	return { data, count: lines.length };
}

export async function uploadTrainingFile(
	access: GatewayAccess,
	request: Request,
	form: FormData,
) {
	const training = await authorizeTraining(access, request, "submit");
	const file = form.get("file");
	if (
		!(file instanceof File) ||
		form.getAll("file").length !== 1 ||
		[...form.keys()].some((key) => key !== "file" && key !== "purpose")
	) {
		invalidInput("Provide only purpose=fine-tune and one file");
	}
	const { data, count } = await trainingData(file);
	const body = new FormData();
	body.set("purpose", "fine-tune");
	body.set("file", data);
	body.set("expires_after[anchor]", "created_at");
	body.set("expires_after[seconds]", String(DAY_SECONDS));
	const refund = await reserveSubmission(training);
	const uploaded = await openAI(
		training,
		"files",
		receipt,
		"POST",
		body,
		refund,
	);
	const ttl = uploaded.expires_at - Math.ceil(Date.now() / 1000);
	if (
		ttl <= 0 ||
		uploaded.expires_at > uploaded.created_at + DAY_SECONDS ||
		uploaded.bytes !== data.size
	) {
		invalidResponse();
	}
	const id = publicFileId(uploaded.id);
	await storageRedisClient.set(
		resourceKey(training, id),
		`${uploaded.id}:${count}`,
		"EX",
		Math.min(ttl, DAY_SECONDS),
	);
	return { ...uploaded, id, filename: "training.jsonl" as const };
}

export async function ownedFile(training: TrainingAccess, id: string) {
	if (!trainingFileId.safeParse(id).success) {
		invalidInput("Use a file uploaded with purpose=fine-tune");
	}
	const stored = await requireOwned(training, id);
	const parsed = z
		.tuple([upstreamFileId, z.coerce.number().int().min(1).max(MAX_LINES)])
		.safeParse(stored.split(":"));
	if (!parsed.success || publicFileId(parsed.data[0]) !== id) {
		invalidResponse();
	}
	const [remote, count] = parsed.data;
	return { remote, count };
}

export async function manageTrainingFile(
	access: GatewayAccess,
	request: Request,
	id: string,
) {
	const deleting = request.method === "DELETE";
	const training = await authorizeTraining(
		access,
		request,
		deleting ? "delete" : "manage",
	);
	const { remote } = await ownedFile(training, id);
	if (deleting) {
		const deletion = z.object({
			id: z.literal(remote),
			object: z.literal("file"),
			deleted: z.literal(true),
		});
		try {
			await openAI(training, `files/${remote}`, deletion, "DELETE");
		} catch (error) {
			if (
				!(error instanceof CodedHTTPException) ||
				error.status !== 404 ||
				error.code !== "fine_tuning_provider_error"
			) {
				throw error;
			}
		}
		await storageRedisClient.del(resourceKey(training, id));
		return { id, object: "file", deleted: true };
	}
	const file = await openAI(training, `files/${remote}`, receipt);
	if (file.id !== remote) {
		invalidResponse();
	}
	return { ...file, id, filename: "training.jsonl" };
}
