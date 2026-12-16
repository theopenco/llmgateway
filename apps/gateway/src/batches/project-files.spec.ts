import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/app.js";
import { reportTrackedKeyError, resetKeyHealth } from "@/lib/api-key-health.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import {
	clearCache,
	waitForLogByRequestId,
} from "@/test-utils/test-helpers.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, eq, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

const DATA = "name,count\npear,7\nplum,2\n";
const providerToken = ["sk", "sandbox", "test"].join("-");
const code = "print(sum(row['count'] for row in rows))";
const logs = [{ type: "logs", logs: "9\n" }];

function auth(key = "owner", ip = "192.0.2.2") {
	return {
		Authorization: `Bearer sandbox-${key}`,
		"x-client-ip": ip,
		"x-forwarded-for": "198.51.100.1",
	};
}

async function upload(
	text = DATA,
	filename = "fruit.csv",
	purpose = "user_data",
) {
	const body = new FormData();
	body.set("purpose", purpose);
	body.set("file", new File([text], filename));
	return await app.request("/v1/files", {
		method: "POST",
		headers: auth(),
		body,
	});
}

async function fileId(filename = "fruit.csv") {
	const response = await upload(DATA, filename);
	expect(response.status, await response.clone().text()).toBe(200);
	return (await response.json()).id as string;
}

function files(suffix: string, key = "owner", method = "GET") {
	return app.request(`/v1/files${suffix}`, { headers: auth(key), method });
}

function run(
	ids: string[],
	overrides: Record<string, unknown> = {},
	headers = auth(),
) {
	return app.request("/v1/responses", {
		method: "POST",
		headers: { ...headers, "Content-Type": "application/json" },
		body: JSON.stringify({
			model: "openai/gpt-5.4",
			input: "Use Python to sum the counts in fruit.csv.",
			store: false,
			tools: [
				{
					type: "code_interpreter",
					container: { type: "auto", file_ids: ids },
				},
			],
			tool_choice: "required",
			...overrides,
		}),
	});
}

describe("project sandbox files", () => {
	const harness = createGatewayApiTestHarness();
	const requests: string[] = [];
	const credentialMatches: boolean[] = [];
	const mounts: File[] = [];
	const bodies: unknown[] = [];
	const setupDeadline = new AbortController();
	let failure:
		"upload" | "timeout" | "inference" | "network" | "cleanup" | undefined;
	let cancelled: boolean;
	let container: string;

	beforeEach(async () => {
		requests.length =
			credentialMatches.length =
			mounts.length =
			bodies.length =
				0;
		failure = undefined;
		cancelled = false;
		vi.stubEnv("CLIENT_IP_HEADER", "x-client-ip");
		vi.stubEnv("GATEWAY_SANDBOX_FILES_ENABLED", "true");
		vi.stubGlobal(
			"fetch",
			async (input: string | URL | Request, init: RequestInit) => {
				const url = new URL(input instanceof Request ? input.url : input);
				requests.push(`${init.method} ${url.pathname}`);
				credentialMatches.push(
					url.origin === "https://api.openai.com" &&
						init.redirect === "error" &&
						!!init.signal &&
						new Headers(init.headers).get("authorization") ===
							`Bearer ${providerToken}`,
				);
				if (url.pathname === "/v1/containers") {
					resetKeyHealth();
					container = `cntr_${requests.length}`;
					bodies.push(JSON.parse(String(init.body)));
					return Response.json({ id: container });
				}
				if (
					url.pathname === `/v1/containers/${container}/files` &&
					init.body instanceof FormData
				) {
					const file = init.body.get("file");
					if (file instanceof File) {
						mounts.push(file);
						if (failure === "timeout") {
							return new Response(
								new ReadableStream({
									cancel: () => {
										cancelled = true;
									},
								}),
							);
						}
						return Response.json({
							object: "container.file",
							bytes: file.size,
							container_id: failure === "upload" ? "cntr_wrong" : container,
						});
					}
				}
				if (url.pathname === "/v1/responses") {
					const request = JSON.parse(String(init.body));
					bodies.push(request);
					if (failure === "network") {
						setupDeadline.abort(
							new DOMException("Setup timeout", "TimeoutError"),
						);
						throw new Error("sensitive provider detail");
					}
					if (failure === "inference") {
						return Response.json(
							{ error: { message: "sensitive provider detail" } },
							{ status: 500 },
						);
					}
					return Response.json({
						id: "resp_test",
						object: "response",
						model: "gpt-5.4",
						status: "completed",
						output: [
							{
								type: "code_interpreter_call",
								id: "ci_test",
								status: "completed",
								container_id: container,
								code,
								outputs: request.include?.includes(
									"code_interpreter_call.outputs",
								)
									? [
											...logs,
											{ type: "image", url: "https://example.com" },
											{ type: "logs", logs: "a".repeat(65537) },
											...Array(13).fill(null),
											{ type: "logs", logs: "outside limit" },
										]
									: null,
							},
							{
								type: "message",
								id: "msg_test",
								role: "assistant",
								content: [{ type: "output_text", text: "9" }],
							},
						],
						usage: {
							input_tokens: 127,
							output_tokens: 25,
							total_tokens: 152,
							output_tokens_details: { reasoning_tokens: 12 },
						},
					});
				}
				if (
					init.method === "DELETE" &&
					url.pathname === `/v1/containers/${container}`
				) {
					return new Response(null, {
						status: failure === "cleanup" ? 500 : 204,
					});
				}
				throw new Error("Unexpected upstream request");
			},
		);
		await db.insert(tables.project).values({
			id: "other-project",
			organizationId: "org-id",
			name: "Other project",
			mode: "api-keys",
		});
		await db.insert(tables.apiKey).values(
			["owner", "peer", "other"].map((id) => ({
				id,
				...hashApiKeyForStorage(`sandbox-${id}`),
				projectId: id === "other" ? "other-project" : "project-id",
				description: "Sandbox test",
				createdBy: "user-id",
			})),
		);
		await db.insert(tables.providerKey).values([
			{
				id: "alternate-provider",
				organizationId: "org-id",
				provider: "openai",
				sortOrder: 0,
				...encryptProviderKeyForStorage(
					["sk", "alternate", "test"].join("-"),
					"alternate-provider",
					"org-id",
				),
			},
			{
				sortOrder: 1,
				id: "sandbox-provider",
				organizationId: "org-id",
				provider: "openai",
				...encryptProviderKeyForStorage(
					providerToken,
					"sandbox-provider",
					"org-id",
				),
			},
		]);
	});

	afterEach(() => {
		resetKeyHealth();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
	});

	test("shares encrypted uploads only with the project, never the batch processor", async () => {
		const id = await fileId();
		const file = await (await files(`/${id}`, "peer")).json();
		expect(file).toMatchObject({
			id,
			purpose: "user_data",
			filename: "fruit.csv",
			bytes: Buffer.byteLength(DATA),
		});
		expect(file.expires_at - file.created_at).toBe(86400);
		const [stored] = await db
			.select()
			.from(tables.batchFile)
			.where(eq(tables.batchFile.id, id));
		expect(stored.content).not.toContain(DATA);
		expect(
			(await (await files("?purpose=user_data", "peer")).json()).data,
		).toEqual([file]);
		expect((await (await files("?purpose=batch")).json()).data).toEqual([]);
		const download = await files(`/${id}/content`, "peer");
		expect(download.headers.get("content-disposition")).toBe(
			'attachment; filename="fruit.csv"',
		);
		expect(download.headers.get("x-content-type-options")).toBe("nosniff");
		expect(download.headers.get("cache-control")).toContain("no-store");
		expect(await download.text()).toBe(DATA);
		expect((await (await files("", "other")).json()).data).toEqual([]);
		expect((await files(`/${id}`, "other")).status).toBe(404);
		expect((await files(`/${id}/content`, "other")).status).toBe(404);
		expect((await files(`/${id}`, "other", "DELETE")).status).toBe(404);
		expect((await run([id], {}, auth("other"))).status).toBe(404);
		const batch = await app.request("/v1/batches", {
			method: "POST",
			headers: { ...auth(), "content-type": "application/json" },
			body: JSON.stringify({
				endpoint: "/v1/chat/completions",
				input_file_id: id,
				completion_window: "24h",
			}),
		});
		expect(batch.status).toBe(400);
		expect((await files(`/${id}`, "peer", "DELETE")).status).toBe(200);
		expect((await files(`/${id}/content`)).status).toBe(404);
		expect((await run([id])).status).toBe(404);
		expect(requests).toEqual([]);
	});

	test("mounts the same files in fresh containers, preserving IP, credential, usage and cleanup", async () => {
		await db.insert(tables.apiKeyIamRule).values({
			id: "sandbox-allow",
			apiKeyId: "peer",
			ruleType: "allow_ip_cidrs",
			ruleValue: { ipCidrs: ["192.0.2.0/24"] },
			status: "active",
		});
		const ids = [await fileId(), await fileId("other.txt")];
		expect((await run(ids, {}, auth("peer", "198.51.100.1"))).status).toBe(403);
		expect(requests).toEqual([]);
		for (const index of [0, 1]) {
			if (index) {
				failure = "cleanup";
			}
			reportTrackedKeyError("alternate-provider", 401);
			const response = await run(
				ids,
				index ? {} : { include: ["code_interpreter_call.outputs"] },
				auth("peer"),
			);
			expect(response.status, await response.clone().text()).toBe(200);
			const result = await response.json();
			expect(result.output[0]).toEqual({
				id: "ci_test",
				type: "code_interpreter_call",
				status: "completed",
				code,
				outputs: index ? null : logs,
			});
			expect(result.output.at(-1).content[0].text).toBe("9");
			expect(result.usage).toMatchObject({
				input_tokens: 127,
				output_tokens: 25,
				total_tokens: 152,
			});
			const log = await waitForLogByRequestId(
				response.headers.get("x-request-id")!,
			);
			expect(Number(log.promptTokens)).toBe(127);
			expect(Number(log.completionTokens)).toBe(25);
			expect(log.apiKeyId).toBe("peer");
			expect(JSON.stringify(log)).not.toContain("pear,7");
			expect(JSON.stringify(log)).not.toContain(code);
			const id = index ? "cntr_6" : "cntr_1";
			expect(requests.slice(index * 5)).toEqual([
				"POST /v1/containers",
				`POST /v1/containers/${id}/files`,
				`POST /v1/containers/${id}/files`,
				"POST /v1/responses",
				`DELETE /v1/containers/${id}`,
			]);
			expect(bodies[index * 2]).toMatchObject({
				expires_after: { anchor: "last_active_at", minutes: 20 },
			});
			if (!index) {
				expect(bodies.at(-1)).toMatchObject({
					include: ["code_interpreter_call.outputs"],
				});
			}
			expect(bodies.at(-1)).toMatchObject({
				model: "gpt-5.4",
				store: false,
				tools: [{ type: "code_interpreter", container: id }],
				tool_choice: "required",
				max_tool_calls: 4,
			});
		}
		expect(credentialMatches.every(Boolean)).toBe(true);
		expect(mounts.map((file) => file.name).sort()).toEqual([
			"fruit.csv",
			"fruit.csv",
			"other.txt",
			"other.txt",
		]);
		for (const file of mounts) {
			expect(await file.text()).toBe(DATA);
		}
		expect((await files(`/${ids[0]}`, "peer", "DELETE")).status).toBe(200);
		expect((await run(ids, {}, auth("peer"))).status).toBe(404);
		expect(requests).toHaveLength(10);
	});

	test("rejects malformed, expired, non-project and duplicate mounts before egress", async () => {
		const id = await fileId();
		const sameName = await fileId();
		const batch = await (await upload("{}", "batch.jsonl", "batch")).json();
		expect((await run([batch.id])).status).toBe(404);
		for (const ids of [
			[],
			[id, id],
			[sameName, id],
			Array(5).fill(id),
			["file-from-provider"],
		]) {
			expect((await run(ids)).status).toBe(400);
		}
		const batchHeaders = { ...auth(), "x-source": "llmgateway-batch" };
		expect((await run([id], {}, batchHeaders)).status).toBe(400);
		for (const option of [
			{ store: true },
			{ stream: true },
			{ background: true },
			{ model: "gpt-5.4" },
			{ model: "other/gpt-5.4" },
			{ include: ["reasoning.encrypted_content"] },
			{ tools: [{ type: "code_interpreter", container: "cntr_foreign" }] },
		]) {
			expect((await run([id], option)).status).toBe(400);
		}
		await db
			.update(tables.batchFile)
			.set({ expiresAt: new Date(0) })
			.where(eq(tables.batchFile.id, id));
		expect((await files(`/${id}`)).status).toBe(404);
		expect((await run([id, sameName])).status).toBe(404);
		expect(requests).toEqual([]);
	});

	test("limits upload names, content, size and concurrent project storage independently of batch", async () => {
		expect((await upload("", "data.csv")).status).toBe(400);
		expect((await upload("\u0000")).status).toBe(400);
		expect((await upload(DATA, "fruit.html")).status).toBe(400);
		expect((await upload("a".repeat(1_048_577))).status).toBe(413);
		expect((await upload("a".repeat(1_048_576))).status).toBe(200);
		await db.insert(tables.batchFile).values(
			Array.from({ length: 30 }, (_, i) => ({
				id: `existing-${i}`,
				organizationId: "org-id",
				projectId: "project-id",
				purpose: "user_data" as const,
				bytes: 1,
				filename: "existing.csv",
				expiresAt: new Date(Date.now() + 60000),
			})),
		);
		const results = await Promise.all([upload(), upload()]);
		expect(results.map((r) => r.status).sort()).toEqual([200, 413]);
		expect((await upload("{}", "requests.jsonl", "batch")).status).toBe(200);
	});

	test("requires explicit enablement, effective retention and BYOK", async () => {
		const id = await fileId();
		vi.stubEnv("GATEWAY_SANDBOX_FILES_ENABLED", undefined);
		expect((await upload()).status).toBe(403);
		expect((await run([id])).status).toBe(403);
		vi.stubEnv("GATEWAY_SANDBOX_FILES_ENABLED", "true");
		await harness.setProjectMode("credits");
		await clearCache();
		expect((await run([id])).status).toBe(400);
		await harness.setProjectMode("api-keys");
		await db
			.update(tables.apiKey)
			.set({
				providerCompliancePolicy: { enabled: true, zeroDataRetention: true },
			})
			.where(eq(tables.apiKey.id, "owner"));
		await clearCache();
		expect((await upload()).status).toBe(400);
		expect((await files(`/${id}/content`)).status).toBe(404);
		expect((await (await files("")).json()).data).toEqual([]);
		expect((await run([id])).status).toBe(400);
		expect((await files(`/${id}`, "owner", "DELETE")).status).toBe(200);
		expect(requests).toEqual([]);
	});

	test("rejects a custom OpenAI base URL without sending data", async () => {
		await db
			.update(tables.providerKey)
			.set({ baseUrl: "https://proxy.example.com" })
			.where(eq(tables.providerKey.id, "sandbox-provider"));
		reportTrackedKeyError("alternate-provider", 401);
		expect((await run([await fileId()])).status).toBe(400);
		expect(requests).toEqual([]);
	});

	test.each(["upload", "timeout", "inference", "network"] as const)(
		"cleans up after %s failure without retrying",
		async (kind) => {
			const id = await fileId();
			failure = kind;
			if (kind === "timeout") {
				vi.stubEnv("AI_TIMEOUT_MS", "100");
			}
			if (kind === "network") {
				const timeout = AbortSignal.timeout.bind(AbortSignal);
				vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
					ms === 20000 ? setupDeadline.signal : timeout(ms),
				);
			}
			reportTrackedKeyError("alternate-provider", 401);
			const response = await run([id]);
			if (kind === "network") {
				expect(response.status).toBe(502);
			}
			expect(credentialMatches.every(Boolean)).toBe(true);
			expect(response.status).toBeGreaterThanOrEqual(500);
			expect(await response.text()).not.toContain("sensitive provider detail");
			if (kind === "timeout") {
				expect(cancelled).toBe(true);
			}
			expect(requests).toEqual([
				"POST /v1/containers",
				"POST /v1/containers/cntr_1/files",
				...(kind === "inference" || kind === "network"
					? ["POST /v1/responses"]
					: []),
				"DELETE /v1/containers/cntr_1",
			]);
		},
	);
});
