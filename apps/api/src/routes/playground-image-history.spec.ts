import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, eq, pool, tables } from "@llmgateway/db";

async function pngOf(width: number, height: number) {
	return await sharp({
		create: { width, height, channels: 3, background: "#3366ff" },
	})
		.png()
		.toBuffer();
}

async function dimensionsOf(res: Response) {
	const meta = await sharp(Buffer.from(await res.arrayBuffer())).metadata();
	return { width: meta.width, height: meta.height };
}

describe("playground image history binary routes", () => {
	let authCookie: string;
	let itemId: string;
	let original: Buffer;

	const get = (path: string) =>
		app.request(`/playground/image-history/${itemId}${path}`, {
			headers: { Cookie: authCookie },
		});

	beforeEach(async () => {
		authCookie = await createTestUser();
		original = await pngOf(1600, 900);
		const input = await pngOf(64, 64);
		const res = await app.request("/playground/image-history", {
			method: "POST",
			headers: { "Content-Type": "application/json", Cookie: authCookie },
			body: JSON.stringify({
				prompt: "A blue rectangle",
				inputImages: [
					{
						dataUrl: `data:image/png;base64,${input.toString("base64")}`,
						mediaType: "image/png",
					},
				],
				models: [
					{
						modelId: "gemini-3-pro-image",
						modelName: "Gemini 3 Pro Image",
						imageSize: "2K",
						images: [
							{ base64: original.toString("base64"), mediaType: "image/png" },
						],
					},
				],
			}),
		});
		expect(res.status).toBe(201);
		const json = await res.json();
		itemId = json.item.id;
		expect(json.item.inputImageCount).toBe(1);
	});

	afterEach(async () => {
		await deleteAll();
	});

	test.each(["another-user", undefined])(
		"owned image saves require the initiating account (%s)",
		async (ownerId) => {
			const response = await app.request("/playground/image-history/owned", {
				method: "POST",
				headers: { "Content-Type": "application/json", Cookie: authCookie },
				body: JSON.stringify({
					ownerId,
					prompt: "Late",
					models: [
						{
							modelId: "image",
							modelName: "Image",
							images: [
								{ mediaType: "image/png", base64: original.toString("base64") },
							],
						},
					],
				}),
			});
			expect(response.status).toBe(ownerId ? 403 : 400);
			expect(await db.query.playgroundImageHistory.findMany()).toHaveLength(1);
		},
	);
	test("replaying an owned image write cannot award twice, overwrite a different image, or undo deletion", async () => {
		const id = crypto.randomUUID();
		const url = "/playground/image-history/" + id;
		const headers = { Cookie: authCookie, "Content-Type": "application/json" };
		const send = (key = id, base64 = "YQ==") =>
			app.request("/playground/image-history/owned", {
				method: "POST",
				headers,
				body: JSON.stringify({
					id: key,
					ownerId: "test-user-id",
					prompt: "First",
					models: [
						{
							modelId: "image",
							modelName: "Image",
							imageSize: "1K",
							images: [{ mediaType: "image/png", base64 }],
						},
					],
				}),
			});
		const points = async () =>
			(await db.query.loungePointEvent.findMany()).length;
		const initial = await points();
		const replies = await Promise.all([send(), send()]);
		for (const reply of replies) {
			expect(reply.status).toBe(201);
			expect((await reply.json()).item.id).toBe(id);
		}
		expect(await points()).toBe(initial + 1);
		expect((await send(id, "Yg==")).status).toBe(409);
		const rename = () =>
			app.request(url, {
				method: "PATCH",
				headers,
				body: JSON.stringify({ prompt: "My name" }),
			});
		expect((await rename()).status).toBe(200);
		expect((await (await send()).json()).item.prompt).toBe("My name");
		expect((await app.request(url, { method: "DELETE", headers })).status).toBe(
			200,
		);
		expect((await send()).status).toBe(410);
		expect((await app.request(url, { headers })).status).toBe(404);
		expect((await rename()).status).toBe(404);
		const list = await app.request("/playground/image-history", { headers });
		expect((await list.json()).items).toHaveLength(1);
		expect((await send(crypto.randomUUID())).status).toBe(201);
		expect(await points()).toBe(initial + 2);
	});
	test("lists counts without image payloads", async () => {
		const res = await app.request("/playground/image-history", {
			headers: { Cookie: authCookie },
		});
		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json.items[0]).toMatchObject({
			id: itemId,
			inputImageCount: 1,
			models: [
				{
					modelId: "gemini-3-pro-image",
					imageCount: 1,
					imageSize: "2K",
					mediaTypes: ["image/png"],
				},
			],
		});
		expect(JSON.stringify(json)).not.toContain(
			original.toString("base64").slice(0, 64),
		);
	});

	test("serves downscaled webp thumbnails and previews", async () => {
		const thumbnail = await get("/thumbnail");
		expect(thumbnail.status).toBe(200);
		expect(thumbnail.headers.get("content-type")).toBe("image/webp");
		expect(await dimensionsOf(thumbnail)).toEqual({ width: 128, height: 72 });

		const preview = await get("/images/0/0?variant=preview");
		expect(preview.status).toBe(200);
		expect(preview.headers.get("content-type")).toBe("image/webp");
		expect(await dimensionsOf(preview)).toEqual({ width: 1024, height: 576 });
	});

	test("revalidates cached copies through the ownership check", async () => {
		const first = await get("/images/0/0?variant=preview");
		const etag = first.headers.get("etag");
		expect(etag).toMatch(/^"v2:/);
		expect(first.headers.get("cache-control")).toBe("private, no-cache");

		const revalidated = await app.request(
			`/playground/image-history/${itemId}/images/0/0?variant=preview`,
			{ headers: { Cookie: authCookie, "If-None-Match": etag! } },
		);
		expect(revalidated.status).toBe(304);

		const unauthenticated = await app.request(
			`/playground/image-history/${itemId}/images/0/0?variant=preview`,
			{ headers: { "If-None-Match": etag! } },
		);
		expect(unauthenticated.status).toBe(401);
	});

	test("reads only the requested image from the database", async () => {
		const image = async (color: string) =>
			(
				await sharp({
					create: { width: 8, height: 8, channels: 3, background: color },
				})
					.png()
					.toBuffer()
			).toString("base64");
		const [first, second, input, otherInput] = await Promise.all(
			["#ff0000", "#00ff00", "#0000ff", "#ffffff"].map(image),
		);
		const mediaType = "image/png";
		await db
			.update(tables.playgroundImageHistory)
			.set({
				inputImages: [otherInput, input].map((base64) => ({
					dataUrl: `data:image/png;base64,${base64}`,
					mediaType,
				})),
				models: [
					{ modelId: "a", modelName: "A", images: [], error: "Failed" },
					{
						modelId: "b",
						modelName: "B",
						images: [
							{ base64: first, mediaType },
							{ base64: second, mediaType },
						],
					},
				],
			})
			.where(eq(tables.playgroundImageHistory.id, itemId));

		const payloads = [first, second, input, otherInput];
		const query = vi.spyOn(pool, "query");
		const readPayloads = async () => {
			const results = JSON.stringify(
				await Promise.all(query.mock.results.map((result) => result.value)),
			);
			query.mockClear();
			return payloads.filter((payload) => results.includes(payload));
		};
		try {
			for (const [path, payload] of [
				["/thumbnail", first],
				["/images/1/1", second],
				["/input-images/1", input],
			]) {
				const res = await get(path);
				expect(res.status).toBe(200);
				expect(await readPayloads()).toEqual([payload]);

				const revalidated = await app.request(
					`/playground/image-history/${itemId}${path}`,
					{
						headers: {
							Cookie: authCookie,
							"If-None-Match": res.headers.get("etag")!,
						},
					},
				);
				expect(revalidated.status).toBe(304);
				expect(await readPayloads()).toEqual([]);
			}
		} finally {
			query.mockRestore();
		}
	});

	test("hides images of other users and deleted generations", async () => {
		const cached = await Promise.all(
			["/thumbnail", "/images/0/0", "/input-images/0"].map(async (path) => ({
				path,
				etag: (await get(path)).headers.get("etag")!,
			})),
		);
		const statuses = async () =>
			await Promise.all(
				cached.map(
					async ({ path, etag }) =>
						(
							await app.request(`/playground/image-history/${itemId}${path}`, {
								headers: { Cookie: authCookie, "If-None-Match": etag },
							})
						).status,
				),
			);
		expect(await statuses()).toEqual([304, 304, 304]);
		await db.insert(tables.user).values({
			id: "other-user-id",
			name: "Other",
			email: "other@example.com",
			emailVerified: true,
		});
		const setRow = (values: { userId?: string; prompt?: string }) =>
			db
				.update(tables.playgroundImageHistory)
				.set(values)
				.where(eq(tables.playgroundImageHistory.id, itemId));
		await setRow({ userId: "other-user-id" });
		expect(await statuses()).toEqual([404, 404, 404]);
		await setRow({ userId: "test-user-id", prompt: "" });
		expect(await statuses()).toEqual([404, 404, 404]);
	});

	test("serves the original bytes for the full variant", async () => {
		const res = await get("/images/0/0");
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("image/png");
		expect(Buffer.from(await res.arrayBuffer()).equals(original)).toBe(true);
	});

	test("serves attached input images without enlarging them", async () => {
		const res = await get("/input-images/0?variant=thumbnail");
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("image/webp");
		expect(await dimensionsOf(res)).toEqual({ width: 64, height: 64 });
	});

	test("rejects unknown indexes and variants", async () => {
		expect((await get("/images/0/1")).status).toBe(404);
		expect((await get("/images/1/0")).status).toBe(404);
		expect((await get("/images/0/99999999999")).status).toBe(404);
		expect((await get("/images/x/0")).status).toBe(400);
		expect((await get("/images/0/0?variant=huge")).status).toBe(400);
		expect((await get("/input-images/1")).status).toBe(404);
	});

	test("serves stored SVG output as an inert document", async () => {
		const svg =
			'<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20" fill="#3366ff"/></svg>';
		const saved = await app.request("/playground/image-history", {
			method: "POST",
			headers: { "Content-Type": "application/json", Cookie: authCookie },
			body: JSON.stringify({
				prompt: "A blue rectangle as SVG",
				models: [
					{
						modelId: "openai/gpt-image-2.6-flare",
						modelName: "GPT Image 2.6 Flare",
						images: [
							{
								base64: Buffer.from(svg).toString("base64"),
								mediaType: "image/svg+xml",
							},
						],
					},
				],
			}),
		});
		expect(saved.status).toBe(201);
		const savedItem = (await saved.json()).item;
		expect(savedItem.models[0].mediaTypes).toEqual(["image/svg+xml"]);
		const svgItemId = savedItem.id;
		const getSvg = (path: string) =>
			app.request(`/playground/image-history/${svgItemId}${path}`, {
				headers: { Cookie: authCookie },
			});

		const full = await getSvg("/images/0/0");
		expect(full.status).toBe(200);
		expect(full.headers.get("content-type")).toBe("image/svg+xml");
		expect(full.headers.get("x-content-type-options")).toBe("nosniff");
		expect(full.headers.get("content-security-policy")).toContain("sandbox");
		expect(full.headers.get("content-security-policy")).toContain(
			"default-src 'none'",
		);
		expect(await full.text()).toBe(svg);

		const preview = await getSvg("/images/0/0?variant=preview");
		expect(preview.status).toBe(200);
		expect(preview.headers.get("content-type")).toBe("image/webp");
		expect(await dimensionsOf(preview)).toEqual({ width: 40, height: 20 });
	});

	test("rejects a media type that is not a bare type/subtype", async () => {
		const res = await app.request("/playground/image-history", {
			method: "POST",
			headers: { "Content-Type": "application/json", Cookie: authCookie },
			body: JSON.stringify({
				prompt: "Header injection",
				models: [
					{
						modelId: "gemini-3-pro-image",
						modelName: "Gemini 3 Pro Image",
						images: [
							{
								base64: original.toString("base64"),
								mediaType: "text/html\r\nX-Injected: 1",
							},
						],
					},
				],
			}),
		});
		expect(res.status).toBe(400);
	});

	test("serves a stored invalid media type as octet-stream", async () => {
		await db
			.update(tables.playgroundImageHistory)
			.set({
				models: [
					{
						modelId: "gemini-3-pro-image",
						modelName: "Gemini 3 Pro Image",
						images: [
							{
								base64: original.toString("base64"),
								mediaType: "text/html\r\nX-Injected: 1",
							},
						],
					},
				],
			})
			.where(eq(tables.playgroundImageHistory.id, itemId));

		const res = await get("/images/0/0");
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("application/octet-stream");
		expect(res.headers.get("x-injected")).toBeNull();
		expect(res.headers.get("x-content-type-options")).toBe("nosniff");
	});

	test("requires authentication", async () => {
		const res = await app.request(
			`/playground/image-history/${itemId}/images/0/0`,
		);
		expect(res.status).toBe(401);
	});
});
