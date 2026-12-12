import { randomUUID } from "node:crypto";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { storageRedisClient } from "@llmgateway/cache";
import { cdb, db, eq, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";
import { ENTERPRISE_FEATURES } from "@llmgateway/shared/enterprise-features";
import { SHARED_SESSIONS_RESPONSE_HEADER } from "@llmgateway/shared/shared-sessions";
import {
	listSharedSessionSummaries,
	getSharedSession,
} from "@llmgateway/shared-sessions";

import { app } from "./app.js";
import { waitForPendingWork } from "./lib/pending-work.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";
import { mockOpenAIServer } from "./test-utils/mock-openai-server.js";

import type * as CachedQueries from "./lib/cached-queries.js";
import type { SharedSessionsConfig } from "@llmgateway/shared/shared-sessions";

// Simulates a database outage for the membership confirmation, while the
// request path keeps serving from its last known answer.
const projectAccess = vi.hoisted(() => ({ unavailable: false }));

vi.mock("@/lib/cached-queries.js", async (importOriginal) => {
	const original = await importOriginal<typeof CachedQueries>();
	return {
		...original,
		confirmMemberProjectAccess: async (
			...args: Parameters<typeof original.confirmMemberProjectAccess>
		) => {
			if (projectAccess.unavailable) {
				throw new Error("membership lookup unavailable");
			}
			return await original.confirmMemberProjectAccess(...args);
		},
	};
});

const MODEL = "openai/gpt-4o-mini";
const PROJECT = "project-id";

const AGENTS = {
	claude: "claude-cli/2.1.3 (external, cli)",
	codex: "codex_cli_rs/0.50.0 (Mac OS 15.0; arm64)",
	opencode: "opencode/1.0.0",
} as const;

const editTool = {
	type: "function",
	function: {
		name: "Edit",
		description: "Edit a file",
		parameters: {
			type: "object",
			properties: { file_path: { type: "string" } },
			required: ["file_path"],
		},
	},
};

interface UpstreamCall {
	path: string;
	body: Record<string, unknown>;
}

describe("shared coding-agent sessions", () => {
	const harness = createGatewayApiTestHarness();
	const upstream: UpstreamCall[] = [];
	// Replaces the mock upstream's reply for one test.
	let respond:
		((body: Record<string, unknown>) => Response | undefined) | undefined;

	// Settings change through the cached client, as the API does, so the
	// gateway's cached rows are evicted mid-test.
	async function setPlan(plan: "pro" | "enterprise") {
		await cdb
			.update(tables.organization)
			.set({
				plan,
				enterpriseFeatures:
					plan === "enterprise" ? [...ENTERPRISE_FEATURES] : null,
			})
			.where(eq(tables.organization.id, "org-id"));
	}

	async function setSharedSessions(
		config: Partial<SharedSessionsConfig> | null,
		projectId = PROJECT,
	) {
		await cdb
			.update(tables.project)
			.set({
				sharedSessions: config && {
					enabled: true,
					scope: "member",
					injectContext: true,
					retentionDays: 30,
					...config,
				},
			})
			.where(eq(tables.project.id, projectId));
	}

	async function seedKey(
		token: string,
		options: { userId?: string; projectId?: string } = {},
	) {
		await db.insert(tables.apiKey).values({
			id: `key-${token}`,
			...hashApiKeyForStorage(token),
			projectId: options.projectId ?? PROJECT,
			description: "Shared sessions key",
			createdBy: options.userId ?? "user-id",
		});
		return token;
	}

	async function seedTeammate() {
		await db
			.insert(tables.user)
			.values({ id: "teammate-id", name: "teammate", email: "teammate" });
		await db.insert(tables.userOrganization).values({
			id: "teammate-org-id",
			userId: "teammate-id",
			organizationId: "org-id",
		});
		return await seedKey("teammate-token", { userId: "teammate-id" });
	}

	async function agentRequest(options: {
		token: string;
		agent?: keyof typeof AGENTS | null;
		sessionId?: string | null;
		prompts: string[];
		workspace?: string;
		tools?: boolean;
		stream?: boolean;
		model?: string;
	}) {
		const messages = [
			{
				role: "system",
				content: `You are a coding agent.\nWorking directory: ${options.workspace ?? "/repo/payments-api"}`,
			},
			...options.prompts.flatMap((prompt, index) => [
				...(index > 0
					? [{ role: "assistant", content: `answer ${index}` }]
					: []),
				{ role: "user", content: prompt },
			]),
		];
		const agent = options.agent === undefined ? "claude" : options.agent;
		const response = await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${options.token}`,
				...(agent ? { "User-Agent": AGENTS[agent] } : {}),
				...(options.sessionId === null
					? {}
					: { "x-session-id": options.sessionId ?? "session-a" }),
			},
			body: JSON.stringify({
				model: options.model ?? MODEL,
				messages,
				...(options.tools === false ? {} : { tools: [editTool] }),
				...(options.stream ? { stream: true } : {}),
			}),
		});
		if (options.stream) {
			await response.text();
		}
		expect(await waitForPendingWork(10_000)).toBe(0);
		return response;
	}

	function lastUpstream(): string {
		return JSON.stringify(upstream.at(-1)?.body ?? null);
	}

	async function storedTitles(ownerId?: string, projectId = PROJECT) {
		const { sessions } = await listSharedSessionSummaries({
			projectId,
			ownerId,
			limit: 20,
		});
		return sessions.map((session) => session.title);
	}

	beforeEach(async () => {
		upstream.length = 0;
		respond = undefined;
		const forward = mockOpenAIServer.fetch.bind(mockOpenAIServer);
		vi.spyOn(mockOpenAIServer, "fetch").mockImplementation(
			async (request, ...rest) => {
				if (request.method === "POST") {
					const body = (await request.clone().json()) as Record<
						string,
						unknown
					>;
					upstream.push({ path: new URL(request.url).pathname, body });
					const custom = respond?.(body);
					if (custom) {
						return custom;
					}
				}
				return await forward(request, ...rest);
			},
		);
		const keys = await storageRedisClient.keys("shared_sessions:*");
		if (keys.length > 0) {
			await storageRedisClient.del(...keys);
		}
		await setPlan("enterprise");
		await setSharedSessions({});
		await db.insert(tables.providerKey).values({
			id: "provider-key-shared-sessions",
			...encryptProviderKeyForStorage(
				"sk-openai-test-key",
				"provider-key-shared-sessions",
				"org-id",
			),
			provider: "openai",
			organizationId: "org-id",
			baseUrl: harness.mockServerUrl,
		});
	});

	afterEach(() => {
		projectAccess.unavailable = false;
		vi.restoreAllMocks();
	});

	test("a session in one agent starts with the developer's session from another", async () => {
		const token = await seedKey("handoff-token");

		const first = await agentRequest({
			token,
			agent: "claude",
			sessionId: "claude-session",
			prompts: ["Add idempotency keys to the refunds endpoint"],
		});
		expect(first.status).toBe(200);
		expect(first.headers.get(SHARED_SESSIONS_RESPONSE_HEADER)).toBeNull();
		expect(lastUpstream()).not.toContain("<shared_sessions>");

		const [stored] = (
			await listSharedSessionSummaries({ projectId: PROJECT, limit: 5 })
		).sessions;
		expect(stored).toMatchObject({
			sessionId: "claude-session",
			ownerId: "user-id",
			agent: "claude.com/claude-code",
			model: "gpt-4o-mini",
			workspace: "/repo/payments-api",
			title: "Add idempotency keys to the refunds endpoint",
			turnCount: 1,
		});
		const detail = await getSharedSession(PROJECT, stored.id);
		expect(detail?.turns.map((turn) => turn.kind)).toEqual([
			"prompt",
			"answer",
		]);

		const second = await agentRequest({
			token,
			agent: "codex",
			sessionId: "codex-session",
			prompts: ["Continue where I left off"],
		});
		expect(second.status).toBe(200);
		expect(second.headers.get(SHARED_SESSIONS_RESPONSE_HEADER)).toBe("1");
		const handoff = lastUpstream();
		expect(handoff).toContain("<shared_sessions>");
		expect(handoff).toContain('agent=\\"Claude Code\\" author=\\"you\\"');
		expect(handoff).toContain(
			"Task: Add idempotency keys to the refunds endpoint",
		);
		// The developer's own message is untouched.
		expect(
			(
				upstream.at(-1)?.body.messages as { role: string; content: string }[]
			).at(-1),
		).toEqual({ role: "user", content: "Continue where I left off" });
	});

	test("a session keeps the context it started with", async () => {
		const token = await seedKey("pin-token");
		await agentRequest({
			token,
			sessionId: "claude-session",
			prompts: ["Add idempotency keys"],
		});
		await agentRequest({
			token,
			agent: "codex",
			sessionId: "codex-session",
			prompts: ["Continue"],
		});
		const firstTurnSystem = (
			upstream.at(-1)?.body.messages as { content: string }[]
		)[0].content;
		expect(firstTurnSystem).toContain("<shared_sessions>");

		// Another session lands in between; the running one must not change.
		await agentRequest({
			token,
			agent: "opencode",
			sessionId: "opencode-session",
			prompts: ["Unrelated cleanup"],
		});
		await agentRequest({
			token,
			agent: "codex",
			sessionId: "codex-session",
			prompts: ["Continue", "Now add tests"],
		});
		expect(
			(upstream.at(-1)?.body.messages as { content: string }[])[0].content,
		).toBe(firstTurnSystem);
		// It never quotes itself either.
		expect(firstTurnSystem).not.toContain("Continue");
	});

	test.each([
		[
			"the project has not enabled them",
			async () => await setSharedSessions(null),
			{},
		],
		[
			"the organization is not on the enterprise plan",
			async () => await setPlan("pro"),
			{},
		],
		["the caller is not a coding agent", async () => {}, { agent: null }],
		["the request has no session id", async () => {}, { sessionId: null }],
		["the request carries no tools", async () => {}, { tools: false }],
	] as const)("does nothing when %s", async (_name, arrange, overrides) => {
		const token = await seedKey("gate-token");
		await arrange();
		await agentRequest({
			token,
			sessionId: "session-a",
			prompts: ["Add idempotency keys"],
			...overrides,
		});
		expect(await storedTitles()).toEqual([]);

		// Even with a stored session, such a request gets nothing injected.
		await setSharedSessions({});
		await setPlan("enterprise");
		await agentRequest({
			token,
			sessionId: "session-seed",
			prompts: ["Seeded session"],
		});
		expect(await storedTitles()).toEqual(["Seeded session"]);
		await arrange();
		const response = await agentRequest({
			token,
			agent: "codex",
			sessionId: "session-b",
			prompts: ["Continue"],
			...overrides,
		});
		expect(response.status).toBe(200);
		expect(response.headers.get(SHARED_SESSIONS_RESPONSE_HEADER)).toBeNull();
		expect(lastUpstream()).not.toContain("<shared_sessions>");
		expect(await storedTitles()).toEqual(["Seeded session"]);
	});

	test("captures without injecting when context injection is off", async () => {
		await setSharedSessions({ injectContext: false });
		const token = await seedKey("capture-only-token");
		await agentRequest({ token, sessionId: "one", prompts: ["First task"] });
		await agentRequest({
			token,
			agent: "codex",
			sessionId: "two",
			prompts: ["Second task"],
		});
		expect(lastUpstream()).not.toContain("<shared_sessions>");
		expect(await storedTitles()).toEqual(["Second task", "First task"]);
	});

	test("member scope keeps teammates apart; project scope shares", async () => {
		const mine = await seedKey("my-token");
		const teammate = await seedTeammate();
		await agentRequest({
			token: teammate,
			sessionId: "teammate-session",
			prompts: ["Teammate migrates the billing tables"],
		});

		await agentRequest({
			token: mine,
			agent: "codex",
			sessionId: "my-session",
			prompts: ["Continue"],
		});
		expect(lastUpstream()).not.toContain("<shared_sessions>");
		expect(await storedTitles("user-id")).toEqual(["Continue"]);

		await setSharedSessions({ scope: "project" });
		await agentRequest({
			token: mine,
			agent: "opencode",
			sessionId: "my-second-session",
			prompts: ["What is the team working on?"],
		});
		const shared = lastUpstream();
		expect(shared).toContain("Teammate migrates the billing tables");
		expect(shared).toContain('author=\\"teammate\\"');
		expect(shared).toContain('author=\\"you\\"');
	});

	test("shares nothing while the key creator's project access is unconfirmed", async () => {
		const mine = await seedKey("unconfirmed-token");
		const teammate = await seedTeammate();
		await agentRequest({
			token: mine,
			sessionId: "my-earlier-session",
			prompts: ["My earlier refactor"],
		});
		await agentRequest({
			token: teammate,
			sessionId: "teammate-session",
			prompts: ["Teammate rotates the signing keys"],
		});

		const started = await agentRequest({
			token: mine,
			agent: "codex",
			sessionId: "started-session",
			prompts: ["Continue"],
		});
		expect(started.headers.get(SHARED_SESSIONS_RESPONSE_HEADER)).toBe("1");

		// The request path serves a request while the database is unavailable.
		projectAccess.unavailable = true;
		// A session that already started repeats the context it was given.
		await agentRequest({
			token: mine,
			agent: "codex",
			sessionId: "started-session",
			prompts: ["Continue"],
		});
		expect(lastUpstream()).toContain("My earlier refactor");
		// A new one is given nothing.
		for (const scope of ["member", "project"] as const) {
			await setSharedSessions({ scope });
			const unconfirmed = await agentRequest({
				token: mine,
				agent: "codex",
				sessionId: `unconfirmed-${scope}`,
				prompts: ["Continue"],
			});
			expect(unconfirmed.status).toBe(200);
			expect(lastUpstream()).not.toContain("<shared_sessions>");
		}

		// Nothing was pinned, so the session shares once access is confirmed.
		projectAccess.unavailable = false;
		await agentRequest({
			token: mine,
			agent: "codex",
			sessionId: "unconfirmed-project",
			prompts: ["Continue"],
		});
		const shared = lastUpstream();
		expect(shared).toContain("Teammate rotates the signing keys");
		expect(shared).toContain("My earlier refactor");
	});

	test("narrowing the scope stops a started session from quoting teammates", async () => {
		await setSharedSessions({ scope: "project" });
		const mine = await seedKey("narrow-token");
		const teammate = await seedTeammate();
		await agentRequest({
			token: mine,
			sessionId: "my-earlier-session",
			prompts: ["My earlier refactor"],
		});
		await agentRequest({
			token: teammate,
			sessionId: "teammate-session",
			prompts: ["Teammate rotates the signing keys"],
		});
		const turn = () =>
			agentRequest({
				token: mine,
				agent: "codex",
				sessionId: "running-session",
				prompts: ["Continue"],
			});
		await turn();
		expect(lastUpstream()).toContain("Teammate rotates the signing keys");

		// Only the setting changes, as when dropping the pinned contexts failed.
		await setSharedSessions({ scope: "member" });
		await turn();
		const narrowed = lastUpstream();
		expect(narrowed).not.toContain("Teammate rotates the signing keys");
		expect(narrowed).toContain("My earlier refactor");
	});

	test("records a streamed tool call that follows a text block", async () => {
		await db.insert(tables.providerKey).values({
			id: "provider-key-shared-sessions-anthropic",
			...encryptProviderKeyForStorage(
				"sk-ant-test-key",
				"provider-key-shared-sessions-anthropic",
				"org-id",
			),
			provider: "anthropic",
			organizationId: "org-id",
			baseUrl: harness.mockServerUrl,
		});
		const token = await seedKey("stream-tool-token");
		const frame = (event: string, data: unknown) =>
			`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
		// The tool call is content block 1, after the text at block 0.
		const sse = [
			frame("message_start", {
				type: "message_start",
				message: {
					id: "msg_stream_tool",
					type: "message",
					role: "assistant",
					model: "claude-opus-4-8",
					content: [],
					usage: { input_tokens: 20, output_tokens: 0 },
				},
			}),
			frame("content_block_start", {
				type: "content_block_start",
				index: 0,
				content_block: { type: "text", text: "" },
			}),
			frame("content_block_delta", {
				type: "content_block_delta",
				index: 0,
				delta: { type: "text_delta", text: "Editing the handler." },
			}),
			frame("content_block_stop", { type: "content_block_stop", index: 0 }),
			frame("content_block_start", {
				type: "content_block_start",
				index: 1,
				content_block: {
					type: "tool_use",
					id: "toolu_1",
					name: "Edit",
					input: {},
				},
			}),
			frame("content_block_delta", {
				type: "content_block_delta",
				index: 1,
				delta: {
					type: "input_json_delta",
					partial_json: '{"file_path":"src/refunds.ts"}',
				},
			}),
			frame("content_block_stop", { type: "content_block_stop", index: 1 }),
			frame("message_delta", {
				type: "message_delta",
				delta: { stop_reason: "tool_use", stop_sequence: null },
				usage: { output_tokens: 12 },
			}),
			frame("message_stop", { type: "message_stop" }),
		].join("");
		respond = () =>
			new Response(sse, {
				status: 200,
				headers: { "Content-Type": "text/event-stream" },
			});

		const response = await agentRequest({
			token,
			sessionId: "streamed-tool",
			prompts: ["Add idempotency keys"],
			model: "anthropic/claude-opus-4-8",
			stream: true,
		});
		expect(response.status).toBe(200);
		const [session] = (
			await listSharedSessionSummaries({ projectId: PROJECT, limit: 5 })
		).sessions;
		expect(session?.title).toBe("Add idempotency keys");
		expect((await getSharedSession(PROJECT, session.id))?.files).toEqual([
			"src/refunds.ts",
		]);
	});

	test("a request that takes part bypasses the response cache", async () => {
		await cdb
			.update(tables.project)
			.set({ cachingEnabled: true })
			.where(eq(tables.project.id, PROJECT));
		const token = await seedKey("cache-token");
		// An entry outlives the test, so the prompt is unique per run.
		const prompt = `Same request ${randomUUID()}`;
		// The cache stores nothing under NODE_ENV=test.
		const send = async (tools: boolean) => {
			const originalNodeEnv = process.env.NODE_ENV;
			process.env.NODE_ENV = "development";
			try {
				return await agentRequest({
					token,
					sessionId: "cached",
					prompts: [prompt],
					tools,
				});
			} finally {
				process.env.NODE_ENV = originalNodeEnv;
			}
		};

		// Without tools a request takes no part, and the cache serves its repeat.
		await send(false);
		expect((await send(false)).headers.get("x-llmgateway-cache")).toBe("HIT");
		const served = upstream.length;

		// One that takes part reaches the provider every time.
		expect((await send(true)).headers.get("x-llmgateway-cache")).toBeNull();
		expect((await send(true)).headers.get("x-llmgateway-cache")).toBeNull();
		expect(upstream.length).toBe(served + 2);
	});

	test("a client session id reused by a teammate reads nothing of the owner's", async () => {
		const mine = await seedKey("owner-token");
		const teammate = await seedTeammate();
		await agentRequest({
			token: mine,
			sessionId: "earlier",
			prompts: ["Owner's private refactor"],
		});
		await agentRequest({
			token: mine,
			agent: "codex",
			sessionId: "guessable-session",
			prompts: ["Continue"],
		});
		expect(lastUpstream()).toContain("Owner's private refactor");

		// Same session id, another member: its own session and its own pin.
		await agentRequest({
			token: teammate,
			agent: "codex",
			sessionId: "guessable-session",
			prompts: ["Continue"],
		});
		expect(lastUpstream()).not.toContain("<shared_sessions>");
		expect(await storedTitles("teammate-id")).toEqual(["Continue"]);
	});

	test("sessions never cross projects", async () => {
		await db.insert(tables.project).values({
			id: "project-b",
			name: "Second Project",
			organizationId: "org-id",
			mode: "api-keys",
		});
		await setSharedSessions({ scope: "project" }, "project-b");
		await setSharedSessions({ scope: "project" });
		const first = await seedKey("project-a-token");
		const second = await seedKey("project-b-token", { projectId: "project-b" });

		await agentRequest({
			token: first,
			sessionId: "a-session",
			prompts: ["Project A secret plan"],
		});
		await agentRequest({
			token: second,
			agent: "codex",
			sessionId: "b-session",
			prompts: ["Continue"],
		});
		expect(lastUpstream()).not.toContain("<shared_sessions>");
		expect(await storedTitles(undefined, "project-b")).toEqual(["Continue"]);
		expect(await storedTitles()).toEqual(["Project A secret plan"]);
	});

	test("only sessions from the same workspace are shared", async () => {
		const token = await seedKey("workspace-token");
		await agentRequest({
			token,
			sessionId: "marketing",
			workspace: "/repo/marketing-site",
			prompts: ["Rewrite the landing page hero"],
		});
		await agentRequest({
			token,
			sessionId: "payments",
			workspace: "/repo/payments-api",
			prompts: ["Add idempotency keys"],
		});
		await agentRequest({
			token,
			agent: "codex",
			sessionId: "payments-codex",
			workspace: "/home/ci/payments-api",
			prompts: ["Continue"],
		});
		const context = lastUpstream();
		expect(context).toContain("Add idempotency keys");
		expect(context).not.toContain("Rewrite the landing page hero");
	});

	test("records a tool loop as one turn with its files and final answer", async () => {
		const token = await seedKey("loop-token");
		respond = () =>
			Response.json({
				id: "chatcmpl-tool",
				object: "chat.completion",
				created: 1,
				model: "gpt-4o-mini",
				choices: [
					{
						index: 0,
						finish_reason: "tool_calls",
						message: {
							role: "assistant",
							content: "Let me edit the handler.",
							tool_calls: [
								{
									id: "call_1",
									type: "function",
									function: {
										name: "Edit",
										arguments: JSON.stringify({
											file_path: "src/refunds.ts",
											old_string: "a",
											new_string: "b",
										}),
									},
								},
							],
						},
					},
				],
				usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
			});
		await agentRequest({
			token,
			sessionId: "loop",
			prompts: ["Add idempotency keys"],
		});
		let [session] = (
			await listSharedSessionSummaries({ projectId: PROJECT, limit: 5 })
		).sessions;
		let detail = await getSharedSession(PROJECT, session.id);
		expect(detail?.turns.map((turn) => turn.kind)).toEqual(["prompt"]);
		expect(detail?.files).toEqual(["src/refunds.ts"]);

		respond = undefined;
		await agentRequest({
			token,
			sessionId: "loop",
			prompts: ["Add idempotency keys"],
			stream: true,
		});
		[session] = (
			await listSharedSessionSummaries({ projectId: PROJECT, limit: 5 })
		).sessions;
		detail = await getSharedSession(PROJECT, session.id);
		expect(session).toMatchObject({ turnCount: 1, requestCount: 2 });
		expect(detail?.turns.map((turn) => turn.kind)).toEqual([
			"prompt",
			"answer",
		]);
		expect(detail?.turns[1].text).toContain("Add idempotency keys");
	});

	test("failed requests add nothing", async () => {
		const token = await seedKey("error-token");
		const response = await agentRequest({
			token,
			sessionId: "failing",
			prompts: ["TRIGGER_ERROR please"],
		});
		expect(response.status).toBeGreaterThanOrEqual(400);
		expect(await storedTitles()).toEqual([]);
	});

	test("Claude Code on /v1/messages hands off to Codex on /v1/responses", async () => {
		const token = await seedKey("surfaces-token");
		const claude = await app.request("/v1/messages", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"x-api-key": token,
				"anthropic-version": "2023-06-01",
				"User-Agent": AGENTS.claude,
			},
			body: JSON.stringify({
				model: MODEL,
				max_tokens: 256,
				metadata: {
					user_id: JSON.stringify({
						device_id: "device",
						session_id: "0d9f7c1e-claude",
					}),
				},
				system: [
					{
						type: "text",
						text: "You are Claude Code.\nWorking directory: /repo/payments-api",
						cache_control: { type: "ephemeral" },
					},
				],
				tools: [
					{
						name: "Edit",
						description: "Edit a file",
						input_schema: {
							type: "object",
							properties: { file_path: { type: "string" } },
						},
					},
				],
				messages: [
					{
						role: "user",
						content: [
							{
								type: "text",
								text: "<system-reminder>\nToday's date is 2026-12-11.\n</system-reminder>",
							},
							{
								type: "text",
								text: "Cap refund retries at 4 and name the header X-Retry-Budget",
							},
						],
					},
				],
			}),
		});
		expect(claude.status).toBe(200);
		expect(await waitForPendingWork(10_000)).toBe(0);
		expect(await storedTitles()).toEqual([
			"Cap refund retries at 4 and name the header X-Retry-Budget",
		]);

		// A second Claude Code session reads the first one back on /v1/messages.
		const resumed = await app.request("/v1/messages", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"x-api-key": token,
				"anthropic-version": "2023-06-01",
				"User-Agent": AGENTS.claude,
				"x-session-id": "second-claude-session",
			},
			body: JSON.stringify({
				model: MODEL,
				max_tokens: 256,
				system: "You are Claude Code.\nWorking directory: /repo/payments-api",
				tools: [
					{
						name: "Edit",
						description: "Edit a file",
						input_schema: { type: "object", properties: {} },
					},
				],
				messages: [{ role: "user", content: "Where were we?" }],
			}),
		});
		expect(resumed.status).toBe(200);
		expect(resumed.headers.get(SHARED_SESSIONS_RESPONSE_HEADER)).toBe("1");
		expect(await waitForPendingWork(10_000)).toBe(0);
		expect(lastUpstream()).toContain("X-Retry-Budget");

		const codex = await app.request("/v1/responses", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${token}`,
				"User-Agent": AGENTS.codex,
				session_id: "codex-conversation",
			},
			body: JSON.stringify({
				model: MODEL,
				instructions: "You are Codex, a coding agent.",
				input: [
					{
						type: "message",
						role: "user",
						content: [
							{
								type: "input_text",
								text: "<environment_context>\n  <cwd>/repo/payments-api</cwd>\n</environment_context>",
							},
						],
					},
					{
						type: "message",
						role: "user",
						content: [
							{ type: "input_text", text: "What did I decide about retries?" },
						],
					},
				],
				tools: [
					{
						type: "function",
						name: "apply_patch",
						description: "Apply a patch",
						parameters: {
							type: "object",
							properties: { input: { type: "string" } },
						},
					},
				],
			}),
		});
		expect(codex.status).toBe(200);
		expect(codex.headers.get(SHARED_SESSIONS_RESPONSE_HEADER)).toBe("2");
		expect(await waitForPendingWork(10_000)).toBe(0);
		const handoff = lastUpstream();
		expect(handoff).toContain("<shared_sessions>");
		expect(handoff).toContain("X-Retry-Budget");
		expect(handoff).toContain('agent=\\"Claude Code\\"');
		expect(await storedTitles()).toEqual([
			"What did I decide about retries?",
			"Where were we?",
			"Cap refund retries at 4 and name the header X-Retry-Budget",
		]);
	});

	describe("MCP tools", () => {
		async function callTool(
			token: string,
			name: string,
			args: Record<string, unknown> = {},
		) {
			const response = await app.request("/mcp", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Accept: "application/json, text/event-stream",
					Authorization: `Bearer ${token}`,
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name, arguments: args },
				}),
			});
			expect(response.status).toBe(200);
			const payload = (await response.json()) as {
				result: {
					isError?: boolean;
					content: { text: string }[];
					structuredContent?: {
						scope?: string;
						sessions?: { id: string; title: string; author: string }[];
						session?: { title: string; turns: { kind: string }[] };
					};
				};
			};
			return payload.result;
		}

		test("list and read the sessions the key may see", async () => {
			const mine = await seedKey("mcp-token");
			const teammate = await seedTeammate();
			await agentRequest({
				token: mine,
				sessionId: "mine",
				prompts: ["My refactor"],
			});
			await agentRequest({
				token: teammate,
				sessionId: "theirs",
				prompts: ["Teammate's migration"],
			});

			const own = await callTool(mine, "list-shared-sessions");
			expect(own.structuredContent?.scope).toBe("member");
			expect(
				own.structuredContent?.sessions?.map((session) => session.title),
			).toEqual(["My refactor"]);
			const ownId = own.structuredContent?.sessions?.[0].id ?? "";
			const read = await callTool(mine, "get-shared-session", { id: ownId });
			expect(read.structuredContent?.session).toMatchObject({
				title: "My refactor",
				turns: [{ kind: "prompt" }, { kind: "answer" }],
			});
			// A teammate cannot read it by id under the member scope.
			const denied = await callTool(teammate, "get-shared-session", {
				id: ownId,
			});
			expect(denied.isError).toBe(true);

			await setSharedSessions({ scope: "project" });
			const everyone = await callTool(mine, "list-shared-sessions");
			expect(
				everyone.structuredContent?.sessions?.map((session) => [
					session.title,
					session.author,
				]),
			).toEqual([
				["Teammate's migration", "teammate"],
				["My refactor", "you"],
			]);
			expect(
				(await callTool(teammate, "get-shared-session", { id: ownId }))
					.structuredContent?.session?.title,
			).toBe("My refactor");
		});

		test("refuse while the key creator's access is unconfirmed", async () => {
			const token = await seedKey("mcp-unconfirmed-token");
			await agentRequest({
				token,
				sessionId: "mine",
				prompts: ["My refactor"],
			});
			projectAccess.unavailable = true;
			const result = await callTool(token, "list-shared-sessions");
			expect(result.isError).toBe(true);
			expect(result.content[0].text).toContain("Could not confirm");
		});

		test("refuse when shared sessions are off", async () => {
			const token = await seedKey("mcp-off-token");
			await agentRequest({
				token,
				sessionId: "mine",
				prompts: ["My refactor"],
			});
			await setSharedSessions({ enabled: false });
			const result = await callTool(token, "list-shared-sessions");
			expect(result.isError).toBe(true);
			expect(result.content[0].text).toContain("not enabled");
		});
	});
});
