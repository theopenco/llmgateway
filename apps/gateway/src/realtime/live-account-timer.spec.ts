import { once } from "node:events";
import { createServer } from "node:http";
import { setImmediate } from "node:timers/promises";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";

import {
	findActiveIamRules,
	memberHasEffectiveProjectAccess,
} from "@/lib/cached-queries.js";
import { peekProviderRateLimit } from "@/lib/provider-rate-limit.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import { clearCache } from "@/test-utils/test-helpers.js";

import { db, eq, getEffectiveProviders, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";
import {
	EMAIL_NOT_VERIFIED_CODE,
	SIGN_IN_PROTECTION_SETTING_ID,
} from "@llmgateway/shared/unverified-accounts";

import { authorizeAccount } from "./account-gate.js";
import { attachRealtimeServer } from "./server.js";

import type * as AccountGate from "./account-gate.js";
import type * as CachedQueries from "@/lib/cached-queries.js";
import type * as Database from "@llmgateway/db";
import type { AddressInfo } from "node:net";

vi.mock("./account-gate.js", async (importOriginal) => {
	const actual = await importOriginal<typeof AccountGate>();
	return { ...actual, authorizeAccount: vi.fn(actual.authorizeAccount) };
});
vi.mock("@llmgateway/db", async (importOriginal) => {
	const actual = await importOriginal<typeof Database>();
	return {
		...actual,
		getEffectiveProviders: vi.fn(actual.getEffectiveProviders),
	};
});

vi.mock("@/lib/cached-queries.js", async (importOriginal) => {
	const actual = await importOriginal<typeof CachedQueries>();
	return {
		...actual,
		findActiveIamRules: vi.fn(actual.findActiveIamRules),
		memberHasEffectiveProjectAccess: vi.fn(
			actual.memberHasEffectiveProjectAccess,
		),
	};
});

interface LiveEvent {
	type: string;
	error?: { code: string };
}

describe("an open live session", () => {
	createGatewayApiTestHarness();
	const cleanups: (() => unknown)[] = [];

	beforeEach(async () => {
		vi.stubEnv("REALTIME_ENABLED", "true");
		vi.stubEnv("LLM_OPENAI_API_KEY", "test-provider-key");
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		await db.insert(tables.apiKey).values({
			id: "live-key",
			...hashApiKeyForStorage("live-token"),
			projectId: "project-id",
			createdBy: "user-id",
			description: "Live test key",
		});
		// Realtime takes no provider key with its own base URL.
		await db
			.update(tables.project)
			.set({ mode: "credits" })
			.where(eq(tables.project.id, "project-id"));
	});

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) {
			await cleanup();
		}
		vi.useRealTimers();
		vi.unstubAllEnvs();
		vi.resetAllMocks();
		vi.restoreAllMocks();
	});

	/** Starts a session through the gateway, in front of a stub provider. */
	async function startSession() {
		const received: string[] = [];
		let send: (event: object) => void;
		const upstream = new WebSocketServer({ host: "127.0.0.1", port: 0 });
		cleanups.push(() => upstream.close());
		upstream.on("connection", (socket) => {
			send = (event) => socket.send(JSON.stringify(event));
			socket.on("message", (data) => {
				const { type } = JSON.parse(data.toString()) as LiveEvent;
				received.push(type);
				if (type === "session.start") {
					send({ type: "session.started", session: { id: "live_1" } });
				}
				if (type === "session.close") {
					send({ type: "session.closed", usage: { seconds: 3 } });
				}
			});
		});
		await once(upstream, "listening");
		vi.stubEnv(
			"LLM_OPENAI_BASE_URL",
			`http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
		);

		const server = createServer();
		attachRealtimeServer(server);
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		cleanups.push(async () => {
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		});

		const client = new WebSocket(
			`ws://127.0.0.1:${(server.address() as AddressInfo).port}/v1/live/sessions?model=gpt-live-1.2`,
			{ headers: { Authorization: "Bearer live-token" } },
		);
		// Ends the session as well, so that nothing is billed after the test.
		cleanups.push(async () => {
			if (client.readyState === WebSocket.OPEN) {
				client.send(JSON.stringify({ type: "session.close" }));
				await once(client, "close");
			}
		});
		const events: LiveEvent[] = [];
		client.on("message", (data) =>
			events.push(JSON.parse(data.toString()) as LiveEvent),
		);
		await once(client, "open");
		client.send(JSON.stringify({ type: "session.start" }));
		await vi.waitFor(() => expect(events).toHaveLength(1));

		/** A session that was refused forwards nothing more. */
		const expectOpen = async () => {
			client.send(JSON.stringify({ type: "session.input_audio.mute" }));
			await vi.waitFor(() =>
				expect(received.at(-1)).toBe("session.input_audio.mute"),
			);
		};
		return { client, events, received, expectOpen, providerSends: send! };
	}

	async function startCheck() {
		vi.mocked(authorizeAccount).mockClear();
		// A check that is still running skips a tick.
		await vi.waitFor(async () => {
			await vi.advanceTimersByTimeAsync(5000);
			expect(authorizeAccount).toHaveBeenCalled();
		});
	}

	async function finishCheck() {
		await vi.waitFor(() => expect(authorizeAccount).toHaveBeenCalled());
		await Promise.allSettled(
			vi.mocked(authorizeAccount).mock.results.map(({ value }) => value),
		);
		await setImmediate();
	}

	async function check() {
		await startCheck();
		await finishCheck();
	}

	const organization = eq(tables.organization.id, "org-id");

	test.each<[string, () => Promise<unknown>, string]>([
		[
			"its key is disabled",
			async () =>
				await db
					.update(tables.apiKey)
					.set({ status: "inactive" })
					.where(eq(tables.apiKey.id, "live-key")),
			"api_key_revoked",
		],
		[
			"its creator loses the project",
			async () =>
				await db
					.update(tables.userOrganization)
					.set({ role: "developer" })
					.where(eq(tables.userOrganization.id, "user-org-id")),
			"project_access_revoked",
		],
		[
			"a key rule denies the model",
			async () =>
				await db.insert(tables.apiKeyIamRule).values({
					apiKeyId: "live-key",
					ruleType: "deny_models",
					ruleValue: { models: ["gpt-live-1.2"] },
				}),
			"model_access_denied",
		],
		[
			"its organization is deleted",
			async () =>
				await db
					.update(tables.organization)
					.set({ status: "deleted" })
					.where(organization),
			"organization_unavailable",
		],
		[
			"the credits run out",
			async () =>
				await db
					.update(tables.organization)
					.set({ credits: "0" })
					.where(organization),
			"insufficient_credits",
		],
	])("ends without a usage report once %s", async (_, change, code) => {
		const { client, events, received, expectOpen } = await startSession();
		await check();
		await expectOpen();

		await change();
		await clearCache();
		await startCheck();
		await vi.waitFor(() => expect(client.readyState).toBe(WebSocket.CLOSED));
		expect(events.slice(1).map(({ type }) => type)).toEqual([
			"error",
			"session.closed",
		]);
		expect(events[1].error?.code).toBe(code);
		expect(received).toEqual([
			"session.start",
			"session.input_audio.mute",
			"session.close",
		]);
		// What ran until then is still billed.
		await vi.waitFor(async () =>
			expect(await db.query.log.findMany()).toHaveLength(1),
		);
	});

	const fails = async () => await Promise.reject(new Error("db down"));
	const hangs = async () => await new Promise(() => undefined);
	test.each<[string, unknown, () => Promise<unknown>]>([
		["project access fails", memberHasEffectiveProjectAccess, fails],
		["project access hangs", memberHasEffectiveProjectAccess, hangs],
		["provider policy fails", getEffectiveProviders, fails],
		["key rules fail", findActiveIamRules, fails],
	])(
		"ends after 30 seconds in which a read of its %s",
		async (_, read, how) => {
			await db
				.update(tables.organization)
				.set({ providerCompliancePolicy: { enabled: true } })
				.where(organization);
			const { client, events, expectOpen } = await startSession();
			const failing = vi.mocked(read as () => Promise<unknown>);
			failing.mockClear();
			failing.mockImplementation(how);
			await startCheck();
			await vi.waitFor(() => expect(failing).toHaveBeenCalled());
			await expectOpen();

			const now = Date.now();
			vi.spyOn(Date, "now").mockReturnValue(now + 31_000);
			await vi.advanceTimersByTimeAsync(5000);
			await vi.waitFor(() => expect(client.readyState).toBe(WebSocket.CLOSED));
			expect(events.at(-2)?.error?.code).toBe("gate_unavailable");
		},
	);

	test("of an unverified account is warned about once, and its refusal is logged", async () => {
		vi.stubEnv("HOSTED", "true");
		vi.stubEnv("ALLOW_PROVIDER_BASE_URL_OVERRIDE", "true");
		const setKeys = async (unverifiedKeys: "monitor" | "enforce") => {
			const value = JSON.stringify({ unverifiedKeys });
			await db
				.insert(tables.systemSetting)
				.values({ id: SIGN_IN_PROTECTION_SETTING_ID, enabled: true, value })
				.onConflictDoUpdate({
					target: tables.systemSetting.id,
					set: { value },
				});
			await clearCache();
		};
		const warn = vi.spyOn(logger, "warn");
		const refused = () =>
			warn.mock.calls
				.filter(([text]) => text === "API key of an unverified account used")
				.map(([, details]) => (details as { refused: boolean }).refused);

		await setKeys("monitor");
		const { client, events, expectOpen, providerSends } = await startSession();
		for (let seconds = 1; seconds <= 3; seconds++) {
			await check();
			vi.mocked(authorizeAccount).mockClear();
			providerSends({ type: "session.usage.updated", usage: { seconds } });
			await finishCheck();
		}
		await expectOpen();
		expect(refused()).toEqual([false]);

		const second = await startSession();
		await check();
		await second.expectOpen();
		expect(refused()).toEqual([false, false]);
		second.client.send(JSON.stringify({ type: "session.close" }));
		await once(second.client, "close");

		await setKeys("enforce");
		await startCheck();
		await vi.waitFor(() => expect(client.readyState).toBe(WebSocket.CLOSED));
		expect(events.at(-2)?.error?.code).toBe(EMAIL_NOT_VERIFIED_CODE);
		expect(refused()).toEqual([false, false, true]);
	});

	test("counts every charge against a rate limit, and nothing else", async () => {
		const target = ["org-id", "openai", "gpt-live-1.2"] as const;
		const [organizationId, provider, model] = target;
		await db
			.insert(tables.rateLimit)
			.values({ organizationId, provider, model, maxRpm: 2 });
		const { client, events, expectOpen, providerSends } = await startSession();
		const charge = async (seconds: number) => {
			vi.mocked(authorizeAccount).mockClear();
			providerSends({ type: "session.usage.updated", usage: { seconds } });
			await finishCheck();
		};

		// The next check counts what this one cannot.
		vi.mocked(memberHasEffectiveProjectAccess).mockImplementationOnce(fails);
		await charge(1);
		await charge(2);
		await vi.waitFor(async () =>
			expect(await peekProviderRateLimit(...target)).toMatchObject({
				rateLimited: true,
			}),
		);

		await check();
		await expectOpen();
		await charge(3);
		await vi.waitFor(() => expect(client.readyState).toBe(WebSocket.CLOSED));
		expect(events.at(-2)?.error?.code).toBe("rate_limit_exceeded");
	});
});
