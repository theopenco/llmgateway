import { expect, test } from "@playwright/test";

// Requires a locally running stack with a seeded database (`pnpm setup`); it
// signs in as the seeded admin. See lounge-nav-gamification.pw.ts for the same
// convention. The upload itself is answered by a route stub, because indexing
// needs a provider key.

const SPREADSHEET_MESSAGE =
	"Spreadsheets are not supported. Export the sheet as CSV and upload that.";

test("spreadsheets and PDFs over 5 MB are refused before they are sent", async ({
	page,
	baseURL,
}) => {
	const host = new URL(baseURL ?? "http://localhost:3003").hostname;
	test.skip(
		!process.env.PW_TEST_EMAIL && host !== "localhost" && host !== "127.0.0.1",
		"requires a locally seeded stack or PW_TEST_* credentials",
	);
	const email = process.env.PW_TEST_EMAIL ?? "admin@example.com";
	await page.goto("/login");
	await page.fill('input[type="email"]', email);
	await page.fill(
		'input[type="password"]',
		process.env.PW_TEST_PASSWORD ?? email,
	);
	await page.click('button[type="submit"]');
	await page.waitForURL(/\/($|\?)/, { timeout: 45_000 });

	const uploads: string[] = [];
	await page.route("**/chat-projects/*/files", async (route) => {
		if (route.request().method() !== "POST") {
			await route.fallback();
			return;
		}
		const { name, mimeType } = route.request().postDataJSON();
		uploads.push(name);
		await route.fulfill({
			status: 201,
			headers: {
				"Access-Control-Allow-Origin": new URL(page.url()).origin,
				"Access-Control-Allow-Credentials": "true",
			},
			json: {
				file: {
					id: "stub",
					name,
					mimeType,
					size: 3,
					status: "ready",
					error: null,
					chunkCount: 1,
					createdAt: new Date().toISOString(),
				},
			},
		});
	});

	await page.goto("/projects");
	const projectName = `Knowledge ${Date.now()}`;
	await page
		.getByRole("button", { name: /new project|create your first project/i })
		.first()
		.click();
	const dialog = page.getByRole("dialog");
	await dialog.getByLabel("Name").fill(projectName);
	await dialog.getByRole("button", { name: /create/i }).click();
	await expect(
		page.getByRole("heading", { name: projectName, level: 2 }),
	).toBeVisible();
	await expect(
		page.getByText("Upload PDF, CSV, text, or markdown files"),
	).toBeVisible();

	// Setting files directly skips the picker's filter, as "All files" does.
	const input = page.locator('input[type="file"]');
	await expect(input).not.toHaveAttribute("accept", /xls/);
	const refusals = page.getByText(SPREADSHEET_MESSAGE);
	await input.setInputFiles({
		name: "budget.xlsx",
		mimeType:
			"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
		buffer: Buffer.from("a,b"),
	});
	await expect(refusals).toHaveCount(1);
	await input.setInputFiles({
		name: "notes.txt",
		mimeType: "text/plain",
		buffer: Buffer.from("PK\x03\x04xl/workbook.xml", "latin1"),
	});
	await expect(refusals).toHaveCount(2);
	expect(uploads).toEqual([]);

	await input.setInputFiles({
		name: "budget.csv",
		mimeType: "application/vnd.ms-excel",
		buffer: Buffer.from("a,b"),
	});
	await expect(
		page.getByText("budget.csv added to the knowledge base"),
	).toBeVisible();
	expect(uploads).toEqual(["budget.csv"]);

	const pdf = (name: string, size: number) => ({
		name,
		mimeType: "application/pdf",
		buffer: Buffer.alloc(size, "%PDF-1.4\n"),
	});
	await input.setInputFiles(pdf("large.pdf", 5_000_001));
	await expect(
		page.getByText(
			"large.pdf is too large. PDFs can be up to 5 MB. Split it or upload the text.",
		),
	).toBeVisible();
	await input.setInputFiles(pdf("report.pdf", 5_000_000));
	await expect(
		page.getByText("report.pdf added to the knowledge base"),
	).toBeVisible();
	expect(uploads).toEqual(["budget.csv", "report.pdf"]);
});
