import { expect, test } from "@playwright/test";

const code = process.env.CODE_URL ?? "http://localhost:3004";
const lounge = process.env.PLAYGROUND_URL ?? "http://localhost:3003";
const airside = process.env.AIRSIDE_URL ?? "http://localhost:3007";

for (const userAgent of [
	"Twitterbot/1.0",
	"Discordbot/2.0",
	"Slackbot-LinkExpanding 1.0",
]) {
	test.describe(userAgent, () => {
		test.use({ javaScriptEnabled: false, userAgent });

		test("returns a large PNG card without client-side rendering", async ({
			page,
		}) => {
			for (const url of [
				"/",
				"/features",
				"/changelog/tag/lounge",
				`${code}/ko`,
				`${lounge}/image`,
				`${airside}/airworthy`,
			]) {
				await page.goto(url, { waitUntil: "domcontentloaded" });
				const image = await page
					.locator('head meta[property="og:image"]')
					.getAttribute("content");
				expect(image, url).toBeTruthy();
				await expect(
					page.locator('head meta[name="twitter:card"]'),
				).toHaveAttribute("content", "summary_large_image");
				await expect(
					page.locator('head meta[name="twitter:image"]'),
				).toHaveAttribute("content", image!);
				const src = new URL(image!);
				const response = await page.request.get(
					new URL(src.pathname + src.search, page.url()).href,
				);
				expect(response.headers()["content-type"], url).toContain("image/png");
				const png = await response.body();
				expect([png.readUInt32BE(16), png.readUInt32BE(20)], url).toEqual([
					1200, 630,
				]);
				expect(png.length, url).toBeLessThan(5 * 1024 * 1024);
			}
		});
	});
}

test("aliases advertise the same prerendered PNG as the normalized path", async ({
	page,
}) => {
	for (const [alias, path] of [
		["/blog/category/Guides", "/blog/category/guides"],
		["/blog/category/GUIDES%21", "/blog/category/guides"],
		["/providers/country/US", "/providers/country/us"],
		["/providers/country/uS", "/providers/country/us"],
		["/nano-banana-simulator/20.5", "/nano-banana-simulator/21"],
		["/nano-banana-simulator/100", "/nano-banana-simulator/20"],
	]) {
		const response = await page.goto(alias, { waitUntil: "domcontentloaded" });
		expect(response?.ok(), alias).toBe(true);
		const url = await page
			.locator('meta[property="og:image"]')
			.getAttribute("content");
		expect(new URL(url!).pathname, alias).toBe(`${path}/opengraph-image`);
		await expect(page.locator('meta[name="twitter:image"]')).toHaveAttribute(
			"content",
			url!,
		);
		const png = await page.request.get(
			new URL(new URL(url!).pathname, page.url()).href,
		);
		expect(png.status(), alias).toBe(200);
		expect(png.headers()["content-type"]).toContain("image/png");
	}
});
