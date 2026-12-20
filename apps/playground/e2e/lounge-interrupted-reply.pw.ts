import { expect, test } from "@playwright/test";

import { LOUNGE_STREAM_INTERRUPTED_MESSAGE } from "@llmgateway/shared/lounge-stream";

import type { Page, Route, Request } from "@playwright/test";

test.beforeEach(async ({ page, baseURL }) => {
	test.skip(
		!/^http:\/\/(localhost|127\.0\.0\.1):/.test(baseURL ?? ""),
		"Requires a seeded local stack",
	);
	await page.goto("/login");
	await page.locator('input[type="email"]').fill("admin@example.com");
	await page.locator('input[type="password"]').fill("admin@example.com");
	await page.getByRole("button", { name: "Sign in", exact: true }).click();
	await page.waitForURL(/[?&]model=auto(?:&|$)/);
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
			{ type: "error", errorText: LOUNGE_STREAM_INTERRUPTED_MESSAGE },
		]),
	);
	const prompt = await send(page);
	await expect(page.getByRole("log").getByRole("alert")).toHaveText(
		LOUNGE_STREAM_INTERRUPTED_MESSAGE,
	);
	await expect(page.getByText("Week 1: sow the beds.")).toBeVisible();
	await expectChatKept(page, prompt);
});

test("keeps the chat when the connection drops", async ({ page }) => {
	await page.route("**/api/chat", (route) => route.abort("connectionreset"), {
		times: 1,
	});
	const prompt = await send(page);
	await expect(page.getByRole("main").getByText(prompt)).toBeVisible();
	await expect(page.getByRole("log").getByRole("alert")).toContainText(
		LOUNGE_STREAM_INTERRUPTED_MESSAGE,
	);
	await page.route("**/api/chat", (route) =>
		streamChunks(route, [
			{ type: "start" },
			{ type: "start-step" },
			{ type: "text-start", id: "reply" },
			{ type: "text-delta", id: "reply", delta: "Retry succeeded." },
			{ type: "text-end", id: "reply" },
			{ type: "finish-step" },
			{ type: "finish", finishReason: "stop" },
		]),
	);
	await page.getByRole("button", { name: "Retry", exact: true }).click();
	await expect(
		page.getByRole("log").getByText("Retry succeeded."),
	).toBeVisible();
	await expect(page.getByRole("log").getByRole("alert")).toHaveCount(0);
	await expectChatKept(page, prompt);
});

test("shows a provider error even after partial output", async ({ page }) => {
	await page.route("**/api/chat", (route) =>
		streamChunks(route, [
			{ type: "start" },
			{ type: "text-start", id: "answer" },
			{ type: "text-delta", id: "answer", delta: "Only half an answer" },
			{ type: "error", errorText: "The provider stopped responding" },
		]),
	);
	await send(page);
	const log = page.getByRole("log");
	await expect(log.getByText("Only half an answer")).toBeVisible();
	await expect(log.getByRole("alert")).toContainText(
		"The provider stopped responding",
	);
	await expect(
		log.getByRole("button", { name: "Retry", exact: true }),
	).toHaveCount(1);
});

test("keeps a new chat whose reply failed before any output", async ({
	page,
}) => {
	await page.route("**/api/chat", (route) =>
		streamChunks(route, [
			{ type: "start" },
			{ type: "error", errorText: "Insufficient credits" },
		]),
	);
	const prompt = await send(page);
	await expect(page.getByRole("log").getByRole("alert")).toContainText(
		"Insufficient credits",
	);
	await expect(
		page.getByRole("button", { name: "Retry", exact: true }),
	).toBeVisible();
	await expect(page.getByText("Chat deleted successfully")).toHaveCount(0);
	await expectChatKept(page, prompt);
});

test("a failed first reply keeps the comparison and allows the next synced prompt", async ({
	page,
}) => {
	await page.goto(
		"/?orgId=test-org-id&model=auto,openai/gpt-5.4-nano&compare=1",
	);
	await expect(
		page.getByRole("button", { name: /admin@example\.com/ }),
	).toBeVisible();
	const primary = Promise.withResolvers<Route>();
	const comparison = Promise.withResolvers<Route>();
	let requests = 0;
	await page.route("**/api/chat", async (route) => {
		requests++;
		if (requests > 2) {
			await route.abort();
			return;
		}
		const target =
			route.request().postDataJSON().model === "auto" ? primary : comparison;
		target.resolve(route);
	});
	const input = page.getByPlaceholder("Message").first();
	await input.fill("First question");
	await input.press("Enter");
	const [first, second] = await Promise.all([
		primary.promise,
		comparison.promise,
	]);
	await streamChunks(first, [
		{ type: "start" },
		{ type: "error", errorText: "Primary unavailable" },
	]);
	await expect(page.getByRole("log").getByRole("alert")).toContainText(
		"Primary unavailable",
	);
	const saved = page.waitForResponse(
		(response) =>
			response.url().endsWith("/messages") &&
			response.request().method() === "POST" &&
			response.request().postDataJSON().role === "assistant",
		{ timeout: 10_000 },
	);
	await streamChunks(second, [
		{ type: "start" },
		{ type: "start-step" },
		{ type: "text-start", id: "reply" },
		{ type: "text-delta", id: "reply", delta: "Plant beans first." },
		{ type: "text-end", id: "reply" },
		{ type: "finish-step" },
		{ type: "finish", finishReason: "stop" },
	]);
	expect((await saved).status()).toBe(201);
	await expect(
		page.getByRole("log").getByText("Plant beans first."),
	).toBeVisible();
	await expect(
		page.getByRole("button", { name: "Submit", exact: true }).first(),
	).toBeDisabled();
	await input.fill("Second question");
	await expect(
		page.getByRole("button", { name: "Submit", exact: true }).first(),
	).toBeEnabled();
	await input.press("Enter");
	await expect.poll(() => requests, { timeout: 15_000 }).toBe(4);
});

test("an open edit cannot start a second reply and survives Stop", async ({
	page,
}) => {
	const requests: Request[] = [];
	const held = Promise.withResolvers<string>();
	await page.route("**/api/chat", async (route) => {
		requests.push(route.request());
		if (requests.length < 3) {
			await route.abort(await held.promise);
			return;
		}
		await streamChunks(route, [
			{ type: "start" },
			{ type: "start-step" },
			{ type: "text-start", id: "answer" },
			{ type: "text-delta", id: "answer", delta: "Only the edited reply." },
			{ type: "text-end", id: "answer" },
			{ type: "finish-step" },
			{ type: "finish", finishReason: "stop" },
		]);
	});
	const stop = page.getByRole("button", { name: "Stop", exact: true });
	await send(page);
	await expect.poll(() => requests.length).toBe(1);
	await stop.click();
	await page.getByRole("button", { name: "Edit and retry" }).click();
	const log = page.getByRole("log");
	const editor = log.getByRole("textbox");
	const confirm = log.getByRole("button", { name: "Send", exact: true });
	await editor.fill("Use the new schedule.");
	const saving = Promise.withResolvers<Route>();
	await page.route("**/chats/*/messages", (route) => saving.resolve(route), {
		times: 1,
	});
	await send(page);
	const pending = await saving.promise;
	await expect(confirm).toBeDisabled();
	await pending.continue();
	await expect.poll(() => requests.length).toBe(2);
	await expect(confirm).toBeDisabled();
	await stop.click();
	await expect(confirm).toBeEnabled();
	await expect(editor).toHaveValue("Use the new schedule.");
	held.resolve("aborted");
	await confirm.click();
	await expect(log.getByText("Only the edited reply.")).toBeVisible();
	expect(requests).toHaveLength(3);
	expect(requests[2]!.postDataJSON().messages).toEqual([
		expect.objectContaining({
			role: "user",
			parts: [{ type: "text", text: "Use the new schedule." }],
		}),
	]);
	await expect(
		page.getByRole("button", { name: "Edit and retry" }),
	).toBeVisible();
	await page.reload();
	await expect(log.getByText("Only the edited reply.")).toBeVisible();
	await expect(log.locator(".message-item")).toHaveCount(2);
});

test("a synced draft waits for the slowest comparison panel", async ({
	page,
}) => {
	await page.goto("/?orgId=test-org-id&model=auto,auto&compare=1");
	// Sending needs the signed-in user, who loads after the page does.
	await expect(
		page.getByRole("button", { name: /admin@example\.com/ }),
	).toBeVisible();
	const prompts: string[] = [];
	const held = Promise.withResolvers<string>();
	await page.route("**/api/chat", async (route) => {
		const { messages } = route.request().postDataJSON();
		prompts.push(messages.at(-1).parts[0].text);
		await route.abort(await held.promise);
	});
	const input = page.getByPlaceholder("Message").first();
	const stop = page.getByRole("button", { name: "Stop", exact: true });
	const submit = page.getByRole("button", { name: "Submit", exact: true });
	await input.fill("First question");
	await input.press("Enter");
	await expect.poll(() => prompts.length).toBe(2);
	await stop.first().click();
	await expect(submit).toBeDisabled();
	await input.fill("Second question");
	await input.press("Enter");
	await stop.click();
	await expect(submit.first()).toBeEnabled();
	await expect(input).toHaveValue("Second question");
	await submit.first().click();
	await expect
		.poll(() => prompts)
		.toEqual([
			"First question",
			"First question",
			"Second question",
			"Second question",
		]);
	held.resolve("aborted");
});
