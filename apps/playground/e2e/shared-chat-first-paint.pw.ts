import { expect, test } from "@playwright/test";

const apiUrl = process.env.PW_API_URL ?? "http://localhost:4002";

const ANSWER = [
	"Routing picks the cheapest healthy provider for each request.",
	"- Failed calls retry on another provider\n- Every call records its cost",
	"Budgets then cap spend per project and per key.",
].join("\n\n");

const TURNS = [
	{ role: "user", content: "How does routing pick a provider?" },
	{ role: "assistant", content: ANSWER },
	{ role: "user", content: "And what happens when one is down?" },
	{ role: "assistant", content: ANSWER },
];

test("a shared chat reads top to bottom before hydration", async ({
	browser,
	page,
	baseURL,
}) => {
	test.skip(
		!/^http:\/\/(localhost|127\.0\.0\.1):/.test(baseURL ?? ""),
		"Requires a seeded local stack",
	);
	const signIn = await page.request.post(`${apiUrl}/auth/sign-in/email`, {
		data: { email: "admin@example.com", password: "admin@example.com" },
	});
	expect(signIn.ok()).toBe(true);
	const created = await page.request.post(`${apiUrl}/chats`, {
		data: { title: `Shared first paint ${Date.now()}`, model: "auto" },
	});
	expect(created.status()).toBe(201);
	const { chat } = await created.json();
	try {
		for (const turn of TURNS) {
			const saved = await page.request.post(
				`${apiUrl}/chats/${chat.id}/messages`,
				{ data: turn },
			);
			expect(saved.status()).toBe(201);
		}
		const shared = await page.request.post(`${apiUrl}/chats/${chat.id}/share`, {
			data: { visibility: "public" },
		});
		expect(shared.ok()).toBe(true);
		const { share } = await shared.json();

		const context = await browser.newContext({
			baseURL,
			javaScriptEnabled: false,
		});
		const staticPage = await context.newPage();
		await staticPage.goto(`/share/${share.id}`);
		const messages = staticPage.getByRole("log").locator(".message-item");
		await expect(messages).toHaveCount(TURNS.length);
		const edges = await messages.evaluateAll((items) =>
			items.map((item) => {
				const { top, bottom } = item.getBoundingClientRect();
				return { top, bottom };
			}),
		);
		for (let i = 1; i < edges.length; i++) {
			expect(edges[i].top).toBeGreaterThanOrEqual(edges[i - 1].bottom);
		}
		await context.close();
	} finally {
		await page.request.delete(`${apiUrl}/chats/${chat.id}`);
	}
});
