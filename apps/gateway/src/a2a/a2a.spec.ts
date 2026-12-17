import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { queryObjects } from "node:v8";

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

import * as access from "@/a2a/access.js";
import { app } from "@/app.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";

import { db, eq, tables } from "@llmgateway/db";
import {
	getApiKeyHashSecret,
	hashApiKeyForStorage,
} from "@llmgateway/shared/api-key-hash";
import { fetchSafeUserUrl } from "@llmgateway/shared/url-safety-node";

import type { IncomingHttpHeaders, ServerResponse } from "node:http";

const connectLookup = vi.hoisted(() => vi.fn());
vi.mock("node:dns", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	lookup: connectLookup,
}));

const { lookup } = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock("node:dns/promises", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	lookup,
}));
vi.mock("@llmgateway/shared/url-safety-node", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	fetchSafeUserUrl: vi.fn(),
}));

const agent = {
	agentId: "translator",
	projectId: "project-id",
	enabled: true,
	allowedKeyIds: ["key"],
	endpoint: "https://agent.example/rpc",
	card: {
		name: "Translator",
		description: "Translate",
		version: "1",
		skills: [
			{
				id: "translate",
				name: "Translate",
				description: "Translate",
				tags: ["text"],
			},
		],
	},
};
const root = "/v1/a2a";
const path = `${root}/translator`;
const cardPath = `${path}/.well-known/agent-card.json`;
const message = {
	kind: "message",
	role: "user",
	messageId: "m1",
	parts: [{ kind: "text", text: "Hello" }],
};
const send = {
	jsonrpc: "2.0",
	method: "message/send",
	id: 42,
	params: { message },
};
const answer = {
	kind: "message",
	role: "agent",
	messageId: "m2",
	parts: [{ kind: "text", text: "Bonjour" }],
};
const task = {
	kind: "task",
	id: "job-1",
	contextId: "context",
	status: { state: "working" },
};

function request(
	url: string,
	input?: unknown,
	token = "agent-token",
	signal?: AbortSignal,
) {
	return app.request(url, {
		method: input === undefined ? "GET" : "POST",
		signal,
		headers: {
			Authorization: `Bearer ${token}`,
			"Content-Type": "application/json",
			Cookie: "test-cookie",
			"x-api-key": "ignored",
			"x-forwarded-for": "192.0.2.1",
			"x-client-ip": "198.51.100.10",
			"x-provider-key": "private",
		},
		body: Buffer.isBuffer(input)
			? new Uint8Array(input)
			: JSON.stringify(input),
	});
}

interface Rpc {
	id: string | number;
	method: string;
	params: Record<string, unknown>;
}
const calls: { body: Rpc; headers: IncomingHttpHeaders }[] = [];
let respond: (response: ServerResponse, body: Rpc) => void;
const server = createServer(async (req, res) => {
	const chunks: Buffer[] = [];
	for await (const chunk of req) {
		chunks.push(chunk);
	}
	const body: Rpc = JSON.parse(Buffer.concat(chunks).toString());
	calls.push({ body, headers: req.headers });
	res.setHeader("Content-Type", "application/json");
	respond(res, body);
});

async function key(id: string, token: string, projectId = "project-id") {
	await db.insert(tables.apiKey).values({
		id,
		...hashApiKeyForStorage(token),
		description: "Agent key",
		createdBy: "user-id",
		projectId,
	});
}

describe("A2A gateway", () => {
	createGatewayApiTestHarness();
	beforeAll(async () => {
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
	});
	afterAll(() => {
		server.closeAllConnections();
		server.close();
	});
	beforeEach(async () => {
		vi.stubEnv("GATEWAY_URL", "https://gateway.example");
		vi.stubEnv("CLIENT_IP_HEADER", "x-client-ip");
		lookup.mockResolvedValue([{ address: "1.1.1.1", family: 4 }]);
		const address = server.address();
		if (!address || typeof address === "string") {
			throw new Error("Expected a local test port");
		}
		vi.mocked(fetchSafeUserUrl).mockImplementation(async (url, init) => {
			expect(url.toString()).toBe(agent.endpoint);
			return await fetch(`http://127.0.0.1:${address.port}/rpc`, init);
		});
		respond = (res, body) => {
			res.setHeader("Set-Cookie", "upstream=true");
			res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: answer }));
		};
		calls.length = 0;
		await key("key", "agent-token");
		await db.insert(tables.a2aAgent).values(agent);
	});
	afterEach(() => {
		vi.restoreAllMocks();
		vi.clearAllMocks();
		vi.unstubAllEnvs();
	});

	test("discovers only granted enabled agents, advertises gateway auth, and checks direct access again", async () => {
		await db.insert(tables.a2aAgent).values([
			{ ...agent, agentId: "disabled", enabled: false },
			{ ...agent, agentId: "empty", allowedKeyIds: [] },
			{ ...agent, agentId: "denied", allowedKeyIds: ["another-key"] },
		]);
		const list = await request(root);
		expect(list.headers.get("cache-control")).toContain("no-store");
		const data = await list.json();
		expect(data).toMatchObject({ agents: [{ id: agent.agentId }] });
		expect(JSON.stringify(data)).not.toContain(agent.endpoint);
		const card = await (await request(cardPath)).json();
		expect(card).toMatchObject({
			...agent.card,
			url: `https://gateway.example${path}`,
			protocolVersion: "0.3.0",
			defaultInputModes: ["text/plain"],
			defaultOutputModes: ["text/plain"],
			securitySchemes: { bearer: { scheme: "bearer" } },
		});
		expect(JSON.stringify(card)).not.toContain("allowedKeyIds");
		await db.update(tables.a2aAgent).set({ allowedKeyIds: ["revoked"] });
		expect(await (await request(root)).json()).toEqual({ agents: [] });
		expect((await request(cardPath)).status).toBe(404);
		expect((await request(path, send)).status).toBe(404);
		expect(fetchSafeUserUrl).not.toHaveBeenCalled();
	});

	test("team and key restrictions intersect, including after project grants are removed", async () => {
		await db
			.insert(tables.organizationTeam)
			.values({ id: "team", name: "Translators", organizationId: "org-id" });
		await db
			.insert(tables.organizationTeamProject)
			.values({ projectId: agent.projectId, teamId: "team" });
		await db.insert(tables.userProject).values({
			projectId: agent.projectId,
			userOrganizationId: "user-org-id",
		});
		await db
			.update(tables.userOrganization)
			.set({ role: "developer", teamId: "team" })
			.where(eq(tables.userOrganization.id, "user-org-id"));
		await db.update(tables.a2aAgent).set({ allowedTeamIds: ["other-team"] });
		expect(await (await request(root)).json()).toEqual({ agents: [] });
		expect((await request(path, send)).status).toBe(404);
		await db
			.update(tables.a2aAgent)
			.set({ allowedTeamIds: ["team"], allowedKeyIds: ["someone-else"] });
		expect((await request(cardPath)).status).toBe(404);
		expect((await request(path, send)).status).toBe(404);
		await db.update(tables.a2aAgent).set({ allowedKeyIds: [] });
		expect((await request(cardPath)).status).toBe(200);
		expect((await request(path, send)).status).toBe(200);
		await db
			.delete(tables.organizationTeamProject)
			.where(eq(tables.organizationTeamProject.teamId, "team"));
		expect((await request(root)).status).toBe(403);
		expect((await request(path, send)).status).toBe(403);
		expect(calls).toHaveLength(1);
	});

	test("a key from another project cannot discover or call a known ID", async () => {
		await db
			.insert(tables.project)
			.values({ id: "sibling", name: "Sibling", organizationId: "org-id" });
		await key("sibling-key", "sibling-token", "sibling");
		expect(
			await (await request(root, undefined, "sibling-token")).json(),
		).toEqual({ agents: [] });
		expect((await request(path, send, "sibling-token")).status).toBe(404);
		expect(fetchSafeUserUrl).not.toHaveBeenCalled();
	});

	test("relays correlated text JSON-RPC with only the trusted IP and no inbound or upstream credentials", async () => {
		await db.insert(tables.apiKeyIamRule).values({
			apiKeyId: "key",
			ruleType: "allow_ip_cidrs",
			ruleValue: { ipCidrs: ["198.51.100.0/24"] },
		});
		const response = await request(path, send);
		expect(response.status, await response.clone().text()).toBe(200);
		expect(await response.json()).toEqual({
			jsonrpc: "2.0",
			id: send.id,
			result: answer,
		});
		expect(response.headers.has("set-cookie")).toBe(false);
		expect(calls).toHaveLength(1);
		expect(calls[0].body).toMatchObject({
			jsonrpc: "2.0",
			id: send.id,
			method: "message/send",
			params: {
				message: {
					role: "user",
					parts: message.parts,
					messageId: expect.stringMatching(/^[a-f0-9]{64}$/),
				},
			},
		});
		expect(calls[0].headers["x-client-ip"]).toBe("198.51.100.10");
		for (const header of [
			"authorization",
			"cookie",
			"x-api-key",
			"x-provider-key",
			"x-forwarded-for",
		]) {
			expect(header in calls[0].headers).toBe(false);
		}
	});

	test("scopes stable message IDs to the key and immutable registration", async () => {
		await key("second", "second-token");
		await db.update(tables.a2aAgent).set({ allowedKeyIds: ["key", "second"] });
		async function relay(token?: string) {
			expect((await request(path, send, token)).status).toBe(200);
			const sent = calls.at(-1)?.body.params.message as typeof message;
			expect(sent.messageId).not.toBe(message.messageId);
			return sent.messageId;
		}
		const first = await relay();
		expect(await relay()).toBe(first);
		expect(await relay("second-token")).not.toBe(first);
		await db
			.delete(tables.a2aAgent)
			.where(eq(tables.a2aAgent.projectId, agent.projectId));
		await db.insert(tables.a2aAgent).values(agent);
		expect(await relay()).not.toBe(first);
	});

	test("forwards only the advertised text/plain output mode", async () => {
		for (const acceptedOutputModes of [["text"], ["text", "text/plain"]]) {
			const response = await request(path, {
				...send,
				params: {
					message,
					configuration: { acceptedOutputModes, blocking: true },
				},
			});
			expect(response.status).toBe(200);
			expect(calls.at(-1)?.body.params.configuration).toEqual({
				acceptedOutputModes: ["text/plain"],
				blocking: true,
			});
		}
	});

	test("correlates concurrent replies delivered in reverse order", async () => {
		const first = new Promise<ServerResponse>((resolve) => {
			respond = (res) => resolve(res);
		});
		const pending = request(path, { ...send, id: 1 });
		const held = await first;
		respond = (res, body) => {
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: body.id,
					result: { ...answer, messageId: "second" },
				}),
			);
		};
		const second = await request(path, {
			...send,
			id: 2,
			params: { message: { ...message, messageId: "m3" } },
		});
		held.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: answer }));
		expect(await second.json()).toMatchObject({
			id: 2,
			result: { messageId: "second" },
		});
		expect(await (await pending).json()).toMatchObject({
			id: 1,
			result: answer,
		});
		expect(calls).toHaveLength(2);
	});

	test("rejects unsupported methods, notification configs, state injection, batches and oversized requests before egress", async () => {
		for (const [input, code] of [
			[{ ...send, method: "tasks/cancel" }, -32601],
			[
				{
					...send,
					params: {
						message,
						configuration: {
							pushNotificationConfig: { url: "https://callback.example" },
						},
					},
				},
				-32602,
			],
			[
				{ ...send, params: { message: { ...message, contextId: "foreign" } } },
				-32602,
			],
			[[send], -32600],
		] as const) {
			expect(await (await request(path, input)).json()).toMatchObject({
				id: Array.isArray(input) ? null : send.id,
				error: { code },
			});
		}
		expect((await request(path, { data: "x".repeat(70000) })).status).toBe(413);
		expect(fetchSafeUserUrl).not.toHaveBeenCalled();
	});

	test("only the issuing project key and registration can poll a task with the matching context", async () => {
		await key("second", "second-token");
		await db.update(tables.a2aAgent).set({ allowedKeyIds: ["key", "second"] });
		await db
			.insert(tables.project)
			.values({ id: "other", name: "Other", organizationId: "org-id" });
		await key("other", "other-token", "other");
		await db
			.insert(tables.a2aAgent)
			.values({ ...agent, projectId: "other", allowedKeyIds: ["other"] });
		respond = (res, body) =>
			res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: task }));
		const { result } = await (await request(path, send)).json();
		expect(result.id).not.toBe(task.id);
		const poll = {
			jsonrpc: "2.0",
			id: "poll",
			method: "tasks/get",
			params: { id: result.id },
		};
		for (const token of ["other-token", "second-token"]) {
			expect(await (await request(path, poll, token)).json()).toMatchObject({
				id: "poll",
				error: { code: -32001 },
			});
		}
		expect(
			await (await request(path, { ...poll, params: { id: task.id } })).json(),
		).toMatchObject({ error: { code: -32001 } });
		expect(calls).toHaveLength(1);
		expect(await (await request(path, poll)).json()).toMatchObject({
			id: "poll",
			result,
		});
		expect(calls[1].body.params.id).toBe(task.id);
		respond = (res, body) =>
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: body.id,
					result: { ...task, contextId: "other" },
				}),
			);
		expect((await request(path, poll)).status).toBe(502);
		await db
			.delete(tables.a2aAgent)
			.where(eq(tables.a2aAgent.projectId, agent.projectId));
		await db.insert(tables.a2aAgent).values(agent);
		expect(await (await request(path, poll)).json()).toMatchObject({
			error: { code: -32001 },
		});
		expect(calls).toHaveLength(3);
	});

	test("keeps task handles valid only while their signing secret is retained", async () => {
		respond = (res, body) =>
			res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: task }));
		const issue = async () => {
			const { result } = await (await request(path, send)).json();
			return { ...send, method: "tasks/get", params: { id: result.id } };
		};
		const old = await issue();
		const next = randomUUID();
		vi.stubEnv(
			"GATEWAY_API_KEY_HASH_SECRET",
			`${next},${getApiKeyHashSecret()}`,
		);
		expect(await (await request(path, old)).json()).toMatchObject({
			result: { id: old.params.id },
		});
		const current = await issue();
		await db
			.update(tables.apiKey)
			.set(hashApiKeyForStorage("agent-token"))
			.where(eq(tables.apiKey.id, "key"));
		vi.stubEnv("GATEWAY_API_KEY_HASH_SECRET", next);
		expect(await (await request(path, old)).json()).toMatchObject({
			error: { code: -32001 },
		});
		expect(await (await request(path, current)).json()).toMatchObject({
			result: { id: current.params.id },
		});
		expect(calls).toHaveLength(4);
	});

	test("does not poll a handle that expires during DNS validation", async () => {
		respond = (res, body) =>
			res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: task }));
		const { result } = await (await request(path, send)).json();
		lookup.mockImplementationOnce(async () => {
			vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3601_000);
			return [{ address: "1.1.1.1", family: 4 }];
		});
		const response = await request(path, {
			...send,
			method: "tasks/get",
			params: { id: result.id },
		});
		expect(await response.json()).toMatchObject({
			id: send.id,
			error: { code: -32001 },
		});
		expect(lookup).toHaveBeenCalledTimes(2);
		expect(calls).toHaveLength(1);
	});

	test("rejects malformed UTF-8 inside request and reply text", async () => {
		function malformed(value: unknown, text: string) {
			const bytes = Buffer.from(JSON.stringify(value));
			bytes[bytes.indexOf(text)] = 0xff;
			return bytes;
		}
		const invalid = await request(path, malformed(send, "Hello"));
		expect(invalid.status).toBe(400);
		expect(await invalid.json()).toMatchObject({ error: { code: -32700 } });
		expect(fetchSafeUserUrl).not.toHaveBeenCalled();
		respond = (res) =>
			res.end(
				malformed({ jsonrpc: "2.0", id: send.id, result: answer }, "Bonjour"),
			);
		expect((await request(path, send)).status).toBe(502);
	});

	test("refuses invalid responses, redacts upstream errors, caps decoded replies and does not follow redirects", async () => {
		respond = (res) =>
			res.end(JSON.stringify({ jsonrpc: "2.0", id: 43, result: answer }));
		expect((await request(path, send)).status).toBe(502);
		respond = (res) =>
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: send.id,
					result: {
						...answer,
						parts: [{ kind: "text", text: "x".repeat(1024 * 1024) }],
					},
				}),
			);
		expect((await request(path, send)).status).toBe(502);
		respond = (res) => res.writeHead(307, { location: "/redirected" }).end();
		expect((await request(path, send)).status).toBe(502);
		expect(calls).toHaveLength(3);
		respond = (res, body) =>
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: body.id,
					error: {
						code: -32001,
						message: "private details",
						data: { url: agent.endpoint },
					},
				}),
			);
		const error = await (await request(path, send)).json();
		expect(error).toMatchObject({ id: 42, error: { code: -32001 } });
		expect(JSON.stringify(error)).not.toMatch(/private details|agent.example/);
	});

	test("revalidates destination, key, IAM and compliance on each call", async () => {
		lookup.mockResolvedValue([{ address: "127.0.0.1", family: 4 }]);
		expect((await request(path, send)).status).toBe(502);
		await db
			.update(tables.a2aAgent)
			.set({ endpoint: "https://user@agent.example" });
		expect((await request(path, send)).status).toBe(502);
		await db.update(tables.apiKey).set({
			providerCompliancePolicy: { enabled: true, zeroDataRetention: true },
		});
		expect((await request(root)).status).toBe(403);
		expect((await request(path, send)).status).toBe(403);
		await db.update(tables.apiKey).set({ providerCompliancePolicy: null });
		await db.insert(tables.apiKeyIamRule).values({
			apiKeyId: "key",
			ruleType: "allow_models",
			ruleValue: { models: ["only-one"] },
		});
		expect((await request(path, send)).status).toBe(403);
		await db.update(tables.apiKey).set({ status: "inactive" });
		expect((await request(path, send)).status).toBe(401);
		expect(fetchSafeUserUrl).not.toHaveBeenCalled();
	});

	test.each(["grant", "registration", "key"])(
		"denies a changed %s after DNS validation before dispatch",
		async (change) => {
			lookup.mockImplementationOnce(async () => {
				if (change === "grant") {
					await db.update(tables.a2aAgent).set({ allowedKeyIds: ["revoked"] });
				} else if (change === "registration") {
					await db
						.delete(tables.a2aAgent)
						.where(eq(tables.a2aAgent.projectId, agent.projectId));
					await db.insert(tables.a2aAgent).values(agent);
				} else {
					await db
						.update(tables.apiKey)
						.set({ status: "inactive" })
						.where(eq(tables.apiKey.id, "key"));
				}
				return [{ address: "1.1.1.1", family: 4 }];
			});
			expect((await request(path, send)).status).toBe(
				change === "key" ? 401 : 404,
			);
			expect(lookup).toHaveBeenCalledOnce();
			expect(fetchSafeUserUrl).not.toHaveBeenCalled();
		},
	);

	test("rejects private DNS at socket creation after public validation", async () => {
		const transport = await vi.importActual<{
			fetchSafeUserUrl: typeof fetchSafeUserUrl;
		}>("@llmgateway/shared/url-safety-node");
		vi.mocked(fetchSafeUserUrl).mockImplementationOnce(
			transport.fetchSafeUserUrl,
		);
		connectLookup.mockImplementationOnce((_host, _options, callback) => {
			callback(null, [{ address: "127.0.0.1", family: 4 }]);
		});
		expect((await request(path, send)).status).toBe(502);
		expect(lookup).toHaveBeenCalledWith("agent.example", { all: true });
		expect(connectLookup).toHaveBeenCalledWith(
			"agent.example",
			expect.objectContaining({ all: true }),
			expect.any(Function),
		);
		await expect(
			vi.mocked(fetchSafeUserUrl).mock.results[0].value,
		).rejects.toMatchObject({ cause: { code: "EACCES" } });
		expect(calls).toHaveLength(0);
	});

	test("bounds enterprise invocations across agents in one project without charging discovery", async () => {
		vi.stubEnv("GATEWAY_RATE_LIMITS_ENABLED", "true");
		vi.stubEnv("GATEWAY_RATE_LIMIT_A2A_RPM", "1");
		await db
			.update(tables.organization)
			.set({ plan: "enterprise" })
			.where(eq(tables.organization.id, "org-id"));
		await db.insert(tables.a2aAgent).values({ ...agent, agentId: "another" });
		expect((await request(root)).status).toBe(200);
		expect((await request(path, send)).status).toBe(200);
		const denied = await request(`${root}/another`, send);
		expect(denied.status).toBe(429);
		expect(Number(denied.headers.get("retry-after"))).toBeGreaterThan(0);
		expect(calls).toHaveLength(1);
	});

	test("publishes authenticated discovery, card and RPC operations in the live specification", async () => {
		const spec = await (await app.request("/openapi.json")).json();
		const security = [{ bearerAuth: [] }];
		const content = { "application/json": { schema: expect.any(Object) } };
		const responses = { 200: { content } };
		expect(spec.paths).toMatchObject({
			[root]: { get: { security, responses } },
			[`${root}/{agentId}/.well-known/agent-card.json`]: {
				get: { security, responses },
			},
			[`${root}/{agentId}`]: {
				post: { security, requestBody: { required: true, content }, responses },
			},
		});
	});

	test("a client disconnect cancels a live response reader after a full GC", async () => {
		const client = new AbortController();
		const closed = new Promise<void>((resolve) => {
			respond = (res) => {
				res.on("close", resolve);
				res.write("{");
			};
		});
		const pending = request(path, send, "agent-token", client.signal);
		await vi.waitFor(() => {
			const settled = vi.mocked(fetchSafeUserUrl).mock.settledResults[0];
			expect(settled?.type === "fulfilled" && settled.value.body?.locked).toBe(
				true,
			);
		});
		queryObjects(class AgentReadProbe {});
		client.abort();
		await closed;
		expect((await pending).status).toBe(504);
	});

	test.each(["timeout", "disconnect"])(
		"stops waiting for initial authorization on %s",
		async (reason) => {
			const client = new AbortController();
			const deadline = new AbortController();
			const timeout = AbortSignal.timeout.bind(AbortSignal);
			vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
				ms === 10_000 ? deadline.signal : timeout(ms),
			);
			let release: () => void;
			const stalled = new Promise<void>((resolve) => {
				release = resolve;
			});
			const original = access.requireAgent;
			vi.spyOn(access, "requireAgent").mockImplementationOnce(
				async (...args) => {
					const result = await original(...args);
					(reason === "timeout" ? deadline : client).abort();
					await stalled;
					return result;
				},
			);
			try {
				const response = await request(
					path,
					send,
					"agent-token",
					client.signal,
				);
				expect(response.status).toBe(504);
			} finally {
				release!();
			}
			await new Promise((resolve) => setImmediate(resolve));
			expect(lookup).not.toHaveBeenCalled();
			expect(fetchSafeUserUrl).not.toHaveBeenCalled();
		},
	);

	test.each(["DNS", "headers", "body"])(
		"times out during %s with no late dispatch or open upstream socket",
		async (stage) => {
			const timeout = AbortSignal.timeout.bind(AbortSignal);
			vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
				timeout(ms === 10_000 ? 250 : ms),
			);
			let finishLookup: () => void = () => {};
			if (stage === "DNS") {
				lookup.mockImplementationOnce(
					() =>
						new Promise((resolve) => {
							finishLookup = () => resolve([{ address: "1.1.1.1", family: 4 }]);
						}),
				);
			}
			const closed = new Promise<void>((resolve) => {
				respond = (res) => {
					res.on("close", resolve);
					if (stage === "body") {
						res.write("{");
					}
				};
			});
			const response = await request(path, send);
			expect(response.status).toBe(504);
			if (stage === "DNS") {
				finishLookup();
				await new Promise((resolve) => setImmediate(resolve));
				expect(fetchSafeUserUrl).not.toHaveBeenCalled();
			} else {
				await closed;
				expect(calls).toHaveLength(1);
			}
		},
	);
});
