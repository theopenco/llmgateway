import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";

const { chromium } = createRequire(import.meta.url)("@playwright/test");

const base = "http://localhost:3006";
const out = "shots";
mkdirSync(out, { recursive: true });
const browser = await chromium.launch();
const errors = [];
async function open(dark, width) {
	const c = await browser.newContext({
		viewport: { width, height: 1400 },
		deviceScaleFactor: 2,
		colorScheme: dark ? "dark" : "light",
	});
	const r = await c.request.post("http://localhost:4002/auth/sign-in/email", {
		headers: { origin: base },
		data: { email: "admin@example.com", password: "admin@example.com" },
	});
	if (!r.ok()) {
		throw new Error(`login ${r.status()} ${await r.text()}`);
	}
	await c.addInitScript(
		(t) => localStorage.setItem("theme", t),
		dark ? "dark" : "light",
	);
	const p = await c.newPage();
	p.setDefaultTimeout(30_000);
	p.on("pageerror", (e) => errors.push(String(e)));
	return p;
}
async function dialog(p, id, button) {
	await p.goto(`${base}/organizations/${id}`, { waitUntil: "load" });
	await p.waitForTimeout(3000);
	await p.screenshot({ path: `${out}/debug-${id}.png` });
	await p.getByText("More actions").first().click();
	await p.getByRole("button", { name: button, exact: true }).first().click();
	const d = p.getByRole("dialog");
	await d.waitFor();
	await d
		.getByText("Checking what this block holds")
		.waitFor({ state: "hidden" });
	await p.waitForTimeout(500);
	return d;
}
let last;
for (const [dark, width, name] of [
	[false, 1440, "light"],
	[true, 1440, "dark"],
	[false, 390, "mobile-light"],
	[true, 390, "mobile-dark"],
]) {
	const p = await open(dark, width);
	const d = await dialog(p, "shot-northwind", "Unblock");
	const submit = d.getByRole("button", { name: "Unblock", exact: true });
	console.log(name, "as opened, unblock disabled:", await submit.isDisabled());
	await d.screenshot({ path: `${out}/unblock-opened-${name}.png` });
	await d.getByLabel(/finn@northwind/).check();
	await d.getByLabel(/another blocked organization holds them/).check();
	await d
		.getByLabel("Internal comment (admins only)")
		.fill("False positive: medical images, checked with the customer.");
	console.log(name, "filled in, unblock disabled:", await submit.isDisabled());
	await d.screenshot({ path: `${out}/unblock-ready-${name}.png` });
	if (width === 1440) {
		const r = await open(dark, width);
		const rd = await dialog(r, "shot-review", "Unblock");
		await rd.screenshot({ path: `${out}/unblock-review-case-${name}.png` });
		await r.goto(`${base}/organizations/shot-northwind?tab=notes`, {
			waitUntil: "load",
		});
		await r.waitForTimeout(4000);
		await r
			.locator('[role="tabpanel"][data-state="active"]')
			.last()
			.screenshot({ path: `${out}/notes-${name}.png` });
	}
	last = { p, d, submit };
	if (name === "dark") {
		last.dark = true;
		globalThis.darkPage = last;
	}
}
const { p, d, submit } = globalThis.darkPage;
await submit.click();
await d.getByRole("status").waitFor();
console.log("result:", await d.getByRole("status").innerText());
await d.screenshot({ path: `${out}/unblock-result-dark.png` });
await d.getByRole("button", { name: "Close" }).first().click();
await p.waitForTimeout(3000);
console.log("page errors", errors);
await browser.close();
