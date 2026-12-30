import { EventEmitter } from "node:events";

import { Decimal } from "decimal.js";
import { HTTPException } from "hono/http-exception";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
	assertMemberProjectAccess,
	assertApiKeyWithinUsageLimits,
} from "@/lib/api-key-usage-limits.js";
import {
	findApiKeyByToken,
	findOrganizationById,
} from "@/lib/cached-queries.js";
import { assertProviderCompliant } from "@/lib/compliance.js";
import { validateRequestModelAccess } from "@/lib/iam.js";
import { checkProviderRateLimit } from "@/lib/provider-rate-limit.js";

import { logRefusedUrl } from "@llmgateway/actions";
import { logger } from "@llmgateway/logger";
import { REFUSED_URL_MESSAGE, RefusedUrlError } from "@llmgateway/shared";

import {
	closeRealtimeSessionRecord,
	recordRealtimeResponse,
	recordRealtimeTranscription,
} from "./billing.js";
import { prepareRealtimeImageInput } from "./image-input.js";
import { validateRealtimeTools } from "./mcp.js";
import { RealtimeProxySession } from "./session.js";

import type { RealtimeMappingMatch } from "./catalog.js";
import type { RealtimePreflightResult } from "./preflight.js";
import type { WebSocket } from "ws";

vi.mock("./image-input.js", async (importOriginal) => {
	const actual = await importOriginal<{
		prepareRealtimeImageInput: typeof prepareRealtimeImageInput;
	}>();
	return {
		...actual,
		prepareRealtimeImageInput: vi.fn(actual.prepareRealtimeImageInput),
	};
});

vi.mock("./mcp.js", () => ({ validateRealtimeTools: vi.fn(async () => null) }));

vi.mock("@/lib/api-key-usage-limits.js", () => ({
	assertApiKeyWithinUsageLimits: vi.fn(),
	assertMemberProjectAccess: vi.fn(async () => {}),
	assertMemberWithinBudget: vi.fn(async () => {}),
	assertProjectWithinBudget: vi.fn(async () => {}),
}));

vi.mock("@/lib/cached-queries.js", () => ({
	findApiKeyByToken: vi.fn(async () => ({
		id: "key_1",
		status: "active",
		createdBy: "user_1",
	})),
	findOrganizationById: vi.fn(async () => ({
		id: "org_1",
		status: "active",
		credits: "10",
		devPlan: "none",
		chatPlan: "none",
	})),
	findProjectById: vi.fn(async () => ({
		id: "proj_1",
		status: "active",
	})),
}));

vi.mock("@/lib/provider-rate-limit.js", () => ({
	checkProviderRateLimit: vi.fn(async () => ({ allowed: true })),
}));

vi.mock("@/lib/iam.js", () => ({
	validateRequestModelAccess: vi.fn(async () => ({ allowed: true })),
}));

vi.mock("@/lib/compliance.js", () => ({
	assertProviderCompliant: vi.fn(async () => {}),
}));

vi.mock("@llmgateway/db", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	getEffectiveDiscount: vi.fn(async () => ({ discount: 0 })),
}));

vi.mock("./billing.js", () => ({
	closeRealtimeSessionRecord: vi.fn(async () => {}),
	getUnsettledRealtimeOrganizationSpend: vi.fn(async () => new Decimal(0)),
	markRealtimeSessionUpstream: vi.fn(async () => {}),
	recordRealtimeResponse: vi.fn(async () => ({ inserted: true })),
	recordRealtimeTranscription: vi.fn(async () => ({ inserted: true })),
}));

vi.mock("./leases.js", () => ({
	LEASE_HEARTBEAT_INTERVAL_MS: 30_000,
	releaseRealtimeLease: vi.fn(async () => {}),
	renewRealtimeLease: vi.fn(async () => {}),
}));

vi.mock("./preflight.js", () => ({
	getRealtimeCreditBalance: (org: { credits?: string }) =>
		new Decimal(org.credits ?? "0"),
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

const validResponseUsage = {
	total_tokens: 30,
	input_tokens: 20,
	output_tokens: 10,
	input_token_details: {
		text_tokens: 2,
		audio_tokens: 18,
		image_tokens: 0,
		cached_tokens: 0,
		cached_tokens_details: {},
	},
	output_token_details: {
		text_tokens: 4,
		audio_tokens: 6,
	},
};

function buildPreflight(): RealtimePreflightResult {
	return {
		apiKey: { id: "key_1", status: "active", createdBy: "user_1" },
		project: { id: "proj_1", organizationId: "org_1", mode: "api-keys" },
		organization: { id: "org_1", status: "active" },
		match: {
			modelId: "gpt-realtime-2.1-mini",
			modelDef: { id: "gpt-realtime-2.1-mini" },
			mapping: {
				providerId: "openai",
				externalId: "gpt-realtime-2.1-mini",
				inputPrice: "0.6e-6",
				cachedInputPrice: "0.06e-6",
				outputPrice: "2.4e-6",
				inputAudioPrice: "10.0e-6",
				cachedInputAudioPrice: "0.3e-6",
				outputAudioPrice: "20.0e-6",
			},
		},
		providerKey: undefined,
		upstreamToken: "sk-upstream",
		usedApiKeyHash: "hash",
		envVarName: undefined,
		configIndex: 0,
		usedMode: "api-keys",
		allowedTranscriptionModelIds: [
			"gpt-4o-mini-transcribe",
			"gpt-4o-transcribe",
		],
		clientIp: "198.51.100.4",
		safetyIdentifier: "safety",
	} as unknown as RealtimePreflightResult;
}

async function flush(): Promise<void> {
	for (let i = 0; i < 10; i++) {
		await new Promise((resolve) => setImmediate(resolve));
	}
}

function createSession(
	preflightOverrides: Record<string, unknown> = {},
	allowedTranscription: RealtimeMappingMatch | null = null,
	pinned: { instructions?: string | null; voice?: string | null } = {},
) {
	const client = new FakeSocket();
	const upstream = new FakeSocket();
	const session = new RealtimeProxySession({
		clientSocket: client as unknown as WebSocket,
		upstreamSocket: upstream as unknown as WebSocket,
		preflight: {
			...buildPreflight(),
			...preflightOverrides,
		} as RealtimePreflightResult,
		gatewayToken: "llmgtwy_test",
		requestedModel: "openai/gpt-realtime-2.1-mini",
		sessionRecordId: "rts_1",
		lease: { sessionId: "rts_1", organizationId: "org_1", apiKeyId: "key_1" },
		source: "lounge.llmgateway.io",
		userAgent: "vitest",
		allowedTranscription,
		pinnedInstructions: pinned.instructions ?? null,
		pinnedVoice: pinned.voice ?? null,
		onClosed: () => {},
	});
	const clientSends = (event: Record<string, unknown>) => {
		client.emit("message", Buffer.from(JSON.stringify(event)), false);
	};
	const upstreamSends = (event: Record<string, unknown>) => {
		upstream.emit("message", Buffer.from(JSON.stringify(event)));
	};
	return { client, upstream, session, clientSends, upstreamSends };
}

/**
 * Drive the upstream session.created handshake and clear the buffers, so the
 * test starts from a configured session. Generation is held until the gateway's
 * control session.update has been forwarded, so any test sending
 * response.create needs this first.
 */
async function openSession(harness: ReturnType<typeof createSession>) {
	harness.upstreamSends({ type: "session.created", session: { id: "sess_1" } });
	await flush();
	harness.upstream.sent.length = 0;
	harness.client.sent.length = 0;
	return harness;
}

beforeEach(() => {
	vi.clearAllMocks();
});

describe("RealtimeProxySession turn handling", () => {
	it("accepts canonical model ids in session updates", async () => {
		const preflight = buildPreflight();
		const { client, upstream, session, clientSends } = await openSession(
			createSession({
				match: {
					...preflight.match,
					mapping: {
						...preflight.match.mapping,
						externalId: "upstream-deployment",
					},
				},
			}),
		);

		clientSends({
			type: "session.update",
			session: { model: "openai/gpt-realtime-2.1-mini" },
		});
		await flush();

		expect(client.sent).toHaveLength(0);
		expect(upstream.sent).toHaveLength(1);
		const forwarded = JSON.parse(upstream.sent[0]) as {
			session: { model: string };
		};
		expect(forwarded.session.model).toBe("upstream-deployment");

		session.shutdown(1000, "test_done");
	});

	it("canonicalizes model ids in upstream lifecycle events", async () => {
		const allowedTranscription = {
			modelId: "gpt-4o-mini-transcribe",
			mapping: { providerId: "openai" },
		} as unknown as RealtimeMappingMatch;
		const { client, session, upstreamSends } = createSession(
			{},
			allowedTranscription,
		);

		upstreamSends({
			type: "session.created",
			session: {
				id: "sess_1",
				model: "upstream-deployment",
				input_audio_transcription: { model: "upstream-transcription" },
			},
		});
		upstreamSends({
			type: "response.created",
			response: { id: "resp_1", model: "upstream-deployment" },
		});
		await flush();

		const events = client.sent.map((value) => JSON.parse(value));
		expect(events[0].session.model).toBe("openai/gpt-realtime-2.1-mini");
		expect(events[0].session.input_audio_transcription.model).toBe(
			"openai/gpt-4o-mini-transcribe",
		);
		expect(events[1].response.model).toBe("openai/gpt-realtime-2.1-mini");

		session.shutdown(1000, "test_done");
	});

	it("starts the pending auto-response only after a commit-during-response's response.done is billed", async () => {
		const { upstream, session, clientSends, upstreamSends } =
			await openSession(createSession());

		clientSends({ type: "response.create" });
		await flush();
		expect(
			upstream.sent.filter((m) => m.includes("response.create")),
		).toHaveLength(1);

		upstreamSends({ type: "response.created", response: { id: "resp_1" } });
		await flush();

		// Barge-in: the user's next turn commits while resp_1 is still running.
		upstreamSends({ type: "input_audio_buffer.committed", item_id: "item_1" });
		await flush();
		// No second response yet: the in-flight response must finish first.
		expect(
			upstream.sent.filter((m) => m.includes("response.create")),
		).toHaveLength(1);

		upstreamSends({
			type: "response.done",
			response: {
				id: "resp_1",
				status: "cancelled",
				usage: validResponseUsage,
			},
		});
		await flush();

		// The cancelled response was billed...
		expect(recordRealtimeResponse).toHaveBeenCalledTimes(1);
		expect(recordRealtimeResponse).toHaveBeenCalledWith(
			expect.objectContaining({
				responseId: "resp_1",
				responseStatus: "cancelled",
			}),
		);
		// ...and the pending turn then started through the normal gates.
		expect(
			upstream.sent.filter((m) => m.includes("response.create")),
		).toHaveLength(2);

		session.shutdown(1000, "test_done");
	});

	it("does not queue an auto-response for commits when turn detection is disabled", async () => {
		const { upstream, session, clientSends, upstreamSends } =
			await openSession(createSession());

		clientSends({
			type: "session.update",
			session: { type: "realtime", turn_detection: null },
		});
		await flush();

		upstreamSends({ type: "input_audio_buffer.committed", item_id: "item_1" });
		await flush();
		expect(
			upstream.sent.filter((m) => m.includes("response.create")),
		).toHaveLength(0);

		session.shutdown(1000, "test_done");
	});
});

describe("RealtimeProxySession authorization", () => {
	it("closes a blocked organization's session with its reason", async () => {
		const { client, upstream, session, clientSends } =
			await openSession(createSession());
		vi.mocked(findOrganizationById).mockResolvedValueOnce({
			...buildPreflight().organization,
			status: "deleted",
			blockReason: "Sharing or reselling of account access",
		});
		clientSends({ type: "response.create" });
		await flush();
		expect(upstream.sent).toHaveLength(0);
		expect(
			client.sent.some((message) =>
				message.includes("Sharing or reselling of account access"),
			),
		).toBe(true);
		expect(closeRealtimeSessionRecord).toHaveBeenCalledWith(
			"rts_1",
			"closed",
			"organization_unavailable",
			expect.anything(),
		);
		session.shutdown(1000, "test_done");
	});

	it("rejects a transcription model the key's IAM rules do not allow", async () => {
		const { client, upstream, session, clientSends } = await openSession(
			createSession({
				allowedTranscriptionModelIds: ["gpt-4o-mini-transcribe"],
			}),
		);

		clientSends({
			type: "session.update",
			session: {
				type: "realtime",
				audio: { input: { transcription: { model: "gpt-4o-transcribe" } } },
			},
		});
		await flush();

		expect(
			client.sent.some((m) => m.includes("transcription_model_not_allowed")),
		).toBe(true);
		expect(upstream.sent).toHaveLength(0);

		session.shutdown(1000, "test_done");
	});

	it("rejects stored prompt references in session.update and response.create", async () => {
		const { client, upstream, session, clientSends } =
			await openSession(createSession());

		clientSends({
			type: "session.update",
			session: { type: "realtime", prompt: { id: "pmpt_123" } },
		});
		await flush();
		clientSends({
			type: "response.create",
			response: { prompt: { id: "pmpt_123" } },
		});
		await flush();

		expect(
			client.sent.filter((m) => m.includes("prompt_not_supported")),
		).toHaveLength(2);
		expect(upstream.sent).toHaveLength(0);

		session.shutdown(1000, "test_done");
	});

	it("closes the session when IAM revokes model access mid-session", async () => {
		const { client, upstream, clientSends } =
			await openSession(createSession());

		vi.mocked(validateRequestModelAccess).mockResolvedValueOnce({
			allowed: false,
			reason: "Model gpt-realtime-2.1-mini is not in the allowed models list",
		});
		clientSends({ type: "response.create" });
		await flush();

		expect(client.sent.some((m) => m.includes("model_access_denied"))).toBe(
			true,
		);
		expect(upstream.sent).toHaveLength(0);
		expect(closeRealtimeSessionRecord).toHaveBeenCalledWith(
			"rts_1",
			"closed",
			"model_access_denied",
			expect.anything(),
		);
	});

	it("closes the session when team project access is revoked", async () => {
		const { client, upstream, clientSends } =
			await openSession(createSession());

		vi.mocked(assertMemberProjectAccess).mockRejectedValueOnce(
			new HTTPException(403, { message: "Project access has been revoked." }),
		);
		clientSends({ type: "response.create" });
		await flush();

		expect(client.sent.some((m) => m.includes("project_access_revoked"))).toBe(
			true,
		);
		expect(upstream.sent).toHaveLength(0);
		expect(closeRealtimeSessionRecord).toHaveBeenCalledWith(
			"rts_1",
			"closed",
			"project_access_revoked",
			expect.anything(),
		);
	});

	it("refuses the turn but keeps the session while project access cannot be read", async () => {
		const { client, upstream, session, clientSends } =
			await openSession(createSession());

		vi.mocked(assertMemberProjectAccess).mockRejectedValueOnce(
			new HTTPException(503, { message: "Unable to verify project access." }),
		);
		clientSends({ type: "response.create" });
		await flush();

		expect(client.sent.some((m) => m.includes("gate_unavailable"))).toBe(true);
		expect(upstream.sent).toHaveLength(0);
		expect(closeRealtimeSessionRecord).not.toHaveBeenCalled();

		clientSends({ type: "response.create" });
		await flush();
		expect(upstream.sent).toHaveLength(1);
		session.shutdown(1000, "test_done");
	});
});

describe("RealtimeProxySession transcription", () => {
	it("rejects unsupported transcription models in session.update", async () => {
		const { client, upstream, session, clientSends } =
			await openSession(createSession());

		clientSends({
			type: "session.update",
			session: {
				type: "realtime",
				audio: { input: { transcription: { model: "whisper-1" } } },
			},
		});
		await flush();

		expect(
			client.sent.some((m) => m.includes("transcription_model_not_supported")),
		).toBe(true);
		expect(upstream.sent).toHaveLength(0);

		session.shutdown(1000, "test_done");
	});

	it("pins the ASR mapping and rewrites the forwarded model to the upstream id", async () => {
		const { client, upstream, session, clientSends } =
			await openSession(createSession());

		clientSends({
			type: "session.update",
			session: {
				type: "realtime",
				audio: {
					input: {
						transcription: { model: "openai/gpt-4o-mini-transcribe" },
					},
				},
			},
		});
		await flush();

		expect(client.sent).toHaveLength(0);
		expect(upstream.sent).toHaveLength(1);
		const forwarded = JSON.parse(upstream.sent[0]) as {
			session: {
				audio: { input: { transcription: { model: string } } };
			};
		};
		expect(forwarded.session.audio.input.transcription.model).toBe(
			"gpt-4o-mini-transcribe",
		);

		// Changing to another model afterwards is rejected.
		clientSends({
			type: "session.update",
			session: {
				type: "realtime",
				audio: { input: { transcription: { model: "gpt-4o-transcribe" } } },
			},
		});
		await flush();
		expect(
			client.sent.some((m) => m.includes("transcription_model_locked")),
		).toBe(true);

		session.shutdown(1000, "test_done");
	});

	it("drains a disconnect until the pending transcription is billed", async () => {
		const { client, upstream, session, clientSends, upstreamSends } =
			await openSession(createSession());

		clientSends({
			type: "session.update",
			session: {
				type: "realtime",
				turn_detection: null,
				audio: {
					input: {
						transcription: { model: "gpt-4o-mini-transcribe" },
					},
				},
			},
		});
		await flush();

		upstreamSends({ type: "input_audio_buffer.committed", item_id: "item_1" });
		await flush();

		client.emit("close");
		await flush();

		// Still draining: the transcription's billable terminal event is pending.
		expect(closeRealtimeSessionRecord).not.toHaveBeenCalled();
		expect(upstream.readyState).toBe(1);

		upstreamSends({
			type: "conversation.item.input_audio_transcription.completed",
			item_id: "item_1",
			content_index: 0,
			transcript: "hello there",
			usage: {
				type: "tokens",
				total_tokens: 30,
				input_tokens: 20,
				output_tokens: 10,
				input_token_details: { text_tokens: 2, audio_tokens: 18 },
			},
		});
		await flush();

		expect(recordRealtimeTranscription).toHaveBeenCalledTimes(1);
		expect(recordRealtimeTranscription).toHaveBeenCalledWith(
			expect.objectContaining({
				itemId: "item_1",
				contentIndex: 0,
				sessionId: "rts_1",
			}),
		);
		expect(closeRealtimeSessionRecord).toHaveBeenCalledWith(
			"rts_1",
			"closed",
			"client_disconnected",
			expect.anything(),
		);

		session.shutdown(1000, "test_done");
	});

	it("still bills a pending transcription after transcription is disabled", async () => {
		const { upstream, session, clientSends, upstreamSends } =
			await openSession(createSession());

		clientSends({
			type: "session.update",
			session: {
				type: "realtime",
				turn_detection: null,
				audio: {
					input: { transcription: { model: "gpt-4o-mini-transcribe" } },
				},
			},
		});
		await flush();

		upstreamSends({ type: "input_audio_buffer.committed", item_id: "item_1" });
		await flush();

		// Transcription is turned off while item_1's transcription is still pending.
		clientSends({
			type: "session.update",
			session: {
				type: "realtime",
				audio: { input: { transcription: null } },
			},
		});
		await flush();

		upstreamSends({
			type: "conversation.item.input_audio_transcription.completed",
			item_id: "item_1",
			content_index: 0,
			transcript: "hello there",
			usage: {
				type: "tokens",
				total_tokens: 30,
				input_tokens: 20,
				output_tokens: 10,
				input_token_details: { text_tokens: 2, audio_tokens: 18 },
			},
		});
		await flush();

		// The pinned mapping survived the disable, so the tail event is billed
		// instead of killing the session as unbillable.
		expect(recordRealtimeTranscription).toHaveBeenCalledTimes(1);
		expect(closeRealtimeSessionRecord).not.toHaveBeenCalled();

		// Items committed after the disable are no longer billable transcriptions,
		// so they must not hold a disconnect open.
		upstreamSends({ type: "input_audio_buffer.committed", item_id: "item_2" });
		await flush();
		expect(upstream.readyState).toBe(1);

		session.shutdown(1000, "test_done");
		expect(closeRealtimeSessionRecord).toHaveBeenCalledWith(
			"rts_1",
			"closed",
			"test_done",
			expect.anything(),
		);
	});

	it("does not start an auto-response while draining a disconnect", async () => {
		const { client, upstream, session, clientSends, upstreamSends } =
			await openSession(createSession());

		clientSends({
			type: "session.update",
			session: {
				type: "realtime",
				turn_detection: null,
				audio: {
					input: { transcription: { model: "gpt-4o-mini-transcribe" } },
				},
			},
		});
		await flush();

		upstreamSends({ type: "input_audio_buffer.committed", item_id: "item_1" });
		await flush();

		// Auto-response is on again, then the client vanishes while item_1's
		// transcription is still pending, so the session drains.
		clientSends({
			type: "session.update",
			session: {
				type: "realtime",
				audio: { input: { turn_detection: { type: "server_vad" } } },
			},
		});
		await flush();
		client.emit("close");
		await flush();
		expect(closeRealtimeSessionRecord).not.toHaveBeenCalled();

		// Server VAD commits residual audio mid-drain: no new billable generation
		// may start for a client that is already gone.
		upstreamSends({ type: "input_audio_buffer.committed", item_id: "item_2" });
		await flush();
		expect(
			upstream.sent.filter((m) => m.includes('"response.create"')),
		).toHaveLength(0);

		session.shutdown(1000, "test_done");
	});

	it("does not pin transcription when a later field of the same update is rejected", async () => {
		const { client, upstream, session, clientSends } =
			await openSession(createSession());

		clientSends({
			type: "session.update",
			session: {
				type: "realtime",
				audio: {
					input: { transcription: { model: "gpt-4o-mini-transcribe" } },
				},
				prompt: { id: "pmpt_123" },
			},
		});
		await flush();

		expect(client.sent.some((m) => m.includes("prompt_not_supported"))).toBe(
			true,
		);
		expect(upstream.sent).toHaveLength(0);

		// The rejected update was never forwarded, so it must not have pinned an
		// ASR mapping: a different model is still accepted afterwards.
		clientSends({
			type: "session.update",
			session: {
				type: "realtime",
				audio: { input: { transcription: { model: "gpt-4o-transcribe" } } },
			},
		});
		await flush();

		expect(
			client.sent.some((m) => m.includes("transcription_model_locked")),
		).toBe(false);
		expect(upstream.sent).toHaveLength(1);

		session.shutdown(1000, "test_done");
	});

	it("does not track commits as pending when the enabling update was rejected", async () => {
		const { client, session, clientSends, upstreamSends } =
			await openSession(createSession());

		clientSends({
			type: "session.update",
			session: { type: "realtime", turn_detection: null },
		});
		await flush();

		clientSends({
			type: "session.update",
			session: {
				type: "realtime",
				audio: {
					input: { transcription: { model: "gpt-4o-mini-transcribe" } },
				},
				prompt: { id: "pmpt_123" },
			},
		});
		await flush();

		// Transcription was never enabled upstream, so the commit produces no
		// billable transcription event and must not hold a disconnect open.
		upstreamSends({ type: "input_audio_buffer.committed", item_id: "item_1" });
		await flush();
		client.emit("close");
		await flush();

		expect(closeRealtimeSessionRecord).toHaveBeenCalledWith(
			"rts_1",
			"closed",
			"client_disconnected",
			expect.anything(),
		);

		session.shutdown(1000, "test_done");
	});

	it("closes the session when the API key is revoked between transcriptions", async () => {
		const { client, session, clientSends, upstreamSends } =
			await openSession(createSession());

		clientSends({
			type: "session.update",
			session: {
				type: "realtime",
				turn_detection: null,
				audio: {
					input: { transcription: { model: "gpt-4o-mini-transcribe" } },
				},
			},
		});
		await flush();

		vi.mocked(findApiKeyByToken).mockResolvedValueOnce({
			id: "key_1",
			status: "revoked",
			createdBy: "user_1",
		} as unknown as Awaited<ReturnType<typeof findApiKeyByToken>>);
		upstreamSends({
			type: "conversation.item.input_audio_transcription.completed",
			item_id: "item_1",
			content_index: 0,
			transcript: "hello there",
			usage: {
				type: "tokens",
				total_tokens: 30,
				input_tokens: 20,
				output_tokens: 10,
				input_token_details: { text_tokens: 2, audio_tokens: 18 },
			},
		});
		await flush();

		// The transcription itself is still billed, but the session is closed so a
		// revoked key cannot keep producing billable transcriptions.
		expect(recordRealtimeTranscription).toHaveBeenCalledTimes(1);
		expect(client.sent.some((m) => m.includes("api_key_revoked"))).toBe(true);
		expect(closeRealtimeSessionRecord).toHaveBeenCalledWith(
			"rts_1",
			"closed",
			"api_key_revoked",
			expect.anything(),
		);

		session.shutdown(1000, "test_done");
	});

	it("fails closed on duration-based transcription usage", async () => {
		const { session, clientSends, upstreamSends } =
			await openSession(createSession());

		clientSends({
			type: "session.update",
			session: {
				type: "realtime",
				turn_detection: null,
				audio: {
					input: { transcription: { model: "gpt-4o-mini-transcribe" } },
				},
			},
		});
		await flush();

		upstreamSends({
			type: "conversation.item.input_audio_transcription.completed",
			item_id: "item_1",
			content_index: 0,
			transcript: "hello",
			usage: { type: "duration", seconds: 3.2 },
		});
		await flush();

		expect(recordRealtimeTranscription).not.toHaveBeenCalled();
		expect(closeRealtimeSessionRecord).toHaveBeenCalledWith(
			"rts_1",
			"error",
			expect.stringContaining("unpriceable_transcription"),
			expect.anything(),
		);

		session.shutdown(1000, "test_done");
	});
});

describe("RealtimeProxySession transcription sessions", () => {
	const transcriptionMatch = {
		modelId: "gpt-live-transcribe",
		modelDef: { id: "gpt-live-transcribe" },
		mapping: {
			providerId: "openai",
			externalId: "gpt-live-transcribe",
			inputPrice: "0",
			outputPrice: "0",
			inputAudioHourPrice: "1.02",
		},
	} as unknown as RealtimeMappingMatch;

	function createTranscriptionSession() {
		return createSession(
			{
				sessionType: "transcription",
				match: transcriptionMatch,
				allowedTranscriptionModelIds: ["gpt-live-transcribe"],
			},
			transcriptionMatch,
		);
	}

	it("pins the transcription model upstream on session.created and hides the echo", async () => {
		const { client, upstream, session, upstreamSends } =
			createTranscriptionSession();

		upstreamSends({
			type: "session.created",
			session: { id: "sess_1", type: "transcription" },
		});
		upstreamSends({
			type: "session.updated",
			session: { id: "sess_1", type: "transcription" },
		});
		await flush();

		expect(upstream.sent).toHaveLength(1);
		const control = JSON.parse(upstream.sent[0]) as {
			type: string;
			event_id: string;
			session: {
				type: string;
				audio: { input: { transcription: { model: string } } };
			};
		};
		expect(control.type).toBe("session.update");
		expect(control.event_id).toBe("event_lmg_pin_transcription_model");
		expect(control.session.type).toBe("transcription");
		expect(control.session.audio.input.transcription.model).toBe(
			"gpt-live-transcribe",
		);
		// The control echo is suppressed; the created event is forwarded without
		// a realtime session model stamped onto it.
		expect(client.sent).toHaveLength(1);
		const created = JSON.parse(client.sent[0]) as {
			type: string;
			session: { model?: string };
		};
		expect(created.type).toBe("session.created");
		expect(created.session.model).toBeUndefined();

		session.shutdown(1000, "test_done");
	});

	it("rejects response.create", async () => {
		const { client, upstream, session, clientSends } = await openSession(
			createTranscriptionSession(),
		);

		clientSends({ type: "response.create" });
		await flush();

		expect(upstream.sent).toHaveLength(0);
		expect(client.sent.some((m) => m.includes("response_not_supported"))).toBe(
			true,
		);

		session.shutdown(1000, "test_done");
	});

	it("does not start a response for committed audio", async () => {
		const { upstream, session, upstreamSends } = await openSession(
			createTranscriptionSession(),
		);

		upstreamSends({ type: "input_audio_buffer.committed", item_id: "item_1" });
		await flush();

		expect(upstream.sent.some((m) => m.includes("response.create"))).toBe(
			false,
		);

		session.shutdown(1000, "test_done");
	});

	it("bills duration usage against the per-hour audio price", async () => {
		const { client, session, upstreamSends } = await openSession(
			createTranscriptionSession(),
		);

		upstreamSends({ type: "input_audio_buffer.committed", item_id: "item_1" });
		upstreamSends({
			type: "conversation.item.input_audio_transcription.completed",
			item_id: "item_1",
			content_index: 0,
			transcript: "hello",
			usage: { type: "duration", seconds: 90 },
		});
		await flush();

		expect(recordRealtimeTranscription).toHaveBeenCalledTimes(1);
		const input = vi.mocked(recordRealtimeTranscription).mock.calls[0][0];
		expect(input.transcription.modelId).toBe("gpt-live-transcribe");
		expect(input.usage.inputAudioSeconds).toBe(90);
		expect(input.costs.totalCost.toString()).toBe("0.0255");
		expect(input.pricingSnapshot.audioInputHour).toBe("1.02");
		expect(
			client.sent.some((m) =>
				m.includes("input_audio_transcription.completed"),
			),
		).toBe(true);

		session.shutdown(1000, "test_done");
	});

	it("keeps the transcription model locked and forwards other config", async () => {
		const { client, upstream, session, clientSends } = await openSession(
			createTranscriptionSession(),
		);

		clientSends({
			type: "session.update",
			session: {
				type: "transcription",
				audio: { input: { transcription: null } },
			},
		});
		clientSends({
			type: "session.update",
			session: {
				type: "transcription",
				audio: { input: { transcription: { model: "gpt-4o-transcribe" } } },
			},
		});
		await flush();
		expect(
			client.sent.some((m) => m.includes("transcription_model_required")),
		).toBe(true);
		expect(
			client.sent.some((m) => m.includes("transcription_model_locked")),
		).toBe(true);
		expect(upstream.sent).toHaveLength(0);

		clientSends({
			type: "session.update",
			session: {
				type: "transcription",
				audio: {
					input: {
						transcription: {
							model: "openai/gpt-live-transcribe",
							delay: "low",
						},
						turn_detection: null,
					},
				},
			},
		});
		await flush();
		expect(upstream.sent).toHaveLength(1);
		const forwarded = JSON.parse(upstream.sent[0]) as {
			session: {
				audio: {
					input: {
						transcription: { model: string; delay: string };
						turn_detection: null;
					};
				};
			};
		};
		expect(forwarded.session.audio.input.transcription).toEqual({
			model: "gpt-live-transcribe",
			delay: "low",
		});
		expect(forwarded.session.audio.input.turn_detection).toBeNull();

		session.shutdown(1000, "test_done");
	});

	it("commits live-transcribed audio on disconnect and bills it before closing", async () => {
		const { client, upstream, session, upstreamSends } = await openSession(
			createTranscriptionSession(),
		);

		// Streaming ASR emits deltas for audio the client never committed.
		upstreamSends({
			type: "conversation.item.input_audio_transcription.delta",
			item_id: "item_live",
			delta: "Hello",
		});
		await flush();
		client.emit("close");
		await flush();

		// The gateway commits the live buffer and keeps the upstream open.
		expect(
			upstream.sent.some((m) => m.includes("input_audio_buffer.commit")),
		).toBe(true);
		expect(upstream.closed).toHaveLength(0);
		expect(closeRealtimeSessionRecord).not.toHaveBeenCalled();

		upstreamSends({
			type: "input_audio_buffer.committed",
			item_id: "item_live",
		});
		upstreamSends({
			type: "conversation.item.input_audio_transcription.completed",
			item_id: "item_live",
			content_index: 0,
			transcript: "Hello",
			usage: { type: "duration", seconds: 2 },
		});
		await flush();

		expect(recordRealtimeTranscription).toHaveBeenCalledTimes(1);
		expect(closeRealtimeSessionRecord).toHaveBeenCalledWith(
			"rts_1",
			"closed",
			"client_disconnected",
			expect.anything(),
		);

		session.shutdown(1000, "test_done");
	});

	it("drains live-transcribed audio when the client stops answering pings", async () => {
		process.env.REALTIME_PING_INTERVAL_MS = "10";
		try {
			const { client, upstream, session, upstreamSends } = await openSession(
				createTranscriptionSession(),
			);

			upstreamSends({
				type: "conversation.item.input_audio_transcription.delta",
				item_id: "item_live",
				delta: "Hello",
			});
			await flush();
			// The upstream keeps answering pings; the client never does.
			const keepUpstreamAlive = setInterval(() => upstream.emit("pong"), 2);
			try {
				await new Promise((resolve) => setTimeout(resolve, 40));
				await flush();
			} finally {
				clearInterval(keepUpstreamAlive);
			}

			// The client is closed for the ping timeout, but the live buffer is
			// committed and the upstream stays open for its billable tail.
			expect(client.closed).toEqual([{ code: 1011, reason: "ping_timeout" }]);
			expect(
				upstream.sent.some((m) => m.includes("input_audio_buffer.commit")),
			).toBe(true);
			expect(upstream.closed).toHaveLength(0);
			expect(closeRealtimeSessionRecord).not.toHaveBeenCalled();

			upstreamSends({
				type: "input_audio_buffer.committed",
				item_id: "item_live",
			});
			upstreamSends({
				type: "conversation.item.input_audio_transcription.completed",
				item_id: "item_live",
				content_index: 0,
				transcript: "Hello",
				usage: { type: "duration", seconds: 2 },
			});
			await flush();

			expect(recordRealtimeTranscription).toHaveBeenCalledTimes(1);
			expect(closeRealtimeSessionRecord).toHaveBeenCalledWith(
				"rts_1",
				"closed",
				"ping_timeout",
				expect.anything(),
			);

			session.shutdown(1000, "test_done");
		} finally {
			delete process.env.REALTIME_PING_INTERVAL_MS;
		}
	});

	it("commits live-transcribed audio ahead of a client clear", async () => {
		const { upstream, session, clientSends, upstreamSends } = await openSession(
			createTranscriptionSession(),
		);

		upstreamSends({
			type: "conversation.item.input_audio_transcription.delta",
			item_id: "item_live",
			delta: "Hello",
		});
		await flush();
		clientSends({ type: "input_audio_buffer.clear" });
		await flush();

		expect(upstream.sent.map((m) => JSON.parse(m).type)).toEqual([
			"input_audio_buffer.commit",
			"input_audio_buffer.clear",
		]);

		// A clear with nothing live is forwarded as is.
		upstreamSends({
			type: "input_audio_buffer.committed",
			item_id: "item_live",
		});
		upstream.sent.length = 0;
		clientSends({ type: "input_audio_buffer.clear" });
		await flush();
		expect(upstream.sent.map((m) => JSON.parse(m).type)).toEqual([
			"input_audio_buffer.clear",
		]);

		session.shutdown(1000, "test_done");
	});

	it("closes the session when the provider rate limit is exhausted", async () => {
		vi.mocked(checkProviderRateLimit).mockResolvedValueOnce({
			allowed: false,
			rateLimited: true,
			blockedBy: ["rpm"],
			retryAfter: 30,
		} as unknown as Awaited<ReturnType<typeof checkProviderRateLimit>>);
		const { client, session, upstreamSends } = await openSession(
			createTranscriptionSession(),
		);

		upstreamSends({ type: "input_audio_buffer.committed", item_id: "item_1" });
		upstreamSends({
			type: "conversation.item.input_audio_transcription.completed",
			item_id: "item_1",
			content_index: 0,
			transcript: "hello",
			usage: { type: "duration", seconds: 4 },
		});
		await flush();

		expect(checkProviderRateLimit).toHaveBeenCalledWith(
			"org_1",
			"openai",
			"gpt-live-transcribe",
		);
		expect(client.sent.some((m) => m.includes("rate_limit_exceeded"))).toBe(
			true,
		);
		expect(closeRealtimeSessionRecord).toHaveBeenCalledWith(
			"rts_1",
			"closed",
			"rate_limit_exceeded",
			expect.anything(),
		);

		session.shutdown(1000, "test_done");
	});

	it("closes the session when the upstream rejects the model pin", async () => {
		const { session, upstreamSends } = await openSession(
			createTranscriptionSession(),
		);

		upstreamSends({
			type: "error",
			error: {
				type: "invalid_request_error",
				event_id: "event_lmg_pin_transcription_model",
				message: "Unsupported model",
			},
		});
		await flush();

		expect(closeRealtimeSessionRecord).toHaveBeenCalledWith(
			"rts_1",
			"error",
			"transcription_pin_rejected",
			expect.anything(),
		);

		session.shutdown(1000, "test_done");
	});
});

describe("RealtimeProxySession pinned instructions", () => {
	const INSTRUCTIONS = "You are the operator's support agent.";

	it("applies pinned instructions and voice in the control session.update", async () => {
		const { upstream, session, upstreamSends } = createSession({}, null, {
			instructions: INSTRUCTIONS,
			voice: "marin",
		});

		upstreamSends({ type: "session.created", session: { id: "sess_1" } });
		await flush();

		const control = JSON.parse(upstream.sent[0]) as {
			session: {
				instructions: string;
				audio: {
					input: { turn_detection: { create_response: boolean } };
					output: { voice: string };
				};
			};
		};
		expect(control.session.instructions).toBe(INSTRUCTIONS);
		expect(control.session.audio.output.voice).toBe("marin");
		// The auto-response control this message already carried still applies.
		expect(control.session.audio.input.turn_detection.create_response).toBe(
			false,
		);

		session.shutdown(1000, "test_done");
	});

	it("omits instructions from the control update when nothing is pinned", async () => {
		const { upstream, session, upstreamSends } = createSession();

		upstreamSends({ type: "session.created", session: { id: "sess_1" } });
		await flush();

		const control = JSON.parse(upstream.sent[0]) as {
			session: Record<string, unknown>;
		};
		expect(control.session).not.toHaveProperty("instructions");
		expect(control.session.audio).not.toHaveProperty("output");

		session.shutdown(1000, "test_done");
	});

	it("rejects a client session.update that changes instructions", async () => {
		const { client, upstream, session, clientSends } = await openSession(
			createSession({}, null, {
				instructions: INSTRUCTIONS,
			}),
		);

		clientSends({
			type: "session.update",
			session: { type: "realtime", instructions: "You are a pirate." },
		});
		await flush();

		expect(client.sent.some((m) => m.includes("instructions_locked"))).toBe(
			true,
		);
		expect(upstream.sent).toHaveLength(0);

		session.shutdown(1000, "test_done");
	});

	it("rejects per-response instructions that would bypass the lock", async () => {
		const { client, upstream, session, clientSends } = await openSession(
			createSession({}, null, { instructions: INSTRUCTIONS }),
		);

		clientSends({
			type: "response.create",
			response: { instructions: "You are a pirate." },
		});
		await flush();

		expect(client.sent.some((m) => m.includes("instructions_locked"))).toBe(
			true,
		);
		expect(upstream.sent).toHaveLength(0);

		session.shutdown(1000, "test_done");
	});

	it("allows unrelated session updates while instructions are pinned", async () => {
		const { client, upstream, session, clientSends } = await openSession(
			createSession({}, null, {
				instructions: INSTRUCTIONS,
			}),
		);

		clientSends({
			type: "session.update",
			session: { type: "realtime", audio: { output: { voice: "cedar" } } },
		});
		await flush();

		expect(client.sent).toHaveLength(0);
		expect(upstream.sent).toHaveLength(1);

		session.shutdown(1000, "test_done");
	});

	it("leaves instructions to the client when nothing is pinned", async () => {
		const { client, upstream, session, clientSends } =
			await openSession(createSession());

		clientSends({
			type: "session.update",
			session: { type: "realtime", instructions: "client owns this" },
		});
		await flush();

		expect(client.sent).toHaveLength(0);
		expect(upstream.sent).toHaveLength(1);
		expect(upstream.sent[0]).toContain("client owns this");

		session.shutdown(1000, "test_done");
	});

	it("holds generation until the pinned instructions reach the provider", async () => {
		// A client that does not wait for session.created must not be able to
		// generate a turn under the provider's defaults.
		const { upstream, session, clientSends, upstreamSends } = createSession(
			{},
			null,
			{ instructions: INSTRUCTIONS },
		);

		clientSends({ type: "response.create" });
		await flush();
		expect(upstream.sent).toHaveLength(0);

		upstreamSends({ type: "session.created", session: { id: "sess_1" } });
		await flush();

		expect(upstream.sent).toHaveLength(2);
		expect(upstream.sent[0]).toContain(INSTRUCTIONS);
		expect(JSON.parse(upstream.sent[1]).type).toBe("response.create");

		session.shutdown(1000, "test_done");
	});

	it("keeps an early client voice update effective over the pinned default", async () => {
		// Real clients configure on socket open rather than on session.created, so
		// the client's own update must land after the gateway's control update —
		// voice is a default, not a lock.
		const { upstream, session, clientSends, upstreamSends } = createSession(
			{},
			null,
			{ instructions: INSTRUCTIONS, voice: "marin" },
		);

		clientSends({
			type: "session.update",
			session: { type: "realtime", audio: { output: { voice: "cedar" } } },
		});
		await flush();
		expect(upstream.sent).toHaveLength(0);

		upstreamSends({ type: "session.created", session: { id: "sess_1" } });
		await flush();

		expect(upstream.sent).toHaveLength(2);
		const control = JSON.parse(upstream.sent[0]) as {
			session: { instructions: string; audio: { output: { voice: string } } };
		};
		const clientUpdate = JSON.parse(upstream.sent[1]) as {
			session: { audio: { output: { voice: string } } };
		};
		expect(control.session.instructions).toBe(INSTRUCTIONS);
		expect(control.session.audio.output.voice).toBe("marin");
		// The client's choice is applied last, so it is the one in effect.
		expect(clientUpdate.session.audio.output.voice).toBe("cedar");

		session.shutdown(1000, "test_done");
	});

	it("strips pinned instructions from session events echoed to the client", async () => {
		const { client, session, upstreamSends } = createSession({}, null, {
			instructions: INSTRUCTIONS,
		});

		// The provider echoes the whole session state, instructions included.
		upstreamSends({
			type: "session.updated",
			session: { id: "sess_1", instructions: INSTRUCTIONS },
		});
		await flush();

		expect(client.sent.join("")).not.toContain(INSTRUCTIONS);

		session.shutdown(1000, "test_done");
	});
});

describe("RealtimeProxySession duration-billed sessions", () => {
	const xaiUsage = {
		input_tokens: 222,
		input_token_details: { text_tokens: 18, audio_tokens: 204, grok_tokens: 0 },
		output_tokens: 119,
		output_token_details: { text_tokens: 7, audio_tokens: 112, grok_tokens: 0 },
		total_tokens: 341,
		output_audio_seconds: 2.24,
		billable_audio_seconds: 90,
	};

	function createXaiSession() {
		return createSession({
			match: {
				modelId: "grok-voice-3-0",
				modelDef: { id: "grok-voice-3-0" },
				mapping: {
					providerId: "xai",
					externalId: "grok-voice-3.0",
					inputPrice: "0",
					cachedInputPrice: "0",
					outputPrice: "0",
					inputAudioPrice: "0",
					cachedInputAudioPrice: "0",
					outputAudioPrice: "0",
					inputAudioHourPrice: "4.80",
					inputTextItemPrice: "0.004",
					requestPrice: "0",
				},
			},
		});
	}

	it("bills event-level audio seconds and user text items", async () => {
		const { client, upstream, session, clientSends, upstreamSends } =
			await openSession(createXaiSession());

		clientSends({
			type: "conversation.item.create",
			item: {
				type: "message",
				role: "user",
				content: [{ type: "input_text", text: "hi" }],
			},
		});
		clientSends({
			type: "response.create",
			response: {
				input: [
					{
						type: "message",
						role: "user",
						content: [{ type: "input_text", text: "and you?" }],
					},
				],
			},
		});
		await flush();
		expect(
			upstream.sent.filter((m) => m.includes("response.create")),
		).toHaveLength(1);

		upstreamSends({ type: "response.created", response: { id: "resp_1" } });
		upstreamSends({
			type: "response.done",
			response: { id: "resp_1", status: "completed", usage: {} },
			usage: xaiUsage,
		});
		await flush();

		expect(recordRealtimeResponse).toHaveBeenCalledTimes(1);
		const input = vi.mocked(recordRealtimeResponse).mock.calls[0][0];
		// 90 s at $4.80/h = $0.12; 2 text items at $0.004 = $0.008.
		expect(input.costs.audioInputCost.toString()).toBe("0.12");
		expect(input.costs.inputCost.toString()).toBe("0.008");
		expect(input.costs.totalCost.toString()).toBe("0.128");
		expect(input.usage.inputAudioTokens).toBe(204);
		expect(input.pricingSnapshot.audioInputHour).toBe("4.80");
		expect(client.sent.some((m) => m.includes("response.done"))).toBe(true);

		// billable_audio_seconds is a running total: the next report bills only
		// its increase, and text items are billed once.
		clientSends({ type: "response.create" });
		await flush();
		upstreamSends({ type: "response.created", response: { id: "resp_2" } });
		upstreamSends({
			type: "response.done",
			response: { id: "resp_2", status: "completed", usage: {} },
			usage: { ...xaiUsage, billable_audio_seconds: 135 },
		});
		await flush();
		const second = vi.mocked(recordRealtimeResponse).mock.calls[1][0];
		// 45 s at $4.80/h = $0.06.
		expect(second.costs.totalCost.toString()).toBe("0.06");

		session.shutdown(1000, "test_done");
		await flush();
		// Nothing accrued after the last report, so close bills nothing more.
		expect(recordRealtimeResponse).toHaveBeenCalledTimes(2);
	});

	it("bills an audio-seconds-only report without closing the session", async () => {
		const { client, session, clientSends, upstreamSends } =
			await openSession(createXaiSession());

		clientSends({ type: "response.create" });
		await flush();
		upstreamSends({ type: "response.created", response: { id: "resp_1" } });
		upstreamSends({
			type: "response.done",
			response: { id: "resp_1", status: "completed", usage: {} },
			usage: { billable_audio_seconds: 90, output_audio_seconds: 1.26 },
		});
		await flush();

		expect(recordRealtimeResponse).toHaveBeenCalledTimes(1);
		const input = vi.mocked(recordRealtimeResponse).mock.calls[0][0];
		// 90 s at $4.80/h = $0.12, no tokens.
		expect(input.costs.totalCost.toString()).toBe("0.12");
		expect(input.usage.totalTokens).toBe(0);
		expect(client.sent.some((m) => m.includes("response.done"))).toBe(true);
		expect(client.closed).toHaveLength(0);

		session.shutdown(1000, "test_done");
		await flush();
	});

	it("bills unreported session time and text inputs on close", async () => {
		const { session, clientSends } = await openSession(createXaiSession());

		// 3 s of 24 kHz PCM16 sent faster than real time, plus a text item, with
		// no response to report them.
		clientSends({
			type: "input_audio_buffer.append",
			audio: Buffer.alloc(3 * 48_000).toString("base64"),
		});
		clientSends({
			type: "conversation.item.create",
			item: {
				type: "message",
				role: "user",
				content: [{ type: "input_text", text: "hi" }],
			},
		});
		await flush();
		session.shutdown(1000, "client_disconnected");
		await flush();

		expect(recordRealtimeResponse).toHaveBeenCalledTimes(1);
		const input = vi.mocked(recordRealtimeResponse).mock.calls[0][0];
		expect(input.responseId).toBe("unreported-duration");
		// 3 s at $4.80/h = $0.004; 1 text item at $0.004.
		expect(input.costs.audioInputCost.toString()).toBe("0.004");
		expect(input.costs.inputCost.toString()).toBe("0.004");
	});

	it("bills wall-clock time since the last report on close", async () => {
		const now = vi.spyOn(Date, "now");
		try {
			const { session, clientSends, upstreamSends } =
				await openSession(createXaiSession());
			now.mockReturnValue(1_000_000);
			clientSends({ type: "response.create" });
			await flush();
			upstreamSends({ type: "response.created", response: { id: "resp_1" } });
			upstreamSends({
				type: "response.done",
				response: { id: "resp_1", status: "completed", usage: {} },
				usage: { ...xaiUsage, billable_audio_seconds: 4 },
			});
			await flush();

			now.mockReturnValue(1_030_500);
			session.shutdown(1000, "client_disconnected");
			await flush();

			expect(recordRealtimeResponse).toHaveBeenCalledTimes(2);
			const tail = vi.mocked(recordRealtimeResponse).mock.calls[1][0];
			// 30 whole seconds at $4.80/h = $0.04.
			expect(tail.costs.totalCost.toString()).toBe("0.04");
		} finally {
			now.mockRestore();
		}
	});

	it("fails closed when the event carries no usage", async () => {
		const { client, session, clientSends, upstreamSends } =
			await openSession(createXaiSession());

		clientSends({ type: "response.create" });
		await flush();
		upstreamSends({
			type: "response.done",
			response: { id: "resp_1", status: "completed", usage: xaiUsage },
		});
		await flush();

		expect(recordRealtimeResponse).not.toHaveBeenCalled();
		expect(client.closed[0]?.code).toBe(1011);
		session.shutdown(1000, "test_done");
	});

	it("forwards built-in input transcription without billing it", async () => {
		const { client, session, upstreamSends } =
			await openSession(createXaiSession());

		upstreamSends({
			type: "conversation.item.input_audio_transcription.completed",
			item_id: "item_1",
			content_index: 0,
			transcript: "hello",
		});
		await flush();

		expect(recordRealtimeTranscription).not.toHaveBeenCalled();
		expect(client.closed).toHaveLength(0);
		expect(
			client.sent.some((m) =>
				m.includes("input_audio_transcription.completed"),
			),
		).toBe(true);

		session.shutdown(1000, "test_done");
	});

	it("rejects force_message items and idle re-engagement", async () => {
		const { client, upstream, session, clientSends } =
			await openSession(createXaiSession());

		clientSends({
			type: "conversation.item.create",
			item: {
				type: "force_message",
				role: "assistant",
				content: [{ type: "output_text", text: "This call is recorded." }],
			},
		});
		clientSends({
			type: "session.update",
			session: {
				audio: {
					input: {
						turn_detection: { type: "server_vad", idle_timeout_ms: 5000 },
					},
				},
			},
		});
		await flush();

		expect(upstream.sent).toHaveLength(0);
		const codes = client.sent.map(
			(m) => (JSON.parse(m) as { error: { code: string } }).error.code,
		);
		expect(codes).toEqual([
			"item_type_not_supported",
			"idle_timeout_not_supported",
		]);

		session.shutdown(1000, "test_done");
	});
});

describe("realtime ASR session update authorization", () => {
	it.each(["flat", "nested"])(
		"rechecks compliance before forwarding a %s ASR enable and queued audio",
		async (shape) => {
			const { client, upstream, session, clientSends } =
				await openSession(createSession());
			vi.mocked(assertProviderCompliant).mockRejectedValueOnce(
				new HTTPException(403, { message: "ASR compliance denied" }),
			);
			const transcription = { model: "gpt-4o-mini-transcribe" };
			clientSends({
				type: "session.update",
				session:
					shape === "flat"
						? { input_audio_transcription: transcription }
						: { audio: { input: { transcription } } },
			});
			clientSends({ type: "input_audio_buffer.append", audio: "AAAA" });
			await flush();
			expect(
				upstream.sent.some((text) => text.includes("gpt-4o-mini-transcribe")),
			).toBe(false);
			expect(
				upstream.sent.some((text) =>
					text.includes("input_audio_buffer.append"),
				),
			).toBe(false);
			expect(
				client.sent.some((text) => text.includes("compliance_blocked")),
			).toBe(true);
			expect(validateRequestModelAccess).toHaveBeenCalledWith(
				expect.objectContaining({
					requestedModel: "gpt-4o-mini-transcribe",
					clientIp: "198.51.100.4",
				}),
			);
			session.shutdown(1000, "test_done");
		},
	);
});

describe("realtime ASR transition ordering", () => {
	it("holds audio until fresh ASR authorization completes", async () => {
		const { upstream, session, clientSends } =
			await openSession(createSession());
		let authorize: () => void = () => {
			throw new Error("authorization not started");
		};
		const pending = new Promise<void>((resolve) => {
			authorize = resolve;
		});
		vi.mocked(assertProviderCompliant).mockReturnValueOnce(pending);
		clientSends({
			type: "session.update",
			session: {
				input_audio_transcription: { model: "gpt-4o-mini-transcribe" },
			},
		});
		clientSends({ type: "input_audio_buffer.append", audio: "AAAA" });
		await flush();
		expect(upstream.sent).toHaveLength(0);
		authorize();
		await flush();
		expect(
			upstream.sent.map((text) => (JSON.parse(text) as { type: string }).type),
		).toEqual(["session.update", "input_audio_buffer.append"]);
		session.shutdown(1000, "test_done");
	});

	it("rechecks compliance when a pinned ASR model is re-enabled", async () => {
		const { client, upstream, session, clientSends } =
			await openSession(createSession());
		const enable = {
			type: "session.update",
			session: {
				input_audio_transcription: { model: "gpt-4o-mini-transcribe" },
			},
		};
		clientSends(enable);
		await flush();
		clientSends({
			type: "session.update",
			session: { input_audio_transcription: null },
		});
		await flush();
		upstream.sent.length = 0;
		vi.mocked(assertProviderCompliant).mockRejectedValueOnce(
			new HTTPException(403, { message: "ASR compliance revoked" }),
		);
		clientSends(enable);
		await flush();
		expect(upstream.sent).toHaveLength(0);
		expect(
			client.sent.some((text) => text.includes("compliance_blocked")),
		).toBe(true);
		session.shutdown(1000, "test_done");
	});

	it("rechecks IAM before enabling ASR rather than after transcription", async () => {
		const { client, upstream, session, clientSends } =
			await openSession(createSession());
		vi.mocked(validateRequestModelAccess).mockResolvedValueOnce({
			allowed: false,
			reason: "provider/IP access revoked",
		});
		clientSends({
			type: "session.update",
			session: {
				input_audio_transcription: { model: "gpt-4o-mini-transcribe" },
			},
		});
		await flush();
		expect(upstream.sent).toHaveLength(0);
		expect(
			client.sent.some((text) => text.includes("model_access_denied")),
		).toBe(true);
		session.shutdown(1000, "test_done");
	});
});

vi.mock("./turn-denial-log.js", () => ({ logRealtimeTurnDenial: vi.fn() }));

async function openAsrInputSession() {
	const harness = await openSession(createSession());
	harness.clientSends({
		type: "session.update",
		session: {
			turn_detection: null,
			input_audio_transcription: { model: "gpt-4o-mini-transcribe" },
		},
	});
	await flush();
	harness.upstream.sent.length = 0;
	vi.clearAllMocks();
	return harness;
}

describe("realtime new-input authorization", () => {
	beforeEach(() => {
		vi.mocked(assertProviderCompliant).mockReset().mockResolvedValue(undefined);
		vi.mocked(validateRequestModelAccess)
			.mockReset()
			.mockResolvedValue({ allowed: true });
	});
	it.each(["gpt-4o-mini-transcribe", "gpt-realtime-2.1-mini"])(
		"blocks first audio and queued commit after %s is revoked",
		async (modelId) => {
			const { upstream, client, session, clientSends } =
				await openAsrInputSession();
			vi.mocked(validateRequestModelAccess).mockImplementation(
				async ({ requestedModel }) => ({ allowed: requestedModel !== modelId }),
			);
			clientSends({ type: "input_audio_buffer.append", audio: "AAAA" });
			clientSends({ type: "input_audio_buffer.commit" });
			await flush();
			expect(upstream.sent).toHaveLength(0);
			expect(recordRealtimeTranscription).not.toHaveBeenCalled();
			expect(
				client.sent.some((text) => text.includes("model_access_denied")),
			).toBe(true);
			session.shutdown(1000, "test_done");
		},
	);
	it("blocks newly compliance-revoked ASR before any buffered audio leaves", async () => {
		const { upstream, client, session, clientSends } =
			await openAsrInputSession();
		vi.mocked(assertProviderCompliant).mockRejectedValueOnce(
			new HTTPException(403, { message: "ASR provider policy revoked" }),
		);
		clientSends({ type: "input_audio_buffer.append", audio: "AAAA" });
		clientSends({ type: "input_audio_buffer.commit" });
		await flush();
		expect(upstream.sent).toHaveLength(0);
		expect(recordRealtimeTranscription).not.toHaveBeenCalled();
		expect(
			client.sent.some((text) => text.includes("compliance_blocked")),
		).toBe(true);
		session.shutdown(1000, "test_done");
	});
	it.each([
		{
			type: "conversation.item.create",
			item: {
				type: "message",
				role: "user",
				content: [{ type: "input_text", text: "private input" }],
			},
		},
		{
			type: "session.update",
			session: { instructions: "private instructions" },
		},
	])("blocks revoked content before data egress: %j", async (message) => {
		const { upstream, session, clientSends } =
			await openSession(createSession());
		vi.mocked(assertProviderCompliant).mockRejectedValueOnce(
			new HTTPException(403, { message: "provider policy revoked" }),
		);
		clientSends(message);
		await flush();
		expect(upstream.sent).toHaveLength(0);
		session.shutdown(1000, "test_done");
	});
});

describe("realtime audio authorization boundaries", () => {
	beforeEach(() => {
		vi.mocked(assertProviderCompliant).mockReset().mockResolvedValue(undefined);
		vi.mocked(validateRequestModelAccess)
			.mockReset()
			.mockResolvedValue({ allowed: true });
	});
	it("holds queued PCM and commit, checks both mappings once per turn, and ignores stale acknowledgements", async () => {
		const { upstream, session, clientSends, upstreamSends } =
			await openAsrInputSession();
		let authorize: () => void = () => {
			throw new Error("authorization not started");
		};
		vi.mocked(assertProviderCompliant).mockReturnValueOnce(
			new Promise<void>((resolve) => {
				authorize = resolve;
			}),
		);
		const firstTurn = [
			{ type: "input_audio_buffer.append", audio: "AAAA" },
			{ type: "input_audio_buffer.append", audio: "BBBB" },
			{ type: "input_audio_buffer.commit" },
		];
		firstTurn.forEach(clientSends);
		await flush();
		expect(upstream.sent).toHaveLength(0);
		authorize();
		await flush();
		expect(upstream.sent.map((text) => JSON.parse(text) as unknown)).toEqual(
			firstTurn,
		);
		expect(validateRequestModelAccess).toHaveBeenCalledTimes(2);
		clientSends({ type: "input_audio_buffer.append", audio: "CCCC" });
		await flush();
		expect(validateRequestModelAccess).toHaveBeenCalledTimes(4);
		upstreamSends({
			type: "input_audio_buffer.committed",
			item_id: "old-item",
		});
		await flush();
		clientSends({ type: "input_audio_buffer.append", audio: "DDDD" });
		await flush();
		expect(validateRequestModelAccess).toHaveBeenCalledTimes(4);
		clientSends({ type: "input_audio_buffer.clear" });
		clientSends({ type: "input_audio_buffer.append", audio: "EEEE" });
		await flush();
		expect(validateRequestModelAccess).toHaveBeenCalledTimes(6);
		upstreamSends({ type: "input_audio_buffer.cleared" });
		await flush();
		clientSends({ type: "input_audio_buffer.append", audio: "FFFF" });
		await flush();
		expect(validateRequestModelAccess).toHaveBeenCalledTimes(6);
		session.shutdown(1000, "test_done");
	});

	it.each([
		"input_audio_buffer.speech_stopped",
		"input_audio_buffer.committed",
		"input_audio_buffer.cleared",
		"error",
	])("rechecks audio after provider boundary %s", async (type) => {
		const { upstream, session, clientSends, upstreamSends } =
			await openAsrInputSession();
		clientSends({ type: "input_audio_buffer.append", audio: "AAAA" });
		await flush();
		upstreamSends({ type, item_id: "previous-item" });
		await flush();
		upstream.sent.length = 0;
		vi.mocked(assertProviderCompliant).mockRejectedValueOnce(
			new HTTPException(403, { message: "ASR policy revoked" }),
		);
		clientSends({ type: "input_audio_buffer.append", audio: "BBBB" });
		await flush();
		expect(upstream.sent).toHaveLength(0);
		expect(recordRealtimeTranscription).not.toHaveBeenCalled();
		session.shutdown(1000, "test_done");
	});

	it("suppresses queued commit after a transient first-chunk failure and permits a later retry", async () => {
		const { upstream, session, clientSends } = await openAsrInputSession();
		vi.mocked(findApiKeyByToken).mockRejectedValueOnce(
			new Error("account lookup unavailable"),
		);
		clientSends({ type: "input_audio_buffer.append", audio: "AAAA" });
		clientSends({ type: "input_audio_buffer.commit" });
		await flush();
		expect(upstream.sent).toHaveLength(0);
		clientSends({ type: "input_audio_buffer.append", audio: "BBBB" });
		await flush();
		expect(upstream.sent).toEqual([
			JSON.stringify({ type: "input_audio_buffer.append", audio: "BBBB" }),
		]);
		session.shutdown(1000, "test_done");
	});

	it("authorizes a transcription-only session once before first audio", async () => {
		const match = buildPreflight().match;
		const { upstream, session, clientSends } = await openSession(
			createSession({
				sessionType: "transcription",
				match: {
					...match,
					modelId: "gpt-live-transcribe",
					modelDef: { ...match.modelDef, id: "gpt-live-transcribe" },
					mapping: { ...match.mapping, externalId: "gpt-live-transcribe" },
				},
			}),
		);
		vi.clearAllMocks();
		vi.mocked(assertProviderCompliant).mockRejectedValueOnce(
			new HTTPException(403, { message: "transcription policy revoked" }),
		);
		clientSends({ type: "input_audio_buffer.append", audio: "AAAA" });
		clientSends({ type: "input_audio_buffer.commit" });
		await flush();
		expect(upstream.sent).toHaveLength(0);
		expect(validateRequestModelAccess).toHaveBeenCalledTimes(1);
		expect(validateRequestModelAccess).toHaveBeenCalledWith(
			expect.objectContaining({ requestedModel: "gpt-live-transcribe" }),
		);
		session.shutdown(1000, "test_done");
	});
});

describe("realtime unsupported client events", () => {
	it.each([
		{
			type: "transcription_session.update",
			session: { input_audio_transcription: { model: "gpt-4o-transcribe" } },
		},
		{ type: "input_image_buffer.append", image: "private image" },
		{
			type: "unknown_session.update",
			session: { instructions: "private instructions" },
		},
	])(
		"rejects unvalidated protocol events before upstream dispatch: %j",
		async (message) => {
			const { upstream, client, session, clientSends } =
				await openAsrInputSession();
			clientSends(message);
			await flush();
			expect(upstream.sent).toHaveLength(0);
			expect(
				client.sent.some((text) => text.includes("unsupported_client_event")),
			).toBe(true);
			session.shutdown(1000, "test_done");
		},
	);
	it.each([
		"response.cancel",
		"input_audio_buffer.clear",
		"output_audio_buffer.clear",
		"conversation.item.delete",
		"conversation.item.truncate",
	])("preserves the supported control event %s", async (type) => {
		const { upstream, session, clientSends } =
			await openSession(createSession());
		clientSends({ type, item_id: "item-1" });
		await flush();
		expect(upstream.sent).toEqual([
			JSON.stringify({ type, item_id: "item-1" }),
		]);
		session.shutdown(1000, "test_done");
	});
});

describe("realtime private item reads", () => {
	it("rejects retrieval after key revocation before requesting private upstream data", async () => {
		const { upstream, client, session, clientSends } =
			await openSession(createSession());
		vi.mocked(findApiKeyByToken).mockResolvedValueOnce({
			id: "key_1",
			status: "revoked",
			createdBy: "user_1",
		} as unknown as Awaited<ReturnType<typeof findApiKeyByToken>>);
		clientSends({
			type: "conversation.item.retrieve",
			item_id: "private-item",
		});
		await flush();
		expect(upstream.sent).toHaveLength(0);
		expect(client.sent.some((text) => text.includes("api_key_revoked"))).toBe(
			true,
		);
		session.shutdown(1000, "test_done");
	});

	it("rejects retrieval after key expiry even before the worker updates its status", async () => {
		const { upstream, client, session, clientSends } =
			await openSession(createSession());
		const { assertApiKeyWithinUsageLimits: checkExpiry } =
			await vi.importActual<{
				assertApiKeyWithinUsageLimits: typeof assertApiKeyWithinUsageLimits;
			}>("@/lib/api-key-usage-limits.js");
		vi.mocked(findApiKeyByToken).mockResolvedValueOnce({
			id: "key_1",
			status: "active",
			keyType: "user",
			createdBy: "user_1",
			expiresAt: new Date(0),
		} as unknown as Awaited<ReturnType<typeof findApiKeyByToken>>);
		vi.mocked(assertApiKeyWithinUsageLimits).mockImplementationOnce(
			checkExpiry,
		);
		clientSends({
			type: "conversation.item.retrieve",
			item_id: "private-item",
		});
		await flush();
		expect(upstream.sent).toHaveLength(0);
		expect(client.sent.some((text) => text.includes("has expired"))).toBe(true);
		session.shutdown(1000, "test_done");
	});

	it("rejects retrieval after the key creator loses project access", async () => {
		const { upstream, client, session, clientSends } =
			await openSession(createSession());
		vi.mocked(assertMemberProjectAccess).mockRejectedValueOnce(
			new HTTPException(403, { message: "Project access revoked" }),
		);
		clientSends({
			type: "conversation.item.retrieve",
			item_id: "private-item",
		});
		await flush();
		expect(upstream.sent).toHaveLength(0);
		expect(
			client.sent.some((text) => text.includes("project_access_revoked")),
		).toBe(true);
		session.shutdown(1000, "test_done");
	});

	it("allows authorized retrieval without starting generation or authorizing the next audio turn", async () => {
		const { upstream, session, clientSends } =
			await openSession(createSession());
		clientSends({
			type: "conversation.item.retrieve",
			item_id: "private-item",
		});
		await flush();
		expect(upstream.sent).toEqual([
			JSON.stringify({
				type: "conversation.item.retrieve",
				item_id: "private-item",
			}),
		]);
		expect(validateRequestModelAccess).toHaveBeenCalledTimes(1);
		expect(recordRealtimeResponse).not.toHaveBeenCalled();
		expect(recordRealtimeTranscription).not.toHaveBeenCalled();
		clientSends({ type: "input_audio_buffer.append", audio: "AAAA" });
		await flush();
		expect(validateRequestModelAccess).toHaveBeenCalledTimes(2);
		session.shutdown(1000, "test_done");
	});
});

describe("realtime audio recovery after transient authorization failure", () => {
	it.each([false, true])(
		"retries the next PCM chunk without a boundary event (ASR enabled: %s)",
		async (asrEnabled) => {
			const { upstream, client, session, clientSends } = asrEnabled
				? await openAsrInputSession()
				: await openSession(createSession());
			vi.clearAllMocks();
			vi.mocked(findApiKeyByToken).mockRejectedValueOnce(
				new Error("account lookup temporarily unavailable"),
			);
			clientSends({ type: "input_audio_buffer.append", audio: "AAAA" });
			await flush();
			expect(upstream.sent).toHaveLength(0);
			expect(
				client.sent.some((text) => text.includes("gate_unavailable")),
			).toBe(true);
			clientSends({ type: "input_audio_buffer.append", audio: "BBBB" });
			clientSends({ type: "input_audio_buffer.append", audio: "CCCC" });
			await flush();
			expect(upstream.sent.map((text) => JSON.parse(text) as unknown)).toEqual([
				{ type: "input_audio_buffer.append", audio: "BBBB" },
				{ type: "input_audio_buffer.append", audio: "CCCC" },
			]);
			expect(findApiKeyByToken).toHaveBeenCalledTimes(asrEnabled ? 3 : 2);
			expect(validateRequestModelAccess).toHaveBeenCalledTimes(
				asrEnabled ? 2 : 1,
			);
			clientSends({ type: "input_audio_buffer.commit" });
			await flush();
			expect(upstream.sent).toHaveLength(3);
			expect(findApiKeyByToken).toHaveBeenCalledTimes(asrEnabled ? 3 : 2);
			session.shutdown(1000, "test_done");
		},
	);

	it("still latches a nontransient usage denial for subsequent PCM chunks", async () => {
		const { upstream, session, clientSends } = await openAsrInputSession();
		vi.mocked(assertApiKeyWithinUsageLimits).mockImplementationOnce(() => {
			throw new Error("key usage limit denied");
		});
		clientSends({ type: "input_audio_buffer.append", audio: "AAAA" });
		await flush();
		clientSends({ type: "input_audio_buffer.append", audio: "BBBB" });
		await flush();
		expect(upstream.sent).toHaveLength(0);
		expect(findApiKeyByToken).toHaveBeenCalledTimes(1);
		session.shutdown(1000, "test_done");
	});
});
async function testRealtimeImageInput(providerId: string) {
	const preflight = buildPreflight();
	const harness = await openSession(
		createSession({
			match: {
				...preflight.match,
				mapping: {
					...preflight.match.mapping,
					providerId,
					realtime: true,
					vision: true,
					imageInputPrice: "0.8e-6",
					cachedImageInputPrice: "0.08e-6",
				},
			},
		}),
	);
	try {
		const item = {
			type: "message",
			role: "user",
			content: [
				{ type: "input_image", image_url: "data:image/png;base64,aW1hZ2U=" },
			],
		};
		harness.clientSends({ type: "conversation.item.create", item });
		await flush();
		expect(
			harness.upstream.sent.some(
				(event) => JSON.parse(event).type === "conversation.item.create",
			),
		).toBe(true);
		harness.clientSends({
			type: "response.create",
			response: { input: [item] },
		});
		await flush();
		expect(
			harness.upstream.sent.some(
				(event) => JSON.parse(event).type === "response.create",
			),
		).toBe(true);
		harness.upstreamSends({
			type: "response.done",
			response: {
				id: "resp_image",
				status: "completed",
				usage: {
					...validResponseUsage,
					input_token_details: {
						text_tokens: 2,
						audio_tokens: 8,
						image_tokens: 10,
						cached_tokens: 4,
						cached_tokens_details: {
							text_tokens: 0,
							audio_tokens: 0,
							image_tokens: 4,
						},
					},
				},
			},
		});
		await flush();
		const bill = vi.mocked(recordRealtimeResponse).mock.calls.at(-1)?.[0];
		expect(bill?.usage).toMatchObject({
			inputImageTokens: 10,
			cachedImageTokens: 4,
		});
		expect(bill?.costs.imageInputCost.toString()).toBe("0.00000512");
		expect(bill?.costs.totalCost.toString()).toBe("0.00021592");
	} finally {
		harness.session.close(1000, "test_complete");
	}
}

describe("metered realtime image input", () => {
	it.each(["azure", "openai"])(
		"forwards and bills %s inline images",
		testRealtimeImageInput,
	);
});
async function testNativeMcpMetering(providerId: string) {
	const preflight = buildPreflight();
	const harness = await openSession(
		createSession({
			match: {
				...preflight.match,
				mapping: { ...preflight.match.mapping, providerId, realtime: true },
			},
		}),
	);
	try {
		const tools = [
			{
				type: "mcp",
				server_label: "documentation",
				server_url: "https://example.com/mcp",
				require_approval: "always",
				authorization: "test-token",
			},
		];
		harness.clientSends({
			type: "session.update",
			session: { type: "realtime", tools },
		});
		await flush();
		expect(validateRealtimeTools).toHaveBeenCalledWith(
			tools,
			providerId,
			expect.any(AbortSignal),
		);
		expect(
			harness.upstream.sent.some(
				(raw) => JSON.parse(raw).session?.tools?.[0]?.type === "mcp",
			),
		).toBe(true);
		harness.clientSends({ type: "response.create", response: { tools } });
		await flush();
		const mcpItem = {
			id: "mcp_call_test",
			type: "mcp_call",
			name: "docs_search",
			status: "in_progress",
		};
		harness.upstreamSends({
			type: "response.created",
			response: { id: "resp_mcp" },
		});
		harness.upstreamSends({
			type: "response.done",
			response: {
				id: "resp_mcp",
				status: "completed",
				output: [mcpItem],
				usage: validResponseUsage,
			},
		});
		await flush();
		expect(recordRealtimeResponse).toHaveBeenCalledOnce();
		const before = harness.upstream.sent.filter(
			(raw) => JSON.parse(raw).type === "response.create",
		).length;
		harness.clientSends({ type: "response.create" });
		await flush();
		expect(
			harness.upstream.sent.filter(
				(raw) => JSON.parse(raw).type === "response.create",
			),
		).toHaveLength(before);
		expect(
			harness.client.sent.some(
				(raw) => JSON.parse(raw).error?.code === "response_in_flight",
			),
		).toBe(true);
		harness.session.close(1000, "test_complete");
		expect(harness.upstream.readyState).toBe(1);
		harness.upstreamSends({
			type: "response.mcp_call.completed",
			item_id: mcpItem.id,
		});
		await flush();
		expect(harness.upstream.readyState).toBe(3);
	} finally {
		harness.session.close(1000, "test_complete");
	}
}
async function testMcpValidationBeforeEgress() {
	const harness = await openSession(createSession());
	try {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		vi.mocked(validateRealtimeTools).mockImplementationOnce(async () => {
			logRefusedUrl(new RefusedUrlError({ reason: "disallowed address" }));
			return { code: "invalid_mcp_url", message: REFUSED_URL_MESSAGE };
		});
		const before = harness.upstream.sent.length;
		harness.clientSends({
			type: "session.update",
			session: {
				tools: [
					{
						type: "mcp",
						server_label: "private",
						server_url: "https://127.0.0.1/mcp",
					},
				],
			},
		});
		await flush();
		expect(harness.upstream.sent).toHaveLength(before);
		expect(
			harness.client.sent.some(
				(raw) => JSON.parse(raw).error?.code === "invalid_mcp_url",
			),
		).toBe(true);
		expect(warn).toHaveBeenCalledWith("Refused a URL", {
			reason: "disallowed address",
			organizationId: "org_1",
			route: "/v1/realtime",
		});
	} finally {
		harness.session.close(1000, "test_complete");
	}
}

describe("native realtime MCP", () => {
	it.each(["azure", "openai"])(
		"bills %s tool tokens and drains its asynchronous call tail",
		testNativeMcpMetering,
	);
	it(
		"does not forward MCP configuration when its URL validation fails",
		testMcpValidationBeforeEgress,
	);
});
async function testImagesAfterRevocation() {
	const harness = await openSession(createSession());
	try {
		vi.mocked(assertProviderCompliant).mockRejectedValueOnce(
			new HTTPException(403, { message: "policy revoked" }),
		);
		const before = harness.upstream.sent.length;
		harness.clientSends({
			type: "conversation.item.create",
			item: {
				type: "message",
				role: "user",
				content: [
					{ type: "input_image", image_url: "https://example.com/image.png" },
				],
			},
		});
		await flush();
		expect(prepareRealtimeImageInput).not.toHaveBeenCalled();
		expect(harness.upstream.sent).toHaveLength(before);
	} finally {
		harness.session.close(1000, "test_complete");
	}
}
async function testImageDownloadAfterClose() {
	const harness = await openSession(createSession());
	let resolve!: (value: null) => void;
	vi.mocked(prepareRealtimeImageInput).mockReturnValueOnce(
		new Promise<null>((done) => {
			resolve = done;
		}),
	);
	try {
		const before = harness.upstream.sent.length;
		harness.clientSends({
			type: "conversation.item.create",
			item: {
				type: "message",
				role: "user",
				content: [
					{ type: "input_image", image_url: "https://example.com/image.png" },
				],
			},
		});
		await flush();
		expect(prepareRealtimeImageInput).toHaveBeenCalledOnce();
		const signal = vi.mocked(prepareRealtimeImageInput).mock.calls[0]?.[2];
		harness.session.close(1000, "test_complete");
		expect(signal?.aborted).toBe(true);
		resolve(null);
		await flush();
		expect(harness.upstream.sent).toHaveLength(before);
	} finally {
		resolve(null);
		harness.session.close(1000, "test_complete");
	}
}
async function testMcpApprovalAfterRevocation() {
	const harness = await openSession(createSession());
	try {
		vi.mocked(assertProviderCompliant).mockRejectedValueOnce(
			new HTTPException(403, { message: "policy revoked" }),
		);
		const before = harness.upstream.sent.length;
		harness.clientSends({
			type: "conversation.item.create",
			item: {
				type: "mcp_approval_response",
				approval_request_id: "approval_test",
				approve: true,
			},
		});
		await flush();
		expect(harness.upstream.sent).toHaveLength(before);
	} finally {
		harness.session.close(1000, "test_complete");
	}
}

it(
	"does not download image URLs after content authorization is revoked",
	testImagesAfterRevocation,
);
it(
	"does not forward a late image download after session close",
	testImageDownloadAfterClose,
);
it(
	"does not approve MCP calls after content authorization is revoked",
	testMcpApprovalAfterRevocation,
);
async function testUnstartedMcpCallAfterTerminalResponse(status: string) {
	const harness = await openSession(createSession());
	try {
		harness.clientSends({ type: "response.create" });
		await flush();
		const item = {
			id: "mcp_partial_test",
			type: "mcp_call",
			name: "docs_search",
			arguments: "{",
		};
		harness.upstreamSends({
			type: "response.created",
			response: { id: "resp_partial_mcp" },
		});
		harness.upstreamSends({ type: "response.output_item.added", item });
		harness.upstreamSends({
			type: "response.done",
			response: {
				id: "resp_partial_mcp",
				status,
				output: [item],
				usage: validResponseUsage,
			},
		});
		await flush();
		const before = harness.upstream.sent.filter(
			(raw) => JSON.parse(raw).type === "response.create",
		).length;
		harness.clientSends({ type: "response.create" });
		await flush();
		expect(
			harness.upstream.sent.filter(
				(raw) => JSON.parse(raw).type === "response.create",
			),
		).toHaveLength(before + 1);
	} finally {
		harness.session.close(1000, "test_complete");
	}
}

it.each(["cancelled", "failed", "incomplete"])(
	"does not deadlock on a %s response with an unstarted MCP call",
	testUnstartedMcpCallAfterTerminalResponse,
);
async function testSettledMcpOutputAfterCancellation() {
	const harness = await openSession(createSession());
	try {
		harness.clientSends({ type: "response.create" });
		await flush();
		const item = {
			id: "mcp_settled_test",
			type: "mcp_call",
			status: "completed",
		};
		harness.upstreamSends({
			type: "response.created",
			response: { id: "resp_settled_mcp" },
		});
		harness.upstreamSends({
			type: "response.mcp_call.in_progress",
			item_id: item.id,
		});
		harness.upstreamSends({
			type: "response.done",
			response: {
				id: "resp_settled_mcp",
				status: "cancelled",
				output: [item],
				usage: validResponseUsage,
			},
		});
		await flush();
		const before = harness.upstream.sent.filter(
			(raw) => JSON.parse(raw).type === "response.create",
		).length;
		harness.clientSends({ type: "response.create" });
		await flush();
		expect(
			harness.upstream.sent.filter(
				(raw) => JSON.parse(raw).type === "response.create",
			),
		).toHaveLength(before + 1);
	} finally {
		harness.session.close(1000, "test_complete");
	}
}

it(
	"reconciles settled MCP output after a cancelled response",
	testSettledMcpOutputAfterCancellation,
);
