/** The answers of `app.ts` that are the same for everybody, for `src/pages.blood`: made by its own handlers, without what runs before them. */
import { createRequire } from "node:module";

const root = new URL("../../../../", import.meta.url);
const { app } = await import(new URL("apps/gateway/dist/app.js", root).href);
const { buildSecurityTxt } = await import(
	new URL("packages/shared/dist/security-txt.js", root).href
);
const { Hono } = createRequire(new URL("apps/gateway/package.json", root))(
	"hono",
);

const SECURITY = "/.well-known/security.txt";
const bare = new Hono();
// As in the gateway, an earlier middleware has set a header: Hono words content types differently then.
bare.use(async (c, next) => {
	c.header("x-trace-id", "-");
	await next();
});
const paths = ["/json", "/openapi.json", "/docs", "/robots.txt", SECURITY];
for (const { path, method, handler } of app.routes) {
	if (method === "GET" && paths.includes(path)) {
		bare.get(path, handler);
	}
}

export const pages = [];
for (const path of paths) {
	const response = await bare.request(path);
	const {
		"content-type": kind,
		"x-trace-id": _,
		...others
	} = Object.fromEntries(response.headers);
	if (response.status !== 200) {
		throw new Error(`${path} answers with ${response.status}`);
	}
	pages.push({
		path,
		kind,
		lines: Object.entries(others)
			.map(([name, value]) => `${name}: ${value}\r\n`)
			.join(""),
		// It ends so many days after the day it is asked for. This one is of the first day of 1970.
		...(path === SECURITY
			? expiring(buildSecurityTxt(new Date(0)))
			: { text: await response.text() }),
	});
}

function expiring(text) {
	const [date] = text.match(/\d{4}-\d\d-\d\dT[\d:.]+Z/);
	return { text, expires: date, days: Date.parse(date) / 86_400_000 };
}
