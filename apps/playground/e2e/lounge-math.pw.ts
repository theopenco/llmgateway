import { expect, test } from "@playwright/test";

const reply = [
	"Compounds: $H_2O_2$ and $P_2O_5$.",
	"",
	String.raw`Water is H$_2$O, peroxide is $\ce{H2O2}$.`,
	"",
	String.raw`- **Beete:** 4 Beete à $30\text{ m} \times 1,4\text{ m}$ mit je 1 Doppelreihe`,
	String.raw`- **Pflanzenzahl:** $30\text{ m} / 0,40\text{ m} = 75$ Pflanzen/Reihe $\rightarrow$ 150 Pflanzen/Beet`,
	"",
	String.raw`Pythagoras: \(a^2 + b^2 = c^2\)`,
	"",
	String.raw`\[ E = mc^2 \]`,
	"",
	"Seeds cost $5 and compost costs $10.",
	"",
	"Run `echo $HOME$` in a shell.",
].join("\n");

const CHUNK_SIZE = 12;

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

test("renders single-dollar and bracket math, but not prices or code", async ({
	page,
}) => {
	const deltas = Array.from(
		{ length: Math.ceil(reply.length / CHUNK_SIZE) },
		(_, index) => ({
			type: "text-delta",
			id: "reply",
			delta: reply.slice(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE),
		}),
	);
	const chunks = [
		{ type: "start" },
		{ type: "start-step" },
		{ type: "text-start", id: "reply" },
		...deltas,
		{ type: "text-end", id: "reply" },
		{ type: "finish-step" },
		{ type: "finish", finishReason: "stop" },
	];
	await page.route("**/api/chat", (route) =>
		route.fulfill({
			status: 200,
			headers: {
				"content-type": "text/event-stream",
				"x-vercel-ai-ui-message-stream": "v1",
			},
			body: `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`,
		}),
	);
	const box = page.getByPlaceholder("Message");
	await box.fill("Plan the tunnel beds");
	await box.press("Enter");

	const log = page.getByRole("log");
	await expect(
		log.getByText("Seeds cost $5 and compost costs $10."),
	).toBeVisible();
	await expect(log.locator(".katex-display")).toHaveCount(1);
	await expect(log.locator(".katex")).toHaveCount(9);
	await expect(log.locator(".katex-error")).toHaveCount(0);
	await expect(log.locator("code", { hasText: "echo $HOME$" })).toBeVisible();
	await expect(log).not.toContainText("$H_2O_2$");
});
