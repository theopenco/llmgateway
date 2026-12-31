import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createAdaptorServer } from "@hono/node-server";
import { Decimal } from "decimal.js";
import "dotenv/config";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "vitest";
import { WebSocket } from "ws";

import {
	beforeAllHook,
	beforeEachHook,
	getTestOptions,
	liveModels,
	logMode,
} from "@/chat-helpers.e2e.js";

import { db, desc, eq, tables } from "@llmgateway/db";
import { getRegionScopedProviderEnvValue } from "@llmgateway/models";

import { app } from "./app.js";
import { attachRealtimeServer } from "./realtime/server.js";

import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// 24 kHz mono PCM16, matching the default Live audio format.
const FIXTURE_AUDIO_PATH = path.join(
	__dirname,
	"test-fixtures",
	"test-audio.wav",
);
const CHUNK_MS = 100;
const BYTES_PER_CHUNK = (24_000 * 2 * CHUNK_MS) / 1000;

/** Every 1.5th sample, for providers that take 16 kHz input. */
function to16kHz(pcm: Buffer): Buffer {
	const out = Buffer.alloc(Math.floor(pcm.length / 6) * 4);
	for (let i = 0; i < out.length / 2; i++) {
		out.writeInt16LE(pcm.readInt16LE(Math.floor(i * 1.5) * 2), i * 2);
	}
	return out;
}

// Live reports cumulative usage about every 15 seconds; stream past that.
const STREAM_MS = 18_000;

function readWavPcm(file: string): Buffer {
	const wav = fs.readFileSync(file);
	let offset = 12;
	while (offset + 8 <= wav.length) {
		const id = wav.toString("ascii", offset, offset + 4);
		const size = wav.readUInt32LE(offset + 4);
		if (id === "data") {
			return wav.subarray(offset + 8, offset + 8 + size);
		}
		offset += 8 + size + (size % 2);
	}
	throw new Error("fixture has no data chunk");
}

/**
 * GPT-Live and Qwen-Audio-Live sessions over the /v1/live/sessions WebSocket against the real
 * provider: spoken input, a cumulative usage update and the final
 * session.closed, each increase billed to its own log row.
 */
describe("e2e live sessions", () => {
	let server: Server;
	let port: number;
	let realtime: ReturnType<typeof attachRealtimeServer>;

	beforeAll(async () => {
		await beforeAllHook();
		server = createAdaptorServer({ fetch: app.fetch }) as Server;
		realtime = attachRealtimeServer(server);
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		port = (server.address() as AddressInfo).port;
	});
	beforeEach(beforeEachHook);
	afterAll(async () => {
		realtime?.closeAll(1001, "test_teardown");
		await new Promise<void>((resolve) => server?.close(() => resolve()));
	});

	test("empty", () => {
		expect(true).toBe(true);
	});

	test.each(liveModels)(
		"live session $model",
		getTestOptions(),
		async ({ model, provider, originalModel }) => {
			const isQwen = provider.providerId === "alibaba";
			if (isQwen) {
				// The seeded key names the Frankfurt workspace; Live runs in Singapore.
				await db
					.update(tables.providerKey)
					.set({
						options: {
							alibaba_workspace_id: getRegionScopedProviderEnvValue(
								"alibaba",
								"workspaceId",
								"singapore",
							),
						},
					})
					.where(eq(tables.providerKey.provider, "alibaba"));
				await beforeEachHook();
			}
			const fixture = readWavPcm(FIXTURE_AUDIO_PATH);
			const speech = isQwen ? to16kHz(fixture) : fixture;
			const chunkBytes = isQwen ? (BYTES_PER_CHUNK / 3) * 2 : BYTES_PER_CHUNK;
			const events: Record<string, unknown>[] = [];
			const ws = new WebSocket(
				`ws://127.0.0.1:${port}/v1/live/sessions?model=${encodeURIComponent(model)}`,
				{ headers: { Authorization: "Bearer real-token" } },
			);

			const closedEvent = await new Promise<Record<string, unknown>>(
				(resolve, reject) => {
					let streamer: NodeJS.Timeout | undefined;
					const fail = (error: Error) => {
						clearInterval(streamer);
						clearTimeout(timer);
						reject(error);
					};
					const timer = setTimeout(
						() =>
							fail(
								new Error(
									`timed out; events: ${events.map((e) => e.type).join(",")}`,
								),
							),
						60_000,
					);
					ws.on("unexpected-response", (_req, res) => {
						let body = "";
						res.on("data", (chunk) => (body += chunk));
						res.on("end", () =>
							fail(new Error(`upgrade rejected ${res.statusCode}: ${body}`)),
						);
					});
					ws.on("error", fail);
					ws.on("open", () => {
						ws.send(
							JSON.stringify({
								type: isQwen ? "session.update" : "session.start",
								event_id: "evt_start",
								session: {
									model,
									instructions: "Answer in one short sentence.",
									...(isQwen
										? { voice: provider.supportedVoices?.[0] }
										: {
												audio: {
													format: { type: "audio/pcm", rate: 24000 },
													output: { voice: "marin" },
												},
											}),
								},
							}),
						);
					});
					ws.on("message", (data) => {
						const event = JSON.parse(data.toString()) as Record<
							string,
							unknown
						>;
						if (event.type !== "session.output_audio.delta") {
							events.push(event);
							if (logMode) {
								console.log("live event:", JSON.stringify(event));
							}
						}
						if (event.type === "error") {
							fail(new Error(`session error: ${JSON.stringify(event)}`));
							return;
						}
						if (
							event.type === (isQwen ? "session.updated" : "session.started")
						) {
							let offset = 0;
							const startedAt = Date.now();
							streamer = setInterval(() => {
								const chunk =
									offset < speech.length
										? speech.subarray(offset, offset + chunkBytes)
										: Buffer.alloc(chunkBytes);
								offset += chunkBytes;
								ws.send(
									JSON.stringify({
										type: "session.input_audio.append",
										audio: chunk.toString("base64"),
									}),
								);
								if (Date.now() - startedAt >= STREAM_MS) {
									clearInterval(streamer);
									ws.send(
										JSON.stringify({
											type: "session.close",
											event_id: "evt_close",
										}),
									);
								}
							}, CHUNK_MS);
						}
						if (event.type === "session.closed") {
							clearTimeout(timer);
							resolve(event);
						}
					});
				},
			);

			const closed = new Promise<void>((resolve) =>
				ws.on("close", () => resolve()),
			);
			ws.close();
			await closed;

			const started = events.find(
				(e) => e.type === (isQwen ? "session.created" : "session.started"),
			);
			expect((started?.session as { model?: string }).model).toBe(
				provider.externalId,
			);
			expect(events.some((e) => e.type === "session.usage.updated")).toBe(true);
			expect(
				events.some((e) => e.type === "session.output_transcript.delta"),
			).toBe(true);
			const finalSeconds = (closedEvent.usage as { seconds: number }).seconds;
			expect(finalSeconds).toBeGreaterThan(0);

			const [session] = await db
				.select({ id: tables.realtimeSession.id })
				.from(tables.realtimeSession)
				.where(eq(tables.realtimeSession.requestedModel, model))
				.orderBy(desc(tables.realtimeSession.createdAt))
				.limit(1);
			expect(session).toBeDefined();
			const rows = await db
				.select({
					billingCost: tables.log.billingCost,
					usedModel: tables.log.usedModel,
					duration: tables.log.duration,
					realtimeUsage: tables.log.realtimeUsage,
				})
				.from(tables.log)
				.where(eq(tables.log.realtimeSessionId, session!.id));
			expect(rows.length).toBeGreaterThanOrEqual(2);
			let billedSeconds = 0;
			let billed = new Decimal(0);
			for (const row of rows) {
				expect(row.usedModel).toBe(`${provider.providerId}/${originalModel}`);
				expect(row.realtimeUsage?.status).toBe("reported");
				billedSeconds += row.duration / 1000;
				billed = billed.plus(row.billingCost ?? "0");
			}
			// Every reported second billed exactly once at the active rate.
			expect(billedSeconds).toBeCloseTo(finalSeconds, 6);
			expect(billed.toNumber()).toBeCloseTo(
				new Decimal(provider.inputAudioHourPrice!)
					.times(finalSeconds)
					.dividedBy(3600)
					.toNumber(),
				12,
			);
		},
	);
});
