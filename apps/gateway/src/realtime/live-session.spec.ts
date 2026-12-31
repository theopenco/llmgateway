import { EventEmitter } from "node:events";

import { Decimal } from "decimal.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { checkProviderRateLimit } from "@/lib/provider-rate-limit.js";

import { authorizeAccount, availableCredits } from "./account-gate.js";
import { closeRealtimeSessionRecord, recordLiveUsage } from "./billing.js";
import { LiveProxySession } from "./live-session.js";

import type { RealtimePreflightResult } from "./preflight.js";
import type { WebSocket } from "ws";

vi.mock("@/lib/provider-rate-limit.js", () => ({
	checkProviderRateLimit: vi.fn(async () => ({ allowed: true })),
}));

vi.mock("@llmgateway/db", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	getEffectiveDiscount: vi.fn(async () => ({ discount: 0 })),
}));

vi.mock("./account-gate.js", () => ({
	authorizeAccount: vi.fn(async () => ({
		ok: true,
		organization: { id: "org_1", credits: "10" },
	})),
	availableCredits: vi.fn(async () => new Decimal(10)),
}));

vi.mock("./billing.js", () => ({
	closeRealtimeSessionRecord: vi.fn(async () => {}),
	markRealtimeSessionUpstream: vi.fn(async () => {}),
	recordLiveUsage: vi.fn(async () => ({ inserted: true })),
}));

vi.mock("./leases.js", () => ({
	LEASE_HEARTBEAT_INTERVAL_MS: 30_000,
	releaseRealtimeLease: vi.fn(async () => {}),
	renewRealtimeLease: vi.fn(async () => {}),
}));

vi.mock("./turn-denial-log.js", () => ({
	logRealtimeTurnDenial: vi.fn(async () => {}),
}));

class FakeSocket extends EventEmitter {
	public readyState = 1;
	public sent: string[] = [];
	public closed: Array<{ code: number; reason?: string }> = [];

	public send(text: string): void {
		this.sent.push(text);
	}

	public ping(): void {}

	public pause(): void {}

	public resume(): void {}

	public close(code: number, reason?: string): void {
		this.readyState = 3;
		this.closed.push({ code, reason });
	}

	public terminate(): void {
		this.readyState = 3;
	}

	public get bufferedAmount(): number {
		return 0;
	}
}

const QWEN_MAPPING = {
	providerId: "alibaba",
	externalId: "qwen-audio-4-live",
	inputAudioHourPrice: "2.34",
	standbyAudioHourPrice: "1.17",
	realtime: true,
	realtimeProtocol: "live",
};

function buildPreflight(qwen = false): RealtimePreflightResult {
	const modelId = qwen ? "qwen-audio-4-live" : "gpt-live-1.2";
	return {
		apiKey: { id: "key_1", status: "active", createdBy: "user_1" },
		project: { id: "proj_1", organizationId: "org_1", mode: "credits" },
		organization: { id: "org_1", status: "active" },
		sessionType: "live",
		match: {
			modelId,
			modelDef: { id: modelId },
			mapping: qwen
				? QWEN_MAPPING
				: {
						providerId: "openai",
						externalId: "gpt-live-1.2",
						inputAudioHourPrice: "3",
						standbyAudioHourPrice: "1.2",
						realtime: true,
						realtimeProtocol: "live",
					},
		},
		providerKey: undefined,
		managedKey: undefined,
		upstreamToken: "sk-upstream",
		usedApiKeyHash: "hash",
		envVarName: undefined,
		configIndex: 0,
		usedMode: "credits",
		allowedTranscriptionModelIds: [],
		clientIp: undefined,
	} as unknown as RealtimePreflightResult;
}

async function flush(): Promise<void> {
	for (let i = 0; i < 20; i++) {
		await Promise.resolve();
		await new Promise((resolve) => setImmediate(resolve));
	}
}

function createSession(authorizedAt = Date.now(), qwen = false) {
	const client = new FakeSocket();
	const upstream = new FakeSocket();
	const onClosed = vi.fn();
	const session = new LiveProxySession({
		clientSocket: client as unknown as WebSocket,
		upstreamSocket: upstream as unknown as WebSocket,
		preflight: buildPreflight(qwen),
		authorizedAt,
		gatewayToken: "llmgtwy_test",
		requestedModel: qwen ? "qwen-audio-4-live" : "gpt-live-1.2",
		sessionRecordId: "rts_live",
		lease: {
			sessionId: "rts_live",
			organizationId: "org_1",
			apiKeyId: "key_1",
		},
		source: null,
		userAgent: "vitest",
		onClosed,
	});
	const clientSends = (event: Record<string, unknown>) => {
		client.emit("message", Buffer.from(JSON.stringify(event)), false);
	};
	const upstreamSends = (event: Record<string, unknown>) => {
		upstream.emit("message", Buffer.from(JSON.stringify(event)));
	};
	const clientEvents = () =>
		client.sent.map((text) => JSON.parse(text) as Record<string, unknown>);
	const upstreamEvents = () =>
		upstream.sent.map((text) => JSON.parse(text) as Record<string, unknown>);
	const errorCodes = () =>
		clientEvents()
			.filter((event) => event.type === "error")
			.map((event) => (event.error as { code: string }).code);
	return {
		client,
		upstream,
		session,
		onClosed,
		clientSends,
		upstreamSends,
		clientEvents,
		upstreamEvents,
		errorCodes,
	};
}

async function startedSession() {
	const harness = createSession();
	harness.clientSends({
		type: "session.start",
		event_id: "evt_start",
		session: { model: "gpt-live-1.2" },
	});
	await flush();
	harness.upstreamSends({
		type: "session.started",
		session: { id: "live_1", status: "active" },
	});
	await flush();
	return harness;
}

function billedCalls() {
	return vi.mocked(recordLiveUsage).mock.calls.map(([input]) => ({
		seconds: input.usage.seconds,
		increment: input.increment,
		cost: input.totalCost.toString(),
		status: input.status,
	}));
}

describe("LiveProxySession with Qwen-Audio-Live", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	const update = (session: Record<string, unknown>) => ({
		type: "session.update",
		event_id: "evt_1",
		session,
	});

	it("starts with session.update, without a delegation or the gateway's model id", async () => {
		const { clientSends, upstreamSends, upstreamEvents, errorCodes, session } =
			createSession(Date.now(), true);
		clientSends({ type: "session.start", session: {} });
		clientSends(update({ model: "alibaba/qwen-audio-4-live", voice: "xiyu" }));
		clientSends(update({ model: "alpha", delegation: { type: "client" } }));
		clientSends(update({ voice: "zhixia" }));
		await flush();
		upstreamSends({ type: "session.updated", session: { id: "sess_1" } });
		await flush();
		clientSends(update({ instructions: "Be brief." }));
		await flush();
		expect(errorCodes()).toEqual(["session_not_started"]);
		expect(upstreamEvents().map((event) => event.session)).toEqual([
			{ delegation: { type: "none" }, voice: "xiyu" },
			{ delegation: { type: "client" }, model: "alpha" },
			{ delegation: { type: "client" }, voice: "zhixia" },
			{ instructions: "Be brief." },
		]);
		session.shutdown(1000, "test");
	});

	it.each([
		[{ model: "gpt-live-1.2" }, "model_mismatch"],
		[
			{ delegation: { type: "responses", responses: { model: "qwen4-max" } } },
			"unsupported_delegation",
		],
		[{ transport: { type: "rtc", sdp: "offer" } }, "unsupported_transport"],
		[{ transport: { type: "aoq" } }, "unsupported_transport"],
	])("refuses %j", async (config, code) => {
		const { clientSends, upstream, errorCodes, session } = createSession(
			Date.now(),
			true,
		);
		clientSends(update(config));
		await flush();
		expect(errorCodes()).toEqual([code]);
		expect(upstream.sent).toHaveLength(0);
		session.shutdown(1000, "test");
	});

	it("forwards foreground tool results and refuses backend commands", async () => {
		const { clientSends, upstreamEvents, errorCodes, session } = createSession(
			Date.now(),
			true,
		);
		clientSends(update({}));
		clientSends({
			type: "session.item.create",
			item: { type: "function_call_output", call_id: "c1", output: "7" },
		});
		clientSends({ type: "response.item.create" });
		clientSends({ type: "response.create" });
		await flush();
		expect(upstreamEvents().map((event) => event.type)).toEqual([
			"session.update",
			"session.item.create",
		]);
		expect(errorCodes()).toEqual(["unsupported_event", "unsupported_event"]);
		session.shutdown(1000, "test");
	});

	it("bills fractional active and standby seconds once", async () => {
		const { clientSends, upstreamSends, client } = createSession(
			Date.now(),
			true,
		);
		clientSends(update({}));
		await flush();
		upstreamSends({ type: "session.created", session: { id: "sess_1" } });
		for (const usage of [
			{ seconds: 3, active_seconds: 3, paused_seconds: 0 },
			{ seconds: 10.001, active_seconds: 10.001, paused_seconds: 0 },
		]) {
			upstreamSends({ type: "session.usage.updated", usage });
		}
		upstreamSends({
			type: "session.closed",
			usage: { seconds: 15.8, active_seconds: 11.8, paused_seconds: 4 },
		});
		await flush();
		expect(billedCalls().map(({ increment }) => increment)).toEqual([
			{ activeSeconds: 3, pausedSeconds: 0 },
			{ activeSeconds: 7.001, pausedSeconds: 0 },
			{ activeSeconds: 1.799, pausedSeconds: 4 },
		]);
		const total = billedCalls().reduce(
			(sum, call) => sum.plus(call.cost),
			new Decimal(0),
		);
		expect(total.toNumber()).toBeCloseTo(
			new Decimal(11.8)
				.times(2.34)
				.plus(new Decimal(4).times(1.17))
				.dividedBy(3600)
				.toNumber(),
			12,
		);
		expect(client.closed).toHaveLength(1);
	});

	it("forgets the delegation of an update it held back", async () => {
		vi.mocked(authorizeAccount).mockResolvedValueOnce({
			ok: false,
			code: "gate_unavailable",
			message: "try again",
			severity: "transient",
		});
		const { clientSends, upstreamEvents, session } = createSession(
			Date.now() - 10_000,
			true,
		);
		clientSends(update({ delegation: { type: "client" } }));
		clientSends(update({ voice: "xiyu" }));
		await flush();
		expect(upstreamEvents().map((event) => event.session)).toEqual([
			{ delegation: { type: "none" }, voice: "xiyu" },
		]);
		session.shutdown(1000, "test");
	});

	it("bills nothing when the provider left before the first update", async () => {
		const { clientSends, upstream } = createSession(Date.now(), true);
		upstream.readyState = 2;
		clientSends(update({}));
		await flush();
		upstream.emit("close", 1006, Buffer.from(""));
		await flush();
		expect(billedCalls()).toEqual([]);
	});

	it("bills the clock from the first update when the provider drops", async () => {
		const start = Date.now();
		const now = vi.spyOn(Date, "now").mockReturnValue(start);
		try {
			const { clientSends, upstream } = createSession(start, true);
			clientSends(update({}));
			await flush();
			now.mockReturnValue(start + 4000);
			upstream.readyState = 3;
			upstream.emit("close", 1006, Buffer.from(""));
			await flush();
			expect(billedCalls()).toMatchObject([
				{ seconds: 4, status: "estimated" },
			]);
		} finally {
			now.mockRestore();
		}
	});
});

describe("LiveProxySession", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("requires session.start before any other event", async () => {
		const { clientSends, upstream, errorCodes, session } = createSession();
		clientSends({ type: "session.input_audio.append", audio: "AAAA" });
		await flush();
		expect(upstream.sent).toHaveLength(0);
		expect(errorCodes()).toEqual(["session_not_started"]);
		session.shutdown(1000, "test");
	});

	it("pins session.start to the connection's upstream model", async () => {
		const { clientSends, upstreamEvents, session } = createSession();
		clientSends({
			type: "session.start",
			event_id: "evt_start",
			session: { instructions: "Be brief.", delegation: { type: "client" } },
		});
		await flush();
		expect(upstreamEvents()).toEqual([
			{
				type: "session.start",
				event_id: "evt_start",
				session: {
					instructions: "Be brief.",
					delegation: { type: "client" },
					model: "gpt-live-1.2",
				},
			},
		]);
		session.shutdown(1000, "test");
	});

	it.each([
		[{ model: "gpt-live-1.1" }, "model_mismatch"],
		[
			{ delegation: { type: "responses", responses: { model: "gpt-5" } } },
			"unsupported_delegation",
		],
		[{ delegation: { type: "decisions" } }, "unsupported_delegation"],
		[{ triggers: [{ decisions: {} }] }, "unsupported_triggers"],
		[{ store: true }, "unsupported_store"],
	])("rejects session.start with %j", async (config, code) => {
		const { clientSends, upstream, errorCodes, session } = createSession();
		clientSends({ type: "session.start", event_id: "evt", session: config });
		await flush();
		expect(upstream.sent).toHaveLength(0);
		expect(errorCodes()).toEqual([code]);
		session.shutdown(1000, "test");
	});

	it("accepts the provider-pinned model id", async () => {
		const { clientSends, upstream, errorCodes, session } = createSession();
		clientSends({
			type: "session.start",
			session: { model: "openai/gpt-live-1.2" },
		});
		await flush();
		expect(errorCodes()).toEqual([]);
		expect(upstream.sent).toHaveLength(1);
		session.shutdown(1000, "test");
	});

	it("forwards allowed events and refuses unmetered backend commands", async () => {
		const { clientSends, upstreamEvents, errorCodes, session } =
			await startedSession();
		clientSends({ type: "session.input_audio.append", audio: "AAAA" });
		clientSends({ type: "response.create", event_id: "r1" });
		clientSends({ type: "decision.create", event_id: "d1" });
		clientSends({
			type: "session.update",
			session: { delegation: { type: "responses" } },
		});
		await flush();
		expect(upstreamEvents().map((event) => event.type)).toEqual([
			"session.start",
			"session.input_audio.append",
		]);
		expect(errorCodes()).toEqual([
			"unsupported_event",
			"unsupported_event",
			"unsupported_delegation",
		]);
		session.shutdown(1000, "test");
	});

	it("bills each usage increase before forwarding it", async () => {
		const { upstreamSends, clientEvents, session } = await startedSession();
		upstreamSends({ type: "session.usage.updated", usage: { seconds: 14 } });
		upstreamSends({ type: "session.usage.updated", usage: { seconds: 14 } });
		upstreamSends({
			type: "session.usage.updated",
			usage: { seconds: 45, active_seconds: 35, paused_seconds: 10 },
		});
		await flush();
		expect(billedCalls()).toEqual([
			{
				seconds: 14,
				increment: { activeSeconds: 14, pausedSeconds: 0 },
				cost: new Decimal(3).times(14).dividedBy(3600).toString(),
				status: "reported",
			},
			{
				seconds: 45,
				increment: { activeSeconds: 21, pausedSeconds: 10 },
				cost: new Decimal(3)
					.times(21)
					.plus(new Decimal(1.2).times(10))
					.dividedBy(3600)
					.toString(),
				status: "reported",
			},
		]);
		expect(
			clientEvents().filter((event) => event.type === "session.usage.updated"),
		).toHaveLength(3);
		session.shutdown(1000, "test");
	});

	it("closes without forwarding usage it could not bill", async () => {
		vi.mocked(recordLiveUsage).mockRejectedValueOnce(new Error("db down"));
		const { upstreamSends, clientEvents, client } = await startedSession();
		upstreamSends({ type: "session.usage.updated", usage: { seconds: 14 } });
		await flush();
		expect(
			clientEvents().some((event) => event.type === "session.usage.updated"),
		).toBe(false);
		expect(client.closed).toEqual([
			{ code: 1011, reason: "billing_unavailable" },
		]);
		expect(closeRealtimeSessionRecord).toHaveBeenCalledWith(
			"rts_live",
			"error",
			"billing_unavailable",
			expect.anything(),
		);
	});

	it("ends the session when credits run out after a charge", async () => {
		vi.mocked(availableCredits).mockResolvedValueOnce(new Decimal(0));
		const { upstreamSends, upstreamEvents, errorCodes, client } =
			await startedSession();
		upstreamSends({ type: "session.usage.updated", usage: { seconds: 14 } });
		await flush();
		expect(errorCodes()).toEqual(["insufficient_credits"]);
		expect(upstreamEvents().at(-1)?.type).toBe("session.close");
		upstreamSends({ type: "session.closed", usage: { seconds: 15 } });
		await flush();
		expect(billedCalls().map((call) => call.seconds)).toEqual([14, 15]);
		expect(client.closed).toEqual([
			{ code: 1008, reason: "insufficient_credits" },
		]);
	});

	it("ends the session when the key is revoked", async () => {
		vi.mocked(authorizeAccount).mockResolvedValueOnce({
			ok: false,
			code: "api_key_revoked",
			message: "revoked",
			severity: "close",
		});
		const { upstreamSends, upstreamEvents, errorCodes } =
			await startedSession();
		upstreamSends({ type: "session.usage.updated", usage: { seconds: 14 } });
		await flush();
		expect(errorCodes()).toEqual(["api_key_revoked"]);
		expect(upstreamEvents().at(-1)?.type).toBe("session.close");
	});

	it("rechecks the account before content reaches the provider", async () => {
		const { clientSends, upstreamSends, upstreamEvents, errorCodes, client } =
			await startedSession();
		const append = { type: "session.input_audio.append", audio: "AAAA" };
		const start = Date.now();
		const now = vi.spyOn(Date, "now").mockReturnValue(start);
		try {
			clientSends(append);
			clientSends(append);
			await flush();
			expect(authorizeAccount).not.toHaveBeenCalled();

			now.mockReturnValue(start + 10_000);
			clientSends(append);
			clientSends(append);
			await flush();
			expect(authorizeAccount).toHaveBeenCalledOnce();
			expect(upstreamEvents()).toHaveLength(5);

			vi.mocked(authorizeAccount).mockResolvedValueOnce({
				ok: false,
				code: "api_key_revoked",
				message: "refused",
				severity: "close",
			});
			now.mockReturnValue(start + 20_000);
			clientSends(append);
			clientSends(append);
			await flush();
		} finally {
			now.mockRestore();
		}
		expect(errorCodes()).toEqual(["api_key_revoked"]);
		expect(upstreamEvents().slice(5)).toEqual([
			expect.objectContaining({ type: "session.close" }),
		]);
		// What ran until then is still billed.
		upstreamSends({ type: "session.closed", usage: { seconds: 15 } });
		await flush();
		expect(billedCalls().map((call) => call.seconds)).toEqual([15]);
		expect(client.closed).toEqual([{ code: 1008, reason: "api_key_revoked" }]);
	});

	it("does not start a session refused before its first event", async () => {
		const { clientSends, upstream, errorCodes, client } = createSession();
		vi.mocked(authorizeAccount).mockResolvedValueOnce({
			ok: false,
			code: "api_key_revoked",
			message: "refused",
			severity: "close",
		});
		const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
		try {
			clientSends({ type: "session.start" });
			clientSends({ type: "session.start" });
			await flush();
		} finally {
			now.mockRestore();
		}
		expect(upstream.sent).toEqual([]);
		expect(errorCodes()).toEqual(["api_key_revoked"]);
		expect(client.closed).toEqual([{ code: 1008, reason: "api_key_revoked" }]);
	});

	it("rechecks the account for content but not for the client's own close", async () => {
		const closed = await startedSession();
		const continued = await startedSession();
		const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
		try {
			closed.clientSends({ type: "session.close" });
			await flush();
			expect(authorizeAccount).not.toHaveBeenCalled();
			expect(closed.upstreamEvents().at(-1)?.type).toBe("session.close");
			continued.clientSends({
				type: "session.input_audio.append",
				audio: "AAAA",
			});
			await flush();
			expect(authorizeAccount).toHaveBeenCalledOnce();
		} finally {
			now.mockRestore();
		}
		closed.session.shutdown(1000, "test");
		continued.session.shutdown(1000, "test");
	});

	it.each(["session.close", "disconnect", "JSON-escaped close"])(
		"does not let a stalled account check hold back a %s",
		async (way) => {
			const { client, clientSends, upstream, upstreamEvents, session } =
				await startedSession();
			let answer: () => void = () => undefined;
			vi.mocked(authorizeAccount).mockReturnValueOnce(
				new Promise((resolve) => {
					answer = () =>
						resolve({ ok: true, organization: {} } as Awaited<
							ReturnType<typeof authorizeAccount>
						>);
				}),
			);
			const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
			try {
				clientSends({ type: "session.input_audio.append", audio: "AAAA" });
				await flush();
				expect(upstream.sent).toHaveLength(1);
				if (way === "disconnect") {
					client.readyState = 3;
					client.emit("close");
				} else if (way === "JSON-escaped close") {
					client.emit(
						"message",
						Buffer.from('{"type":"session\\u002e\\u0063lose"}'),
						false,
					);
				} else {
					clientSends({ type: "session.close", event_id: "evt_close" });
				}
				await flush();
				expect(upstream.sent).toHaveLength(2);
				expect(upstreamEvents().at(-1)?.type).toBe("session.close");

				// Nothing follows the close once the check answers.
				answer();
				await flush();
				expect(upstream.sent).toHaveLength(2);
			} finally {
				now.mockRestore();
			}
			session.shutdown(1000, "test");
		},
	);

	it.each(["session.close", "disconnect"])(
		"does not start an account check once a %s is queued behind the content",
		async (way) => {
			const { client, clientSends, upstream, upstreamEvents, session } =
				await startedSession();
			vi.mocked(authorizeAccount).mockReturnValueOnce(
				new Promise(() => undefined),
			);
			const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
			try {
				clientSends({ type: "session.input_audio.append", audio: "AAAA" });
				if (way === "disconnect") {
					client.readyState = 3;
					client.emit("close");
				} else {
					clientSends({ type: "session.close", event_id: "evt_close" });
				}
				await flush();
				expect(upstreamEvents().at(-1)?.type).toBe("session.close");
				expect(upstream.sent).toHaveLength(2);
			} finally {
				now.mockRestore();
				vi.mocked(authorizeAccount).mockReset();
				vi.mocked(authorizeAccount).mockResolvedValue({
					ok: true,
					organization: {},
				} as Awaited<ReturnType<typeof authorizeAccount>>);
			}
			session.shutdown(1000, "test");
		},
	);

	it.each([true, false])(
		"lets a session.close cancel a session.start that needs a check (running: %s)",
		async (running) => {
			const { clientSends, upstream, client } = createSession();
			let answer: () => void = () => undefined;
			vi.mocked(authorizeAccount).mockReturnValueOnce(
				new Promise((resolve) => {
					answer = () =>
						resolve({ ok: true, organization: {} } as Awaited<
							ReturnType<typeof authorizeAccount>
						>);
				}),
			);
			const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
			try {
				clientSends({ type: "session.start" });
				if (running) {
					await flush();
				}
				clientSends({ type: "session.input_audio.append", audio: "AAAA" });
				clientSends({ type: "session.close" });
				await flush();
				expect(client.closed).toEqual([
					{ code: 1000, reason: "client_closed" },
				]);
				answer();
				await flush();
				expect(upstream.sent).toEqual([]);
			} finally {
				now.mockRestore();
				vi.mocked(authorizeAccount)
					.mockReset()
					.mockResolvedValue({ ok: true, organization: {} } as Awaited<
						ReturnType<typeof authorizeAccount>
					>);
			}
		},
	);

	it.each(["session.close", "disconnect"])(
		"does not start a session with a %s already behind the start",
		async (end) => {
			const { clientSends, upstream, client } = createSession();
			clientSends({ type: "session.start" });
			clientSends({ type: "session.input_audio.append", audio: "AAAA" });
			if (end === "disconnect") {
				client.emit("close");
			} else {
				clientSends({ type: end });
			}
			await flush();
			expect(upstream.sent).toEqual([]);
			expect(client.sent).toEqual([]);
			expect(client.closed).toHaveLength(1);
		},
	);

	it("ends the connection on a close although no session runs", async () => {
		const { clientSends, upstream, client, errorCodes } = createSession(0);
		vi.mocked(authorizeAccount).mockResolvedValueOnce({
			ok: false,
			code: "gate_unavailable",
			message: "try again",
			severity: "transient",
		});
		clientSends({ type: "session.start" });
		await flush();
		clientSends({ type: "session.close" });
		await flush();
		expect(errorCodes()).toEqual(["gate_unavailable"]);
		expect(upstream.sent).toEqual([]);
		expect(client.closed).toEqual([{ code: 1000, reason: "client_closed" }]);
	});

	it("refuses once when two checks fail together", async () => {
		const { clientSends, upstreamSends, errorCodes, session } =
			await startedSession();
		let noCredits: () => void = () => undefined;
		vi.mocked(availableCredits).mockReturnValueOnce(
			new Promise((resolve) => {
				noCredits = () => resolve(new Decimal(0));
			}),
		);
		upstreamSends({ type: "session.usage.updated", usage: { seconds: 5 } });
		await flush();
		vi.mocked(authorizeAccount).mockResolvedValueOnce({
			ok: false,
			code: "api_key_revoked",
			message: "refused",
			severity: "close",
		});
		const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
		try {
			clientSends({ type: "session.input_audio.append", audio: "AAAA" });
			await flush();
			noCredits();
			await flush();
		} finally {
			now.mockRestore();
		}
		expect(errorCodes()).toEqual(["api_key_revoked"]);
		session.shutdown(1000, "test");
	});

	it("forwards nothing once a refusal overtakes a check that passed", async () => {
		// The refusal may land in any step between the check and the forwarding.
		for (let steps = 0; steps <= 10; steps++) {
			const { clientSends, upstreamSends, upstreamEvents, session } =
				await startedSession();
			let noCredits: () => void = () => undefined;
			vi.mocked(availableCredits).mockReturnValueOnce(
				new Promise((resolve) => {
					noCredits = () => resolve(new Decimal(0));
				}),
			);
			upstreamSends({ type: "session.usage.updated", usage: { seconds: 5 } });
			await flush();
			let pass: () => void = () => undefined;
			vi.mocked(authorizeAccount).mockReturnValueOnce(
				new Promise((resolve) => {
					pass = () =>
						resolve({ ok: true, organization: {} } as Awaited<
							ReturnType<typeof authorizeAccount>
						>);
				}),
			);
			const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
			try {
				clientSends({ type: "session.input_audio.append", audio: "AAAA" });
				await flush();
				pass();
				for (let step = 0; step < steps; step++) {
					await Promise.resolve();
				}
				noCredits();
				await flush();
			} finally {
				now.mockRestore();
			}
			expect(upstreamEvents().at(-1)?.type).toBe("session.close");
			session.shutdown(1000, "test");
		}
	});

	it("checks the first event when connecting took too long", async () => {
		const { clientSends, session } = createSession(Date.now() - 6000);
		clientSends({ type: "session.start" });
		await flush();
		expect(authorizeAccount).toHaveBeenCalledOnce();
		session.shutdown(1000, "test");
	});

	it("rejects an invalid session.start without an account check", async () => {
		const { clientSends, errorCodes, session } = createSession(
			Date.now() - 6000,
		);
		clientSends({ type: "session.start", session: { store: true } });
		await flush();
		expect(errorCodes()).toEqual(["unsupported_store"]);
		expect(authorizeAccount).not.toHaveBeenCalled();
		session.shutdown(1000, "test");
	});

	it.each([
		{
			state: "account",
			fail: () =>
				Promise.resolve({
					ok: false as const,
					code: "gate_unavailable",
					message: "try again",
					severity: "transient" as const,
				}),
		},
		{
			state: "access rules",
			fail: () => Promise.reject(new Error("db down")),
		},
	])(
		"holds back content whose $state cannot be read and checks again",
		async ({ fail }) => {
			const { clientSends, upstreamEvents, clientEvents, client, session } =
				await startedSession();
			vi.mocked(authorizeAccount).mockImplementationOnce(fail);
			const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
			const append = { type: "session.input_audio.append", audio: "AAAA" };
			try {
				clientSends({ ...append, event_id: "evt_held" });
				await flush();
				expect(upstreamEvents()).toHaveLength(1);
				expect(clientEvents().at(-1)).toMatchObject({
					type: "error",
					error: { code: "gate_unavailable" },
				});
				expect(JSON.stringify(clientEvents().at(-1))).toContain("evt_held");
				expect(client.closed).toEqual([]);

				clientSends({ ...append, event_id: "evt_next" });
				await flush();
				expect(authorizeAccount).toHaveBeenCalledTimes(2);
				expect(upstreamEvents().slice(1)).toEqual([
					{ ...append, event_id: "evt_next" },
				]);
			} finally {
				now.mockRestore();
			}
			session.shutdown(1000, "test");
		},
	);

	it.each([
		[{ type: "session.start" }, "session_already_started"],
		[{ type: "response.create" }, "unsupported_event"],
		[{ type: { toString: null, valueOf: null } }, "unsupported_event"],
		[{ type: ["session.update"] }, "unsupported_event"],
		[{ type: "session.update", session: { store: true } }, "unsupported_store"],
	])("rejects %j without an account check", async (event, code) => {
		const { clientSends, clientEvents, session } = await startedSession();
		const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
		try {
			clientSends(event);
			await flush();
			expect(clientEvents().at(-1)).toMatchObject({ error: { code } });
			expect(authorizeAccount).not.toHaveBeenCalled();
		} finally {
			now.mockRestore();
		}
		session.shutdown(1000, "test");
	});

	it("delivers no more model output when a close overtakes the refusal", async () => {
		const { clientSends, upstreamSends, clientEvents } = await startedSession();
		let refuse: () => void = () => undefined;
		vi.mocked(authorizeAccount).mockReturnValueOnce(
			new Promise((resolve) => {
				refuse = () =>
					resolve({
						ok: false,
						code: "api_key_revoked",
						message: "refused",
						severity: "close",
					});
			}),
		);
		const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
		try {
			clientSends({ type: "session.input_audio.append", audio: "AAAA" });
			await flush();
			clientSends({ type: "session.close" });
			refuse();
			await flush();
			upstreamSends({ type: "session.output_audio.delta", delta: "AAAA" });
			upstreamSends({ type: "session.closed", usage: { seconds: 60 } });
			await flush();
		} finally {
			now.mockRestore();
		}
		expect(clientEvents().map(({ type }) => type)).toEqual([
			"session.started",
			"session.closed",
		]);
		expect(billedCalls().at(-1)?.seconds).toBe(60);
	});

	it("ends the session when too much content waits for an account check", async () => {
		const { clientSends, upstream, upstreamEvents, session } =
			await startedSession();
		vi.mocked(authorizeAccount).mockReturnValueOnce(
			new Promise(() => undefined),
		);
		const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
		const audio = "A".repeat(1024 * 1024);
		try {
			for (let sent = 0; sent < 15; sent++) {
				clientSends({ type: "session.input_audio.append", audio });
				await flush();
			}
			expect(upstream.sent).toHaveLength(1);
			clientSends({ type: "session.input_audio.append", audio });
			await flush();
			expect(upstreamEvents().at(-1)?.type).toBe("session.close");
			expect(upstream.sent).toHaveLength(2);
		} finally {
			now.mockRestore();
		}
		session.shutdown(1000, "test");
	});

	it("bounds how many small messages wait for an account check", async () => {
		const { client, upstreamEvents, session } = await startedSession();
		vi.mocked(authorizeAccount).mockReturnValueOnce(
			new Promise(() => undefined),
		);
		const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
		try {
			client.emit(
				"message",
				Buffer.from('{"type":"session.input_audio.mute"}'),
				false,
			);
			await flush();
			for (let sent = 0; sent < 16 * 1024; sent++) {
				client.emit("message", Buffer.alloc(0), false);
			}
			expect(upstreamEvents().at(-1)?.type).toBe("session.close");
		} finally {
			now.mockRestore();
		}
		session.shutdown(1000, "test");
	});

	it("lets one message of the configured size wait for an account check", async () => {
		vi.stubEnv("REALTIME_MAX_MESSAGE_BYTES", String(32 * 1024 * 1024));
		const { clientSends, upstream, session } = await startedSession();
		vi.mocked(authorizeAccount).mockReturnValueOnce(
			new Promise(() => undefined),
		);
		const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
		try {
			const audio = "A".repeat(17 * 1024 * 1024);
			clientSends({ type: "session.input_audio.append", audio });
			await flush();
			clientSends({ type: "session.input_audio.append", audio: "AAAA" });
			await flush();
			expect(authorizeAccount).toHaveBeenCalledOnce();
			expect(upstream.sent).toHaveLength(1);
		} finally {
			now.mockRestore();
			vi.unstubAllEnvs();
		}
		session.shutdown(1000, "test");
	});

	it("lets a small message wait whatever the configured size", async () => {
		vi.stubEnv("REALTIME_MAX_MESSAGE_BYTES", "256");
		const { clientSends, upstream, client, session } = createSession(0);
		try {
			clientSends({ type: "session.start" });
			await flush();
		} finally {
			vi.unstubAllEnvs();
		}
		expect(client.closed).toEqual([]);
		expect(upstream.sent).toHaveLength(1);
		session.shutdown(1000, "test");
	});

	it("counts the recheck interval from when the account was read", async () => {
		const { clientSends, session } = await startedSession();
		const append = { type: "session.input_audio.append", audio: "AAAA" };
		const start = Date.now();
		const now = vi.spyOn(Date, "now").mockReturnValue(start + 6000);
		try {
			vi.mocked(authorizeAccount).mockImplementationOnce(async () => {
				now.mockReturnValue(start + 12_000);
				return { ok: true, organization: {} } as Awaited<
					ReturnType<typeof authorizeAccount>
				>;
			});
			clientSends(append);
			await flush();
			clientSends(append);
			await flush();
			expect(authorizeAccount).toHaveBeenCalledTimes(2);
		} finally {
			now.mockRestore();
		}
		session.shutdown(1000, "test");
	});

	it("delivers no more model output to a refused account but bills it", async () => {
		const { upstreamSends, clientEvents, client } = await startedSession();
		vi.mocked(authorizeAccount).mockResolvedValueOnce({
			ok: false,
			code: "api_key_revoked",
			message: "refused",
			severity: "close",
		});
		upstreamSends({ type: "session.usage.updated", usage: { seconds: 5 } });
		await flush();
		upstreamSends({ type: "session.output_audio.delta", delta: "AAAA" });
		upstreamSends({ type: "session.usage.updated", usage: { seconds: 8 } });
		upstreamSends({ type: "session.closed", usage: { seconds: 9 } });
		await flush();
		expect(clientEvents().map(({ type }) => type)).toEqual([
			"session.started",
			"session.usage.updated",
			"error",
			"session.usage.updated",
			"session.closed",
		]);
		expect(billedCalls().at(-1)?.seconds).toBe(9);
		expect(client.closed).toEqual([{ code: 1008, reason: "api_key_revoked" }]);
	});

	it("closes upstream on client disconnect and bills the final usage", async () => {
		const { client, upstreamSends, upstreamEvents, onClosed } =
			await startedSession();
		client.readyState = 3;
		client.emit("close");
		await flush();
		expect(upstreamEvents().at(-1)?.type).toBe("session.close");
		expect(onClosed).not.toHaveBeenCalled();
		upstreamSends({ type: "session.closed", usage: { seconds: 9 } });
		await flush();
		expect(billedCalls()).toEqual([
			expect.objectContaining({ seconds: 9, status: "reported" }),
		]);
		expect(onClosed).toHaveBeenCalledOnce();
	});

	it("forwards the client's own session.close", async () => {
		const { clientSends, upstreamEvents, upstreamSends, client } =
			await startedSession();
		clientSends({ type: "session.close", event_id: "evt_close" });
		await flush();
		expect(upstreamEvents().at(-1)).toEqual({
			type: "session.close",
			event_id: "evt_close",
		});
		upstreamSends({
			type: "session.closed",
			client_event_id: "evt_close",
			usage: { seconds: 5 },
		});
		await flush();
		expect(client.sent.at(-1)).toContain("session.closed");
		expect(client.closed).toEqual([{ code: 1000, reason: "client_closed" }]);
	});

	it("counts a charge once the credits can be read", async () => {
		vi.mocked(availableCredits).mockResolvedValueOnce(null);
		const { upstreamSends, session } = await startedSession();
		upstreamSends({ type: "session.usage.updated", usage: { seconds: 14 } });
		await flush();
		expect(checkProviderRateLimit).not.toHaveBeenCalled();
		upstreamSends({ type: "session.usage.updated", usage: { seconds: 15 } });
		await flush();
		expect(checkProviderRateLimit).toHaveBeenCalledTimes(2);
		session.shutdown(1000, "test");
	});

	it("reports no refusal once the client has closed the session", async () => {
		const { clientSends, upstreamSends, errorCodes, client } =
			await startedSession();
		let refuse: () => void;
		vi.mocked(authorizeAccount).mockImplementationOnce(
			async () =>
				await new Promise((resolve) => {
					refuse = () =>
						resolve({
							ok: false,
							code: "api_key_revoked",
							message: "revoked",
							severity: "close",
						});
				}),
		);
		upstreamSends({ type: "session.usage.updated", usage: { seconds: 14 } });
		await flush();
		clientSends({ type: "session.close" });
		await flush();
		refuse!();
		await flush();
		expect(errorCodes()).toEqual([]);
		upstreamSends({ type: "session.closed", usage: { seconds: 15 } });
		await flush();
		expect(client.closed).toEqual([{ code: 1000, reason: "client_closed" }]);
	});

	it("bills the unreported tail from the wall clock when the upstream drops", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-12-18T10:00:00Z"));
		const { upstream, upstreamSends, onClosed } = await startedSession();
		upstreamSends({ type: "session.usage.updated", usage: { seconds: 14 } });
		await flush();
		vi.setSystemTime(new Date("2026-12-18T10:00:20.200Z"));
		upstream.readyState = 3;
		upstream.emit("close", 1006, Buffer.from(""));
		await flush();
		expect(billedCalls()).toEqual([
			expect.objectContaining({ seconds: 14, status: "reported" }),
			{
				seconds: 21,
				increment: { activeSeconds: 7, pausedSeconds: 0 },
				cost: new Decimal(3).times(7).dividedBy(3600).toString(),
				status: "estimated",
			},
		]);
		expect(onClosed).toHaveBeenCalledOnce();
	});

	it("bills nothing for a session that never started", async () => {
		const { client, onClosed } = createSession();
		client.readyState = 3;
		client.emit("close");
		await flush();
		expect(recordLiveUsage).not.toHaveBeenCalled();
		expect(onClosed).toHaveBeenCalledOnce();
	});
});
