import { expect, type Page, test } from "@playwright/test";
import { endOfMonth, format, startOfMonth, subMonths } from "date-fns";

const apiUrl =
	process.env.PW_API_URL ?? process.env.API_URL ?? "http://localhost:4002";

// The trigger is on screen before React handles its clicks, even with the
// network idle: retry until the menu opens.
async function openComparisonMenu(page: Page, trigger: string | RegExp) {
	const option = page.getByRole("button", { name: /Month over month/ });
	await expect(async () => {
		await page.getByRole("button", { name: trigger, exact: true }).click();
		await expect(option).toBeVisible({ timeout: 1_500 });
	}).toPass();
	return option;
}

for (const viewport of [
	{ width: 1440, height: 900 },
	{ width: 390, height: 844 },
]) {
	test(`month comparison requests and renders a full month at ${viewport.width}px`, async ({
		page,
	}) => {
		await page.setViewportSize(viewport);
		await page.addInitScript(() =>
			localStorage.setItem("referral_dismissed", "true"),
		);
		expect(
			(
				await page.request.post(`${apiUrl}/auth/sign-in/email`, {
					data: {
						email: "enterprise@example.com",
						password: "enterprise@example.com",
					},
				})
			).status(),
		).toBe(200);
		const now = new Date();
		const from = startOfMonth(now);
		const to = new Date(
			from.getFullYear(),
			from.getMonth(),
			Math.min(7, now.getDate()),
		);
		const comparisonFrom = subMonths(from, 1);
		const comparisonTo = endOfMonth(comparisonFrom);
		const compareFrom = format(comparisonFrom, "yyyy-MM-dd");
		const compareTo = format(comparisonTo, "yyyy-MM-dd");
		await page.goto(
			`/dashboard/enterprise-org-id/enterprise-project-id?from=${format(from, "yyyy-MM-dd")}&to=${format(to, "yyyy-MM-dd")}`,
		);
		await (await openComparisonMenu(page, "Compare")).click();
		await expect(
			page.getByText("Choose a start date for the one-month comparison", {
				exact: true,
			}),
		).toBeVisible();
		const response = page.waitForResponse((res) => {
			const url = new URL(res.url());
			return (
				url.pathname === "/activity" &&
				url.searchParams.get("from") === compareFrom &&
				url.searchParams.get("to") === compareTo
			);
		});
		await page
			.getByRole("dialog")
			.getByRole("button", { name: "Compare", exact: true })
			.click();
		expect((await response).status()).toBe(200);
		expect((await (await response).json()).activity).toHaveLength(
			comparisonTo.getDate(),
		);
		await expect(page).toHaveURL(
			(url) =>
				url.searchParams.get("compare") === "previous-month" &&
				url.searchParams.get("compareFrom") === compareFrom,
		);
		await expect(
			page.getByText(`Day ${comparisonTo.getDate()}`, { exact: true }),
		).toBeVisible();
		await page.reload();
		await openComparisonMenu(page, /^Month ·/);
		await expect(
			page.getByText(`Day ${comparisonTo.getDate()}`, { exact: true }),
		).toBeVisible();
	});
}
