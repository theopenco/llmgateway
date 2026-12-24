import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { utils, write } from "xlsx";

import { redisClient } from "@/auth/config.js";
import { app } from "@/index.js";
import * as fileExtract from "@/lib/file-extract.js";
import { createTestUser, deleteAll } from "@/testing.js";
import * as playgroundKey from "@/utils/playground-key.js";

import { db, eq, tables } from "@llmgateway/db";
import {
	getClientIpFromHeaders,
	isIpAllowedByIamRules,
} from "@llmgateway/shared/client-ip";

import type * as AiModule from "ai";

// The memory extraction endpoint calls generateText through the gateway;
// stub it so tests are deterministic and offline. Everything else from "ai"
// stays real.
vi.mock("ai", async (importOriginal) => {
	const actual = await importOriginal<typeof AiModule>();
	return {
		...actual,
		generateText: vi.fn(async () => ({
			toolCalls: [
				{
					toolName: "save_memories",
					input: {
						memories: [
							"Hiring for the Stockholm team",
							"Hiring for the Stockholm team",
							"Prefers concise answers",
						],
					},
				},
			],
		})),
	};
});

async function createProject(
	token: string,
	body: Record<string, unknown> = {},
) {
	const res = await app.request("/chat-projects", {
		method: "POST",
		headers: { "Content-Type": "application/json", Cookie: token },
		body: JSON.stringify({ name: "Test Project", ...body }),
	});
	expect(res.status).toBe(201);
	const json = await res.json();
	return json.project as { id: string };
}

// Redis outlives a run, and every test uploads as the same user.
async function clearUploadLimits() {
	const keys = await redisClient.keys("chat_project_upload:*");
	if (keys.length) {
		await redisClient.del(...keys);
	}
}

beforeEach(clearUploadLimits);
afterEach(clearUploadLimits);

describe("chat-projects", () => {
	let token: string;

	beforeEach(async () => {
		token = await createTestUser();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		await deleteAll();
	});

	test.each(["xls", "xlsx"] as const)(
		"indexes a binary %s workbook through the upload route",
		async (format) => {
			const project = await createProject(token);
			vi.spyOn(playgroundKey, "resolvePlaygroundToken").mockResolvedValue(
				"test-token",
			);
			const upstream = vi
				.spyOn(globalThis, "fetch")
				.mockResolvedValue(
					new Response(
						JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] }),
						{ headers: { "Content-Type": "application/json" } },
					),
				);
			const workbook = utils.book_new();
			utils.book_append_sheet(
				workbook,
				utils.aoa_to_sheet([
					["Name", "Count"],
					["Sample", 42],
				]),
				"Inventory",
			);
			const response = await app.request(`/chat-projects/${project.id}/files`, {
				method: "POST",
				headers: { "Content-Type": "application/json", Cookie: token },
				body: JSON.stringify({
					name: `inventory.${format}`,
					mimeType:
						format === "xls"
							? "application/vnd.ms-excel"
							: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
					contentBase64: write(workbook, {
						type: "base64",
						bookType: format === "xls" ? "biff8" : "xlsx",
					}),
				}),
			});
			const body = await response.json();
			expect(response.status, JSON.stringify(body)).toBe(201);
			expect(body.file).toMatchObject({ status: "ready", chunkCount: 1 });
			expect(String(upstream.mock.calls[0]?.[1]?.body)).toContain("Sample,42");
		},
	);

	test("indexes extracted text without its NUL characters", async () => {
		const project = await createProject(token);
		vi.spyOn(fileExtract, "extractFileText").mockResolvedValue("a\0b");
		vi.spyOn(playgroundKey, "resolvePlaygroundToken").mockResolvedValue(
			"test-token",
		);
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			Response.json({ data: [{ index: 0, embedding: [1, 0] }] }),
		);
		const response = await app.request(`/chat-projects/${project.id}/files`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Cookie: token },
			body: JSON.stringify({
				name: "report.pdf",
				mimeType: "application/pdf",
				contentBase64: "AA==",
			}),
		});
		expect(response.status).toBe(201);
		expect(await db.query.chatProjectFile.findMany()).toMatchObject([
			{ content: "ab", status: "ready" },
		]);
	});

	test.each([true, false])(
		"file indexing respects an explicit billing key and keeps the personal fallback: %s",
		async (explicitKey) => {
			vi.stubEnv("CLIENT_IP_HEADER", "X-Client-Ip");
			const project = await createProject(token);
			const resolveKey = vi
				.spyOn(playgroundKey, "resolvePlaygroundToken")
				.mockResolvedValue("test-token");
			const upstream = vi
				.spyOn(globalThis, "fetch")
				.mockResolvedValue(
					new Response(
						JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] }),
						{ headers: { "Content-Type": "application/json" } },
					),
				);
			const res = await app.request(`/chat-projects/${project.id}/files`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Cookie: token,
					"x-client-ip": "192.0.2.1",
					...(explicitKey ? { "x-llmgateway-key": "test-token" } : {}),
				},
				body: JSON.stringify({
					name: "notes.md",
					mimeType: "text/markdown",
					content: "Project reference material.",
				}),
			});
			expect(res.status).toBe(201);
			expect(await res.json()).toMatchObject({
				file: { status: "ready", chunkCount: 1 },
			});
			expect(resolveKey).toHaveBeenCalledTimes(explicitKey ? 0 : 1);
			expect(upstream).toHaveBeenCalledWith(
				expect.stringContaining("/embeddings"),
				expect.objectContaining({
					headers: expect.objectContaining({
						authorization: "Bearer test-token",
						"x-client-ip": "192.0.2.1",
					}),
				}),
			);
		},
	);

	test("POST / creates a project with defaults", async () => {
		const res = await app.request("/chat-projects", {
			method: "POST",
			headers: { "Content-Type": "application/json", Cookie: token },
			body: JSON.stringify({
				name: "Docs Assistant",
				instructions: "Answer from the knowledge base.",
			}),
		});
		expect(res.status).toBe(201);
		const { project } = await res.json();
		expect(project.name).toBe("Docs Assistant");
		expect(project.description).toBe("");
		expect(project.instructions).toBe("Answer from the knowledge base.");
		expect(project.fileCount).toBe(0);
		expect(project.chatCount).toBe(0);
	});

	test.each([
		["no Content-Type", undefined],
		["a text/plain Content-Type", "text/plain"],
	])("POST / rejects a body sent with %s", async (_label, contentType) => {
		const req = new Request("http://localhost/chat-projects", {
			method: "POST",
			headers: { Cookie: token },
			body: JSON.stringify({ name: "Unparsed" }),
		});
		if (contentType) {
			req.headers.set("Content-Type", contentType);
		} else {
			req.headers.delete("Content-Type");
		}
		const res = await app.request(req);
		expect(res.status).toBe(415);
		expect(await db.query.chatProject.findMany()).toHaveLength(0);
	});

	test("POST / rejects a blank name", async () => {
		const res = await app.request("/chat-projects", {
			method: "POST",
			headers: { "Content-Type": "application/json", Cookie: token },
			body: JSON.stringify({ name: "   " }),
		});
		expect(res.status).toBe(400);
	});

	test("POST /chats and /projects without a JSON body return 400", async () => {
		for (const path of ["/chats", "/projects"]) {
			const res = await app.request(path, {
				method: "POST",
				headers: { Cookie: token },
			});
			expect(res.status).toBe(400);
		}
	});

	test("GET / lists only the user's projects", async () => {
		await createProject(token, { name: "Mine" });

		await db.insert(tables.user).values({
			id: "other-user-id",
			name: "Other",
			email: "other@example.com",
			emailVerified: true,
		});
		await db.insert(tables.chatProject).values({
			name: "Not Mine",
			userId: "other-user-id",
		});

		const res = await app.request("/chat-projects", {
			headers: { Cookie: token },
		});
		expect(res.status).toBe(200);
		const { projects } = await res.json();
		expect(projects).toHaveLength(1);
		expect(projects[0].name).toBe("Mine");
	});

	test("GET /{id} returns 403 for another user's project", async () => {
		await db.insert(tables.user).values({
			id: "other-user-id",
			name: "Other",
			email: "other@example.com",
			emailVerified: true,
		});
		const [other] = await db
			.insert(tables.chatProject)
			.values({ name: "Not Mine", userId: "other-user-id" })
			.returning();

		const res = await app.request(`/chat-projects/${other.id}`, {
			headers: { Cookie: token },
		});
		expect(res.status).toBe(403);
	});

	test("PATCH /{id} updates fields", async () => {
		const project = await createProject(token);
		const res = await app.request(`/chat-projects/${project.id}`, {
			method: "PATCH",
			headers: { "Content-Type": "application/json", Cookie: token },
			body: JSON.stringify({ instructions: "Be terse." }),
		});
		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json.project.instructions).toBe("Be terse.");
		expect(json.project.name).toBe("Test Project");
	});

	test("DELETE /{id} removes the project", async () => {
		const project = await createProject(token);
		const res = await app.request(`/chat-projects/${project.id}`, {
			method: "DELETE",
			headers: { Cookie: token },
		});
		expect(res.status).toBe(200);

		const gone = await app.request(`/chat-projects/${project.id}`, {
			headers: { Cookie: token },
		});
		expect(gone.status).toBe(404);
	});

	test("POST /{id}/files rejects files without extractable text", async () => {
		const project = await createProject(token);
		const res = await app.request(`/chat-projects/${project.id}/files`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Cookie: token },
			body: JSON.stringify({
				name: "empty.txt",
				mimeType: "text/plain",
				content: "   ",
			}),
		});
		expect(res.status).toBe(400);
	});

	test("POST /{id}/retrieve returns empty chunks without calling the gateway", async () => {
		const project = await createProject(token, {
			instructions: "Ground answers in the files.",
		});
		const res = await app.request(`/chat-projects/${project.id}/retrieve`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Cookie: token },
			body: JSON.stringify({ query: "anything" }),
		});
		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json.chunks).toEqual([]);
		expect(json.project.instructions).toBe("Ground answers in the files.");
	});

	test("memories support create, list, update, and delete", async () => {
		const project = await createProject(token);

		const created = await app.request(`/chat-projects/${project.id}/memories`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Cookie: token },
			body: JSON.stringify({ content: "Prefers concise answers" }),
		});
		expect(created.status).toBe(201);
		const { memory } = await created.json();
		expect(memory.content).toBe("Prefers concise answers");
		expect(memory.source).toBe("manual");

		const updated = await app.request(
			`/chat-projects/${project.id}/memories/${memory.id}`,
			{
				method: "PATCH",
				headers: { "Content-Type": "application/json", Cookie: token },
				body: JSON.stringify({ content: "Prefers detailed answers" }),
			},
		);
		expect(updated.status).toBe(200);

		const list = await app.request(`/chat-projects/${project.id}/memories`, {
			headers: { Cookie: token },
		});
		const { memories } = await list.json();
		expect(memories).toHaveLength(1);
		expect(memories[0].content).toBe("Prefers detailed answers");

		const deleted = await app.request(
			`/chat-projects/${project.id}/memories/${memory.id}`,
			{ method: "DELETE", headers: { Cookie: token } },
		);
		expect(deleted.status).toBe(200);

		const empty = await app.request(`/chat-projects/${project.id}/memories`, {
			headers: { Cookie: token },
		});
		expect((await empty.json()).memories).toHaveLength(0);
	});

	test("POST /{id}/retrieve includes project memories", async () => {
		const project = await createProject(token);
		await app.request(`/chat-projects/${project.id}/memories`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Cookie: token },
			body: JSON.stringify({ content: "Ismail is based in Lund, Sweden" }),
		});

		const res = await app.request(`/chat-projects/${project.id}/retrieve`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Cookie: token },
			body: JSON.stringify({ query: "anything" }),
		});
		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json.memories).toEqual(["Ismail is based in Lund, Sweden"]);
	});

	test("POST /{id}/memories/extract saves deduped memories from the exchange", async () => {
		const project = await createProject(token);
		// Already-saved memory matching one of the extractor's outputs.
		await app.request(`/chat-projects/${project.id}/memories`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Cookie: token },
			body: JSON.stringify({ content: "Prefers concise answers" }),
		});

		const res = await app.request(
			`/chat-projects/${project.id}/memories/extract`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json", Cookie: token },
				body: JSON.stringify({
					userMessage: "We're hiring for Stockholm. Keep answers short.",
					assistantMessage: "Noted — short answers about the Stockholm role.",
				}),
			},
		);
		expect(res.status).toBe(200);
		const { memories } = await res.json();
		// The mocked extractor returns a duplicated batch entry plus one that
		// already exists; only the single new fact survives.
		expect(memories).toHaveLength(1);
		expect(memories[0].content).toBe("Hiring for the Stockholm team");
		expect(memories[0].source).toBe("auto");

		const list = await app.request(`/chat-projects/${project.id}/memories`, {
			headers: { Cookie: token },
		});
		expect((await list.json()).memories).toHaveLength(2);
	});

	test("POST /{id}/memories/extract short-circuits at the memory cap", async () => {
		const project = await createProject(token);
		await db.insert(tables.chatProjectMemory).values(
			Array.from({ length: 50 }, (_, i) => ({
				projectId: project.id,
				content: `Existing fact ${i}`,
				source: "manual" as const,
			})),
		);

		const { generateText } = await import("ai");
		const callsBefore = vi.mocked(generateText).mock.calls.length;

		const res = await app.request(
			`/chat-projects/${project.id}/memories/extract`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json", Cookie: token },
				body: JSON.stringify({
					userMessage: "anything",
					assistantMessage: "anything at all",
				}),
			},
		);
		expect(res.status).toBe(200);
		expect((await res.json()).memories).toEqual([]);
		// The cap check returns before any model call.
		expect(vi.mocked(generateText).mock.calls.length).toBe(callsBefore);
	});

	test("POST /{id}/files rejects invalid binary uploads", async () => {
		const project = await createProject(token);
		const res = await app.request(`/chat-projects/${project.id}/files`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Cookie: token },
			body: JSON.stringify({
				name: "broken.pdf",
				mimeType: "application/pdf",
				contentBase64: Buffer.from("not a pdf").toString("base64"),
			}),
		});
		expect(res.status).toBe(400);
	});

	test("POST /chats accepts a valid projectId and rejects an invalid one", async () => {
		const project = await createProject(token);

		const invalid = await app.request("/chats", {
			method: "POST",
			headers: { "Content-Type": "application/json", Cookie: token },
			body: JSON.stringify({
				title: "Bad",
				model: "gpt-6.1-terra",
				projectId: "does-not-exist",
			}),
		});
		expect(invalid.status).toBe(400);

		const valid = await app.request("/chats", {
			method: "POST",
			headers: { "Content-Type": "application/json", Cookie: token },
			body: JSON.stringify({
				title: "Good",
				model: "gpt-6.1-terra",
				projectId: project.id,
			}),
		});
		expect(valid.status).toBe(201);
		const { chat } = await valid.json();
		expect(chat.projectId).toBe(project.id);

		const list = await app.request(`/chats?projectId=${project.id}`, {
			headers: { Cookie: token },
		});
		expect(list.status).toBe(200);
		const { chats } = await list.json();
		expect(chats).toHaveLength(1);
		expect(chats[0].id).toBe(chat.id);
	});
});

describe("knowledge file upload limits", () => {
	const PDF_TYPE = "application/pdf";
	const MB = 1024 * 1024;
	const pdf = [
		"%PDF-1.4",
		"1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
		"2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
		"3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> /Contents 4 0 R >> endobj",
		"4 0 obj << /Length 40 >> stream",
		"BT /F1 12 Tf 72 712 Td (Hello PDF) Tj ET",
		"endstream endobj",
		"trailer << /Root 1 0 R >>",
		"%%EOF",
	].join("\n");

	let token: string;

	beforeEach(async () => {
		vi.stubEnv("CLIENT_IP_HEADER", "X-Client-Ip");
		token = await createTestUser();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		await deleteAll();
	});

	/** Signs in another user who shares the test user's password. */
	async function signInAs(name: string) {
		const [account] = await db
			.select({ password: tables.account.password })
			.from(tables.account)
			.where(eq(tables.account.id, "test-account-id"));
		const email = `${name}@example.com`;
		await db
			.insert(tables.user)
			.values({ id: name, name, email, emailVerified: true });
		await db.insert(tables.account).values({
			id: `${name}-account`,
			providerId: "credential",
			accountId: name,
			userId: name,
			password: account!.password,
		});
		const res = await app.request("/auth/sign-in/email", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ email, password: "admin@example.com1A" }),
		});
		expect(res.status).toBe(200);
		return res.headers.get("set-cookie")!;
	}

	async function upload(
		projectId: string,
		{
			cookie = token,
			ip = "192.0.2.1",
			headers = {},
			name = "notes.txt",
			mimeType = "text/plain",
			bytes = "Project reference material.",
		}: {
			cookie?: string;
			ip?: string;
			headers?: Record<string, string>;
			name?: string;
			mimeType?: string;
			bytes?: string | Buffer;
		} = {},
	) {
		return await app.request(`/chat-projects/${projectId}/files`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Cookie: cookie,
				"X-Client-Ip": ip,
				...headers,
			},
			body: JSON.stringify({
				name,
				mimeType,
				contentBase64: Buffer.from(bytes).toString("base64"),
			}),
		});
	}

	/** Sends a body of `total` bytes and counts how much of it was taken. */
	async function uploadStream(
		projectId: string,
		total: number,
		headers: Record<string, string> = {},
	) {
		let read = 0;
		const chunk = new Uint8Array(64 * 1024).fill(0x61);
		const res = await app.request(`/chat-projects/${projectId}/files`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
				"X-Client-Ip": "192.0.2.1",
				...headers,
			},
			body: new ReadableStream<Uint8Array>({
				pull(controller) {
					read += chunk.length;
					controller.enqueue(chunk);
					if (read >= total) {
						controller.close();
					}
				},
			}),
			duplex: "half",
		} as RequestInit);
		return { res, read };
	}

	function mockIndexing() {
		vi.spyOn(playgroundKey, "resolvePlaygroundToken").mockResolvedValue(
			"test-token",
		);
		return vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async () =>
				Response.json({ data: [{ index: 0, embedding: [1, 0] }] }),
			);
	}

	/** Text extraction that finds nothing, so an upload stores no file. */
	function mockEmptyExtraction() {
		return vi.spyOn(fileExtract, "extractFileText").mockResolvedValue(" ");
	}

	test("the 21st upload of a user answers 429 without its file being read", async () => {
		const project = await createProject(token);
		const extract = mockEmptyExtraction();
		for (let i = 0; i < 20; i++) {
			// Another address each time: the user's own limit applies.
			const res = await upload(project.id, { ip: `192.0.2.${i + 1}` });
			expect(res.status).toBe(400);
		}
		expect(extract).toHaveBeenCalledTimes(20);

		const limited = await upload(project.id, { ip: "192.0.2.100" });
		expect(limited.status).toBe(429);
		expect(await limited.json()).toMatchObject({
			message: expect.stringContaining("Too many file uploads"),
		});
		expect(extract).toHaveBeenCalledTimes(20);

		const { res, read } = await uploadStream(project.id, 20 * MB);
		expect(res.status).toBe(429);
		expect(read).toBeLessThan(MB);

		const other = await signInAs("second-user");
		const otherProject = await createProject(other);
		expect(
			(await upload(otherProject.id, { cookie: other, ip: "198.51.100.1" }))
				.status,
		).toBe(400);
		expect(extract).toHaveBeenCalledTimes(21);
	});

	test("the 61st upload of an address answers 429, whoever sends it", async () => {
		const extract = mockEmptyExtraction();
		for (const name of ["one", "two", "three"]) {
			const cookie = await signInAs(name);
			const project = await createProject(cookie);
			for (let i = 0; i < 20; i++) {
				expect((await upload(project.id, { cookie })).status).toBe(400);
			}
			// Refused by the user's own limit, so not counted for the address.
			expect((await upload(project.id, { cookie })).status).toBe(429);
		}
		expect(extract).toHaveBeenCalledTimes(60);

		const project = await createProject(token);
		// Only the configured header names the client.
		const headers = { "X-Forwarded-For": "198.51.100.1" };
		expect((await upload(project.id, { headers })).status).toBe(429);
		expect(extract).toHaveBeenCalledTimes(60);

		expect((await upload(project.id, { ip: "198.51.100.1" })).status).toBe(400);
		expect(extract).toHaveBeenCalledTimes(61);
	});

	test("uploads without a client address share no limit", async () => {
		const extract = mockEmptyExtraction();
		await redisClient.set("chat_project_upload:ip:unknown", "1000");
		const project = await createProject(token);
		expect((await upload(project.id, { ip: "" })).status).toBe(400);
		expect(extract).toHaveBeenCalledTimes(1);
	});

	test("an oversized body answers 413 before it is parsed", async () => {
		const project = await createProject(token);
		const extract = mockEmptyExtraction();

		const declared = await uploadStream(project.id, 20 * MB, {
			"Content-Length": String(20 * MB),
		});
		expect(declared.res.status).toBe(413);
		expect(await declared.res.json()).toMatchObject({
			message: "The file is too large to upload",
		});
		expect(declared.read).toBeLessThan(MB);

		const streamed = await uploadStream(project.id, 40 * MB);
		expect(streamed.res.status).toBe(413);
		expect(streamed.read).toBeLessThan(16 * MB);
		expect(extract).not.toHaveBeenCalled();
	});

	test("a file of the largest accepted size passes the body limit", async () => {
		mockIndexing();
		vi.spyOn(fileExtract, "extractFileText").mockResolvedValue("text");
		const project = await createProject(token);
		const res = await upload(project.id, {
			name: "large.csv",
			mimeType: "text/csv",
			bytes: Buffer.alloc(10_000_000, "a"),
		});
		expect(res.status).toBe(201);
	});

	test("a project that cannot take the file is refused before the body is read", async () => {
		const other = await signInAs("second-user");
		const foreign = await createProject(other);
		const full = await createProject(token);
		await db.insert(tables.chatProjectFile).values(
			Array.from({ length: 20 }, (_, i) => ({
				projectId: full.id,
				name: `file-${i}.txt`,
				mimeType: "text/plain",
				size: 1,
				content: "a",
			})),
		);

		for (const [projectId, status] of [
			["missing", 404],
			[foreign.id, 403],
			[full.id, 400],
		] as const) {
			const { res, read } = await uploadStream(projectId, 20 * MB);
			expect(res.status).toBe(status);
			expect(read).toBeLessThan(MB);
		}
		expect(
			await (await uploadStream(full.id, 20 * MB)).res.json(),
		).toMatchObject({ message: "Projects can hold at most 20 files" });
	});

	test.each([
		["report.pdf", "application/octet-stream"],
		["report", PDF_TYPE],
	])("%s sent as %s needs a PDF header", async (name, mimeType) => {
		const project = await createProject(token);
		const res = await upload(project.id, {
			name,
			mimeType,
			bytes: "plain text",
		});
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({
			message: `${name} is not a valid PDF file`,
		});
		expect(await db.query.chatProjectFile.findMany()).toHaveLength(0);
	});

	test.each([
		["notes.txt", "text/plain", "Project notes", "Project notes"],
		["team.csv", "text/csv", "name,role\nAda,engineer", "Ada,engineer"],
		["report.pdf", PDF_TYPE, pdf, "Hello PDF"],
	])("%s is indexed", async (name, mimeType, bytes, text) => {
		const upstream = mockIndexing();
		const project = await createProject(token);
		const res = await upload(project.id, { name, mimeType, bytes });
		expect(res.status, await res.clone().text()).toBe(201);
		expect(await res.json()).toMatchObject({
			file: { name, status: "ready", chunkCount: 1 },
		});
		expect(JSON.stringify(upstream.mock.calls[0]?.[1]?.body)).toContain(text);
	});

	test("the embedding request keeps the address an IP rule checks", async () => {
		const upstream = mockIndexing();
		const project = await createProject(token);
		const res = await upload(project.id, {
			ip: "192.0.2.1",
			headers: { "X-Forwarded-For": "198.51.100.1" },
		});
		expect(res.status).toBe(201);

		const sent = new Headers(upstream.mock.calls[0]?.[1]?.headers);
		expect(sent.has("X-Forwarded-For")).toBe(false);
		const allows = (cidr: string) =>
			isIpAllowedByIamRules(
				[{ ruleType: "allow_ip_cidrs", ruleValue: { ipCidrs: [cidr] } }],
				getClientIpFromHeaders(sent) ?? undefined,
			);
		expect(allows("192.0.2.0/24")).toBe(true);
		expect(allows("198.51.100.0/24")).toBe(false);
	});
});
