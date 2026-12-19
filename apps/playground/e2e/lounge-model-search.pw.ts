import { expect, test } from "@playwright/test";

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

test("Enter in the model search picks the top match only after typing", async ({
	page,
}) => {
	const selector = page.getByRole("combobox").first();
	await expect(selector).toContainText("Auto Route", { timeout: 30_000 });
	const search = page.getByPlaceholder("Search models...");

	const selected = /[?&]model=[^&]*gpt-4\.1-nano/;

	await selector.click();
	await search.fill("gpt-4.1-nano");
	await search.press("Enter");
	await expect(search).toBeHidden();
	await expect(page).toHaveURL(selected);

	// With no search, Enter must not swap in the first model of the list.
	await selector.click();
	await search.press("Enter");
	await page.keyboard.press("Escape");
	await expect(search).toBeHidden();
	await expect(selector).not.toContainText("Auto Route");
	await expect(page).toHaveURL(selected);
});
