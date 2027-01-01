import { STATUS_CODES } from "node:http";

import { z } from "zod";

import { AIRSIDE_API_PATH, v1Airside } from "@/routes/v1-airside.js";
import { AIRSIDE_IMAGE_LIMIT_TEST_HEADER } from "@/vars.js";

import { redactToken } from "@llmgateway/actions";
import { redactSecrets } from "@llmgateway/guardrails";

import type { AirsideFilingPreview } from "@/vars.js";

const methods = ["get", "post", "patch", "put", "delete"] as const;
const { paths } = v1Airside.getOpenAPI31Document({
	openapi: "3.1.0",
	info: { title: "Airside API", version: "1" },
});
const operations = new Map(
	Object.entries(paths ?? {}).flatMap(([path, item]) =>
		methods.flatMap((method) => {
			const operation = item?.[method];
			if (!operation?.operationId) {
				return [];
			}
			const access: unknown = Reflect.get(operation, "x-access-level");
			if (access !== (method === "get" ? "read" : "read_write")) {
				throw new Error("An Airside operation has no matching access level.");
			}
			return [
				[
					operation.operationId,
					{ ...operation, path, method, access },
				] as const,
			];
		}),
	),
);

function operation(id: string) {
	const matching = operations.get(id);
	if (!matching) {
		throw new Error("Unknown Airside operation.");
	}
	return matching;
}

const schema = (value: unknown) =>
	z.fromJSONSchema(value as Parameters<typeof z.fromJSONSchema>[0]);

export function queryOf(id: string) {
	return Object.fromEntries(
		(operation(id).parameters ?? []).flatMap((parameter) => {
			if (!("in" in parameter) || parameter.in !== "query") {
				return [];
			}
			const input = schema(parameter.schema);
			const field =
				parameter.name === "cursor"
					? input.describe(
							"untrustedData.pagination.nextCursor from the previous page.",
						)
					: input;
			return [[parameter.name, parameter.required ? field : field.optional()]];
		}),
	);
}

function jsonBodyOf(id: string) {
	const body = operation(id).requestBody;
	if (!body || !("content" in body)) {
		throw new Error("Missing Airside request body schema.");
	}
	const shape = body.content["application/json"].schema;
	if (!shape || !("properties" in shape) || !shape.properties) {
		throw new Error("Airside request body must be an object.");
	}
	return shape;
}

export function bodyOf(id: string, omit?: string) {
	const shape = jsonBodyOf(id);
	const properties = Object.fromEntries(
		Object.entries(shape.properties ?? {}).filter(([field]) => field !== omit),
	);
	return schema({ ...shape, properties, additionalProperties: false });
}

export function bodyFieldOf(id: string, field: string) {
	return schema(jsonBodyOf(id).properties?.[field]);
}

export function idempotencyOf(id: string) {
	const header = operation(id).parameters?.find(
		(parameter) =>
			"in" in parameter &&
			parameter.in === "header" &&
			parameter.name.toLowerCase() === "idempotency-key",
	);
	if (!header || !("schema" in header)) {
		throw new Error("Missing Airside idempotency schema.");
	}
	return schema(header.schema)
		.pipe(z.string().regex(/^[\x21-\x7e]+$/))
		.describe(
			"Unique visible ASCII operation ID. Reuse it only for retries of the same call, for up to 24 hours.",
		);
}

export interface ApiArguments {
	params?: Record<string, string>;
	query?: Record<string, unknown>;
	body?: unknown;
	idempotencyKey?: string;
	filingPreview?: AirsideFilingPreview;
}

export class AirsideMcpRefusal extends Error {
	public constructor(
		public readonly data: Record<string, unknown> & {
			status: number;
			code: string;
			requestId: string | null;
		},
	) {
		super("Airside refused the API request.");
	}
}

const codeSchema = z.object({ code: z.string().regex(/^[a-z][a-z_]{0,80}$/) });

export function airsideMcpApi(
	request: (
		path: string,
		init: RequestInit,
		preview?: AirsideFilingPreview,
	) => Response | Promise<Response>,
	authorization: string | undefined,
	clientIpHeaders: Record<string, string> = {},
) {
	return async (id: string, args: ApiArguments = {}) => {
		const route = operation(id);
		const path = route.path.replace(/\{(\w+)\}/g, (_, name: string) => {
			const value = args.params?.[name];
			if (!value || value === "." || value === "..") {
				throw new Error("Missing Airside path parameter.");
			}
			return encodeURIComponent(value);
		});
		const search = new URLSearchParams();
		for (const [name, value] of Object.entries(args.query ?? {})) {
			if (
				typeof value === "string" ||
				typeof value === "number" ||
				typeof value === "boolean"
			) {
				search.set(name, String(value));
			}
		}
		const headers = new Headers(clientIpHeaders);
		if (authorization) {
			headers.set("Authorization", authorization);
		}
		if (args.body !== undefined) {
			headers.set("Content-Type", "application/json");
		}
		if (route.method === "post" || route.method === "patch") {
			if (!args.idempotencyKey) {
				throw new Error("Missing Airside idempotency key.");
			}
			headers.set("Idempotency-Key", args.idempotencyKey);
		}
		const response = await request(
			`${AIRSIDE_API_PATH}${path}${search.size ? `?${search}` : ""}`,
			{
				method: route.method.toUpperCase(),
				headers,
				body: args.body === undefined ? undefined : JSON.stringify(args.body),
			},
			args.filingPreview,
		);
		const requestId = response.headers.get("X-Request-Id");
		const retry = response.headers.get("Retry-After");
		const limits = Object.fromEntries(
			["Limit", "Remaining", "Reset"].flatMap((name) => {
				const value = response.headers.get(`RateLimit-${name}`);
				return value === null ? [] : [[name.toLowerCase(), Number(value)]];
			}),
		);
		const meta = {
			requestId,
			...(Object.keys(limits).length ? { rateLimit: limits } : {}),
			...(retry ? { retryAfterSeconds: Number(retry) } : {}),
		};
		if (!response.ok) {
			const parsed = codeSchema.safeParse(
				await response.json().catch(() => undefined),
			);
			throw new AirsideMcpRefusal({
				...meta,
				status: response.status,
				code: parsed.success
					? scrub(parsed.data.code, authorization)
					: "api_error",
			});
		}
		const content = route.responses?.[String(response.status)];
		if (!content || !("content" in content)) {
			throw new Error("Airside sent an undocumented response.");
		}
		const csv = content.content?.["text/csv"];
		const raw: unknown = csv ? await response.text() : await response.json();
		return {
			...meta,
			idempotencyReplayed:
				response.headers.get("Idempotency-Replayed") === "true",
			raw,
			imageLimitTestId: response.headers.get(AIRSIDE_IMAGE_LIMIT_TEST_HEADER),
			data: csv
				? csvPreview(
						scrub(String(raw), authorization),
						`${AIRSIDE_API_PATH}${path}`,
					)
				: project(
						raw,
						content.content?.["application/json"]?.schema,
						authorization,
					),
		};
	};
}

function scrub(value: string, authorization: string | undefined) {
	const exact = redactToken(
		value,
		authorization?.match(/^Bearer\s+(\S+)$/i)?.[1],
	).replace(/llmgair(?:dev)?_[a-z\d_-]+/gi, "[REDACTED_TOKEN]");
	return redactSecrets(exact).redacted;
}

function quoted(source: string, value: unknown) {
	return { untrusted: true, source, value };
}

const carrierText = new Set([
	"name",
	"providerName",
	"note",
	"displayName",
	"description",
	"requestedBy",
	"decidedBy",
	"requestedApiKey",
	"decidedApiKey",
	"externalId",
	"family",
]);
const staffText = new Set(["reviewNote", "relistReviewNote", "adjustmentNote"]);
const withheld = new Set([
	"baseUrl",
	"feedback",
	"warning",
	"optionalWarnings",
	"summary",
	"error",
]);
const historyValues = new Set([
	"status",
	"reportType",
	"certificate",
	"displayName",
	"description",
	"family",
	"quantization",
	"pricing",
	"landingFee",
	"trafficDiscount",
	"contextSize",
	"maxOutput",
	"maxChatInputImages",
	"clearsOverride",
	"autoApprovesPrices",
	"autoApprovesApiPrices",
]);

function scrubValues(
	value: unknown,
	authorization: string | undefined,
): unknown {
	if (typeof value === "string") {
		return scrub(value, authorization);
	}
	if (Array.isArray(value)) {
		return value.map((item) => scrubValues(item, authorization));
	}
	if (value !== null && typeof value === "object") {
		return Object.fromEntries(
			Object.entries(value).map(([field, item]) => [
				scrub(field, authorization),
				scrubValues(item, authorization),
			]),
		);
	}
	return value;
}

const sourceOf = (field: string) =>
	carrierText.has(field)
		? "carrier"
		: staffText.has(field)
			? "llm_gateway"
			: undefined;
const identifiers = new Set([
	"id",
	"filingId",
	"listingId",
	"modelId",
	"providerId",
	"providerIds",
	"region",
]);
const proposed = jsonBodyOf("airside_models_preflights_create").properties
	?.proposed;
const capabilityNames = new Set(
	proposed && "properties" in proposed
		? Object.keys(proposed.properties ?? {})
		: [],
);
const httpPhrases = new Set(Object.values(STATUS_CODES));

function structuredText(field: string, value: string, shape: unknown) {
	return Boolean(
		(shape &&
			typeof shape === "object" &&
			"enum" in shape &&
			Array.isArray(shape.enum) &&
			shape.enum.includes(value)) ||
		(identifiers.has(field) && /^[a-z\d][a-z\d_.:/-]*$/i.test(value)) ||
		(field === "nextCursor" && /^[a-z\d_+/=-]+$/i.test(value)) ||
		(/At$|Since$|^period(Start|End)$|^date$|^day$/.test(field) &&
			/^\d{4}-\d{2}-\d{2}(T[\d:.]+Z)?$/.test(value)) ||
		(/Amount$|PerMillion$|^perRequest$/.test(field) &&
			/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(value)) ||
		(field === "statusPhrase" && httpPhrases.has(value)) ||
		(field === "demotedCapabilities" && capabilityNames.has(value)),
	);
}

function csvPreview(csv: string, fullReportPath: string) {
	const limit = 64 * 1024;
	if (Buffer.byteLength(csv) <= limit) {
		return { report: quoted("api_report", csv), truncated: false };
	}
	let quotedField = false;
	let end = 0;
	let bytes = 0;
	for (let index = 0; index < csv.length; index++) {
		if (csv[index] === '"') {
			quotedField = !quotedField;
		} else if (csv[index] === "\n" && !quotedField) {
			bytes += Buffer.byteLength(csv.slice(end, index + 1));
			if (bytes > limit) {
				break;
			}
			end = index + 1;
		}
	}
	return {
		report: quoted("api_report", csv.slice(0, end)),
		truncated: true,
		fullReportPath,
		message:
			"More rows exist. Download the complete CSV from the Airside API using this path.",
	};
}

function project(
	value: unknown,
	shape: unknown,
	authorization: string | undefined,
	field = "",
): unknown {
	if (typeof value === "string") {
		const text = scrub(value, authorization);
		const source = sourceOf(field);
		return !source && structuredText(field, text, shape)
			? text
			: quoted(source ?? "airside_api", text);
	}
	if (value === null || typeof value !== "object") {
		return value;
	}
	if (!shape || typeof shape !== "object") {
		return undefined;
	}
	if (Array.isArray(value)) {
		return "items" in shape
			? value.map((item) => project(item, shape.items, authorization, field))
			: [];
	}
	if (
		!("properties" in shape) ||
		!shape.properties ||
		typeof shape.properties !== "object"
	) {
		return {};
	}
	return Object.fromEntries(
		Object.entries(shape.properties).flatMap(([field, fieldShape]) => {
			if (withheld.has(field) || !Object.hasOwn(value, field)) {
				return [];
			}
			const original: unknown = Reflect.get(value, field);
			if (
				original &&
				typeof original === "object" &&
				(field === "oldValue" || field === "newValue")
			) {
				const safe = Object.fromEntries(
					Object.entries(original).filter(([key]) => historyValues.has(key)),
				);
				return [
					[field, quoted("approval_record", scrubValues(safe, authorization))],
				];
			}
			return [[field, project(original, fieldShape, authorization, field)]];
		}),
	);
}
export function operationAccess(id: string) {
	return operation(id).access;
}
