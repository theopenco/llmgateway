import { expect, test } from "@playwright/test";

for (const slug of [
	"canvas",
	"projects",
	"skills",
	"escape",
	"profile",
	"leaderboard",
]) {
	test(`Lounge links to the ${slug} guide with both screenshots`, async ({
		page,
	}) => {
		const path = `/learn/playground-${slug}`;
		await page.goto("/lounge");
		await page.locator(`article a[href="${path}"]`).click();
		await expect(page).toHaveURL(path);
		await expect(page.locator(`aside a[href="${path}"]`).first()).toBeVisible();

		for (const theme of ["light", "dark"]) {
			await page.evaluate(
				(value: string) => localStorage.setItem("theme", value),
				theme,
			);
			await page.reload();
			const screenshot = page.locator("article img:visible").first();
			await expect(screenshot).toHaveAttribute(
				"src",
				new RegExp(`playground-${slug}-${theme}\\.png`),
			);
			await expect
				.poll(() =>
					screenshot.evaluate((image: HTMLImageElement) => image.naturalWidth),
				)
				.toBeGreaterThan(0);
		}
	});
}
