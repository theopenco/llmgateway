import { once } from "node:events";
import {
	brotliCompressSync,
	deflateRawSync,
	deflateSync,
	gzipSync,
	zstdCompressSync,
} from "node:zlib";

import { serve } from "@hono/node-server";
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { describe, expect, it, vi } from "vitest";

import { internalApiOriginHeaders } from "@/lib/api-origin.js";
import { resolveOrganizationIdForToken } from "@/lib/org-rate-limit.js";

import {
	MAX_BODY_BYTES_WITHOUT_KEY,
	parseContentEncoding,
	requestBodyMiddleware,
} from "./request-body.js";

import type * as OrgRateLimit from "@/lib/org-rate-limit.js";
import type { AddressInfo } from "node:net";

vi.mock("@/lib/org-rate-limit.js", async (importOriginal) => ({
	...(await importOriginal<typeof OrgRateLimit>()),
	resolveOrganizationIdForToken: vi.fn(async () => "org-id"),
}));

const payload = {
	model: "test-model",
	messages: [{ role: "user", content: "héllo 🎉 ".repeat(500) }],
};
const json = Buffer.from(JSON.stringify(payload));

function createApp() {
	const app = new OpenAPIHono();
	app.use("*", requestBodyMiddleware);
	app.openapi(
		createRoute({
			method: "post",
			path: "/v1/chat/completions",
			request: {
				body: {
					content: {
						"application/json": {
							schema: z.object({
								model: z.string(),
								messages: z.array(z.any()),
							}),
						},
					},
				},
			},
			responses: { 200: { description: "ok" } },
		}),
		(c) =>
			c.json({
				body: c.req.valid("json"),
				contentEncoding: c.req.header("content-encoding") ?? null,
				contentLength: c.req.header("content-length") ?? null,
			}),
	);
	app.onError((error, c) =>
		c.json(
			{ message: error.message },
			error instanceof HTTPException ? error.status : 500,
		),
	);
	return app;
}

async function post(body: Uint8Array, contentEncoding?: string) {
	const headers: Record<string, string> = {
		"content-type": "application/json",
		authorization: "Bearer key",
	};
	if (contentEncoding !== undefined) {
		headers["content-encoding"] = contentEncoding;
	}
	return await createApp().request("/v1/chat/completions", {
		method: "POST",
		headers,
		body: new Uint8Array(body),
	});
}

describe("parseContentEncoding", () => {
	it("lists codings in application order without identity", () => {
		expect(parseContentEncoding(undefined)).toEqual([]);
		expect(parseContentEncoding("identity")).toEqual([]);
		expect(parseContentEncoding(" GZIP , identity, br")).toEqual([
			"gzip",
			"br",
		]);
	});
});

describe("requestBodyMiddleware", () => {
	it.each([
		["gzip", gzipSync(json)],
		["x-gzip", gzipSync(json)],
		["deflate", deflateSync(json)],
		["br", brotliCompressSync(json)],
		["zstd", zstdCompressSync(json)],
		["gzip, br", brotliCompressSync(gzipSync(json))],
	])("decodes a %s body before validation", async (coding, body) => {
		const res = await post(body, coding);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			body: payload,
			contentEncoding: null,
			contentLength: String(json.byteLength),
		});
	});

	it("decodes bodies served through @hono/node-server", async () => {
		const server = serve({ fetch: createApp().fetch, port: 0 });
		try {
			await once(server, "listening");
			const { port } = server.address() as AddressInfo;
			const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"content-encoding": "zstd",
					authorization: "Bearer key",
				},
				body: new Uint8Array(zstdCompressSync(json)),
			});
			expect(res.status).toBe(200);
			expect((await res.json()).body).toEqual(payload);
		} finally {
			server.close();
		}
	});

	it("passes uncompressed and identity bodies through", async () => {
		for (const coding of [undefined, "identity"]) {
			const res = await post(json, coding);
			expect(res.status).toBe(200);
			expect((await res.json()).body).toEqual(payload);
		}
	});

	it("decodes raw (RFC 1951) deflate bodies", async () => {
		const res = await post(deflateRawSync(json), "deflate");
		expect(res.status).toBe(200);
		expect((await res.json()).body).toEqual(payload);
	});

	it.each(["compress", "constructor", "__proto__", "gzip, constructor"])(
		"rejects unsupported coding %s with 415",
		async (coding) => {
			const res = await post(gzipSync(json), coding);
			expect(res.status).toBe(415);
			expect((await res.json()).message).toContain(
				"Unsupported Content-Encoding:",
			);
		},
	);

	it("rejects a body that does not match its coding with 400", async () => {
		const res = await post(json, "gzip");
		expect(res.status).toBe(400);
		expect((await res.json()).message).toBe(
			"Request body is not valid gzip data",
		);
	});

	it.each([
		[
			"a small declared body",
			{ "content-length": String(MAX_BODY_BYTES_WITHOUT_KEY) },
			0,
		],
		[
			"a larger one",
			{ "content-length": String(MAX_BODY_BYTES_WITHOUT_KEY + 1) },
			1,
		],
		["a hop inside the gateway", internalApiOriginHeaders("messages"), 0],
	])("looks up the key for %s", async (_, headers, lookups) => {
		vi.mocked(resolveOrganizationIdForToken).mockClear();
		const res = await createApp().request("/v1/chat/completions", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: "Bearer key",
				...headers,
			},
			body: json,
		});
		expect(res.status).toBe(200);
		expect(resolveOrganizationIdForToken).toHaveBeenCalledTimes(lookups);
	});

	it("hands the route a body of many small chunks in one piece", async () => {
		const app = new OpenAPIHono();
		app.use("*", requestBodyMiddleware);
		app.post("/", async (c) => {
			const sizes: number[] = [];
			for await (const chunk of c.req.raw.body!) {
				sizes.push(chunk.byteLength);
			}
			return c.json(sizes);
		});
		let left = 40_000;
		const res = await app.request("/", {
			method: "POST",
			body: new ReadableStream<Uint8Array>({
				pull(controller) {
					controller.enqueue(new Uint8Array(4));
					left -= 4;
					if (left === 0) {
						controller.close();
					}
				},
			}),
			duplex: "half",
		} as RequestInit);
		expect(await res.json()).toEqual([40_000]);
	});
});
