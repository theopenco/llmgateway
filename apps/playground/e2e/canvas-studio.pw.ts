import { expect, test } from "@playwright/test";

import { canvasStreamFailure } from "../src/lib/canvas-stream";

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

test("a canvas that breaks off shows the gateway's message", async ({
	page,
}) => {
	const message = "The provider stopped responding. Try again.";
	await page.route("**/api/canvas/generate", (route) =>
		route.fulfill({
			status: 200,
			contentType: "text/plain; charset=utf-8",
			body: `{"root":${canvasStreamFailure(message)}`,
		}),
	);
	await page.goto("/canvas?orgId=test-org-id");
	const prompt = page.getByPlaceholder("Describe the UI you want to build...");
	await prompt.fill("A pricing card");
	await expect(page.getByRole("button", { name: "Submit" })).toBeEnabled({
		timeout: 30_000,
	});
	await prompt.press("Enter");
	await expect(page.getByText(message)).toBeVisible();
});
