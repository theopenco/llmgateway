import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	expect,
	it,
	vi,
} from "vitest";

import { app } from "@/index.js";
import { validateAirsideKey } from "@/lib/airside-provider-key.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { validateProviderKey } from "@llmgateway/actions";
import { cdb, db, eq, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";
import { ENTERPRISE_FEATURES } from "@llmgateway/shared/enterprise-features";
import {
	answerRefusedUrls,
	findDifferences,
	PUBLIC_HOST,
	startFakeNetwork,
} from "@llmgateway/shared/fake-network";

import type * as ActionsModule from "@llmgateway/actions";
import type {
	FakeNetwork,
	RefusalStage,
} from "@llmgateway/shared/fake-network";

vi.mock("@llmgateway/actions", async (importOriginal) => {
	const actual = await importOriginal<typeof ActionsModule>();
	return {
		...actual,
		validateProviderKey: vi.fn(actual.validateProviderKey),
	};
});

const ORG_ID = "refused-url-org";
const PROJECT_ID = "refused-url-project";
const CARRIER_ID = "refused-url-carrier";
const SIGNING_SECRET = "0123456789abcdef";
const PUBLIC_URL = `https://${PUBLIC_HOST}/file`;

let network: FakeNetwork;
let cookie: string;

beforeAll(async () => {
	network = await startFakeNetwork((_request, response) => {
		response.end("{}");
	});
});

afterAll(async () => {
	await network.close();
});

beforeEach(async () => {
	network.reset();
	vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "false");
	cookie = await createTestUser();
	await db.insert(tables.organization).values({
		id: ORG_ID,
		name: "Test Organization",
		billingEmail: "test@example.com",
		plan: "enterprise",
		enterpriseFeatures: [...ENTERPRISE_FEATURES],
		dataStreamsEnabled: true,
	});
	await db.insert(tables.userOrganization).values({
		id: `${ORG_ID}-owner`,
		userId: "test-user-id",
		organizationId: ORG_ID,
		role: "owner",
	});
	await db.insert(tables.project).values({
		id: PROJECT_ID,
		name: "Test Project",
		organizationId: ORG_ID,
		endUserEnabled: true,
	});
});

afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	await deleteAll();
	await db
		.delete(tables.modelProviderMapping)
		.where(eq(tables.modelProviderMapping.providerId, CARRIER_ID));
	await db.delete(tables.model).where(eq(tables.model.id, "refused-url-model"));
	await db.delete(tables.provider).where(eq(tables.provider.id, CARRIER_ID));
});

async function post(
	path: string,
	body: unknown,
	headers: Record<string, string> = { Cookie: cookie },
) {
	const response = await app.request(path, {
		method: "POST",
		headers: { "Content-Type": "application/json", ...headers },
		body: JSON.stringify(body),
	});
	return { status: response.status, body: await response.text() };
}

async function expectOneAnswer(
	stages: RefusalStage[],
	send: (url: string) => Promise<unknown>,
) {
	const lines: unknown[][] = [];
	const answers = await answerRefusedUrls(
		network,
		stages,
		"/file",
		async ({ url }) => {
			const warn = vi.spyOn(logger, "warn");
			const answer = await send(url);
			lines.push(
				warn.mock.calls
					.filter(([message]) => message === "Refused a URL")
					.map(([, details]) => details),
			);
			warn.mockRestore();
			return answer;
		},
	);
	expect(findDifferences(answers)).toEqual([]);
	expect(lines).toEqual(
		answers.map(({ url }) => [
			expect.objectContaining({
				host: new URL(url).hostname,
				reason: expect.any(String),
				organizationId: ORG_ID,
				route: expect.any(String),
			}),
		]),
	);
	return answers[0].answer;
}

const saveCustomProvider = (baseUrl: string) =>
	post("/keys/provider", {
		provider: "custom",
		name: "refused-url",
		token: "test-token",
		organizationId: ORG_ID,
		baseUrl,
	});

it("answers the same when a base URL is saved", async () => {
	const answer = await expectOneAnswer(["text", "lookup"], saveCustomProvider);
	expect(answer).toMatchObject({ status: 400 });
	expect(await saveCustomProvider(PUBLIC_URL)).toMatchObject({ status: 200 });
});

it.each([
	["test-token"],
	// A word of the message itself.
	["URL"],
])(
	"answers the same when a key test finds the URL refused (%s)",
	async (token) => {
		const actual = await vi.importActual<typeof ActionsModule>(
			"@llmgateway/actions",
		);
		vi.mocked(validateProviderKey).mockImplementation(
			async (provider, token, baseUrl) =>
				await actual.validateProviderKey(provider, token, baseUrl, false),
		);
		vi.stubEnv("ALLOW_PROVIDER_BASE_URL_OVERRIDE", "true");
		const answers = await answerRefusedUrls(
			network,
			["text", "lookup", "request"],
			"",
			({ url }) =>
				post("/keys/provider", {
					provider: "openai",
					token,
					organizationId: ORG_ID,
					baseUrl: url,
				}),
		);
		expect(answers[0].answer).toMatchObject({ status: 400 });
		expect(findDifferences(answers)).toEqual([]);
	},
);

it.each([false, true])(
	"answers the same when a carrier's key is tested, with a time limit: %s",
	async (limited) => {
		const providerId = CARRIER_ID;
		await db
			.insert(tables.provider)
			.values({ id: providerId, name: "Carrier", description: "Test" });
		await db
			.insert(tables.model)
			.values({ id: "refused-url-model", family: "test" });
		await db.insert(tables.modelProviderMapping).values({
			providerId,
			modelId: "refused-url-model",
			externalId: "upstream-model",
			source: "airside",
			apiFormat: "openai-chat-completions",
			status: "active",
		});
		await db
			.insert(tables.providerCompany)
			.values({ id: "refused-url-company", name: "Test Carrier" });
		const test = async (customBaseUrl: string) => {
			await db.delete(tables.providerClaim);
			await cdb.insert(tables.providerClaim).values({
				providerCompanyId: "refused-url-company",
				providerId,
				kind: "custom",
				matchedDomain: "example.com",
				status: "active",
				customBaseUrl,
			});
			return await validateAirsideKey(
				providerId,
				"test-token",
				undefined,
				null,
				limited ? { abortSignal: AbortSignal.timeout(60_000) } : {},
			);
		};
		const answers = await answerRefusedUrls(
			network,
			["text", "lookup", "request", "rebind"],
			"/v1",
			({ url }) => test(url),
		);
		expect(answers[0].answer).toMatchObject({ valid: false });
		expect(findDifferences(answers)).toEqual([]);
		expect(
			answers.filter(
				({ name, connections }) =>
					connections.length > 0 && !name.includes("redirect"),
			),
		).toEqual([]);

		network.reset();
		await test(`https://${PUBLIC_HOST}/v1`);
		expect(network.connections).toEqual([PUBLIC_HOST]);
	},
);

async function saveStream(url: string) {
	return await post("/data-streams", {
		organizationId: ORG_ID,
		name: "Stream",
		source: "audit_logs",
		destination: "webhook",
		config: { url },
		secret: { signingSecret: SIGNING_SECRET },
	});
}

it("answers the same for a test event of a data stream", async () => {
	const answer = await expectOneAnswer(["lookup", "request"], async (url) => {
		const saved = await saveStream(url);
		const { stream } = JSON.parse(saved.body) as { stream: { id: string } };
		return await post(`/data-streams/${stream.id}/test`, {});
	});
	expect(answer).toMatchObject({ status: 200 });
	expect(JSON.parse((answer as { body: string }).body)).toEqual({
		success: false,
		error: expect.any(String),
	});
	const http = await saveStream(`http://${PUBLIC_HOST}/file`);
	expect(JSON.parse(http.body).message).toBe(
		JSON.parse((answer as { body: string }).body).error,
	);
	const saved = await saveStream(PUBLIC_URL);
	const { stream } = JSON.parse(saved.body);
	expect(await post(`/data-streams/${stream.id}/test`, {})).toEqual({
		status: 200,
		body: JSON.stringify({ success: true, error: null }),
	});
});

it("answers the same when a webhook endpoint is saved", async () => {
	await db.insert(tables.apiKey).values({
		id: "refused-url-platform-key",
		...hashApiKeyForStorage("sk_refused_url"),
		keyType: "platform_secret",
		projectId: PROJECT_ID,
		description: "Test secret",
		createdBy: "test-user-id",
	});
	const save = (url: string) =>
		post("/v1/webhooks", { url }, { "x-api-key": "sk_refused_url" });
	const answer = await expectOneAnswer(["text"], save);
	expect(answer).toMatchObject({ status: 400 });
	expect(await save(PUBLIC_URL)).toMatchObject({ status: 201 });
});
