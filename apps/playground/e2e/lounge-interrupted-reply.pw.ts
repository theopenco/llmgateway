import { expect, test } from "@playwright/test";

import type { Page, Route } from "@playwright/test";

const INTERRUPTED =
	"The response was interrupted before it finished. Please try again.";

test.beforeEach(async ({ page, baseURL }) => {
	test.skip(
		!/^http:\/\/(localhost|127\.0\.0\.1):/.test(baseURL ?? ""),
		"Requires a seeded local stack",
	);
	await page.goto("/login");
	await page.locator('input[type="email"]').fill("admin@example.com");
	await page.locator('input[type="password"]').fill("admin@example.com");
	await page.getByRole("button", { name: "Sign in", exact: true }).click();
	await page.waitForURL(/\/($|\?)/);
});

function streamChunks(route: Route, chunks: Record<string, unknown>[]) {
	return route.fulfill({
		status: 200,
		headers: {
			"content-type": "text/event-stream",
			"x-vercel-ai-ui-message-stream": "v1",
		},
		body: `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`,
	});
}

async function send(page: Page) {
	const prompt = `Plan the tunnels for the season ${Date.now()}`;
	const box = page.getByPlaceholder("Message");
	await box.fill(prompt);
	await box.press("Enter");
	return prompt;
}

async function expectChatKept(page: Page, prompt: string) {
	await expect(page).toHaveURL(/[?&]id=/);
	await expect(page.getByText("Chat deleted successfully")).toHaveCount(0);
	await page.reload();
	await expect(page.getByRole("main").getByText(prompt)).toBeVisible();
}

test("keeps the chat and the partial reply when a reply is interrupted", async ({
	page,
}) => {
	await page.route("**/api/chat", (route) =>
		streamChunks(route, [
			{ type: "start" },
			{ type: "start-step" },
			{ type: "text-start", id: "answer" },
			{ type: "text-delta", id: "answer", delta: "Week 1: sow the beds." },
			{ type: "error", errorText: INTERRUPTED },
		]),
	);
	const prompt = await send(page);
	await expect(page.getByText(INTERRUPTED)).toBeVisible();
	await expect(page.getByText("Week 1: sow the beds.")).toBeVisible();
	await expectChatKept(page, prompt);
});

test("keeps the chat when the connection drops", async ({ page }) => {
	await page.route("**/api/chat", (route) => route.abort("connectionreset"));
	const prompt = await send(page);
	await expect(page.getByRole("main").getByText(prompt)).toBeVisible();
	await expectChatKept(page, prompt);
});

test("removes a new chat whose reply failed before any output", async ({
	page,
}) => {
	await page.route("**/api/chat", (route) =>
		streamChunks(route, [
			{ type: "start" },
			{ type: "error", errorText: "Insufficient credits" },
		]),
	);
	const prompt = await send(page);
	await expect(page.getByText("Chat deleted successfully")).toBeVisible();
	await page.reload();
	await expect(page.getByPlaceholder("Message")).toBeVisible();
	await expect(page.getByRole("main").getByText(prompt)).toHaveCount(0);
});
