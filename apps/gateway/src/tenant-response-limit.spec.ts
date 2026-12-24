import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";

import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import { app } from "@/app.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import { inferencePaths } from "@/test-utils/gateway-security-paths.js";
import { waitForLogs } from "@/test-utils/test-helpers.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import type { AddressInfo } from "node:net";

const MEGABYTE = 1024 * 1024;
const LIMIT_MB = 0.0625;
const CHUNK = Buffer.alloc(16 * 1024, " ");
const headers = { Authorization: "Bearer tenant-token" };
// The catalogue provider that serves each fixture, reached here at a base URL
// of the tenant.
const providers = [
	"openai",
	"deepinfra",
	"perplexity",
	"xai",
	"mistral",
	"typesafe",
	"atlascloud",
	"google-ai-studio",
];

/** Sends until the gateway hangs up. */
function endless(status: number, start = ""): RequestListener {
	return (_request, response) => {
		response.writeHead(status, { "content-type": "application/json" });
		response.write(start);
		const send = () => {
			while (!response.destroyed && response.write(CHUNK)) {
				// Fills the socket buffer.
			}
		};
		response.on("drain", send);
		send();
	};
}

describe("answers of a tenant-controlled provider", () => {
	const harness = createGatewayApiTestHarness();
	let answer: RequestListener;
	let sent: number[] = [];
	let closed: Promise<unknown>[] = [];
	const server = createServer((request, response) => {
		closed.push(
			once(response, "close").then(() => {
				sent.push(response.socket?.bytesWritten ?? 0);
			}),
		);
		request.resume();
		answer(request, response);
	});

	beforeAll(async () => {
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
	});

	afterAll(async () => {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
	});

	beforeEach(async () => {
		vi.stubEnv("MAX_STREAMING_BUFFER_MB", String(LIMIT_MB));
		sent = [];
		closed = [];
		await harness.setOrganizationPlan("enterprise");
		await db.insert(tables.apiKey).values({
			id: "tenant-key",
			...hashApiKeyForStorage("tenant-token"),
			projectId: "project-id",
			createdBy: "user-id",
			description: "Tenant key",
		});
		const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		await db.insert(tables.providerKey).values(
			[...providers, "custom"].map((provider) => ({
				id: `tenant-${provider}`,
				...encryptProviderKeyForStorage(
					"tenant-secret",
					`tenant-${provider}`,
					"org-id",
				),
				provider,
				name: provider === "custom" ? "tenant" : null,
				organizationId: "org-id",
				baseUrl,
			})),
		);
	});

	afterEach(() => {
		vi.unstubAllEnvs();
	});

	function chat(body: Record<string, unknown> = {}) {
		return app.request("/v1/chat/completions", {
			method: "POST",
			headers: { ...headers, "Content-Type": "application/json" },
			body: JSON.stringify({
				model: "tenant/any-model",
				messages: [{ role: "user", content: "Hello" }],
				...body,
			}),
		});
	}

	/** Every upstream connection is gone, long before the body could end. */
	async function expectHungUp() {
		await Promise.all(closed);
		expect(sent.length).toBeGreaterThan(0);
		expect(Math.max(...sent)).toBeLessThan(16 * MEGABYTE);
	}

	test.each(
		inferencePaths.filter(({ path }) => !/images|realtime|speech/.test(path)),
	)("$path refuses an endless answer", async ({ path, body, multipart }) => {
		answer = endless(200);
		const response = await app.request(path, {
			method: "POST",
			headers: {
				...headers,
				"x-no-fallback": "true",
				...(path.includes("/ai/language-model")
					? { "ai-language-model-id": "gpt-4o-mini" }
					: {}),
				...(multipart ? {} : { "Content-Type": "application/json" }),
			},
			body: multipart ? multipart() : JSON.stringify(body),
		});
		expect(response.status, await response.text()).toBe(502);
		await expectHungUp();
	});

	const declaresGigabyte: RequestListener = (_request, response) => {
		response.writeHead(200, { "content-length": String(1024 * MEGABYTE) });
		response.flushHeaders();
	};

	test("speech, whose audio may be longer, is bounded too", async () => {
		answer = declaresGigabyte;
		const response = await app.request("/v1/audio/speech", {
			method: "POST",
			headers: { ...headers, "Content-Type": "application/json" },
			body: JSON.stringify({
				model: "gemini-2.5-flash-preview-tts",
				input: "Hello",
				voice: "Kore",
			}),
		});
		expect(response.status, await response.text()).toBe(502);
		await expectHungUp();
	});

	test("a declared size is refused before the body, and logged", async () => {
		answer = declaresGigabyte;
		const response = await chat();
		expect(response.status).toBe(502);
		expect((await response.json()).error.message).toContain(
			`Response body is larger than ${LIMIT_MB} MB`,
		);
		await expectHungUp();
		const [log] = await waitForLogs(1);
		expect(log).toMatchObject({
			hasError: true,
			finishReason: "upstream_error",
		});
	});

	test.each([false, true])(
		"an endless error is cut and still classified (stream: %s)",
		async (stream) => {
			answer = endless(400, "maximum context length exceeded ");
			const response = await chat({ stream });
			const text = await response.text();
			expect(text).toContain("maximum context length exceeded");
			expect(text.length).toBeLessThan(4 * MEGABYTE);
			await expectHungUp();
			const [log] = await waitForLogs(1);
			expect(log.finishReason).toBe("client_error");
		},
	);
});
