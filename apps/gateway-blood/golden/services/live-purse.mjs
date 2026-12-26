// The part of live.mjs about src/svc_log.blood and src/svc_purse.blood: log rows of endpoints and of refused requests with
// everything that is counted, credit gates with their spend caps, and videos in the holds of a wallet.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

import {
	KEY_TENANTS,
	LIMIT_TENANTS,
	orgId,
	token,
} from "../../parity/lib/seed.mjs";
import { WORKTREE } from "../../parity/lib/stack.mjs";

/** Customers the other parts have no use for. */
export const TENANTS = {
	discounts: {},
	tokencaps: {
		providerKeys: [
			{ provider: "openai", max_tpm: 1000, max_tpd: 5000, max_rpd: 7 },
			{
				provider: "openai",
				max_rpm: 3,
				model_rate_limits: JSON.stringify({
					"gpt-4o-mini": { maxTpm: 10, maxRpm: 2 },
					other: { maxTpd: 1 },
				}),
			},
		],
	},
};
export const ROWS = [
	{
		id: "live-carrier",
		model_id: null,
		margin_percent: "0.25",
		discount_percent: "0.1",
	},
	{
		id: "live-carrier-y",
		model_id: "y:eu",
		margin_percent: "0.5",
		discount_percent: "0",
	},
]
	.map((row) => [
		"provider_routing_settings",
		{ provider_id: "deepseek", provider_company_id: "live-company", ...row },
	])
	.concat(
		[
			{
				id: "live-discount-1",
				provider: "openai",
				model: "gpt-4o-mini",
				discount_percent: "0.3",
			},
			{
				id: "live-discount-2",
				provider: "openai",
				discount_percent: "0.2",
				excluded_cost_types: "{web_search}",
			},
			{ id: "live-discount-3", model: "gpt-4o-mini", discount_percent: "0.15" },
			{
				id: "live-discount-4",
				provider: "groq",
				model: "late",
				discount_percent: "0.9",
				expires_at: "2020-01-01T00:00:00Z",
			},
		].map((row) => [
			"discount",
			{ organization_id: orgId("discounts"), ...row },
		]),
	);

/** A row as `insertVideoClientErrorLog` makes it. */
const FAILED_VIDEO = {
	...{
		requestId: "request",
		apiOrigin: "videos",
		params: null,
		organizationId: orgId("t01"),
	},
	...{
		projectId: "parity-project-t01",
		apiKeyId: "parity-key-t01",
		endUserSessionId: null,
	},
	...{
		duration: 12,
		requestedModel: "openai/sora",
		requestedProvider: "openai",
	},
	...{
		usedModel: "openai/sora",
		usedModelMapping: "sora-1",
		usedProvider: "openai",
		responseSize: 3,
	},
	...{
		content: null,
		finishReason: "client_error",
		unifiedFinishReason: "client_error",
	},
	...{
		hasError: true,
		promptTokens: null,
		messages: [{ role: "user", content: "a \ud83d half" }],
	},
	errorDetails: {
		statusCode: 400,
		statusText: "Bad Request",
		responseText: "no",
	},
	...{
		cost: 0,
		inputCost: 0,
		videoOutputCost: 0,
		estimatedCost: false,
		canceled: false,
	},
	...{
		streamed: false,
		cached: false,
		mode: "credits",
		usedMode: "credits",
		processedAt: null,
	},
	routingMetadata: {
		availableProviders: ["openai"],
		attempts: [{ status: 400 }],
	},
	...{ rawRequest: null, dataStorageCost: "0" },
};
const LONG_ERROR = "e".repeat(10_001);
/** What else can stand in one. */
const STORED = {
	plainly: {},
	"with an id": { id: "live-stored" },
	"with long texts": {
		...{
			requestId: "r".repeat(600),
			sessionId: "é".repeat(600),
			usedModel: "m".repeat(513),
		},
		...{
			requestedModel: "q".repeat(600),
			errorDetails: { statusCode: 400, responseText: LONG_ERROR },
		},
	},
	"for the gateway": {
		...{
			usedProvider: "llmgateway",
			requestedModel: "q".repeat(600),
			usedModelMapping: "x".repeat(600),
		},
	},
	"after an upstream error": {
		...{
			finishReason: "upstream_error",
			errorDetails: { statusCode: 500, responseText: LONG_ERROR },
		},
		...{
			errorCategory: "upstream",
			internalErrorDetails: { statusCode: 500, nested: { a: [1, 2.5] } },
		},
	},
	"with odd numbers": {
		...{
			maxTokens: 1.2,
			reasoningMaxTokens: 1e12,
			webSearchCount: -1.5,
			temperature: 1e39,
			topP: 1e-50,
		},
		...{
			cost: 0.1,
			inputCost: 1e-7,
			requestCost: -3.5,
			cachedInputCost: "0.25",
			outputCost: "x",
		},
		...{
			promptTokens: "12",
			completionTokens: "1e3",
			totalTokens: 3.75,
			cachedTokens: "",
		},
		...{
			reasoningTokens: " 7 ",
			cacheWrite5mTokens: "00.50",
			cacheWrite1hTokens: "1.",
		},
		...{ imageInputTokens: "-4", dataStorageCost: "none" },
	},
	"with JSON of every kind": {
		...{
			toolChoice: "auto",
			tools: [],
			params: { b: 1, a: [null, true, "x"] },
			rawRequest: "text",
		},
		...{ upstreamRequest: 5, upstreamResponse: false, customHeaders: {} },
		...{
			gatewayContentFilterEvaluation: { violation: true },
			internalContentFilter: true,
		},
	},
};

const bearer = (value) => ({ authorization: `Bearer ${value}` });
const MODEL = "openai/gpt-4o-mini";

/** Ids and times differ between two runs of anything. */
export const plain = (text) =>
	text
		.replace(
			/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/g,
			"<uuid>",
		)
		.replace(/(?<!\d)1[789]\d{11}(?!\d)/g, "<ms>")
		.replace(/"id":"[0-9A-Za-z]{20}"/g, '"id":"<id>"')
		.replace(/"requestId":"[0-9A-Za-z]{40}"/g, '"requestId":"<id>"')
		// Nobody traces the requests of these programs.
		.replace(/"traceId":""/g, '"traceId":null')
		// Scripts are indented differently.
		.replace(/\n\s*(?:--[^\n]*)?(?=\n|$)/g, "")
		.replace(/\n\s+/g, "\n");

/** Fills the spend counters of the day and the month. */
const spent = (tenant, daily, monthly) => {
	const date = new Date().toISOString();
	return [
		["set", `spend_cap:daily:${orgId(tenant)}:${date.slice(0, 10)}`, daily],
		["set", `spend_cap:monthly:${orgId(tenant)}:${date.slice(0, 7)}`, monthly],
	];
};

export function requests() {
	const found = [];
	const add = (name, headers, more) => found.push({ name, headers, ...more });
	const message = [{ role: "user", content: "Say \ud83d hi\0" }];
	const row = {
		...{ helper: "log", id: "0123456789abcdefghij", provider: "openai" },
		...{ model: MODEL, messages: message, body: { user: "somebody" } },
		...{ tokens: 1234, cost: 0.0123 },
	};
	const log = (name, tenant, more = {}, headers = {}) =>
		add(
			`log ${name}`,
			{ ...bearer(token(tenant)), ...headers },
			{ ...row, ...more },
		);
	log("plain", "t01");
	log("without retention", "noretention");
	log(
		"debug",
		"t01",
		{},
		{
			"x-debug": "true",
			"x-source": "https://chatbox",
			"x-llmgateway-b": "1",
			"X-LLMGateway-a": "2",
			"user-agent": "agent/1",
		},
	);
	log("free", "t01", { cost: 0, tokens: 0 });
	log("cached", "t01", { cached: true });
	log("own key", "byok_one", { ownKey: "own", key: "nobody-has-this" });
	log("failed", "t01", { reason: "upstream_error", cost: 0 });
	log("odd reason", "t01", { reason: "whatever" });
	log("elsewhere", "t01", {
		provider: "aws-bedrock",
		model: "aws-bedrock/claude:eu",
	});
	log("no provider", "t01", { provider: "", model: "" });
	log("no model", "t01", { model: "" });
	log("hidden", "t01", { provider: "quartz", model: "quartz/x" });
	log("session", "t01", {}, bearer("es_plain"));
	for (const name of Object.keys(LIMIT_TENANTS)) {
		for (const { provider, model } of LIMIT_TENANTS[name].rateLimits) {
			const used = provider ?? "openai";
			log(`limits of ${name} at ${used}`, name, {
				provider: used,
				model: `${used}/${model ?? "some-model"}:eu`,
			});
		}
	}
	for (const [name, { providerKeys = [] }] of Object.entries({
		...KEY_TENANTS,
		...TENANTS,
	})) {
		providerKeys.forEach((key, index) => {
			const id = `parity-provider-key-${name}${index || ""}`;
			log(`key ${index} of ${name}`, name, { key: id, ownKey: id });
		});
	}
	log("carrier", "t01", { provider: "deepseek", model: "deepseek/x" });
	log("carrier of a model", "t01", {
		provider: "deepseek",
		model: "deepseek/y:eu",
	});

	const refused = (name, tenant, more = {}, headers = {}) =>
		add(
			`refused ${name}`,
			{
				...(tenant && bearer(token(tenant))),
				"x-request-id": "asked",
				...headers,
			},
			{
				helper: "refused",
				origin: "embeddings",
				status: 400,
				message: "No \0 é",
				body: { model: "m\0", messages: message, user: "u" },
				...more,
			},
		);
	refused("plainly", "t01");
	refused("without a key", undefined);
	refused("with a wrong key", undefined, {}, bearer("nobody"));
	refused("without retention", "noretention");
	refused("without an id", "t01", {}, { "x-request-id": " " });
	refused("without a body", "t01", { body: undefined });
	refused("with a body that is none", "t01", { body: [1] });
	refused("for its number", "t01", {
		status: 429,
		category: "concurrency_limit",
	});
	refused("for its number too often", "t01", {
		status: 429,
		before: [["set", `client_error_log:429:parity-key-t01`, "10", "EX", "60"]],
	});
	refused("at a session", undefined, {}, bearer("es_plain"));
	refused("after a chain", "t01", { chain: "9876543210abcdefghij" });
	for (const status of [401, 402, 403, 404, 410, 499, 500]) {
		refused(`with ${status}`, "t01", { status });
	}
	refused("as deleted", "orgdeleted", { status: 403, message: "x" });
	for (const [name, status, said] of [
		["orgdeleted", 410, "Organization has been disabled"],
		["orgoff", 403, "Organization is not active"],
	]) {
		refused(`as ${name}`, name, { status, message: said });
	}
	for (const origin of ["messages", "responses", "realtime"]) {
		refused(`by ${origin}`, "t01", {
			origin,
			body: {
				...{ model: "m", input: "hello", messages: message },
				metadata: { user_id: "end-user" },
				session: { audio: { input: { transcription: { model: "whisper" } } } },
				safety_identifier: "safe",
			},
		});
	}

	const gate = (name, headers, more) =>
		add(`gate ${name}`, headers, { helper: "gate", gate: "DevFirst", ...more });
	for (const kind of ["DevFirst", "DevOnly", "ChatFirst", "Hinted", "Plain"]) {
		for (const name of [
			"t01",
			"nocredits",
			"negative",
			"devpassempty",
			"chatplan",
		]) {
			for (const hybrid of [false, true]) {
				gate(`${kind} of ${name} ${hybrid}`, bearer(token(name)), {
					gate: kind,
					hybrid,
				});
			}
		}
	}
	for (const name of [
		"t01",
		"nocredits",
		"negative",
		"devpassempty",
		"chatplan",
		"noretention",
	]) {
		add(`storage of ${name}`, bearer(token(name)), { helper: "storage" });
	}
	gate("for free", bearer(token("nocredits")), { free: true });
	for (const [name, daily, monthly] of [
		["t01", "100000000", "0"],
		["t01", "0", "100000000"],
		["t01", "1", "1"],
		["t01", "x", "1e99"],
		["pinnedtier", "10000", "0"],
		["lowcredits", "100000", "100000"],
		["enterprise", "100000000", "0"],
		["devpass", "100000000", "0"],
	]) {
		gate(`with ${daily} and ${monthly} spent by ${name}`, bearer(token(name)), {
			before: spent(name, daily, monthly),
		});
	}
	for (const name of ["plain", "poor", "test"]) {
		for (const kind of [
			"DevFirst",
			"DevOnly",
			"ChatFirst",
			"Hinted",
			"Plain",
		]) {
			gate(`${kind} of session ${name}`, bearer(`es_${name}`), { gate: kind });
		}
		gate(`ChatFirst of session ${name} for free`, bearer(`es_${name}`), {
			...{ gate: "ChatFirst", free: true },
		});
		gate(`ChatFirst of session ${name} at a cap`, bearer(`es_${name}`), {
			...{ gate: "ChatFirst", before: spent("users", "100000000", "0") },
		});
		gate(`session ${name} at a cap`, bearer(`es_${name}`), {
			before: spent("users", "100000000", "0"),
		});
	}

	for (const [estimate, cost] of [
		[1.25, 0.5],
		[0.0000014, 0],
		[2, 2],
	]) {
		add(`wallet ${estimate} ${cost}`, {}, { helper: "wallet", estimate, cost });
	}
	for (const [name, provider, model] of [
		["t01", "openai", "gpt-4o-mini"],
		["t01", "deepseek", "x"],
		["t01", "deepseek", "y:eu"],
		["discounts", "openai", "gpt-4o-mini"],
		["discounts", "openai", "other"],
		["discounts", "groq", "gpt-4o-mini"],
		["discounts", "groq", "late"],
	]) {
		add(
			`discount of ${name} at ${provider}/${model}`,
			{},
			{
				...{ helper: "discount", organization: orgId(name), provider, model },
			},
		);
	}
	const created = Date.now() - 3_600_000;
	for (const [estimate, before] of [
		[0.75, []],
		[1e-7, []],
		[1.5, [["set", "spend_cap:video:org:job", "reserved"]]],
		[1.5, [["set", "spend_cap:video:org:job", "settled"]]],
	]) {
		add(
			`video ${estimate} ${before}`,
			{},
			{ helper: "video", estimate, created, before },
		);
	}
	for (const [name, more] of Object.entries(STORED)) {
		add(
			`stored ${name}`,
			{},
			{ helper: "stored", row: { ...FAILED_VIDEO, ...more } },
		);
	}
	return found;
}

/** The same with the compiled TypeScript, in the order of src/purse_probe.blood. */
export async function typescript() {
	const load = async (path) =>
		await import(pathToFileURL(`${WORKTREE}/${path}`).href);
	const dist = (path) => load(`apps/gateway/dist/${path}.js`);
	const { createLogEntry } = await dist("chat/tools/create-log-entry");
	const { extractCustomHeaders } = await dist(
		"chat/tools/extract-custom-headers",
	);
	const { calculateDataStorageCost, insertLog } = await dist("lib/logs");
	const { logGatewayClientError } = await dist("lib/client-error-log");
	const { markRequestLogged, requestLogContext } = await dist(
		"lib/request-log-context",
	);
	const { db, fitLogColumns, log } = await load("packages/db/dist/index.js");
	const { assertSpendLimit } = await dist("lib/spend-limit");
	const { getWalletHeldUsd } = await dist("lib/spend-reservation");
	const { extractApiToken } = await dist("lib/extract-api-token");
	const { getEffectiveRetentionLevel } = await dist("lib/compliance");
	const { applyEndUserSession } = await dist("lib/end-user-session");
	const cached = await dist("lib/cached-queries");
	const context = await dist("chat/tools/resolve-provider-context");
	const actions = await load("packages/actions/dist/index.js");
	const require = createRequire(`${WORKTREE}/apps/gateway/package.json`);
	const { HTTPException } = require("hono/http-exception");
	const { Decimal } = require("decimal.js");

	const gates = Object.fromEntries(
		[
			[
				"DevFirst",
				"embeddings/embeddings",
				"assertCreditsAvailableForEmbedding",
			],
			["DevOnly", "search/search", "assertCreditsAvailableForSearch"],
			["ChatFirst", "speech/speech", "assertCreditsAvailable"],
			[
				"Hinted",
				"moderations/moderations",
				"assertCreditsAvailableForModeration",
			],
			["Plain", "decisions/handle-decision-request", "assertCreditsAvailable"],
		].map(([kind, path, name]) => {
			// These functions are not exported.
			const source = readFileSync(
				`${WORKTREE}/apps/gateway/dist/${path}.js`,
				"utf8",
			);
			const start = source.indexOf(`async function ${name}(`);
			const body = source.slice(start, source.indexOf("\n}\n", start) + 2);
			const scope = { ...context, assertSpendLimit, HTTPException, Decimal };
			return [
				kind,
				new Function(...Object.keys(scope), `${body}\nreturn ${name};`)(
					...Object.values(scope),
				),
			];
		}),
	);

	// Nor is what embeddings ask of an organization that retains.
	const source = readFileSync(
		`${WORKTREE}/apps/gateway/dist/embeddings/embeddings.js`,
		"utf8",
	);
	const start = source.indexOf('\n        if (retentionLevel === "retain") {');
	const storageGate = new Function(
		...[
			"getAvailableCredits",
			"HTTPException",
			"retentionLevel",
			"retryOrganization",
		],
		source.slice(start, source.indexOf("\n        }\n", start) + 10),
	);

	const helpers = {
		async storage(request, c) {
			const { key, organization } = await caller(c);
			const retentionLevel = getEffectiveRetentionLevel(organization, key);
			storageGate(
				context.getAvailableCredits,
				HTTPException,
				retentionLevel,
				organization,
			);
			return retentionLevel;
		},
		async log(request, c) {
			const { key, project, organization } = await caller(c);
			const retentionLevel = getEffectiveRetentionLevel(organization, key);
			const { tokens } = request;
			await insertLog(
				{
					...createLogEntry({
						...{ requestId: "request", project, apiKey: key },
						organizationProviderKeyId: request.ownKey,
						usedProviderKeyId: request.key,
						usedModel: request.model,
						usedModelMapping: "mapping",
						usedProvider: request.provider,
						requestedModel: "asked for",
						messages: request.messages,
						source: c.req.header("x-source"),
						apiOrigin: "embeddings",
						customHeaders: extractCustomHeaders(c),
						debugMode: c.req.header("x-debug") === "true",
						userAgent: c.req.header("user-agent"),
						rawRequest: request.body,
					}),
					id: request.id,
					...{
						duration: 12,
						timeToFirstToken: null,
						timeToFirstReasoningToken: null,
					},
					...{ responseSize: 0, content: "answer", reasoningContent: null },
					finishReason: request.reason ?? "stop",
					...{ promptTokens: String(tokens), completionTokens: null },
					...{
						totalTokens: String(tokens),
						reasoningTokens: null,
						cachedTokens: null,
					},
					...{
						hasError: false,
						streamed: false,
						canceled: false,
						errorDetails: null,
					},
					...{
						inputCost: 0,
						outputCost: 0,
						cachedInputCost: 0,
						requestCost: 0,
					},
					...{
						webSearchCost: 0,
						imageInputTokens: null,
						imageOutputTokens: null,
					},
					...{
						imageInputCost: null,
						imageOutputCost: null,
						cost: request.cost,
					},
					...{ estimatedCost: false, discount: null, pricingTier: null },
					dataStorageCost: calculateDataStorageCost(
						tokens,
						null,
						null,
						null,
						retentionLevel,
					),
					...{ cached: request.cached === true, toolResults: null },
				},
				{ retentionLevel },
			);
			return "ok";
		},
		async refused(request, c) {
			await logGatewayClientError(c, {
				...{ apiOrigin: request.origin, message: request.message },
				...{ cause: "gateway_rejection", statusCode: request.status },
				...{ errorCategory: request.category, rawBody: request.body },
				modelChain: request.chain && {
					finalLogId: request.chain,
					model: "a,b",
				},
			});
			return "ok";
		},
		async gate(request, c) {
			const { key, project, organization } = await caller(c);
			const payer = await applyEndUserSession(c, key, project, organization);
			const { hybrid } = request;
			const none = hybrid
				? "No API key set for provider and organization has insufficient credits"
				: `Organization ${payer.organization.id} has insufficient credits`;
			const prefix = hybrid ? "No API key set for provider. " : "";
			const plan = (date) =>
				`${prefix}Dev Plan credit limit reached. Upgrade your plan or wait for renewal on ${date}.`;
			await (request.gate === "Hinted"
				? gates.Hinted(c, payer.organization, none, prefix)
				: gates[request.gate](
						c,
						payer.organization,
						{ free: request.free === true },
						none,
						plan,
						payer.wallet !== null,
					));
			return "ok";
		},
		async stored({ row }) {
			await db.insert(log).values(fitLogColumns(row));
			markRequestLogged(row.id);
			return "ok";
		},
		async discount({ organization, provider, model }) {
			const found = await cached.findEffectiveDiscount(
				organization,
				provider,
				model,
			);
			return `${found.discount} ${found.excludedCostTypes?.includes("web_search") === true}`;
		},
		async video({ estimate, created }) {
			await actions.markOrgRequestActivity("org");
			const job = {
				id: "job",
				organizationId: "org",
				createdAt: new Date(created),
			};
			await actions.recordVideoJobSpend(job, estimate);
			return "ok";
		},
		async wallet(request) {
			const owner = { walletId: "wallet", organizationId: "org" };
			const balance = {
				balance: "1.5",
				updatedAt: new Date(1_798_065_577_276),
			};
			await actions.holdWalletVideo(
				owner,
				balance,
				"v",
				request.estimate,
				60_000,
			);
			const running = await getWalletHeldUsd("wallet", { videos: true });
			const others = await getWalletHeldUsd("wallet", { videos: false });
			await actions.finishWalletVideo(owner, "v", request.cost);
			const ended = await getWalletHeldUsd("wallet", { videos: true });
			return [running, others, ended].map((usd) => usd.toFixed()).join(" ");
		},
	};

	async function caller(c) {
		const key = await cached.findApiKeyByToken(extractApiToken(c));
		const project = await cached.findProjectById(key.projectId);
		const organization = await cached.findOrganizationById(
			project.organizationId,
		);
		return { key, project, organization };
	}

	return async (request) => {
		const headers = new Headers(request.headers);
		const answer = new Map();
		const c = {
			req: {
				header: (name) => headers.get(name) ?? undefined,
				raw: { headers },
			},
			res: { headers: new Headers() },
			header: (name, value) => answer.set(name, value),
		};
		return await requestLogContext.run({ logged: false }, async () => {
			let said;
			try {
				said = await helpers[request.helper](request, c);
			} catch (error) {
				// More than one copy of Hono is about.
				if (!error.status) {
					throw error;
				}
				const waits = answer.has("Retry-After")
					? ` limit ${answer.get("RateLimit-Limit")} after ${answer.get("Retry-After")}`
					: "";
				said = `${error.status} ${error.message}${waits}`;
			}
			return [
				said,
				requestLogContext.getStore().logged ? "logged" : "not logged",
			];
		});
	};
}
