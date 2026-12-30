import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { app } from "./app.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";

const TOKEN = "real-token-retired-replacement";
const RETIRED_TEXT =
	'Provider tencent no longer serves model hy4-flash: the mapping has been deactivated. Use "tencent/hy4.1-flash" instead. The older model "hy4-flash" is still available from another provider when requested without a provider prefix.';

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

describe("a pin to a retired mapping with a replacement", () => {
	const harness = createGatewayApiTestHarness();
	let mockServerUrl = "";

	beforeAll(() => {
		mockServerUrl = harness.mockServerUrl;
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	beforeEach(async () => {
		vi.useFakeTimers({
			toFake: ["Date"],
			now: new Date("2026-12-24T07:00:00Z"),
		});
		await db.insert(tables.apiKey).values({
			id: "token-retired-replacement",
			...hashApiKeyForStorage(TOKEN),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values({
			id: "pk-retired-replacement",
			...encryptProviderKeyForStorage(
				"sk-upstream-test-key",
				"pk-retired-replacement",
				"org-id",
			),
			provider: "tencent",
			organizationId: "org-id",
			baseUrl: mockServerUrl,
		});
	});

	async function send(path: string, body: Record<string, unknown>) {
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

	test.each(
		endpoints.flatMap((endpoint) =>
			[false, true].map((stream) => ({ ...endpoint, stream })),
		),
	)(
		"$path names the replacement (stream: $stream)",
		async ({ path, body, stream }) => {
			const { status, text } = await send(path, {
				...body("tencent/hy4-flash"),
				stream,
			});
			expect(status, text).toBe(410);
			expect(JSON.parse(text).error.message).toBe(RETIRED_TEXT);
		},
	);

	test.each(endpoints)(
		"$path accepts exactly the id the text names",
		async ({ path, body }) => {
			const refused = await send(path, body("tencent/hy4-flash"));
			const named = /Use "([^"]+)" instead/.exec(
				JSON.parse(refused.text).error.message,
			)?.[1];
			expect(named).toBe("tencent/hy4.1-flash");
			const accepted = await send(path, body(named!));
			expect(accepted.status, accepted.text).toBe(200);
		},
	);
});
