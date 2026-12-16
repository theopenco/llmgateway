import { randomUUID } from "node:crypto";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { ProviderVaultError } from "@/request-error.js";

import { fetchSafeUserUrl } from "@llmgateway/shared/url-safety-node";

import { encryptProviderKeyForStorage } from "./read.js";
import {
	encryptVaultReferenceForStorage,
	protectVaultResponse,
	resolveProviderKey,
	resolveVaultReference,
} from "./vault.js";

import type * as SafetyModule from "@llmgateway/shared/url-safety-node";

vi.mock("@llmgateway/shared/url-safety-node", async (original) => ({
	...(await original<typeof SafetyModule>()),
	fetchSafeUserUrl: vi.fn(),
}));

const vault = vi.mocked(fetchSafeUserUrl);
const org = "org-id";
const provider = "openai";
const alias = "primary-fixture";
const id = "provider-key-id";

beforeEach(() => {
	vi.stubEnv("PROVIDER_KEY_VAULT_SCOPES", `${org}/${provider}/${alias}`);
	vi.stubEnv("PROVIDER_KEY_VAULT_ADDR", "https://vault.example.com");
	vi.stubEnv("PROVIDER_KEY_VAULT_TOKEN", randomUUID());
	vault.mockReset();
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

test.each(["headers", "body"])(
	"one deadline covers stalled Vault %s",
	async (stall) => {
		vi.useFakeTimers();
		const cancel = vi.fn();
		vault.mockImplementationOnce(async () =>
			stall === "headers"
				? await new Promise<Response>(() => {})
				: new Response(new ReadableStream({ cancel })),
		);
		const failure = expect(
			resolveVaultReference(alias, org, provider),
		).rejects.toBeInstanceOf(ProviderVaultError);
		await vi.advanceTimersByTimeAsync(3000);
		await failure;
		expect(vault.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
		if (stall === "body") {
			expect(cancel.mock.calls.length).toBe(1);
		}
	},
);

test("rejects cross-scope replays even if both scopes are enabled and keeps inline tokens literal", async () => {
	vi.stubEnv(
		"PROVIDER_KEY_VAULT_SCOPES",
		`${org}/openai/${alias},other/openai/${alias},${org}/anthropic/${alias}`,
	);
	const row = {
		id,
		provider,
		organizationId: org,
		managed: false,
		options: null,
		baseUrl: null,
		...encryptVaultReferenceForStorage(alias, id, org, provider),
	};
	await expect(
		resolveProviderKey({ ...row, provider: "anthropic" }, org, "anthropic"),
	).rejects.toBeInstanceOf(ProviderVaultError);
	await expect(
		resolveProviderKey({ ...row, organizationId: "other" }, "other", provider),
	).rejects.toBeInstanceOf(ProviderVaultError);
	await expect(
		resolveProviderKey(
			{ ...row, tokenCiphertext: "llmgw:vault:unknown" },
			org,
			provider,
		),
	).rejects.toBeInstanceOf(ProviderVaultError);
	const literal = `vault:${alias}`;
	const inline = { ...row, ...encryptProviderKeyForStorage(literal, id, org) };
	expect((await resolveProviderKey(inline, org, provider)) === literal).toBe(
		true,
	);
	expect(vault.mock.calls.length).toBe(0);
});

test("scrubs JSON escapes across SSE chunks without changing surrounding bytes", async () => {
	const token = `${randomUUID()}/Z`;
	const escaped = token.replaceAll("-", "\\u002D").replace("/Z", "\\/\\u005a");
	const data = `data: {"text":"日 ${escaped} 🌐","path":"a\\/b"}\n\ndata: [DONE]\n\n`;
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const byte of Buffer.from(data)) {
				controller.enqueue(Uint8Array.of(byte));
			}
			controller.close();
		},
	});
	const response = protectVaultResponse(
		new Response(stream, {
			headers: { "Content-Type": "text/event-stream", "x-request-id": escaped },
		}),
		token,
	);
	expect(response.headers.has("x-request-id")).toBe(false);
	const text = await response.text();
	expect(text === data.replace(escaped, "*".repeat(escaped.length))).toBe(true);
	expect(JSON.parse(text.slice(6).split("\n")[0]).text.includes(token)).toBe(
		false,
	);
	const binary = Uint8Array.of(0, 255, 92, 117, 48, 48, 54, 49, 92);
	expect(
		new Uint8Array(
			await protectVaultResponse(new Response(binary), token).arrayBuffer(),
		),
	).toEqual(binary);
});

test("scrubs credential echoes across stream boundaries before logging or forwarding", async () => {
	const secret = randomUUID();
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const byte of Buffer.from(
				`data: ${secret} ${secret}\n\ndata: [DONE]\n\n`,
			)) {
				controller.enqueue(Uint8Array.of(byte));
			}
			controller.close();
		},
	});
	const response = protectVaultResponse(
		new Response(stream, {
			headers: { "x-request-id": secret, "content-type": "text/event-stream" },
		}),
		secret,
	);
	expect(response.headers.has("x-request-id")).toBe(false);
	const text = await response.text();
	expect(text.includes(secret)).toBe(false);
	expect(text.endsWith("data: [DONE]\n\n")).toBe(true);
});
