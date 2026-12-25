import { generateKeyPairSync } from "node:crypto";

import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import {
	encryptProviderKeyForStorage,
	GOOGLE_OAUTH_TOKEN_URI,
} from "@llmgateway/actions";
import { db, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { app } from "./app.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";

const TOKEN = "real-token-vertex-flash";
const MODEL = "deepseek-v4.1-flash-1017";
const VERTEX_ORIGIN = "https://aiplatform.googleapis.com";
const LAST_SECOND = "2027-01-02T23:59:59Z";
const RETIRED = "2027-01-03T00:00:01Z";
const RETIRED_TEXT =
	'Provider vertex-openai no longer serves model deepseek-v4.1-flash-1017: the mapping has been deactivated. Request "deepseek-v4.1-flash-1017" without a provider prefix to route to an active provider.';

const endpoints: Array<{
	path: string;
	body: (model: string) => Record<string, unknown>;
}> = [
	{
		path: "/v1/chat/completions",
		body: (model) => ({ model, messages: [{ role: "user", content: "hi" }] }),
	},
	{
		path: "/v1/messages",
		body: (model) => ({
			model,
			max_tokens: 100,
			messages: [{ role: "user", content: "hi" }],
		}),
	},
	{ path: "/v1/responses", body: (model) => ({ model, input: "hi" }) },
];
const cases = endpoints.flatMap((endpoint) =>
	[false, true].map((stream) => ({ ...endpoint, stream })),
);

describe("the retiring vertex-openai mapping of DeepSeek V4.1 Flash 1017", () => {
	const harness = createGatewayApiTestHarness();
	let mockServerUrl = "";
	let privateKey = "";
	let vertexCalls: string[] = [];

	beforeAll(() => {
		mockServerUrl = harness.mockServerUrl;
		({ privateKey } = generateKeyPairSync("rsa", {
			modulusLength: 2048,
			privateKeyEncoding: { type: "pkcs8", format: "pem" },
			publicKeyEncoding: { type: "spki", format: "pem" },
		}));
	});

	beforeEach(async () => {
		vertexCalls = [];
		// Vertex answers here, so only the catalogue can keep a request off it.
		const realFetch = globalThis.fetch;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = input instanceof Request ? input.url : String(input);
			if (url === GOOGLE_OAUTH_TOKEN_URI) {
				return Response.json({ access_token: "minted", expires_in: 3600 });
			}
			if (new URL(url).origin === VERTEX_ORIGIN) {
				vertexCalls.push(url);
				return await realFetch(`${mockServerUrl}/v1/chat/completions`, init);
			}
			return await realFetch(input, init);
		});
		await db.insert(tables.apiKey).values({
			id: "token-vertex-flash",
			...hashApiKeyForStorage(TOKEN),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values({
			id: "pk-vertex-flash",
			...encryptProviderKeyForStorage(
				JSON.stringify({
					type: "service_account",
					project_id: "test-project",
					client_email: "test@test-project.iam.gserviceaccount.test",
					private_key: privateKey,
				}),
				"pk-vertex-flash",
				"org-id",
			),
			provider: "vertex-openai",
			organizationId: "org-id",
		});
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	async function seedLiveProvider() {
		await db.insert(tables.providerKey).values({
			id: "pk-live-flash",
			...encryptProviderKeyForStorage(
				"sk-upstream-test-key",
				"pk-live-flash",
				"org-id",
			),
			provider: "fireworks",
			organizationId: "org-id",
			baseUrl: mockServerUrl,
		});
	}

	async function sendAt(
		now: string,
		path: string,
		body: Record<string, unknown>,
	) {
		vi.useFakeTimers({ toFake: ["Date"], now: new Date(now) });
		const res = await app.request(path, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${TOKEN}`,
			},
			body: JSON.stringify(body),
		});
		return { status: res.status, text: await res.text() };
	}

	test.each(cases)(
		"$path still serves a pin until the date (stream: $stream)",
		async ({ path, body, stream }) => {
			await seedLiveProvider();
			const { status, text } = await sendAt(LAST_SECOND, path, {
				...body(`vertex-openai/${MODEL}`),
				stream,
			});
			expect(status, text).toBe(200);
			expect(vertexCalls).toHaveLength(1);
		},
	);

	test.each(cases)(
		"$path answers a pin with 410 after it (stream: $stream)",
		async ({ path, body, stream }) => {
			await seedLiveProvider();
			for (const pin of [
				`vertex-openai/${MODEL}`,
				`vertex-openai/${MODEL}:global`,
			]) {
				const { status, text } = await sendAt(RETIRED, path, {
					...body(pin),
					stream,
				});
				expect(status, text).toBe(410);
				expect(JSON.parse(text).error.message).toBe(RETIRED_TEXT);
			}
			expect(vertexCalls).toEqual([]);
		},
	);

	test.each(cases)(
		"$path without a pin is served by a live provider after it (stream: $stream)",
		async ({ path, body, stream }) => {
			await seedLiveProvider();
			const { status, text } = await sendAt(RETIRED, path, {
				...body(MODEL),
				stream,
			});
			expect(status, text).toBe(200);
			expect(vertexCalls).toEqual([]);
		},
	);

	test.each(cases)(
		"$path without a pin never falls to it afterwards, even as the only key (stream: $stream)",
		async ({ path, body, stream }) => {
			const { status, text } = await sendAt(RETIRED, path, {
				...body(MODEL),
				stream,
			});
			expect(vertexCalls).toEqual([]);
			expect(status, text).toBe(400);
			expect(JSON.parse(text).error.message).toContain(
				`No provider key set for any of the providers that support model ${MODEL}.`,
			);
		},
	);
});
