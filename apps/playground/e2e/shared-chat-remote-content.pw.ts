import { once } from "node:events";
import { createServer } from "node:http";

import { expect, test } from "@playwright/test";

import type { APIRequestContext, Page } from "@playwright/test";
import type { AddressInfo } from "node:net";

const apiUrl = process.env.PW_API_URL ?? "http://localhost:4002";
const PIXEL = Buffer.from(
	"R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
	"base64",
);

let host: string;
let requests: string[];
const server = createServer((request, response) => {
	requests.push(request.url!);
	response.writeHead(200, { "content-type": "image/gif" }).end(PIXEL);
});

test.beforeAll(async () => {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

test.afterAll(() => {
	server.closeAllConnections();
	server.close();
});

test.beforeEach(({ baseURL }) => {
	test.skip(
		!/^http:\/\/(localhost|127\.0\.0\.1):/.test(baseURL ?? ""),
		"Requires a seeded local stack",
	);
	requests = [];
});

async function shareChat(request: APIRequestContext, turns: object[]) {
	const signedIn = await request.post(`${apiUrl}/auth/sign-in/email`, {
		data: { email: "admin@example.com", password: "admin@example.com" },
	});
	expect(signedIn.ok()).toBe(true);
	const created = await request.post(`${apiUrl}/chats`, {
		data: { title: `Shared pier ${Date.now()}`, model: "auto" },
	});
	expect(created.status()).toBe(201);
	const { chat } = await created.json();
	for (const turn of turns) {
		const saved = await request.post(`${apiUrl}/chats/${chat.id}/messages`, {
			data: turn,
		});
		expect(saved.status()).toBe(201);
	}
	const shared = await request.post(`${apiUrl}/chats/${chat.id}/share`, {
		data: { visibility: "public", allowForking: true },
	});
	expect(shared.ok()).toBe(true);
	const { share } = await shared.json();
	return { chatUrl: `${apiUrl}/chats/${chat.id}`, path: `/share/${share.id}` };
}

const DRAWING = () =>
	`\`\`\`mermaid\nflowchart LR\nA@{ img: "${host}/diagram.gif", label: "Pier", w: 40, h: 40 } --> B\n\`\`\``;

/** The diagram asked for its image and the page's policy refused it. */
async function expectDiagramRefused(page: Page) {
	await expect(page.locator('[data-streamdown="mermaid-block"]')).toContainText(
		"cannot be decoded",
		{ timeout: 30_000 },
	);
}

test("a shared chat loads nothing from another site", async ({
	browser,
	page,
	baseURL,
}) => {
	const { host: site } = new URL(host);
	const { chatUrl, path } = await shareChat(page.request, [
		{
			role: "user",
			content: "Listen to this and show me the pier.",
			audios: JSON.stringify([
				{ type: "audio", url: `${host}/audio.mp3`, mediaType: "audio/mpeg" },
			]),
		},
		{
			role: "assistant",
			reasoning: `![A thought](${host}/reasoning.gif)`,
			content: [
				`![A pier at dusk](${host}/image.gif)`,
				`[![Inside a link](${host}/linked.gif)](https://example.com/pier)`,
				`<img alt="As HTML" src="${host}/html.gif">`,
				`![Without a scheme](/.//${site}/path.gif)`,
				`<picture><source srcset="${host}/source.gif"><img alt="" width="1" height="1" src="/opengraph.png"></picture>`,
				DRAWING(),
			].join("\n\n"),
		},
	]);
	const context = await browser.newContext({ baseURL });
	try {
		const viewer = await context.newPage();
		await viewer.goto(path);
		await expectDiagramRefused(viewer);
		await viewer.getByRole("button", { name: /^Thought/ }).click();
		for (const alt of [
			"A thought",
			"Inside a link",
			"As HTML",
			"Without a scheme",
		]) {
			await expect(viewer.getByText(`Image: ${alt}`)).toBeVisible();
		}
		await expect(viewer.locator(`img[src^="${host}"], [srcset]`)).toHaveCount(
			0,
		);
		expect(requests).toEqual([]);

		await viewer.getByText("Image: A pier at dusk").click();
		await expect(viewer.getByText(`${host}/image.gif`)).toBeVisible();
		expect(requests).toEqual([]);

		// The rest of the Lounge does show images from other sites.
		for (const leave of [
			viewer.getByRole("link", { name: /Lounge/ }),
			viewer.getByRole("button", { name: "Fork chat" }),
		]) {
			await viewer.goto(path);
			await leave.click();
			await viewer.waitForURL((url) => !url.pathname.startsWith("/share"));
			await viewer.evaluate(async (src) => {
				const image = new Image();
				image.src = src;
				await image.decode();
			}, `${host}/after.gif`);
		}
	} finally {
		await context.close();
		await page.request.delete(chatUrl);
	}
});

async function signIn(page: Page) {
	await page.locator('input[type="email"]').fill("admin@example.com");
	await page.locator('input[type="password"]').fill("admin@example.com");
	await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

test("a shared chat opened by a login loads nothing either", async ({
	browser,
	page,
	baseURL,
}) => {
	const { chatUrl, path } = await shareChat(page.request, [
		{ role: "assistant", content: DRAWING() },
	]);
	const context = await browser.newContext({ baseURL });
	try {
		const reader = await context.newPage();
		await reader.goto(`/login?returnUrl=${encodeURIComponent(path)}`);
		await signIn(reader);
		await reader.waitForURL(`**${path}`);
		await expectDiagramRefused(reader);
		expect(requests).toEqual([]);
	} finally {
		await context.close();
		await page.request.delete(chatUrl);
	}
});

test("only a click forks a shared chat, and the copy opens", async ({
	browser,
	page,
	baseURL,
}) => {
	const { chatUrl, path } = await shareChat(page.request, [
		{ role: "user", content: "Where is the pier?" },
	]);
	const context = await browser.newContext({ baseURL });
	try {
		const reader = await context.newPage();
		const forks: string[] = [];
		reader.on("request", (request) => {
			if (request.method() === "POST" && request.url().endsWith("/fork")) {
				forks.push(request.url());
			}
		});
		await reader.goto(path);
		await reader.getByRole("button", { name: "Fork chat" }).click();
		await reader.waitForURL("**/login?*");
		const used = new URL(reader.url()).searchParams.get("returnUrl")!;
		await signIn(reader);
		await reader.waitForURL(/[?&]id=/);
		await expect(reader.getByText("Where is the pier?")).toBeVisible();
		const copy = new URL(reader.url()).searchParams.get("id");
		await reader.request.delete(`${apiUrl}/chats/${copy}`);

		for (const link of [used, `${path}?fork=1`]) {
			await reader.goto(link);
			await reader.waitForLoadState("networkidle");
			await expect(
				reader.getByRole("button", { name: "Fork chat" }),
			).toBeEnabled();
		}
		expect(forks).toHaveLength(1);
	} finally {
		await context.close();
		await page.request.delete(chatUrl);
	}
});
