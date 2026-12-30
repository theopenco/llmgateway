import { expect, test } from "@playwright/test";

test("signed-out welcome is visible before hydration", async ({
	browser,
	baseURL,
}) => {
	const context = await browser.newContext({
		baseURL,
		javaScriptEnabled: false,
		viewport: { width: 390, height: 844 },
	});
	const page = await context.newPage();
	await page.goto("/?model=auto");
	const welcome = page.getByRole("dialog");
	await expect(welcome).toBeVisible();
	await expect(
		welcome.getByRole("link", { name: "Start free" }),
	).toHaveAttribute("href", "/signup?returnUrl=%2F%3Fmodel%3Dauto");
	await context.close();
});

test("a pending session does not show the signed-out welcome", async ({
	context,
	page,
	baseURL,
}) => {
	await context.addCookies([
		{ name: "better-auth.session_token", value: "test-session", url: baseURL! },
	]);
	await page.route("**/user/me", () => {});
	await page.goto("/");
	await expect(page.getByRole("combobox").first()).toBeVisible();
	await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("comparison links show five prompts per chat before hydration", async ({
	browser,
	baseURL,
}) => {
	const context = await browser.newContext({
		baseURL,
		javaScriptEnabled: false,
	});
	await context.addCookies([
		{ name: "better-auth.session_token", value: "test-session", url: baseURL! },
	]);
	const page = await context.newPage();
	await page.goto("/?model=auto,auto,auto&compare=1");
	const chats = page.getByRole("log");
	await expect(chats).toHaveCount(3);
	for (const chat of await chats.all()) {
		const prompts = chat
			.getByRole("group", { name: "Prompt suggestions" })
			.getByRole("button");
		await expect(prompts).toHaveCount(5);
		await expect(prompts.first()).toHaveCSS("opacity", "1");
	}
	await context.close();
});
