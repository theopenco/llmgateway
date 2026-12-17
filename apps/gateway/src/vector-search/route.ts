import { randomUUID } from "node:crypto";

import { OpenAPIHono, z } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";

import { confirmMemberProjectAccess } from "@/lib/cached-queries.js";
import {
	getActiveCompliancePolicy,
	getEffectiveRetentionLevel,
} from "@/lib/compliance.js";
import { buildOpenAIErrorBody } from "@/lib/error-response.js";
import {
	rateLimitHeaders,
	standardErrorResponses,
} from "@/lib/error-schemas.js";
import { getAuthenticatedReadAccess } from "@/lib/gateway-read-access.js";
import { assertOrganizationUsable } from "@/lib/organization-access.js";
import { getRateLimitHeaders } from "@/lib/rate-limit-headers.js";
import { checkAndAddSlidingWindow } from "@/lib/rate-limit-windows.js";

import { db } from "@llmgateway/db";

import {
	collectionName,
	MAX_DIMENSIONS,
	MAX_RESULTS,
	readBoundedJson,
	resolveCollection,
	resultSchema,
	searchMilvus,
} from "./milvus.js";

import type { ServerTypes } from "@/vars.js";

const COLLECTION_LIMIT = 120;
const COLLECTION_WINDOW_SECONDS = 60;

const requestSchema = z
	.object({
		collection: collectionName,
		vector: z
			.array(z.number().finite().min(-1e6).max(1e6))
			.min(2)
			.max(MAX_DIMENSIONS),
		top_k: z.number().int().min(1).max(MAX_RESULTS).default(5),
	})
	.strict();

const errors = standardErrorResponses();
export const vectorSearchRoute = new OpenAPIHono<ServerTypes>();

vectorSearchRoute.openAPIRegistry.registerPath({
	operationId: "v1_vector_search",
	summary: "Search a private vector collection",
	description:
		"Search one operator-bound collection with a precomputed vector. Returns the backend's distances in rank order. Does not generate embeddings.",
	method: "post",
	path: "/",
	security: [{ bearerAuth: [] }],
	request: {
		body: {
			required: true,
			content: { "application/json": { schema: requestSchema } },
		},
	},
	responses: {
		200: {
			headers: rateLimitHeaders,
			description: "Nearest matches in the authorized collection.",
			content: {
				"application/json": {
					schema: z.object({
						collection: collectionName,
						results: z.array(resultSchema).max(MAX_RESULTS),
					}),
				},
			},
		},
		...errors,
		404: {
			...errors[404],
			description:
				"The collection is missing, disabled or not granted to this API key.",
		},
		502: {
			...errors[502],
			description: "The Milvus request failed or returned invalid results.",
		},
		503: {
			...errors[503],
			description:
				"Vector search configuration or credentials are unavailable, or the gateway cannot check the collection quota.",
		},
	},
});

async function readQuery(request: Request) {
	const signal = AbortSignal.any([request.signal, AbortSignal.timeout(5000)]);
	let body: unknown;
	try {
		body = await readBoundedJson(request.body, 128 * 1024, signal);
	} catch (error) {
		request.signal.throwIfAborted();
		if (signal.aborted) {
			throw new HTTPException(408, {
				message: "Vector search request timed out",
			});
		}
		if (error instanceof RangeError) {
			throw new HTTPException(413, {
				message: "Vector search requests are limited to 128 KiB",
			});
		}
		throw new HTTPException(400, { message: "Invalid JSON in request body" });
	}
	if (
		body &&
		typeof body === "object" &&
		"vector" in body &&
		Array.isArray(body.vector) &&
		body.vector.length > MAX_DIMENSIONS
	) {
		throw new HTTPException(400, {
			message: "Vector exceeds the maximum dimensions",
		});
	}
	const query = requestSchema.safeParse(body);
	if (!query.success || new URL(request.url).search) {
		throw new HTTPException(400, {
			message:
				"Expected only a collection, a finite numeric vector and optional top_k from 1 to 20",
		});
	}
	return query.data;
}

type Access = Awaited<ReturnType<typeof getAuthenticatedReadAccess>>;

async function confirmAccess({
	apiKey,
	project,
	organization,
	iamRules,
}: Access) {
	const denied = new HTTPException(403, {
		message: "Vector search is not allowed for this key or project",
	});
	if (
		!apiKey.tokenHash ||
		Object.values(iamRules).some((rules) =>
			rules.some(
				({ ruleType }) =>
					ruleType !== "allow_ip_cidrs" && ruleType !== "deny_ip_cidrs",
			),
		)
	) {
		throw denied;
	}
	// A cached grant alone must never authorize access to private documents.
	const [member, key] = await Promise.all([
		confirmMemberProjectAccess(apiKey.createdBy, organization.id, project.id),
		db.query.apiKey.findFirst({
			where: {
				id: { eq: apiKey.id },
				tokenHash: { eq: apiKey.tokenHash },
				createdBy: { eq: apiKey.createdBy },
				projectId: { eq: project.id },
				status: { eq: "active" },
				keyType: { eq: "user" },
				kind: { eq: "regular" },
			},
			columns: { expiresAt: true, providerCompliancePolicy: true },
			with: {
				creator: { columns: { status: true } },
				project: {
					columns: { status: true },
					with: {
						organization: {
							columns: {
								id: true,
								status: true,
								riskFlagged: true,
								blockReason: true,
								plan: true,
								kind: true,
								providerCompliancePolicy: true,
								providerAccessRestriction: true,
								retentionLevel: true,
							},
						},
					},
				},
			},
		}),
	]);
	const org = key?.project?.organization;
	if (
		!member ||
		!key ||
		key.creator?.status !== "active" ||
		(key.expiresAt && key.expiresAt.getTime() <= Date.now()) ||
		key.project?.status !== "active" ||
		!org ||
		org.id !== organization.id ||
		org.status !== "active" ||
		org.kind !== "default"
	) {
		throw denied;
	}
	assertOrganizationUsable(org);
	if (
		org.providerAccessRestriction ||
		getActiveCompliancePolicy(org, key) ||
		getEffectiveRetentionLevel(org, key) !== "retain"
	) {
		throw denied;
	}
}

vectorSearchRoute.post("/", async (c) => {
	const access = await getAuthenticatedReadAccess(c);
	const query = await readQuery(c.req.raw);
	const binding = resolveCollection(
		query.collection,
		access.organization.id,
		access.project.id,
		access.apiKey.id,
	);
	await confirmAccess(access);
	if (query.vector.length !== binding.dimensions) {
		throw new HTTPException(400, {
			message: "Vector dimension does not match the collection",
		});
	}
	const budget = await checkAndAddSlidingWindow(
		`rate_limit:vector_collection:${binding.organizationId}:${binding.projectId}:${binding.name}`,
		COLLECTION_WINDOW_SECONDS,
		COLLECTION_LIMIT,
		Date.now(),
		randomUUID(),
	).catch(() => {
		throw new HTTPException(503, {
			message: "Vector search quota unavailable",
		});
	});
	if (!budget.allowed) {
		const reset = budget.retryAfter ?? COLLECTION_WINDOW_SECONDS;
		return c.json(
			buildOpenAIErrorBody({
				message: "Vector collection rate limit exceeded",
				status: 429,
			}),
			429,
			{
				"Retry-After": String(reset),
				...getRateLimitHeaders({
					limit: COLLECTION_LIMIT,
					remaining: 0,
					reset,
					window: COLLECTION_WINDOW_SECONDS,
				}),
			},
		);
	}
	const results = await searchMilvus(
		binding,
		query.vector,
		query.top_k,
		c.req.raw,
	);
	return c.json({ collection: query.collection, results });
});
