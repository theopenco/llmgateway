import { expect, test } from "@playwright/test";

import type { Page } from "@playwright/test";

const apiUrl = process.env.PW_API_URL ?? "http://localhost:4002";
const address = "typo@example.com";

/** Opens the dialog the way a refused request does, for a mocked account. */
async function openDialog(page: Page) {
	await page.route("**/user/me", async (route) => {
		if (route.request().method() === "PATCH") {
			await route.fulfill({ json: { message: "ok" } });
			return;
		}
		await route.fulfill({
			json: { user: { email: address, accounts: [{ providerId: "google" }] } },
		});
	});
	await page.goto("/login");
	const dialog = page.getByRole("dialog");
	await expect(async () => {
		await page.evaluate(() =>
			window.dispatchEvent(new Event("llmgateway:email-not-verified")),
		);
		await expect(dialog.getByText(address)).toBeVisible({ timeout: 2_000 });
	}).toPass();
	return dialog;
}

test("a pending resend does not count as an address change", async ({
	page,
}) => {
	const dialog = await openDialog(page);
	let answer: () => void = () => undefined;
	const answered = new Promise<void>((resolve) => {
		answer = resolve;
	});
	await page.route("**/auth/send-verification-email", async (route) => {
		await answered;
		await route.fulfill({ json: { status: true } });
	});
	const request = page.waitForRequest("**/auth/send-verification-email");
	await dialog
		.getByRole("button", { name: "Resend verification email" })
		.click();
	await request;
	await dialog.getByRole("button", { name: "Change email address" }).click();
	const response = page.waitForResponse("**/auth/send-verification-email");
	answer();
	await (await response).finished();
	await expect(dialog.getByText("We sent a new link")).toHaveCount(0);

	await dialog.getByLabel("New email address").fill("right@example.com");
	await dialog.getByRole("button", { name: "Send confirmation link" }).click();
	await expect(
		dialog.getByText("Check right@example.com for a confirmation link"),
	).toBeVisible();
});

test("another refusal keeps what was typed", async ({ page }) => {
	const dialog = await openDialog(page);
	await dialog.getByRole("button", { name: "Change email address" }).click();
	const input = dialog.getByLabel("New email address");
	await input.fill("right@example.com");
	await page.evaluate(() =>
		window.dispatchEvent(new Event("llmgateway:email-not-verified")),
	);
	await dialog.getByRole("button", { name: "Send confirmation link" }).click();
	await expect(
		dialog.getByText("Check right@example.com for a confirmation link"),
	).toBeVisible();

	// Once closed, the next refusal starts over.
	await page.keyboard.press("Escape");
	await expect(dialog).toHaveCount(0);
	await page.evaluate(() =>
		window.dispatchEvent(new Event("llmgateway:email-not-verified")),
	);
	await expect(
		dialog.getByRole("button", { name: "Resend verification email" }),
	).toBeEnabled();
});

test("a sent change can be corrected right away", async ({ page }) => {
	const dialog = await openDialog(page);
	await dialog.getByRole("button", { name: "Change email address" }).click();
	const input = dialog.getByLabel("New email address");
	await input.fill("rihgt@example.com");
	await dialog.getByRole("button", { name: "Send confirmation link" }).click();
	await expect(
		dialog.getByRole("button", { name: "Email sent" }),
	).toBeDisabled();
	await input.fill("right@example.com");
	await expect(dialog.getByText("Check rihgt@example.com")).toHaveCount(0);
	await dialog.getByRole("button", { name: "Send confirmation link" }).click();
	await expect(
		dialog.getByText("Check right@example.com for a confirmation link"),
	).toBeVisible();
});

test("the address cannot change while its request is pending", async ({
	page,
}) => {
	const dialog = await openDialog(page);
	await dialog.getByRole("button", { name: "Change email address" }).click();
	let answer: () => void = () => undefined;
	const answered = new Promise<void>((resolve) => {
		answer = resolve;
	});
	await page.route("**/user/me", async (route) => {
		if (route.request().method() === "PATCH") {
			await answered;
		}
		await route.fallback();
	});
	const input = dialog.getByLabel("New email address");
	await input.fill("right@example.com");
	await dialog.getByRole("button", { name: "Send confirmation link" }).click();
	await expect(input).not.toBeEditable();
	await expect(dialog.getByRole("button", { name: "Sending" })).toBeDisabled();
	answer();
	await expect(input).toBeEditable();
});

test("a refused field is marked and focused", async ({ page }) => {
	const dialog = await openDialog(page);
	await dialog.getByRole("button", { name: "Change email address" }).click();
	const input = dialog.getByLabel("New email address");
	await page.route("**/user/me", async (route) => {
		if (route.request().method() !== "PATCH") {
			await route.fallback();
			return;
		}
		await route.fulfill({ status: 400, json: { message: "Not this one." } });
	});
	await input.fill("someone@mailinator.com");
	await dialog.getByRole("button", { name: "Send confirmation link" }).click();
	await expect(input).toHaveAccessibleDescription("Not this one.");
	await expect(input).toHaveAttribute("aria-invalid", "true");
	await expect(input).toBeFocused();
	await input.fill("right@example.com");
	await expect(input).not.toHaveAttribute("aria-invalid", "true");
	await expect(dialog.getByText("Not this one.")).toHaveCount(0);
});

test("the current address is not accepted as a new one", async ({ page }) => {
	const dialog = await openDialog(page);
	await dialog.getByRole("button", { name: "Change email address" }).click();
	await dialog.getByLabel("New email address").fill("TYPO@example.com");
	await dialog.getByRole("button", { name: "Send confirmation link" }).click();
	await expect(
		dialog.getByText("That is already the address of your account."),
	).toBeVisible();
	await expect(
		dialog.getByRole("button", { name: "Send confirmation link" }),
	).toBeEnabled();
});

test("account settings say why an address change was refused", async ({
	page,
}) => {
	const signIn = await page.request.post(`${apiUrl}/auth/sign-in/email`, {
		data: {
			email: "enterprise@example.com",
			password: "enterprise@example.com",
		},
	});
	expect(signIn.ok()).toBe(true);
	const reason = "Sign in again and make the change within 15 minutes.";
	await page.route("**/user/me", async (route) => {
		if (route.request().method() !== "PATCH") {
			await route.fallback();
			return;
		}
		await route.fulfill({ status: 403, json: { message: reason } });
	});
	await page.goto("/dashboard");
	await page.waitForURL(/\/dashboard\/[^/]+\/[^/]+/);
	await page.goto(`${page.url().split("?")[0]}/settings/account`);
	await page.locator("#email").fill("new@example.com");
	await page.locator("#email-current-password").fill("enterprise@example.com");
	await page.getByRole("button", { name: "Save Changes" }).click();
	await expect(page.getByText(reason).first()).toBeVisible();
	await expect(page.getByText("An error occurred")).toHaveCount(0);
});
