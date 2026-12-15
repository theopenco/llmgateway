import { expect, test } from "@playwright/test";

import type { Page, Request } from "@playwright/test";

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

function chatUrl(...models: string[]) {
	const params = new URLSearchParams({
		orgId: "test-org-id",
		model: models.join(","),
	});
	if (models.length > 1) {
		params.set("compare", "1");
	}
	return "/?" + params.toString();
}

async function send(page: Page) {
	const box = page.getByPlaceholder("Message");
	await box.fill("List three vegetables.");
	await box.press("Enter");
}

test("detects a stream cut off during reasoning and retries at the chosen speed", async ({
	page,
}) => {
	const requests: Record<string, unknown>[] = [];
	await page.route("**/api/chat", async (route) => {
		requests.push(route.request().postDataJSON());
		const chunks = [
			{ type: "start" },
			{ type: "start-step" },
			{ type: "reasoning-start", id: "reasoning" },
			{ type: "reasoning-delta", id: "reasoning", delta: "Checking the list." },
		];
		const output =
			requests.length === 1
				? chunks
				: [
						...chunks,
						{ type: "reasoning-end", id: "reasoning" },
						{ type: "text-start", id: "answer" },
						{
							type: "text-delta",
							id: "answer",
							delta: "Carrot, cucumber, pepper.",
						},
						{ type: "text-end", id: "answer" },
						{ type: "finish-step" },
						{ type: "finish", finishReason: "stop" },
					];
		await route.fulfill({
			contentType: "text/event-stream",
			body:
				output
					.map((chunk) => "data: " + JSON.stringify(chunk) + "\n\n")
					.join("") + (requests.length > 1 ? "data: [DONE]\n\n" : ""),
		});
	});
	await page.goto(chatUrl("openai/gpt-6.3-astra"));
	await page.getByLabel("Reasoning effort").click();
	await page.getByRole("option", { name: "Max" }).click();
	await send(page);
	const warning = page.getByRole("log").getByRole("alert");
	await expect(warning).toContainText("interrupted");
	expect(requests).toHaveLength(1);
	expect(requests[0]).not.toHaveProperty("service_tier");
	await page.getByLabel("Response speed").click();
	await page.getByRole("option", { name: /Fast.*higher cost/i }).click();
	await page.getByRole("button", { name: "Retry", exact: true }).click();
	await expect(page.getByText("Carrot, cucumber, pepper.")).toBeVisible();
	await expect(warning).toHaveCount(0);
	expect(requests[1]).toMatchObject({
		model: "openai/gpt-6.3-astra",
		reasoning_effort: "max",
		service_tier: "priority",
	});
	await page.getByLabel("Response speed").click();
	await page.getByRole("option", { name: "Standard" }).click();
	await send(page);
	await expect.poll(() => requests.length).toBe(3);
	expect(requests[2]).not.toHaveProperty("service_tier");
	await expect(
		page.getByRole("log").getByText("Carrot, cucumber, pepper."),
	).toHaveCount(2);
	const isPromptSave = (request: Request) =>
		request.method() === "POST" &&
		/\/chats\/[^/]+\/messages$/.test(new URL(request.url()).pathname) &&
		request.postDataJSON()?.role === "user";
	await page.route("**/chats/*/messages", (route) =>
		isPromptSave(route.request())
			? route.fulfill({
					status: 500,
					json: { message: "Test message save failed" },
				})
			: route.continue(),
	);
	// The composer stays busy until the reply before it has been saved.
	const box = page.getByPlaceholder("Message");
	await box.fill("List three vegetables.");
	await expect(
		page.getByRole("button", { name: "Submit", exact: true }),
	).toBeEnabled();
	const failedSave = page.waitForResponse(
		(response) => response.status() === 500 && isPromptSave(response.request()),
	);
	await box.press("Enter");
	await failedSave;
	await expect(
		page.getByText("Test message save failed").first(),
	).toBeVisible();
	await expect(warning).toHaveCount(0);
	expect(requests).toHaveLength(3);
});

test("offers Fast only on priority mappings, independently per comparison panel", async ({
	page,
}) => {
	await page.goto(
		chatUrl(
			"gpt-6.3-astra",
			"google-ai-studio/gemini-4-neon",
			"azure/gpt-6.2-astra",
		),
	);
	const speed = page.getByLabel("Response speed");
	await expect(speed).toHaveCount(2);
	await speed.last().click();
	await page.getByRole("option", { name: /Fast/ }).click();
	await expect(speed.first()).toHaveText("Standard");
	await expect(speed.last()).toHaveText("Fast");
	const requests = new Map<string, string | undefined>();
	await page.route("**/api/chat", async (route) => {
		const { model, service_tier } = route.request().postDataJSON();
		requests.set(model, service_tier);
		await route.abort("connectionreset");
	});
	await page.getByPlaceholder("Message").first().fill("List three vegetables.");
	await page.getByPlaceholder("Message").first().press("Enter");
	await expect(page.getByRole("log").getByRole("alert")).toHaveCount(3, {
		timeout: 15000,
	});
	expect(Object.fromEntries(requests)).toStrictEqual({
		"gpt-6.3-astra": undefined,
		"google-ai-studio/gemini-4-neon": "priority",
		"azure/gpt-6.2-astra": undefined,
	});
	await page.goto(chatUrl("auto", "openai/gpt-5.4-nano"));
	await expect(page.getByText("Model 2", { exact: true })).toBeVisible();
	await expect(speed).toHaveCount(0);
});
