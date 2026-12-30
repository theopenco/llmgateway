import { expect, test } from "@playwright/test";

for (const width of [390, 1440]) {
	test(`DevPass passport opens and closes at ${width}px`, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		await page.emulateMedia({ reducedMotion: "reduce" });
		await page.goto("/");
		const hero = page.getByRole("region", { name: /Your passport/ });
		await expect(
			hero.getByRole("link", { name: /Get your DevPass/ }),
		).toHaveAttribute("href", "/signup");
		await expect(
			hero.getByRole("link", { name: "See pricing" }),
		).toHaveAttribute("href", "/pricing");
		const canvas = hero.locator("canvas");
		const flip = hero.getByRole("button");
		await expect(flip).toHaveAccessibleName("Open passport", {
			timeout: 20000,
		});
		await expect(canvas).toBeVisible();
		const closed = await canvas.screenshot();
		await flip.press("Enter");
		await expect(flip).toHaveAttribute("aria-expanded", "true");
		await expect(flip).toHaveAccessibleName(
			/Coding agents: Claude Code.*Model families: GPT/,
		);
		await expect
			.poll(async () => (await canvas.screenshot()).equals(closed))
			.toBe(false);
		const opened = await canvas.screenshot();
		await flip.click();
		await expect(flip).toHaveAccessibleName("Open passport");
		await expect
			.poll(async () => (await canvas.screenshot()).equals(opened))
			.toBe(false);
		expect(
			await page.evaluate(() => document.documentElement.scrollWidth),
		).toBeLessThanOrEqual(width);
	});
}

test("the cover and main actions remain usable without WebGL", async ({
	page,
}) => {
	await page.addInitScript(() => {
		const getContext = HTMLCanvasElement.prototype.getContext;
		Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
			value: function (
				this: HTMLCanvasElement,
				type: string,
				options: unknown,
			) {
				return type === "webgl2"
					? null
					: Reflect.apply(getContext, this, [type, options]);
			},
		});
	});
	await page.goto("/");
	const hero = page.getByRole("region", { name: /Your passport/ });
	const cover = hero.getByRole("img", { name: /DevPass passport/ });
	await cover.evaluate((image: HTMLImageElement) => image.decode());
	await expect(cover).toHaveCSS("opacity", "1");
	await expect(hero.getByRole("button")).toHaveCount(0);
	await hero.getByRole("link", { name: "See pricing" }).click();
	await expect(page).toHaveURL(/\/pricing$/);
	await page.goBack();
	await hero.getByRole("link", { name: /Get your DevPass/ }).click();
	await expect(page).toHaveURL(/\/signup$/);
});

test("an idle passport recovers from WebGL context loss", async ({ page }) => {
	await page.emulateMedia({ reducedMotion: "reduce" });
	await page.goto("/");
	const hero = page.getByRole("region", { name: /Your passport/ });
	const canvas = hero.locator("canvas");
	const toggle = hero.getByRole("button");
	await toggle.press("Enter");
	await toggle.blur();
	await expect(toggle).toHaveAttribute("aria-expanded", "true");
	const extension = await canvas.evaluateHandle((surface: HTMLCanvasElement) =>
		surface.getContext("webgl2")?.getExtension("WEBGL_lose_context"),
	);
	const opened = await canvas.screenshot();
	await extension.evaluate((gl) => gl!.loseContext());
	await expect(hero.getByRole("img", { name: /DevPass passport/ })).toHaveCSS(
		"opacity",
		"1",
	);
	await expect(toggle).toHaveCount(0);
	await extension.evaluate((gl) => gl!.restoreContext());
	await expect(toggle).toHaveAttribute("aria-expanded", "true");
	await expect
		.poll(async () => (await canvas.screenshot()).equals(opened))
		.toBe(true);
});
