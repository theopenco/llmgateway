import { STATUS_CODES } from "node:http";

import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, eq, shortLogColumns, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";
import { EXPIRED_ERROR_TEXT } from "@llmgateway/shared/log-retention";
import {
	PLATFORM_PROVIDER_ERROR_MESSAGE,
	PLATFORM_PROVIDER_REJECTION_MESSAGE,
} from "@llmgateway/shared/provider-errors";

type LogInsert = typeof tables.log.$inferInsert;

// Invented names that stand for the provider's own wording.
const HOST = "relay-7.internal.example";
const ACCOUNT = "acct-invented-42";
const RAW_TEXT = `{"error":{"message":"${ACCOUNT} is out of quota on ${HOST}"}}`;
const RAW_DETAILS = {
	statusCode: 503,
	statusText: `Rejected by ${HOST}`,
	responseText: RAW_TEXT,
	cause: `Error: getaddrinfo ENOTFOUND ${HOST} (code: ENOTFOUND)`,
};
const VIDEO_ERROR = {
	statusCode: 502,
	statusText: "failed",
	responseText: RAW_TEXT,
};
const NEUTRAL_DETAILS = {
	statusCode: 503,
	statusText: "Service Unavailable",
	responseText: PLATFORM_PROVIDER_ERROR_MESSAGE,
};

const originalAdminEmails = process.env.ADMIN_FULL_ACCESS_EMAILS;

describe("provider errors on customer log reads", () => {
	let cookie: string;

	beforeEach(async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "admin@example.com";
		cookie = await createTestUser();
		await db.insert(tables.organization).values({
			id: "pe-org",
			name: "Test Organization",
			billingEmail: "test@example.com",
		});
		await db.insert(tables.userOrganization).values({
			id: "pe-user-org",
			userId: "test-user-id",
			organizationId: "pe-org",
		});
		await db.insert(tables.project).values({
			id: "pe-project",
			name: "Test Project",
			organizationId: "pe-org",
		});
		await db.insert(tables.apiKey).values({
			id: "pe-api-key",
			...hashApiKeyForStorage("pe-token"),
			projectId: "pe-project",
			description: "Test API Key",
			createdBy: "test-user-id",
		});
	});

	afterEach(async () => {
		if (originalAdminEmails === undefined) {
			delete process.env.ADMIN_FULL_ACCESS_EMAILS;
		} else {
			process.env.ADMIN_FULL_ACCESS_EMAILS = originalAdminEmails;
		}
		await deleteAll();
	});

	async function seedLog(overrides: Partial<LogInsert> = {}) {
		await db.insert(tables.log).values({
			id: "pe-log",
			requestId: "pe-request",
			organizationId: "pe-org",
			projectId: "pe-project",
			apiKeyId: "pe-api-key",
			duration: 100,
			requestedModel: "gpt-4o-mini",
			requestedProvider: "openai",
			usedModel: "openai/gpt-4o-mini",
			usedProvider: "openai",
			responseSize: 0,
			finishReason: "upstream_error",
			unifiedFinishReason: "upstream_error",
			errorCategory: "upstream",
			hasError: true,
			streamed: false,
			errorDetails: RAW_DETAILS,
			mode: "credits",
			usedMode: "credits",
			...overrides,
		});
	}

	async function getText(path: string): Promise<string> {
		const res = await app.request(path, { headers: { Cookie: cookie } });
		expect(res.status).toBe(200);
		return await res.text();
	}

	/** The row as the list and both single-row lookups return it. */
	async function readAsCustomer() {
		const [list, byId, byRequestId] = await Promise.all([
			getText("/logs?projectId=pe-project"),
			getText("/logs/pe-log"),
			getText("/logs/pe-request"),
		]);
		return {
			texts: [list, byId, byRequestId],
			rows: [
				JSON.parse(list).logs[0],
				JSON.parse(byId).log,
				JSON.parse(byRequestId).log,
			] as Record<string, unknown>[],
		};
	}

	function expectNoRawText(texts: string[]) {
		for (const text of texts) {
			expect(text).not.toContain(HOST);
			expect(text).not.toContain(ACCOUNT);
		}
	}

	test.each<[string, Partial<LogInsert>]>([
		["HTTP error", {}],
		["error inside a stream", { streamed: true }],
		[
			"rejected credential",
			{ finishReason: "gateway_error", unifiedFinishReason: "gateway_error" },
		],
		["row without a unified finish reason", { unifiedFinishReason: null }],
		["provider finish reason", { finishReason: "error" }],
		["retried attempt", { retried: true, retriedByLogId: "other" }],
		[
			"row that does not say whose key it was",
			{ usedMode: "unknown" as LogInsert["usedMode"] },
		],
	])("platform key: %s is neutral", async (_name, overrides) => {
		await seedLog(overrides);

		const { texts, rows } = await readAsCustomer();
		expectNoRawText(texts);
		for (const row of rows) {
			expect(row.errorDetails).toEqual(NEUTRAL_DETAILS);
			expect(row.errorCategory).toBe("upstream");
			expect(row.hasError).toBe(true);
		}
	});

	test("platform key: a network error is neutral", async () => {
		await seedLog({
			errorDetails: {
				statusCode: 0,
				statusText: "TypeError",
				responseText: "fetch failed",
				cause: RAW_DETAILS.cause,
			},
		});

		const { texts, rows } = await readAsCustomer();
		expectNoRawText(texts);
		for (const row of rows) {
			expect(row.errorDetails).toEqual({
				statusCode: 0,
				statusText: "Upstream Error",
				responseText: PLATFORM_PROVIDER_ERROR_MESSAGE,
			});
		}
	});

	// `customerText` is what the worker stores on a failed video job.
	test.each<[string, NonNullable<LogInsert["errorDetails"]>, string]>([
		[
			"a refused request",
			{
				...VIDEO_ERROR,
				responseText: "invalid params",
				customerText: "stored",
			},
			"invalid params",
		],
		[
			"a refused request that names the account",
			{ ...VIDEO_ERROR, customerText: "rejection" },
			PLATFORM_PROVIDER_REJECTION_MESSAGE,
		],
		[
			"a provider failure",
			{ ...VIDEO_ERROR, customerText: "neutral" },
			PLATFORM_PROVIDER_ERROR_MESSAGE,
		],
	])(
		"platform key: a failed video job reads like the API, %s",
		async (_name, errorDetails, shown) => {
			const job = { status: "failed", error: { message: shown } };
			await seedLog({
				apiOrigin: "videos",
				errorDetails,
				rawResponse: job,
				upstreamResponse: { status: "Fail", message: RAW_TEXT },
			});

			const { texts, rows } = await readAsCustomer();
			expectNoRawText(texts);
			for (const row of rows) {
				expect(row.errorDetails).toEqual({
					statusCode: 502,
					statusText: "failed",
					responseText: shown,
				});
				expect(row.rawResponse).toEqual(job);
				expect(row.upstreamResponse).toBeNull();
			}
		},
	);

	test("platform key: an older failed video job is neutral", async () => {
		await seedLog({
			apiOrigin: "videos",
			errorDetails: VIDEO_ERROR,
			rawRequest: { prompt: "a boat" },
			rawResponse: { status: "failed", error: { message: RAW_TEXT } },
			upstreamResponse: { status: "failed", error: { message: RAW_TEXT } },
		});

		const { texts, rows } = await readAsCustomer();
		expectNoRawText(texts);
		for (const row of rows) {
			expect(row.upstreamResponse).toBeNull();
			expect(row.rawResponse).toBeNull();
			expect(row.rawRequest).toEqual({ prompt: "a boat" });
			expect(row.errorDetails).toEqual({
				statusCode: 502,
				statusText: "Bad Gateway",
				responseText: PLATFORM_PROVIDER_ERROR_MESSAGE,
			});
		}
	});

	// Rows of any age: these two cases never carried a marker, and the job error
	// used to be the provider's own.
	const videoJob = (status: string, error: unknown = null) => ({
		id: "pe-video",
		object: "video",
		status,
		error,
	});

	test.each([videoJob("failed"), null])(
		"platform key: a failed video job without an error keeps its payload, %j",
		async (rawResponse) => {
			await seedLog({
				errorDetails: null,
				rawResponse,
				upstreamResponse: { status: "failed", message: RAW_TEXT },
			});

			const { texts, rows } = await readAsCustomer();
			expectNoRawText(texts);
			for (const row of rows) {
				expect(row.errorDetails).toBeNull();
				expect(row.rawResponse).toEqual(rawResponse);
				expect(row.upstreamResponse).toBeNull();
			}
		},
	);

	const completed = {
		finishReason: "completed",
		unifiedFinishReason: "completed",
		errorCategory: null,
		hasError: false,
	};
	const billingWarning = { message: `Billing warning for ${ACCOUNT}` };
	const completedVideo = {
		...completed,
		errorDetails: {
			statusCode: 502,
			statusText: "completed",
			responseText: billingWarning.message,
		},
		rawResponse: videoJob("completed", billingWarning),
		upstreamResponse: { status: "completed", error: billingWarning },
	};

	test.each([
		["with payloads", completedVideo, videoJob("completed")],
		[
			"without payloads",
			{ ...completedVideo, rawResponse: null, upstreamResponse: null },
			null,
		],
		[
			"after a polling error",
			{
				...completedVideo,
				upstreamResponse: { llmgateway_last_poll_error: RAW_TEXT },
			},
			videoJob("completed"),
		],
	])(
		"platform key: a completed video job shows no error, %s",
		async (_name, stored, rawResponse) => {
			await seedLog(stored);

			const { texts, rows } = await readAsCustomer();
			expectNoRawText(texts);
			for (const row of rows) {
				expect(row).toMatchObject({
					...completed,
					errorDetails: null,
					rawResponse,
					upstreamResponse: null,
				});
			}
			const admin = await getText("/admin/organizations/pe-org/logs");
			expect(admin).toContain(billingWarning.message);
		},
	);

	test("own key: a completed video job stays readable", async () => {
		await seedLog({ ...completedVideo, usedMode: "api-keys" });

		for (const row of (await readAsCustomer()).rows) {
			expect(row).toMatchObject(completedVideo);
		}
	});

	const payloads = {
		rawResponse: { error: RAW_TEXT },
		upstreamResponse: { error: RAW_TEXT },
	};

	test.each<[string, Partial<LogInsert>]>([
		["own key", { mode: "api-keys", usedMode: "api-keys" }],
		[
			"own key in a stream",
			{ mode: "hybrid", usedMode: "api-keys", streamed: true },
		],
		[
			"own key rejected",
			{
				mode: "api-keys",
				usedMode: "api-keys",
				finishReason: "gateway_error",
				unifiedFinishReason: "gateway_error",
			},
		],
		[
			"request error on the platform key",
			{ finishReason: "client_error", unifiedFinishReason: "client_error" },
		],
		[
			"content filter result on the platform key",
			{ finishReason: "content_filter", unifiedFinishReason: "content_filter" },
		],
		["gateway row without a provider", { usedProvider: "llmgateway" }],
	])("%s stays readable", async (_name, overrides) => {
		await seedLog({ ...payloads, ...overrides });

		const { rows } = await readAsCustomer();
		for (const row of rows) {
			expect(row.errorDetails).toEqual(RAW_DETAILS);
			expect(row.rawResponse).toEqual(payloads.rawResponse);
			expect(row.upstreamResponse).toEqual(payloads.upstreamResponse);
		}
	});

	const clientError = {
		finishReason: "client_error",
		unifiedFinishReason: "client_error",
	};
	const contentFilter = {
		finishReason: "SAFETY",
		unifiedFinishReason: "content_filter",
	};
	const billingText = "Check your billing plan";
	const projectText = "Quota exceeded for projects/our-cloud-project";
	test.each<[string, Partial<LogInsert>, number, string, string?]>([
		["billing", clientError, 422, billingText],
		["project", clientError, 400, projectText],
		["cause", clientError, 400, "Refused", projectText],
		["content filter", contentFilter, 400, billingText],
		["error after the end", { ...completed, hasError: true }, 400, billingText],
	])(
		"platform key: account wording is replaced, %s",
		async (_name, reason, statusCode, responseText, cause) => {
			await seedLog({
				...reason,
				errorDetails: {
					statusCode,
					statusText: billingText,
					responseText,
					cause,
				},
				rawResponse: { error: responseText },
				upstreamResponse: { error: responseText },
			});

			const { texts, rows } = await readAsCustomer();
			for (const text of texts) {
				expect(text).not.toMatch(/billing plan|our-cloud-project/);
			}
			for (const row of rows) {
				expect(row.errorDetails).toEqual({
					statusCode,
					statusText: STATUS_CODES[statusCode],
					responseText: PLATFORM_PROVIDER_REJECTION_MESSAGE,
				});
				expect(row.rawResponse).toBeNull();
				expect(row.upstreamResponse).toBeNull();
			}
		},
	);

	test.each<[string, Partial<LogInsert>, string]>([
		["an ordinary request error", clientError, "The duration must be 5 or 10"],
		[
			"account wording on the customer's own key",
			{ ...clientError, mode: "api-keys", usedMode: "api-keys" },
			billingText,
		],
	])("%s stays unchanged", async (_name, overrides, responseText) => {
		const errorDetails = {
			statusCode: 400,
			statusText: "Bad Request",
			responseText,
			cause: "ValidationError",
		};
		const stored = { errorDetails, rawResponse: { error: responseText } };
		await seedLog({ ...overrides, ...stored });

		for (const row of (await readAsCustomer()).rows) {
			expect(row).toMatchObject(stored);
		}
	});

	const canceled = {
		finishReason: "canceled",
		unifiedFinishReason: "canceled",
		canceled: true,
		...payloads,
	};
	test("platform key: a canceled row with a provider error is neutral", async () => {
		await seedLog(canceled);

		const { texts, rows } = await readAsCustomer();
		expectNoRawText(texts);
		for (const row of rows) {
			expect(row).toMatchObject({
				finishReason: "canceled",
				errorDetails: NEUTRAL_DETAILS,
				rawResponse: null,
				upstreamResponse: null,
			});
		}
	});

	test.each([
		["without details", null],
		[
			"with the gateway's own text",
			{
				statusCode: 499,
				statusText: "canceled",
				responseText: "This operation was aborted",
			},
		],
	])("an ordinary cancel stays as it is, %s", async (_name, errorDetails) => {
		const stored = {
			...canceled,
			errorDetails,
			rawResponse: { id: "partial" },
			upstreamResponse: { id: "partial" },
		};
		await seedLog(stored);

		for (const row of (await readAsCustomer()).rows) {
			expect(row).toMatchObject(stored);
		}
	});

	test("a canceled row on the customer's own key stays as it is", async () => {
		const stored = {
			...canceled,
			errorDetails: RAW_DETAILS,
			mode: "api-keys" as const,
			usedMode: "api-keys" as const,
		};
		await seedLog(stored);

		for (const row of (await readAsCustomer()).rows) {
			expect(row).toMatchObject(stored);
		}
	});

	const BAD_GATEWAY = {
		statusCode: 502,
		statusText: "Bad Gateway",
		responseText: PLATFORM_PROVIDER_ERROR_MESSAGE,
	};

	test("an expired error keeps its status, which a platform key still hides", async () => {
		const errorDetails = {
			statusCode: 429,
			statusText: "",
			responseText: EXPIRED_ERROR_TEXT,
		};
		await seedLog({ errorDetails, dataRetentionCleanedUp: true });
		for (const row of (await readAsCustomer()).rows) {
			expect(row.errorDetails).toEqual(BAD_GATEWAY);
		}

		await db.update(tables.log).set({ usedMode: "api-keys" });
		for (const row of (await readAsCustomer()).rows) {
			expect(row.errorDetails).toEqual(errorDetails);
		}
	});

	const accountFailures = [401, 402, 403, 429].map((statusCode) => {
		const reason = statusCode === 429 ? "upstream_error" : "gateway_error";
		return {
			statusCode,
			row: {
				finishReason: reason,
				unifiedFinishReason: reason,
				errorDetails: {
					statusCode,
					statusText: STATUS_CODES[statusCode]!,
					responseText: JSON.stringify({ error: { message: RAW_TEXT } }),
				},
				routingMetadata: {
					providerScores: [
						{
							providerId: "openai",
							score: 1,
							failed: true,
							status_code: statusCode,
							error_type: statusCode === 429 ? "rate_limited" : reason,
						},
					],
					routing: [
						{
							provider: "openai",
							model: "gpt-4o-mini",
							status_code: statusCode,
							error_type: statusCode === 429 ? "rate_limited" : reason,
							succeeded: false,
							credentialSource: "platform" as "platform" | "byok",
							logId: "pe-log",
						},
					],
				},
			} satisfies Partial<LogInsert>,
		};
	});

	test.each(accountFailures)(
		"platform key: a provider's $statusCode reads as 502",
		async ({ statusCode, row: stored }) => {
			await seedLog({ ...stored, ...payloads });

			const { texts, rows } = await readAsCustomer();
			expectNoRawText(texts);
			for (const row of rows) {
				expect(row).toMatchObject({
					errorDetails: BAD_GATEWAY,
					rawResponse: null,
					upstreamResponse: null,
					routingMetadata: {
						providerScores: [
							{ failed: true, status_code: 502, error_type: "upstream_error" },
						],
						routing: [
							{
								succeeded: false,
								status_code: 502,
								error_type: "upstream_error",
								credentialSource: "platform",
							},
						],
					},
				});
			}

			const { logs } = JSON.parse(
				await getText("/admin/organizations/pe-org/logs"),
			);
			expect(logs[0].errorDetails).toEqual(stored.errorDetails);
			const mapping = "model=openai/gpt-4o-mini&provider=openai";
			const grouped = JSON.parse(
				await getText(`/admin/unstable-mappings/errors?${mapping}`),
			);
			expect(grouped.errors[0]).toMatchObject({ statusCode });
			const [kept] = await db.select().from(tables.log);
			expect(kept).toMatchObject({ ...stored, ...payloads });
		},
	);

	test.each(accountFailures)(
		"the customer's own key: a provider's $statusCode stays",
		async ({ row }) => {
			const stored = {
				...row,
				mode: "api-keys" as const,
				usedMode: "api-keys" as const,
				routingMetadata: {
					...row.routingMetadata,
					routing: row.routingMetadata.routing.map((attempt) => ({
						...attempt,
						credentialSource: "byok" as const,
					})),
				},
			};
			await seedLog(stored);

			for (const read of (await readAsCustomer()).rows) {
				expect(read).toMatchObject(stored);
			}
		},
	);

	test("platform key: a canceled row with a provider's 429 reads as 502", async () => {
		await seedLog({
			...accountFailures[3].row,
			finishReason: "canceled",
			unifiedFinishReason: "canceled",
			canceled: true,
		});

		for (const row of (await readAsCustomer()).rows) {
			expect(row).toMatchObject({
				finishReason: "canceled",
				errorDetails: BAD_GATEWAY,
				routingMetadata: { routing: [{ status_code: 502 }] },
			});
		}
	});

	test.each([
		[402, "Upstream provider error (402 Payment Required)"],
		[429, "Upstream provider error (429 Too Many Requests)"],
		[401, "Audio download failed with status 401"],
		[403, "Audio download failed with status 403"],
		[
			502,
			'The provider answered 429 but ended the response early with finish_reason "error".',
		],
	])(
		"platform key: %s does not come back through the text %s",
		async (statusCode, responseText) => {
			await seedLog({
				errorDetails: { statusCode, statusText: "no_audio", responseText },
			});

			for (const row of (await readAsCustomer()).rows) {
				expect(row.errorDetails).toEqual(BAD_GATEWAY);
			}
		},
	);

	const attempt = {
		provider: "openai",
		model: "gpt-4o-mini",
		succeeded: false,
		status_code: 403,
		error_type: "gateway_error",
		credentialSource: "platform" as const,
	};
	const score = { providerId: "openai", score: 1, failed: true };
	type Routing = NonNullable<LogInsert["routingMetadata"]>;
	test("attempts on a row that succeeded after a fallback", async () => {
		const byok = { ...attempt, credentialSource: "byok" as const };
		const kept = [
			{ ...byok, status_code: 402 },
			{ ...attempt, provider: "azure", status_code: 503 },
			// The gateway's own check, before any request to the provider.
			{ ...attempt, status_code: 402, error_type: "insufficient_credits" },
			{ ...attempt, error_type: "client_error" },
			{ ...attempt, error_type: "content_filter" },
		];
		const last = {
			...attempt,
			provider: "groq",
			succeeded: true,
			status_code: 200,
			error_type: "none",
		};
		const failed = { status_code: 402, error_type: "gateway_error" };
		const routingMetadata: Routing = {
			selectedProvider: "groq",
			providerScores: [
				{ ...score, ...failed },
				{ ...score, providerId: "mistral", ...failed, status_code: 429 },
				{ providerId: "groq", score: 2 },
			],
			routing: [
				...kept,
				{ ...attempt, provider: "mistral", status_code: 429 },
				last,
			],
		};
		await seedLog({
			mode: "hybrid",
			usedProvider: "groq",
			finishReason: "stop",
			unifiedFinishReason: "completed",
			hasError: false,
			errorDetails: null,
			routingMetadata,
		});

		const hidden = { status_code: 502, error_type: "upstream_error" };
		for (const row of (await readAsCustomer()).rows) {
			expect(row.routingMetadata).toEqual({
				selectedProvider: "groq",
				providerScores: [
					{ ...score, ...failed },
					{ ...score, providerId: "mistral", ...hidden },
					{ providerId: "groq", score: 2 },
				],
				routing: [
					...kept,
					{ ...attempt, provider: "mistral", ...hidden },
					last,
				],
			});
		}
		const [stored] = await db.select().from(tables.log);
		expect(stored.routingMetadata).toEqual(routingMetadata);
	});

	test("a score follows the last failed attempt of its provider", async () => {
		const refusal = {
			...attempt,
			error_type: "content_filter",
			logId: "pe-log",
		};
		await seedLog({
			...contentFilter,
			errorDetails: { ...RAW_DETAILS, statusCode: 403 },
			routingMetadata: {
				providerScores: [
					{ ...score, status_code: 403, error_type: "content_filter" },
				],
				routing: [{ ...attempt, logId: "other-key" }, refusal],
			},
		});

		for (const row of (await readAsCustomer()).rows) {
			expect(row.routingMetadata).toMatchObject({
				providerScores: [{ status_code: 403, error_type: "content_filter" }],
				routing: [{ status_code: 502, error_type: "upstream_error" }, refusal],
			});
		}
	});

	test.each<[string, Partial<LogInsert>, number]>([
		["a platform row", {}, 502],
		["an own-key row", { mode: "api-keys", usedMode: "api-keys" }, 403],
	])(
		"an attempt without a recorded key follows the row: %s",
		async (_name, overrides, status_code) => {
			const { credentialSource: _source, ...older } = attempt;
			await seedLog({
				...overrides,
				routingMetadata: {
					providerScores: [{ ...score, ...older }],
					routing: [older],
				},
			});

			for (const row of (await readAsCustomer()).rows) {
				expect(row.routingMetadata).toMatchObject({
					providerScores: [{ status_code }],
					routing: [{ status_code }],
				});
			}
		},
	);

	test.each(["azure", "llmgateway"])(
		"an earlier model's failure is hidden when the last one refuses (%s)",
		async (usedProvider) => {
			// Models of one request share the attempts and the final row's id.
			await seedLog({
				...clientError,
				usedProvider,
				routingMetadata: {
					routing: [{ ...attempt, status_code: 429, logId: "pe-log" }],
				},
			});

			for (const row of (await readAsCustomer()).rows) {
				expect(row.routingMetadata).toMatchObject({
					routing: [{ status_code: 502, error_type: "upstream_error" }],
				});
			}
		},
	);

	test("a moderation block keeps its code on the row and its attempt", async () => {
		const stored = {
			...contentFilter,
			errorDetails: {
				statusCode: 403,
				statusText: "Forbidden",
				responseText: "Content violates usage guidelines",
			},
			// Endpoints other than chat label the attempt by its status alone.
			routingMetadata: { routing: [{ ...attempt, logId: "pe-log" }] },
		};
		await seedLog(stored);

		for (const row of (await readAsCustomer()).rows) {
			expect(row).toMatchObject(stored);
		}
	});

	test("a successful platform row keeps its payloads", async () => {
		await seedLog({
			finishReason: "stop",
			unifiedFinishReason: "completed",
			hasError: false,
			errorDetails: null,
			rawResponse: { id: "ok" },
			upstreamResponse: { id: "ok" },
		});

		const { rows } = await readAsCustomer();
		for (const row of rows) {
			expect(row.errorDetails).toBeNull();
			expect(row.rawResponse).toEqual({ id: "ok" });
			expect(row.upstreamResponse).toEqual({ id: "ok" });
		}
	});

	const timeoutMessage = "The operation was aborted due to timeout";
	test.each<[string, string?]>([
		["Response finished successfully but returned no content or tool calls"],
		["Stream ended before a terminal finish reason or [DONE] event"],
		["Upstream sent a malformed AWS EventStream frame"],
		["Provider response body must be a JSON object"],
		[timeoutMessage],
		[
			'The provider answered 200 but ended the response early with finish_reason "abort".',
		],
		["The model did not return any audio. The content may have been filtered."],
		["Audio download failed with status 404"],
		[
			"Video generation timed out after 7200 seconds without reaching a terminal state",
		],
		["fal result did not include a video"],
		["Upstream provider error (503 Service Unavailable)"],
		// Stream errors without a response text are stored as JSON.
		[
			JSON.stringify({
				message: timeoutMessage,
				type: "upstream_timeout",
				details: { provider: HOST },
			}),
			timeoutMessage,
		],
		[
			JSON.stringify({
				message: "Streaming buffer exceeded 50MB limit",
				type: "buffer_overflow",
				details: { bufferSize: 52428801, provider: HOST },
			}),
			"Streaming buffer exceeded 50MB limit",
		],
	])(
		"platform key: the gateway's own message stays: %s",
		async (stored, shown = stored) => {
			await seedLog({ errorDetails: { ...RAW_DETAILS, responseText: stored } });

			const { texts, rows } = await readAsCustomer();
			expectNoRawText(texts);
			for (const row of rows) {
				expect(row.errorDetails).toEqual({
					...NEUTRAL_DETAILS,
					responseText: shown,
				});
			}
		},
	);

	test("a gateway message with provider text around it is neutral", async () => {
		await seedLog({
			errorDetails: {
				...RAW_DETAILS,
				responseText: `Response finished successfully but returned no content or tool calls (${HOST})`,
			},
		});

		const { texts, rows } = await readAsCustomer();
		expectNoRawText(texts);
		expect(rows[0].errorDetails).toEqual(NEUTRAL_DETAILS);
	});

	test("admins, error grouping and the worker still read the raw text", async () => {
		await seedLog(payloads);
		expectNoRawText((await readAsCustomer()).texts);

		const adminLogs = JSON.parse(
			await getText("/admin/organizations/pe-org/logs"),
		);
		expect(adminLogs.logs[0].errorDetails).toEqual(RAW_DETAILS);

		const mapping = "model=openai/gpt-4o-mini&provider=openai";
		const grouped = JSON.parse(
			await getText(
				`/admin/unstable-mappings/errors?${mapping}&errorMessage=${ACCOUNT}`,
			),
		);
		expect(grouped.sampledErrors).toBe(1);
		expect(grouped.errors[0].responseText).toContain(HOST);

		// What the worker loads for alerts and log events.
		const [workerRow] = await db
			.select({ errorDetails: shortLogColumns.errorDetails })
			.from(tables.log)
			.where(eq(tables.log.id, "pe-log"));
		expect(workerRow.errorDetails).toEqual(RAW_DETAILS);

		const [stored] = await db
			.select()
			.from(tables.log)
			.where(eq(tables.log.id, "pe-log"));
		expect(stored).toMatchObject({ errorDetails: RAW_DETAILS, ...payloads });
	});

	test.each(["neutral", "customerText"])(
		"admin search and expected errors do not match the video marker: %s",
		async (word) => {
			const responseText = `Quoted ,"customerText":"stored" by ${ACCOUNT}`;
			await seedLog({
				errorDetails: {
					...VIDEO_ERROR,
					responseText,
					customerText: "neutral",
				},
			});
			const mapping = "model=openai/gpt-4o-mini&provider=openai";
			const sampled = async (query = "") =>
				JSON.parse(
					await getText(`/admin/unstable-mappings/errors?${mapping}${query}`),
				).sampledErrors;
			const matches = word === "customerText" ? 1 : 0;

			// The provider's own text still matches, also when it holds the word.
			expect(await sampled(`&errorMessage=${ACCOUNT}`)).toBe(1);
			expect(await sampled("&errorMessage=stored")).toBe(1);
			expect(await sampled(`&errorMessage=${word}`)).toBe(matches);
			await db.insert(tables.ignoredErrorMatcher).values({ pattern: word });
			try {
				expect(await sampled()).toBe(1 - matches);
			} finally {
				await db.delete(tables.ignoredErrorMatcher);
			}
		},
	);
});
