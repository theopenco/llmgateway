import { z } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";

import { raceClientAbort } from "@/lib/client-abort.js";

import { logger } from "@llmgateway/logger";
import { assertSafeUserUrl } from "@llmgateway/shared";
import { forwardedIpHeaders } from "@llmgateway/shared/client-ip";
import { fetchSafeUserUrl } from "@llmgateway/shared/url-safety-node";

export const collectionName = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/);
export const MAX_DIMENSIONS = 4096;
export const MAX_RESULTS = 20;
const tenantId = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const identifier = z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,127}$/);
const bindingSchema = z
	.object({
		name: collectionName,
		organizationId: tenantId,
		projectId: tenantId,
		apiKeyIds: z.array(tenantId).min(1).max(64),
		endpoint: z.string().max(512),
		tokenEnv: z.string().regex(/^VECTOR_SEARCH_TOKEN_[A-Z0-9_]{1,64}$/),
		database: identifier.default("default"),
		collection: identifier,
		vectorField: identifier.default("vector"),
		idField: identifier.default("id"),
		textField: identifier.optional(),
		dimensions: z.number().int().min(2).max(MAX_DIMENSIONS),
	})
	.strict();

type Binding = z.infer<typeof bindingSchema>;

function invalidConfig(): never {
	throw new HTTPException(503, {
		message: "Vector search configuration is unavailable",
	});
}

function bindings(): Binding[] {
	const raw = process.env.VECTOR_SEARCH_BINDINGS;
	if (!raw) {
		return [];
	}
	if (Buffer.byteLength(raw) > 64 * 1024) {
		invalidConfig();
	}
	try {
		const entries = z.array(bindingSchema).max(64).parse(JSON.parse(raw));
		const names = new Set<string>();
		const targets = new Set<string>();
		for (const entry of entries) {
			const url = assertSafeUserUrl(entry.endpoint);
			const name = `${entry.organizationId}/${entry.projectId}/${entry.name}`;
			const target = `${url.origin}/${entry.database}/${entry.collection}`;
			const fields = [
				entry.idField,
				entry.vectorField,
				entry.textField,
				"distance",
			];
			if (
				entry.endpoint !== url.origin ||
				url.hostname.endsWith(".") ||
				names.has(name) ||
				targets.has(target) ||
				new Set(fields).size !== fields.length
			) {
				invalidConfig();
			}
			names.add(name);
			targets.add(target);
		}
		return entries;
	} catch {
		invalidConfig();
	}
}

export function resolveCollection(
	name: string,
	organizationId: string,
	projectId: string,
	apiKeyId: string,
) {
	const binding = bindings().find(
		(entry) =>
			entry.name === name &&
			entry.organizationId === organizationId &&
			entry.projectId === projectId &&
			entry.apiKeyIds.includes(apiKeyId),
	);
	if (!binding) {
		throw new HTTPException(404, { message: "Vector collection not found" });
	}
	return binding;
}

export async function readBoundedJson(
	body: ReadableStream<Uint8Array> | null,
	maxBytes: number,
	signal: AbortSignal,
): Promise<unknown> {
	signal.throwIfAborted();
	if (!body) {
		throw new SyntaxError("Missing JSON body");
	}
	const reader = body.getReader();
	const cancel = () => {
		void reader
			.cancel()
			.catch(() => logger.debug("Vector search stream already closed"));
	};
	signal.addEventListener("abort", cancel, { once: true });
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		for (;;) {
			const { value, done } = await reader.read();
			signal.throwIfAborted();
			if (done) {
				const text = new TextDecoder("utf-8", { fatal: true }).decode(
					Buffer.concat(chunks, size),
				);
				return JSON.parse(text);
			}
			size += value.byteLength;
			if (size > maxBytes) {
				cancel();
				throw new RangeError("JSON body too large");
			}
			chunks.push(value);
		}
	} finally {
		signal.removeEventListener("abort", cancel);
	}
}

export const resultSchema = z.object({
	id: z.string().min(1).max(256),
	distance: z.number().finite(),
	text: z.string().max(4096).optional(),
});

function projectHits(
	payload: unknown,
	binding: Binding,
	limit: number,
	token: string,
) {
	const { data } = z
		.object({ code: z.literal(0), data: z.unknown() })
		.parse(payload);
	if (!Array.isArray(data) || data.length > limit) {
		throw new TypeError("Invalid search results");
	}
	return data.map((row: unknown) => {
		if (!row || typeof row !== "object" || Array.isArray(row)) {
			throw new TypeError("Invalid search hit");
		}
		const hit = row as Record<string, unknown>;
		const id = hit[binding.idField];
		const result = resultSchema.parse({
			id: Number.isSafeInteger(id) ? String(id) : id,
			distance: hit.distance,
			text: binding.textField
				? (hit[binding.textField] ?? undefined)
				: undefined,
		});
		if (result.id.includes(token) || result.text?.includes(token)) {
			throw new Error("Unsafe search hit");
		}
		return result;
	});
}

export async function searchMilvus(
	binding: Binding,
	vector: number[],
	limit: number,
	request: Request,
) {
	const token = process.env[binding.tokenEnv];
	if (!token || !/^[!-~]{1,4096}$/.test(token)) {
		invalidConfig();
	}
	const controller = new AbortController();
	const signal = AbortSignal.any([request.signal, AbortSignal.timeout(5000)]);
	try {
		signal.throwIfAborted();
		const response = await raceClientAbort(
			fetchSafeUserUrl(`${binding.endpoint}/v2/vectordb/entities/search`, {
				method: "POST",
				redirect: "error",
				signal: controller.signal,
				headers: {
					...forwardedIpHeaders(request.headers),
					"Content-Type": "application/json",
					"Accept-Type-Allow-Int64": "false",
					Authorization: `Bearer ${token}`,
				},
				body: JSON.stringify({
					dbName: binding.database,
					collectionName: binding.collection,
					annsField: binding.vectorField,
					data: [vector],
					limit,
					outputFields: binding.textField
						? [binding.idField, binding.textField]
						: [binding.idField],
				}),
			}),
			signal,
			controller,
		);
		if (response.status !== 200) {
			void response.body
				?.cancel()
				.catch(() => logger.debug("Vector search error stream already closed"));
			throw new Error("Milvus request failed");
		}
		const payload = await readBoundedJson(response.body, 512 * 1024, signal);
		return projectHits(payload, binding, limit, token);
	} catch {
		controller.abort();
		if (request.signal.aborted) {
			throw new DOMException("Client disconnected", "AbortError");
		}
		if (signal.aborted) {
			throw new HTTPException(504, { message: "Vector search timed out" });
		}
		throw new HTTPException(502, { message: "Vector search backend failed" });
	}
}
