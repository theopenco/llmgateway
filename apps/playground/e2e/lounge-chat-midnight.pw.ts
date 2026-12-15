import { expect, test } from "@playwright/test";

test.use({ timezoneId: "America/New_York" });

test("refreshes chat groups and timestamps across midnight without new data", async ({
	page,
	baseURL,
}) => {
	test.skip(
		!/^http:\/\/(localhost|127\.0\.0\.1):/.test(baseURL ?? ""),
		"Requires a seeded local stack",
	);
	const chat = {
		id: "midnight",
		title: "Midnight notes",
		updatedAt: "2026-03-08T23:45:00-04:00",
		messageCount: 1,
		pinned: false,
	};
	await page.route(/\/chats(?:\/search)?(?:\?|$)/, (route) =>
		route.fulfill({ json: { chats: [chat], total: 1 } }),
	);
	await page.goto("/login");
	await page.locator('input[type="email"]').fill("admin@example.com");
	await page.locator('input[type="password"]').fill("admin@example.com");
	await page.getByRole("button", { name: "Sign in", exact: true }).click();
	await page.waitForURL(/[?&]model=auto(?:&|$)/);
	await page.clock.install({ time: new Date("2026-03-08T23:55:00-04:00") });
	await page.reload();
	const sidebarChat = page.getByRole("button", { name: /Midnight notes/ });
	await expect(sidebarChat).toContainText("Just now");
	await expect(page.getByText("Today", { exact: true })).toBeVisible();
	await page.getByRole("button", { name: /Search Chats/ }).click();
	const dialog = page.getByRole("dialog", { name: "Search chats" });
	await expect(dialog.getByText("Today", { exact: true })).toBeVisible();
	const result = dialog.getByRole("button", { name: /Midnight notes/ });
	await expect(result).toContainText("Just now");
	await page.clock.fastForward(6 * 60 * 1000);
	await expect(dialog.getByText("Today", { exact: true })).toHaveCount(0);
	await expect(result).toContainText("Yesterday");
	await expect(dialog.getByText("Yesterday", { exact: true })).toHaveCount(2);
	await dialog.getByRole("button", { name: "Close search" }).click();
	await expect(dialog).toBeHidden();
	await expect(sidebarChat).toContainText("Yesterday");
	await expect(page.getByText("Today", { exact: true })).toHaveCount(0);
	await expect(page.getByText("Yesterday", { exact: true })).toBeVisible();
});
