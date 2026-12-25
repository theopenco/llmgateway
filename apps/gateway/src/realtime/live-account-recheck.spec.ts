import { once } from "node:events";
import { createServer } from "node:http";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";

import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import { clearCache } from "@/test-utils/test-helpers.js";

import { db, eq, getEffectiveProviders, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { attachRealtimeServer } from "./server.js";

import type * as Database from "@llmgateway/db";
import type { AddressInfo } from "node:net";

vi.mock("@llmgateway/db", async (importOriginal) => {
	const actual = await importOriginal<typeof Database>();
	return {
		...actual,
		getEffectiveProviders: vi.fn(actual.getEffectiveProviders),
	};
});

interface LiveEvent {
	type: string;
	error?: { code: string };
}

describe("an open live session", () => {
	createGatewayApiTestHarness();

	beforeEach(async () => {
		vi.stubEnv("REALTIME_ENABLED", "true");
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

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	const setCompliancePolicy = async (
		policy: { zeroDataRetention?: boolean } = {},
	) => {
		await db
			.update(tables.organization)
			.set({ providerCompliancePolicy: { enabled: true, ...policy } })
			.where(eq(tables.organization.id, "org-id"));
		await clearCache();
	};

	const disableKey = async (
		change: Partial<typeof tables.apiKey.$inferInsert> = { status: "inactive" },
	) => {
		await db
			.update(tables.apiKey)
			.set(change)
			.where(eq(tables.apiKey.id, "live-key"));
		await clearCache();
		const now = Date.now();
		vi.spyOn(Date, "now").mockReturnValue(now + 6000);
	};

	/** Runs a client against the gateway in front of a stub provider. */
	const connect = async (
		run: (session: {
			client: WebSocket;
			received: string[];
			events: LiveEvent[];
			send: (type: string) => void;
		}) => Promise<void>,
		beforeAccept: () => Promise<void> = async () => undefined,
	) => {
		const received: string[] = [];
		const upstream = new WebSocketServer({
			host: "127.0.0.1",
			port: 0,
			verifyClient: (_info, accept) => {
				void beforeAccept().then(() => accept(true));
			},
		});
		upstream.on("connection", (socket) => {
			const send = (event: object) => socket.send(JSON.stringify(event));
			socket.on("message", (data) => {
				const { type } = JSON.parse(data.toString()) as LiveEvent;
				received.push(type);
				if (type === "session.start") {
					send({ type: "session.started", session: { id: "live_1" } });
				}
				if (type === "session.input_audio.append") {
					send({ type: "session.output_audio.delta", delta: "AAAA" });
				}
				if (type === "session.close") {
					send({ type: "session.output_audio.delta", delta: "AAAA" });
					send({ type: "session.closed", usage: { seconds: 3 } });
				}
			});
		});
		await once(upstream, "listening");
		vi.stubEnv("LLM_OPENAI_API_KEY", "test-provider-key");
		vi.stubEnv(
			"LLM_OPENAI_BASE_URL",
			`http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
		);
		const server = createServer();
		attachRealtimeServer(server);
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const client = new WebSocket(
			`ws://127.0.0.1:${(server.address() as AddressInfo).port}/v1/live/sessions?model=gpt-live-1.2`,
			{ headers: { Authorization: "Bearer live-token" } },
		);
		const events: LiveEvent[] = [];
		client.on("message", (data) =>
			events.push(JSON.parse(data.toString()) as LiveEvent),
		);
		const send = (type: string) =>
			client.send(JSON.stringify({ type, audio: "AAAA" }));
		try {
			await once(client, "open");
			await run({ client, received, events, send });
		} finally {
			client.terminate();
			upstream.close();
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		}
	};

	test("ends at the next event once its key is disabled", async () => {
		await connect(async ({ client, received, events, send }) => {
			const types = () => events.map(({ type }) => type);
			client.send(JSON.stringify({ type: "session.start" }));
			send("session.input_audio.append");
			await vi.waitFor(() =>
				expect(types()).toEqual([
					"session.started",
					"session.output_audio.delta",
				]),
			);

			await disableKey();
			send("session.input_audio.append");
			await vi.waitFor(() =>
				expect(received.slice(2)).toEqual(["session.close"]),
			);
			await vi.waitFor(() => expect(client.readyState).toBe(WebSocket.CLOSED));
			expect(types().slice(2)).toEqual(["error", "session.closed"]);
			expect(events[2].error?.code).toBe("api_key_revoked");

			// What ran until then is still billed.
			await vi.waitFor(async () =>
				expect(await db.query.log.findMany()).toHaveLength(1),
			);
		});
	}, 20_000);

	test("delivers no more model output once its key has expired", async () => {
		await connect(async ({ client, received, events, send }) => {
			client.send(JSON.stringify({ type: "session.start" }));
			await vi.waitFor(() => expect(events).toHaveLength(1));

			await disableKey({ expiresAt: new Date() });
			send("session.input_audio.append");
			await vi.waitFor(() => expect(client.readyState).toBe(WebSocket.CLOSED));
			expect(received).toEqual(["session.start", "session.close"]);
			expect(events.map(({ type }) => type)).toEqual([
				"session.started",
				"error",
				"session.closed",
			]);
			expect(events[1].error?.code).toBe("api_key_limit");
		});
	}, 20_000);

	test("tells an unreadable provider policy from a refusal", async () => {
		await setCompliancePolicy();
		await connect(async ({ client, received, events, send }) => {
			client.send(JSON.stringify({ type: "session.start" }));
			await vi.waitFor(() => expect(events).toHaveLength(1));

			const now = Date.now();
			const clock = vi.spyOn(Date, "now").mockReturnValue(now + 6000);
			vi.mocked(getEffectiveProviders).mockRejectedValueOnce(
				new Error("db down"),
			);
			send("session.input_audio.append");
			await vi.waitFor(() => expect(events).toHaveLength(2));
			expect(events[1].error?.code).toBe("gate_unavailable");
			expect(JSON.stringify(events[1])).not.toContain("db down");
			send("session.input_audio.mute");
			await vi.waitFor(() =>
				expect(received).toEqual(["session.start", "session.input_audio.mute"]),
			);

			await setCompliancePolicy({ zeroDataRetention: true });
			clock.mockReturnValue(now + 12_000);
			send("session.input_audio.append");
			await vi.waitFor(() => expect(client.readyState).toBe(WebSocket.CLOSED));
			expect(events[2].error?.code).toBe("compliance_blocked");
			expect(received.slice(2)).toEqual(["session.close"]);
		});
	}, 20_000);

	test("does not start when its key is disabled while the provider connects", async () => {
		await connect(async ({ client, received, events }) => {
			client.send(JSON.stringify({ type: "session.start" }));
			await vi.waitFor(() => expect(events).not.toEqual([]));
			expect(events[0].error?.code).toBe("api_key_revoked");
			await vi.waitFor(() => expect(client.readyState).toBe(WebSocket.CLOSED));
			expect(received).toEqual([]);
		}, disableKey);
	}, 20_000);
});
