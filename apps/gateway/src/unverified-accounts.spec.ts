import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, eq, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";
import {
	EMAIL_NOT_VERIFIED_CODE,
	KEY_EMAIL_NOT_VERIFIED_MESSAGE,
	SIGN_IN_PROTECTION_SETTING_ID,
} from "@llmgateway/shared/unverified-accounts";

import { app } from "./app.js";
import { RealtimeConnectError } from "./realtime/errors.js";
import { runRealtimePreflight } from "./realtime/preflight.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";
import { inferencePaths } from "./test-utils/gateway-security-paths.js";
import { clearCache } from "./test-utils/test-helpers.js";

describe("model requests on keys of an unverified account", () => {
	const harness = createGatewayApiTestHarness();

	beforeEach(async () => {
		vi.stubEnv("HOSTED", "true");
		// The mock provider is a base URL override, which hosted mode rejects.
		vi.stubEnv("ALLOW_PROVIDER_BASE_URL_OVERRIDE", "true");
		await db.insert(tables.apiKey).values(
			(["regular", "playground"] as const).map((kind) => ({
				id: `${kind}-key`,
				...hashApiKeyForStorage(`${kind}-token`),
				projectId: "project-id",
				createdBy: "user-id",
				description: kind,
				kind,
			})),
		);
		await db.insert(tables.providerKey).values({
			id: "unverified-provider-key",
			...encryptProviderKeyForStorage(
				"test-provider-key",
				"unverified-provider-key",
				"org-id",
			),
			provider: "openai",
			organizationId: "org-id",
			baseUrl: harness.mockServerUrl,
		});
	});

	afterEach(() => {
		vi.unstubAllEnvs();
	});

	async function setSetting(value: Record<string, unknown>) {
		await db
			.insert(tables.systemSetting)
			.values({
				id: SIGN_IN_PROTECTION_SETTING_ID,
				enabled: true,
				value: JSON.stringify(value),
			})
			.onConflictDoUpdate({
				target: tables.systemSetting.id,
				set: { value: JSON.stringify(value) },
			});
		await clearCache();
	}

	const complete = async (kind: "regular" | "playground") =>
		await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${kind}-token`,
				"x-no-fallback": "true",
			},
			body: JSON.stringify({
				model: "openai/gpt-4o-mini",
				messages: [{ role: "user", content: "Hello" }],
			}),
		});

	async function expectRefused(response: Response) {
		expect(response.status).toBe(403);
		expect((await response.json()).error).toMatchObject({
			code: EMAIL_NOT_VERIFIED_CODE,
		});
	}

	test("work by default and while only monitored", async () => {
		expect((await complete("regular")).status).toBe(200);
		await setSetting({ unverifiedKeys: "monitor" });
		expect((await complete("regular")).status).toBe(200);
	});

	test("are refused when enforced, and work once the owner verifies", async () => {
		await setSetting({ unverifiedKeys: "enforce" });
		await expectRefused(await complete("regular"));
		const models = await app.request("/v1/models", {
			headers: { Authorization: "Bearer regular-token" },
		});
		expect(models.status).toBe(200);

		// No cache clear: the API verifies through a client that leaves it alone.
		await db
			.update(tables.user)
			.set({ emailVerified: true })
			.where(eq(tables.user.id, "user-id"));
		await vi.waitFor(
			async () => expect((await complete("regular")).status).toBe(200),
			{ timeout: 10_000, interval: 500 },
		);
	});

	test.each(inferencePaths)(
		"$path is refused before any upstream call",
		async ({ path, body, multipart }) => {
			await setSetting({ unverifiedKeys: "enforce" });
			const response = await app.request(path, {
				method: "POST",
				headers: {
					Authorization: "Bearer regular-token",
					...(body && { "Content-Type": "application/json" }),
				},
				body: multipart ? multipart() : JSON.stringify(body),
			});
			expect(response.status).toBe(403);
			expect(JSON.stringify(await response.json())).toContain(
				KEY_EMAIL_NOT_VERIFIED_MESSAGE,
			);
		},
	);

	test("the account gate covers the Lounge key and leaves API keys working", async () => {
		await setSetting({ unverifiedActions: "all" });
		await expectRefused(await complete("playground"));
		expect((await complete("regular")).status).toBe(200);

		await setSetting({
			unverifiedActions: "new",
			unverifiedActionsSince: new Date(Date.now() + 60_000).toISOString(),
		});
		expect((await complete("playground")).status).toBe(200);
	});

	test("realtime sessions are refused before they connect", async () => {
		await setSetting({ unverifiedKeys: "enforce" });
		const error = await runRealtimePreflight({
			token: "regular-token",
			requestedModel: "gpt-realtime-2.1-mini",
		}).catch((reason: unknown) => reason);
		expect(error).toBeInstanceOf(RealtimeConnectError);
		expect(error).toMatchObject({ status: 403, code: EMAIL_NOT_VERIFIED_CODE });
	});

	test("keep working on a self-hosted deployment whatever the setting says", async () => {
		await setSetting({ unverifiedKeys: "enforce", unverifiedActions: "all" });
		vi.stubEnv("HOSTED", "false");
		expect((await complete("regular")).status).toBe(200);
		expect((await complete("playground")).status).toBe(200);
	});
});
