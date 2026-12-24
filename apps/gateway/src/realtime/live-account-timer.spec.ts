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
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { authorizeAccount, availableCredits } from "./account-gate.js";
import { attachRealtimeServer } from "./server.js";

import type * as AccountGate from "./account-gate.js";
import type * as CachedQueries from "@/lib/cached-queries.js";
import type * as Database from "@llmgateway/db";
import type { AddressInfo } from "node:net";

vi.mock("./account-gate.js", async (importOriginal) => {
	const actual = await importOriginal<typeof AccountGate>();
	return {
		...actual,
		authorizeAccount: vi.fn(actual.authorizeAccount),
		availableCredits: vi.fn(actual.availableCredits),
	};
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
		vi.mocked(availableCredits).mockClear();
		// A check that is still running skips a tick.
		await vi.waitFor(async () => {
			await vi.advanceTimersByTimeAsync(5000);
			expect(authorizeAccount).toHaveBeenCalled();
		});
	}

	/** Runs the next check to its end. */
	async function check() {
		await startCheck();
		for (const step of [authorizeAccount, availableCredits]) {
			await Promise.allSettled([vi.mocked(step).mock.results[0]?.value]);
			await setImmediate();
		}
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

	test.each([
		["project access", memberHasEffectiveProjectAccess],
		["provider policy", getEffectiveProviders],
		["key rules", findActiveIamRules],
	])("goes on while its %s cannot be read", async (_, read) => {
		await db
			.update(tables.organization)
			.set({ providerCompliancePolicy: { enabled: true } })
			.where(organization);
		const { expectOpen } = await startSession();
		const failing = vi.mocked(read as () => Promise<unknown>);
		failing.mockClear();
		failing.mockRejectedValue(new Error("db down"));
		await check();
		expect(failing).toHaveBeenCalled();
		await expectOpen();
	});

	test("meets a full rate limit at its next charge, not before", async () => {
		const target = ["org-id", "openai", "gpt-live-1.2"] as const;
		const [organizationId, provider, model] = target;
		await db
			.insert(tables.rateLimit)
			.values({ organizationId, provider, model, maxRpm: 1 });
		const { client, events, expectOpen, providerSends } = await startSession();
		const charge = async (seconds: number) => {
			const before = events.length;
			providerSends({ type: "session.usage.updated", usage: { seconds } });
			await vi.waitFor(() => expect(events).toHaveLength(before + 1));
		};
		await charge(1);
		await vi.waitFor(async () =>
			expect(await peekProviderRateLimit(...target)).toMatchObject({
				rateLimited: true,
			}),
		);
		await check();
		await expectOpen();

		// This charge comes in while a check without it is running.
		let finishCheck: (() => void) | undefined;
		vi.mocked(memberHasEffectiveProjectAccess).mockImplementationOnce(
			async () =>
				await new Promise((resolve) => {
					finishCheck = () => resolve(true);
				}),
		);
		await startCheck();
		await vi.waitFor(() => expect(finishCheck).toBeDefined());
		await charge(2);
		finishCheck!();
		await vi.waitFor(() => expect(client.readyState).toBe(WebSocket.CLOSED));
		expect(events.at(-2)?.error?.code).toBe("rate_limit_exceeded");
	});
});
