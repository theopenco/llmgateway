import { expect, test } from "@playwright/test";

test.use({ trace: "off", video: "off" });

const model = "kling-v4-5-preview";

test.beforeEach(async ({ page, baseURL }) => {
	test.skip(
		!/^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(baseURL ?? ""),
		"Local seeded studio only",
	);
	await page.goto("/login");
	await page.fill('input[type="email"]', "admin@example.com");
	await page.fill('input[type="password"]', "admin@example.com");
	await page.click('button[type="submit"]');
	await page.waitForURL(/\/($|\?)/, { timeout: 45_000 });
	await page.goto(
		"/video?orgId=test-org-id&projectId=test-project-id&model=" + model,
	);
});

test("switching models discards pending artwork and unsupported frames leave the prompt intact", async ({
	page,
}) => {
	await page.route("**/api/video", (route) => route.abort());
	const button = (name: string) =>
		page.getByRole("button", { name, exact: true });
	const prompt = page.getByRole("textbox", { name: "Video prompt" });
	await prompt.fill("Keep this idea");
	await page.evaluate(() => {
		const decode = HTMLImageElement.prototype.decode;
		HTMLImageElement.prototype.decode = async function () {
			if (!this.src.includes("/video-studio/")) {
				return await decode.call(this);
			}
			HTMLImageElement.prototype.decode = decode;
			await new Promise<void>((resolve) =>
				window.addEventListener("resume-shot", () => resolve(), { once: true }),
			);
			await decode.call(this);
			requestAnimationFrame(() => {
				document.body.dataset.shotDecoded = "true";
			});
		};
	});
	await button("Use with first frame").click();
	const compare = page.getByRole("switch").first();
	await compare.press("Space");
	await expect(compare).toHaveAttribute("aria-checked", "true");
	await page.evaluate(() => window.dispatchEvent(new Event("resume-shot")));
	await expect(page.locator("body")).toHaveAttribute(
		"data-shot-decoded",
		"true",
	);
	await expect(prompt).toHaveValue("Keep this idea");
	await expect(page.getByAltText("First frame")).toHaveCount(0);
	await compare.press("Space");
	for (const event of ["paste", "drop"] as const) {
		await prompt.evaluate((element, type) => {
			const data = new DataTransfer();
			data.items.add(
				new File(["unsupported"], "frame.webp", { type: "image/webp" }),
			);
			element.dispatchEvent(
				type === "paste"
					? new ClipboardEvent(type, { bubbles: true, clipboardData: data })
					: new DragEvent(type, { bubbles: true, dataTransfer: data }),
			);
		}, event);
		await expect(
			page.getByText("Kling 4.5 Preview frames must be PNG or JPEG.").first(),
		).toBeVisible();
		await expect(page.getByAltText("First frame")).toHaveCount(0);
		await expect(prompt).toHaveValue("Keep this idea");
	}
});

test("anime shots adapt to the clip and completing a saved draft submits only its ID", async ({
	page,
}) => {
	const bodies: Record<string, unknown>[] = [];
	const status = (id: string) => ({
		id,
		model,
		status: "completed",
		object: "video",
		progress: 100,
		created_at: Math.floor(Date.now() / 1000),
		completed_at: Math.floor(Date.now() / 1000),
		expires_at: null,
		error: null,
		...(id === "shot-draft"
			? {
					draft: {
						projectId: "test-project-id",
						seconds: 12,
						estimatedCostUsd: 2.68632,
					},
				}
			: {}),
	});
	await page.route("**/api/video", async (route) => {
		bodies.push(route.request().postDataJSON());
		await route.fulfill({
			json: {
				...status(bodies.length === 1 ? "shot-draft" : "shot-final"),
				status: "queued",
				progress: 0,
			},
		});
	});
	await page.route("**/video/shot-*", async (route) => {
		const id = new URL(route.request().url()).pathname.split("/").pop()!;
		await route.fulfill({ json: status(id) });
	});
	await page.route("**/api/video/shot-*/content*", (route) =>
		route.fulfill({
			path: "../mobile/e2e/fixtures/test-video.mp4",
			contentType: "video/mp4",
		}),
	);
	const button = (name: string) =>
		page.getByRole("button", { name, exact: true });
	const prompt = page.getByRole("textbox", { name: "Video prompt" });

	await button("More ideas").click();
	await button("Shuffle ideas").click();
	await button("Anime").click();
	await button("Last train home").click();
	await button("Use prompt").click();
	await expect(prompt).toHaveValue(/coastal viaduct/);
	await button("Lantern flight").click();
	await button("Use prompt").click();
	await expect(prompt).toHaveValue(/paper crane/);
	await page.getByRole("combobox", { name: "Duration" }).click();
	await page.getByRole("option", { name: "12s", exact: true }).click();
	await expect(prompt).toHaveValue(/8–12s/);
	await button("Use with first frame").click();
	await expect(
		page.locator('img[alt="First frame"][src^="data:image/png"]'),
	).toHaveAttribute("src", /^data:image\/png;base64,/);
	await expect(page.getByText("Matches frame")).toBeVisible();
	expect(bodies).toHaveLength(0);
	await button("Generate draft").click();
	const finish = page.getByRole("button", { name: /Finish draft at 1080p/ });
	await expect(finish).toBeVisible({ timeout: 20_000 });
	expect(bodies[0]).toMatchObject({
		model,
		seconds: 12,
		audio: true,
		size: "848x480",
		image: { image_url: expect.stringMatching(/^data:image\/png;base64,/) },
	});
	await expect(page).toHaveURL(/[?&]id=/);
	await page.reload();
	await finish.click();
	await expect(page.getByRole("alertdialog")).toContainText("$2.69");
	await button("Cancel").click();
	expect(bodies).toHaveLength(1);
	await prompt.fill("A separate idea");
	await finish.click();
	await button("Render at 1080p").click();
	await expect.poll(() => bodies.length).toBe(2);
	expect(bodies[1]).toEqual({ model, draft_id: "shot-draft" });
	await expect(prompt).toHaveValue("A separate idea");
});
