import { once } from "node:events";
import { get } from "node:http";
import { crc32 } from "node:zlib";

import { serve } from "@hono/node-server";
import { generateText } from "ai";
import { getDocumentProxy } from "unpdf";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { redisClient } from "@/auth/config.js";
import { app } from "@/index.js";
import * as fileExtract from "@/lib/file-extract.js";
import { buildPdf } from "@/testing-pdf.js";
import { createTestUser, deleteAll } from "@/testing.js";
import * as playgroundKey from "@/utils/playground-key.js";

import { db, eq, sql, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import {
	getClientIpFromHeaders,
	isIpAllowedByIamRules,
} from "@llmgateway/shared/client-ip";

import type * as AiModule from "ai";
import type { AddressInfo } from "node:net";
import type * as UnpdfModule from "unpdf";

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

// Counts calls into the PDF parser; it still parses.
vi.mock("unpdf", async (importOriginal) => {
	const actual = await importOriginal<typeof UnpdfModule>();
	return { ...actual, getDocumentProxy: vi.fn(actual.getDocumentProxy) };
});

const XLSX_MIME =
	"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const SPREADSHEET_MESSAGE =
	"Spreadsheets are not supported. Export the sheet as CSV and upload that.";
const UNSUPPORTED_MESSAGE =
	"This file type is not supported. Upload a PDF, CSV or text file.";

const zipHeader = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const officeHeader = Buffer.from([
	0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1,
]);

function buildZip(entries: Record<string, string>) {
	const files: Buffer[] = [];
	const directory: Buffer[] = [];
	let offset = 0;
	for (const [name, text] of Object.entries(entries)) {
		const data = Buffer.from(text);
		// Fields the local and the central header share, from "version needed" on.
		const shared = Buffer.alloc(26);
		shared.writeUInt16LE(20, 0);
		shared.writeUInt32LE(crc32(data), 10);
		shared.writeUInt32LE(data.length, 14);
		shared.writeUInt32LE(data.length, 18);
		shared.writeUInt16LE(name.length, 22);
		const file = Buffer.concat([zipHeader, shared, Buffer.from(name), data]);
		const tail = Buffer.alloc(14);
		tail.writeUInt32LE(offset, 10);
		directory.push(
			Buffer.from([0x50, 0x4b, 0x01, 0x02, 20, 0]),
			shared,
			tail,
			Buffer.from(name),
		);
		files.push(file);
		offset += file.length;
	}
	const end = Buffer.alloc(22);
	end.write("PK\x05\x06", "latin1");
	end.writeUInt16LE(files.length, 8);
	end.writeUInt16LE(files.length, 10);
	end.writeUInt32LE(Buffer.concat(directory).length, 12);
	end.writeUInt32LE(offset, 16);
	return Buffer.concat([...files, ...directory, end]);
}

function buildWorkbook() {
	const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
	const main = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
	const officeRels =
		"http://schemas.openxmlformats.org/officeDocument/2006/relationships";
	const packageRels =
		"http://schemas.openxmlformats.org/package/2006/relationships";
	return buildZip({
		"[Content_Types].xml": `${xml}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/xl/workbook.xml" ContentType="${XLSX_MIME}.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`,
		"_rels/.rels": `${xml}<Relationships xmlns="${packageRels}"><Relationship Id="rId1" Type="${officeRels}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
		"xl/workbook.xml": `${xml}<workbook xmlns="${main}" xmlns:r="${officeRels}"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets><definedNames><definedName name="Totals">Sheet1!$A$1:$J$10</definedName></definedNames></workbook>`,
		"xl/_rels/workbook.xml.rels": `${xml}<Relationships xmlns="${packageRels}"><Relationship Id="rId1" Type="${officeRels}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
		"xl/worksheets/sheet1.xml": `${xml}<worksheet xmlns="${main}"><sheetData><row r="1"><c r="A1"><v>42</v></c></row></sheetData></worksheet>`,
	});
}

const smallPdf = Buffer.from(
	[
		"%PDF-1.4",
		"1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
		"2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
		"3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >> endobj",
		"4 0 obj << /Length 40 >> stream",
		"BT /F1 12 Tf 72 712 Td (Hello PDF) Tj ET",
		"endstream endobj",
		"5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj",
		"trailer << /Root 1 0 R >>",
		"%%EOF",
	].join("\n"),
);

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

	async function upload(body: {
		name: string;
		mimeType: string;
		bytes?: Buffer;
		content?: string;
	}) {
		const project = await createProject(token);
		vi.spyOn(playgroundKey, "resolvePlaygroundToken").mockResolvedValue(
			"test-token",
		);
		vi.mocked(getDocumentProxy).mockClear();
		const embed = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async () =>
				Response.json({ data: [{ index: 0, embedding: [1, 0] }] }),
			);
		const { bytes, ...rest } = body;
		const response = await app.request(`/chat-projects/${project.id}/files`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Cookie: token },
			body: JSON.stringify({
				...rest,
				...(bytes ? { contentBase64: bytes.toString("base64") } : {}),
			}),
		});
		return { response, json: await response.json(), embed };
	}

	async function expectRefused(
		body: Parameters<typeof upload>[0],
		message: string,
	) {
		const { response, json, embed } = await upload(body);
		expect({ status: response.status, message: json.message }).toEqual({
			status: 400,
			message,
		});
		expect(getDocumentProxy).not.toHaveBeenCalled();
		expect(embed).not.toHaveBeenCalled();
		expect(await db.query.chatProjectFile.findMany()).toHaveLength(0);
	}

	const workbookEntry = Buffer.concat([
		zipHeader,
		Buffer.from("xl/workbook.xml"),
	]);

	test.each([
		["its name", "report.XLSX", "text/plain", Buffer.from("a,b")],
		["its mime type", "report", XLSX_MIME, Buffer.from("a,b")],
		["its content", "notes.txt", "text/plain", workbookEntry],
		["its content behind a PDF name", "a.pdf", "text/plain", workbookEntry],
		["a legacy header and name", "a.xls", "text/plain", officeHeader],
		[
			"a legacy header and mime type behind a CSV name",
			"a.csv",
			"application/vnd.ms-excel",
			officeHeader,
		],
	])("refuses a spreadsheet by %s", async (_label, name, mimeType, bytes) => {
		await expectRefused({ name, mimeType, bytes }, SPREADSHEET_MESSAGE);
	});

	test.each([
		["names.xlsx", XLSX_MIME],
		["names.txt", "text/plain"],
		["names.pdf", "application/pdf"],
	])("refuses a workbook sent as %s before parsing", async (name, mimeType) => {
		await expectRefused(
			{ name, mimeType, bytes: buildWorkbook() },
			SPREADSHEET_MESSAGE,
		);
	});

	test.each([
		["a workbook", workbookEntry, SPREADSHEET_MESSAGE],
		["a legacy Office file", officeHeader, UNSUPPORTED_MESSAGE],
	])(
		"names the file type of %s over the PDF size limit",
		async (_label, header, message) => {
			const bytes = Buffer.concat([header, Buffer.alloc(5_000_000)]);
			await expectRefused(
				{ name: "report.pdf", mimeType: "application/pdf", bytes },
				message,
			);
		},
	);

	test.each([
		["a legacy Office file", officeHeader],
		["another zip", buildZip({ "word/document.xml": "<w:document/>" })],
	])("refuses %s under a text name", async (_label, bytes) => {
		await expectRefused(
			{ name: "notes.txt", mimeType: "text/plain", bytes },
			UNSUPPORTED_MESSAGE,
		);
	});

	test.each([
		["report.xlsx", "text/plain", "a,b", SPREADSHEET_MESSAGE],
		["report", XLSX_MIME, "a,b", SPREADSHEET_MESSAGE],
		[
			"notes.txt",
			"text/plain",
			"PK\u0003\u0004xl/workbook.xml",
			SPREADSHEET_MESSAGE,
		],
		[
			"notes.txt",
			"text/plain",
			"PK\u0003\u0004word/document.xml",
			UNSUPPORTED_MESSAGE,
		],
	])(
		"refuses text content of %s as %s",
		async (name, mimeType, content, message) => {
			await expectRefused({ name, mimeType, content }, message);
		},
	);

	test.each([
		["data.csv", "text/csv", "name,count\nSample,42"],
		["data.csv", "application/vnd.ms-excel", "name,count\nSample,42"],
		["notes.txt", "text/plain", "The path xl/ is only text here."],
	])(
		"indexes %s sent as %s in both body forms",
		async (name, mimeType, text) => {
			for (const body of [{ bytes: Buffer.from(text) }, { content: text }]) {
				const { response, json, embed } = await upload({
					name,
					mimeType,
					...body,
				});
				expect(response.status, JSON.stringify(json)).toBe(201);
				expect(json.file).toMatchObject({ status: "ready", chunkCount: 1 });
				expect(
					JSON.parse(String(embed.mock.lastCall?.[1]?.body)),
				).toMatchObject({
					input: [text],
				});
			}
		},
	);

	test("indexes a PDF", async () => {
		const { response, json, embed } = await upload({
			name: "guide.pdf",
			mimeType: "application/pdf",
			bytes: smallPdf,
		});
		expect(response.status, JSON.stringify(json)).toBe(201);
		expect(getDocumentProxy).toHaveBeenCalledTimes(1);
		expect(String(embed.mock.lastCall?.[1]?.body)).toContain("Hello PDF");
	});

	test("answers another request while it reads a long PDF", async () => {
		const server = serve({
			fetch: app.fetch,
			port: 0,
			overrideGlobalObjects: false,
		});
		try {
			await once(server, "listening");
			const { port } = server.address() as AddressInfo;
			const events: string[] = [];
			let answered = Promise.resolve();
			const { getDocumentProxy: openPdf } =
				await vi.importActual<typeof UnpdfModule>("unpdf");
			vi.mocked(getDocumentProxy).mockImplementationOnce(async (...args) => {
				const pdf = await openPdf(...args);
				const getPage = pdf.getPage.bind(pdf);
				pdf.getPage = async (pageNumber: number) => {
					if (pageNumber === 1) {
						events.push("first page");
						answered = once(
							get(`http://127.0.0.1:${port}/chat-projects`),
							"response",
						).then(([res]) => {
							events.push(`answered ${res.statusCode}`);
							res.resume();
						});
					}
					if (pageNumber === 2000) {
						events.push("last page");
					}
					return await getPage(pageNumber);
				};
				return pdf;
			});

			const { response } = await upload({
				name: "report.pdf",
				mimeType: "application/pdf",
				bytes: buildPdf([["hello"], ...Array.from({ length: 1999 }, () => [])]),
			});
			await answered;

			expect(response.status).toBe(201);
			expect(events).toEqual(["first page", "answered 401", "last page"]);
		} finally {
			server.close();
		}
	});

	test("lists and deletes a spreadsheet that is already stored", async () => {
		const project = await createProject(token);
		const [stored] = await db
			.insert(tables.chatProjectFile)
			.values({
				projectId: project.id,
				name: "budget.xlsx",
				mimeType: XLSX_MIME,
				size: 10,
				content: "# Sheet1\n42",
				status: "ready",
			})
			.returning();
		const path = `/chat-projects/${project.id}`;
		const detail = await app.request(path, { headers: { Cookie: token } });
		expect(detail.status).toBe(200);
		expect((await detail.json()).files).toMatchObject([
			{ id: stored.id, name: "budget.xlsx", status: "ready" },
		]);
		const deleted = await app.request(`${path}/files/${stored.id}`, {
			method: "DELETE",
			headers: { Cookie: token },
		});
		expect(deleted.status).toBe(200);
		expect(await db.query.chatProjectFile.findMany()).toHaveLength(0);
	});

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

	async function uploadWithGatewayError(gatewayError: () => Response | Error) {
		const project = await createProject(token);
		vi.spyOn(playgroundKey, "resolvePlaygroundToken").mockResolvedValue(
			"test-token",
		);
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
			const result = gatewayError();
			if (result instanceof Error) {
				throw result;
			}
			return result;
		});
		const logError = vi
			.spyOn(logger, "error")
			.mockImplementation(() => undefined);
		const response = await app.request(`/chat-projects/${project.id}/files`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Cookie: token },
			body: JSON.stringify({
				name: "notes.md",
				mimeType: "text/markdown",
				content: "Project reference material.",
			}),
		});
		return {
			status: response.status,
			message: (await response.json()).message as string,
			alerts: logError.mock.calls.length,
			files: await db.query.chatProjectFile.findMany(),
		};
	}

	// The gateway's answers, see `providerAccountErrorResponse`.
	const OWN_KEY_MESSAGE =
		"The request failed on your own openai provider key. Provider text";
	const gatewayError = (
		status: number,
		error: { message: string; code: string },
		headers?: Record<string, string>,
	) =>
		Response.json(
			{ error: { ...error, type: "upstream_error", param: null } },
			{ status, headers },
		);

	test.each([
		["its credential", { "x-should-retry": "false" }],
		["its account", { "x-should-retry": "false", "Retry-After": "30" }],
	])(
		"file indexing answers 400 when the caller's own provider key is refused for %s",
		async (_name, headers) => {
			const result = await uploadWithGatewayError(() =>
				gatewayError(
					502,
					{ message: OWN_KEY_MESSAGE, code: "provider_key_error" },
					headers,
				),
			);

			const message = `Your provider key was refused. ${OWN_KEY_MESSAGE}`;
			expect(result).toMatchObject({
				status: 400,
				message,
				alerts: 0,
				files: [{ status: "error", error: message }],
			});
		},
	);

	test("retrieval answers 400 when the caller's own provider key is refused", async () => {
		const { response } = await upload({
			name: "notes.md",
			mimeType: "text/markdown",
			content: "Project reference material.",
		});
		expect(response.status).toBe(201);
		const [file] = await db.query.chatProjectFile.findMany();
		vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
			gatewayError(
				502,
				{ message: OWN_KEY_MESSAGE, code: "provider_key_error" },
				{ "x-should-retry": "false" },
			),
		);

		const res = await app.request(`/chat-projects/${file.projectId}/retrieve`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Cookie: token },
			body: JSON.stringify({ query: "anything" }),
		});
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({
			message: `Your provider key was refused. ${OWN_KEY_MESSAGE}`,
		});
	});

	test.each([
		[
			"a refused platform key",
			() =>
				gatewayError(
					502,
					{ message: "Provider error", code: "upstream_error" },
					{ "x-should-retry": "false" },
				),
			"Provider error",
		],
		[
			"a rate limit on the caller's own key",
			() =>
				gatewayError(
					502,
					{ message: OWN_KEY_MESSAGE, code: "provider_key_error" },
					{ "Retry-After": "30" },
				),
			OWN_KEY_MESSAGE,
		],
		[
			"a provider timeout on the caller's own key",
			() =>
				gatewayError(502, {
					message: OWN_KEY_MESSAGE,
					code: "provider_key_error",
				}),
			OWN_KEY_MESSAGE,
		],
		[
			"a provider outage",
			() =>
				gatewayError(503, {
					message: "Provider error",
					code: "upstream_error",
				}),
			"Provider error",
		],
		[
			"an upstream timeout",
			() => gatewayError(504, { message: "Timed out", code: "timeout" }),
			"Timed out",
		],
		[
			"our own time limit",
			() => new DOMException("The operation timed out", "TimeoutError"),
			"Failed to index the file",
		],
	])(
		"file indexing keeps the 502 and its alert for %s",
		async (_name, error, message) => {
			expect(await uploadWithGatewayError(error)).toMatchObject({
				status: 502,
				message,
				alerts: 1,
				files: [{ status: "error", error: message }],
			});
		},
	);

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

	test("POST /{id}/files keeps the general size limit for a text file", async () => {
		const project = await createProject(token);
		const res = await app.request(`/chat-projects/${project.id}/files`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Cookie: token },
			body: JSON.stringify({
				name: "notes.txt",
				mimeType: "text/plain",
				contentBase64: Buffer.alloc(6_000_000, "a").toString("base64"),
			}),
		});
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({
			message: "notes.txt has too much text to index (max 500000 characters)",
		});
	});

	test.each([
		{
			reason: "too_large",
			file: () => Buffer.alloc(5_000_001, "\n"),
			message:
				"report.pdf is too large. PDFs can be up to 5 MB. Split it or upload the text.",
		},
		{
			reason: "too_many_pages",
			file: () => buildPdf(Array.from({ length: 2001 }, () => ["x"])),
			message:
				"report.pdf has too many pages (max 2,000). Split it into smaller PDFs.",
		},
		{
			reason: "too_much_text",
			file: () =>
				buildPdf(
					Array.from({ length: 6 }, () =>
						Array.from({ length: 50 }, () => "a".repeat(2000)),
					),
				),
			message: "report.pdf has too much text to index (max 500000 characters)",
		},
		{
			reason: "invalid_pdf",
			file: () => Buffer.from("not a pdf"),
			message: "report.pdf is not a valid PDF file",
		},
		{
			reason: "unreadable",
			file: () => Buffer.from("%PDF-1.4 without a document"),
			message: "Could not extract text from report.pdf",
		},
	])(
		"POST /{id}/files refuses a PDF: $reason",
		async ({ reason, file, message }) => {
			const project = await createProject(token);
			const upstream = vi.spyOn(globalThis, "fetch");
			const warn = vi.spyOn(logger, "warn");

			const res = await app.request(`/chat-projects/${project.id}/files`, {
				method: "POST",
				headers: { "Content-Type": "application/json", Cookie: token },
				body: JSON.stringify({
					name: "report.pdf",
					mimeType: "application/pdf",
					contentBase64: file().toString("base64"),
				}),
			});

			expect(res.status).toBe(400);
			expect(await res.json()).toMatchObject({ message });
			expect(await db.query.chatProjectFile.findMany()).toEqual([]);
			expect(upstream).not.toHaveBeenCalled();
			const logged = warn.mock.calls.filter(
				([text]) => text === "Could not index an uploaded file",
			);
			expect(logged).toEqual([
				[expect.any(String), { reason, durationMs: expect.any(Number) }],
			]);
		},
	);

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

	describe("uploads that overlap", () => {
		const names = ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"];

		function deferred<T = undefined>() {
			let resolve: (value: T) => void = () => {};
			const promise = new Promise<T>((settle) => {
				resolve = settle;
			});
			return { promise, resolve };
		}

		/** Holds uploads at the text extraction, which follows the early checks. */
		function holdExtraction(uploads: number) {
			const arrived = deferred();
			const released = deferred();
			let waiting = 0;
			vi.spyOn(fileExtract, "extractFileText").mockImplementation(
				async (name) => {
					waiting++;
					if (waiting === uploads) {
						arrived.resolve(undefined);
					}
					await released.promise;
					return `Text of ${name}`;
				},
			);
			return {
				arrived: arrived.promise,
				release: () => released.resolve(undefined),
			};
		}

		async function storeFiles(projectId: string, amount: number) {
			const statuses = ["ready", "processing", "error"] as const;
			await db.insert(tables.chatProjectFile).values(
				Array.from({ length: amount }, (_, i) => ({
					projectId,
					name: `file-${i}.txt`,
					mimeType: "text/plain",
					size: 1,
					content: "a",
					status: statuses[i % statuses.length],
				})),
			);
		}

		async function answer(res: Response) {
			const { message } = await res.json();
			return { status: res.status, message };
		}

		const full = {
			status: 400,
			message: "Projects can hold at most 20 files",
		};

		test("only one of them takes the last place in a project", async () => {
			const embed = mockIndexing();
			const project = await createProject(token);
			await storeFiles(project.id, 19);
			const { arrived, release } = holdExtraction(names.length);

			const uploads = names.map((name) => upload(project.id, { name }));
			await arrived;
			release();
			const answers = await Promise.all(
				(await Promise.all(uploads)).map(answer),
			);

			expect(answers.filter(({ status }) => status === 201)).toHaveLength(1);
			expect(answers.filter(({ status }) => status !== 201)).toEqual(
				Array.from({ length: names.length - 1 }, () => full),
			);
			expect(await db.query.chatProjectFile.findMany()).toHaveLength(20);
			expect(await db.query.chatProjectFileChunk.findMany()).toHaveLength(1);
			expect(embed).toHaveBeenCalledTimes(1);
		});

		test("all of them are stored in an empty project", async () => {
			mockIndexing();
			const project = await createProject(token);
			const { arrived, release } = holdExtraction(names.length);

			const uploads = names.map((name) => upload(project.id, { name }));
			await arrived;
			release();

			for (const res of await Promise.all(uploads)) {
				expect(res.status).toBe(201);
			}
			const files = await db.query.chatProjectFile.findMany({
				where: { projectId: { eq: project.id } },
				orderBy: { name: "asc" },
			});
			expect(files.map(({ name, status }) => ({ name, status }))).toEqual(
				names.map((name) => ({ name, status: "ready" })),
			);
			expect(await db.query.chatProjectFileChunk.findMany()).toHaveLength(
				names.length,
			);
		});

		test("a file refused after it was read leaves nothing behind", async () => {
			const embed = mockIndexing();
			const project = await createProject(token);
			await storeFiles(project.id, 19);
			const { arrived, release } = holdExtraction(1);

			const refused = upload(project.id, { name: "refused.txt" });
			await arrived;
			await storeFiles(project.id, 1);
			release();

			expect(await answer(await refused)).toEqual(full);
			const files = await db.query.chatProjectFile.findMany();
			expect(files).toHaveLength(20);
			expect(files.map(({ name }) => name)).not.toContain("refused.txt");
			expect(await db.query.chatProjectFileChunk.findMany()).toEqual([]);
			expect(embed).not.toHaveBeenCalled();
		});

		test("an upload does not wait for one to another project", async () => {
			mockIndexing();
			const busy = await createProject(token);
			const other = await createProject(token);

			const { waiting } = await db.transaction(async (tx) => {
				await tx
					.select()
					.from(tables.chatProject)
					.where(eq(tables.chatProject.id, busy.id))
					.for("update");
				const pending = upload(busy.id);
				await vi.waitFor(
					async () => {
						const { rows } = await db.execute<{ count: number }>(
							sql`select count(*)::int as count from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
						);
						expect(rows[0]?.count).toBe(1);
					},
					{ timeout: 5000, interval: 10 },
				);

				expect((await upload(other.id)).status).toBe(201);
				expect(
					await db.query.chatProjectFile.findMany({
						where: { projectId: { eq: busy.id } },
					}),
				).toEqual([]);
				return { waiting: { pending } };
			});
			expect((await waiting.pending).status).toBe(201);
		});

		test("an upload does not wait for the embeddings of another", async () => {
			const embed = mockIndexing();
			const requested = deferred();
			const embedded = deferred<Response>();
			embed.mockImplementationOnce(async () => {
				requested.resolve(undefined);
				return await embedded.promise;
			});
			const project = await createProject(token);

			const slow = upload(project.id, { name: "slow.txt" });
			await requested.promise;
			expect((await upload(project.id)).status).toBe(201);

			embedded.resolve(
				Response.json({ data: [{ index: 0, embedding: [1, 0] }] }),
			);
			expect((await slow).status).toBe(201);
		});

		test.each([
			{
				change: "deleted",
				refusal: { status: 404, message: "Project not found" },
			},
			{
				change: "given to another user",
				refusal: { status: 403, message: "Forbidden" },
			},
		])(
			"a project $change while its file is read refuses the file",
			async ({ change, refusal }) => {
				const embed = mockIndexing();
				const project = await createProject(token);
				const { arrived, release } = holdExtraction(1);

				const refused = upload(project.id);
				await arrived;
				if (change === "deleted") {
					const res = await app.request(`/chat-projects/${project.id}`, {
						method: "DELETE",
						headers: { Cookie: token },
					});
					expect(res.status).toBe(200);
				} else {
					await signInAs("second-user");
					await db
						.update(tables.chatProject)
						.set({ userId: "second-user" })
						.where(eq(tables.chatProject.id, project.id));
				}
				release();

				expect(await answer(await refused)).toEqual(refusal);
				expect(await db.query.chatProjectFile.findMany()).toEqual([]);
				expect(embed).not.toHaveBeenCalled();
			},
		);
	});
});

describe("project memories that overlap", () => {
	// What the stubbed model finds, without its duplicate.
	const found = ["Hiring for the Stockholm team", "Prefers concise answers"];

	let token: string;

	beforeEach(async () => {
		token = await createTestUser();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await deleteAll();
	});

	async function post(path: string, body: Record<string, string>) {
		const res = await app.request(`/chat-projects/${path}`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
				"x-llmgateway-key": "test-token",
			},
			body: JSON.stringify(body),
		});
		return { status: res.status, json: await res.json() };
	}

	async function add(projectId: string, content: string) {
		return await post(`${projectId}/memories`, { content });
	}

	async function extract(projectId: string) {
		const { status, json } = await post(`${projectId}/memories/extract`, {
			userMessage: "We're hiring for Stockholm. Keep answers short.",
			assistantMessage: "Noted.",
		});
		const memories = json.memories as { content: string }[] | undefined;
		return {
			status,
			message: json.message as string | undefined,
			saved: memories?.map(({ content }) => content),
		};
	}

	async function storeMemories(projectId: string, amount: number) {
		await db.insert(tables.chatProjectMemory).values(
			Array.from({ length: amount }, (_, i) => ({
				projectId,
				content: `Existing fact ${i}`,
			})),
		);
	}

	async function storedMemories(projectId: string) {
		const rows = await db.query.chatProjectMemory.findMany({
			where: { projectId: { eq: projectId } },
		});
		return rows.map(({ content }) => content);
	}

	/** Holds the next model calls, which follow the early read. */
	function holdModel(calls: number, findsFacts = true) {
		const model = vi.mocked(generateText);
		const answer = model.getMockImplementation()!;
		let release = () => {};
		const released = new Promise<void>((resolve) => {
			release = resolve;
		});
		const arrived = new Promise<void>((resolve) => {
			let waiting = 0;
			for (let i = 0; i < calls; i++) {
				model.mockImplementationOnce(async (options) => {
					waiting++;
					if (waiting === calls) {
						resolve();
					}
					await released;
					const result = await answer(options);
					return findsFacts ? result : { ...result, toolCalls: [] };
				});
			}
		});
		return { arrived, release };
	}

	/** Locks the project's row until every started request waits for it. */
	async function withProjectLocked<T>(
		projectId: string,
		start: () => Promise<T>[],
		whileLocked: () => Promise<void> = async () => {},
	) {
		const { requests } = await db.transaction(async (tx) => {
			await tx
				.select()
				.from(tables.chatProject)
				.where(eq(tables.chatProject.id, projectId))
				.for("update");
			const pending = start();
			await vi.waitFor(
				async () => {
					const { rows } = await db.execute<{ count: number }>(
						sql`select count(*)::int as count from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
					);
					expect(rows[0]?.count).toBe(pending.length);
				},
				{ timeout: 5000, interval: 10 },
			);
			await whileLocked();
			return { requests: pending };
		});
		return await Promise.all(requests);
	}

	test("only one added by hand takes the last place", async () => {
		const project = await createProject(token);
		await storeMemories(project.id, 49);

		const answers = await withProjectLocked(project.id, () =>
			["a", "b", "c", "d"].map((content) => add(project.id, content)),
		);

		const saved = answers.filter(({ status }) => status === 201);
		expect(saved).toHaveLength(1);
		const refused = answers.filter(({ status }) => status !== 201);
		expect(
			refused.map(({ status, json }) => ({ status, message: json.message })),
		).toEqual(
			Array.from({ length: 3 }, () => ({
				status: 400,
				message: "Projects can hold at most 50 memories",
			})),
		);
		const stored = await storedMemories(project.id);
		expect(stored).toHaveLength(50);
		expect(stored).toContain(saved[0]?.json.memory.content);
	});

	test.each([
		{
			label: "what still fits, in the model's order",
			before: 47,
			added: ["Added 1", "Added 2"],
			saved: found.slice(0, 1),
		},
		{
			label: "nothing once the project is full",
			before: 47,
			added: ["Added 1", "Added 2", "Added 3"],
			saved: [],
		},
		{
			label: "no fact added by hand meanwhile",
			before: 0,
			added: [found[0]!.toUpperCase()],
			saved: found.slice(1),
		},
	])("an extraction saves $label", async ({ before, added, saved }) => {
		const project = await createProject(token);
		if (before) {
			await storeMemories(project.id, before);
		}
		const { arrived, release } = holdModel(1);

		const extraction = extract(project.id);
		await arrived;
		for (const content of added) {
			expect((await add(project.id, content)).status).toBe(201);
		}
		release();

		expect(await extraction).toEqual({ status: 200, saved });
		const stored = await storedMemories(project.id);
		expect(stored).toHaveLength(before + added.length + saved.length);
		expect(stored).toEqual(expect.arrayContaining([...added, ...saved]));
	});

	test("two extractions that find the same facts save them once", async () => {
		const project = await createProject(token);
		const { arrived, release } = holdModel(2);

		const extractions = [extract(project.id), extract(project.id)];
		await arrived;
		release();

		const answers = await Promise.all(extractions);
		expect(answers.map(({ status }) => status)).toEqual([200, 200]);
		expect(answers.flatMap(({ saved }) => saved)).toEqual(found);
		expect((await storedMemories(project.id)).sort()).toEqual(found);
	});

	const deleted = {
		change: "deleted",
		refusal: { status: 404, message: "Project not found" },
	};
	const givenAway = {
		change: "given to another user",
		refusal: { status: 403, message: "Forbidden" },
	};

	test.each([
		{ ...deleted, findsFacts: true },
		{ ...givenAway, findsFacts: true },
		{ ...deleted, findsFacts: false },
		{ ...givenAway, findsFacts: false },
	])(
		"a project $change during the model call is refused (finds facts: $findsFacts)",
		async ({ change, refusal, findsFacts }) => {
			const project = await createProject(token);
			const { arrived, release } = holdModel(1, findsFacts);

			const extraction = extract(project.id);
			await arrived;
			if (change === "deleted") {
				const res = await app.request(`/chat-projects/${project.id}`, {
					method: "DELETE",
					headers: { Cookie: token },
				});
				expect(res.status).toBe(200);
			} else {
				await db.insert(tables.user).values({
					id: "second-user",
					name: "Second",
					email: "second@example.com",
					emailVerified: true,
				});
				await db
					.update(tables.chatProject)
					.set({ userId: "second-user" })
					.where(eq(tables.chatProject.id, project.id));
			}
			release();

			expect(await extraction).toEqual(refusal);
			expect(await db.query.chatProjectMemory.findMany()).toEqual([]);
		},
	);

	test("an extraction does not wait for one in another project", async () => {
		const busy = await createProject(token);
		const other = await createProject(token);

		const answers = await withProjectLocked(
			busy.id,
			() => [extract(busy.id)],
			async () => {
				expect(await extract(other.id)).toEqual({ status: 200, saved: found });
				expect(await storedMemories(busy.id)).toEqual([]);
			},
		);
		expect(answers).toEqual([{ status: 200, saved: found }]);
	});
});
