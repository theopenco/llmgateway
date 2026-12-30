// Writes gates.json: what TypeScript makes of addresses, browsers, keys that are tried, and limits by path.
// Needs nothing running.
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { writeFileSync } from "node:fs";

const { WT, GOLDEN_OUT } = process.env;
const load = (path) => import(`${WT}/apps/gateway/dist/${path}`);
const shared = await import(`${WT}/packages/shared/dist/spend-tier.js`);
const { getIpRateLimitBucket } = await import(
	`${WT}/packages/shared/dist/client-ip.js`
);
const { bodyContainsNul, checkedBodyType, jsonExceedsDepth } = await import(
	`${WT}/packages/shared/dist/storable-text.js`
);
const { corsMiddleware, isAllowedOrigin, parseAllowedOrigins } =
	await load("middleware/cors.js");
const {
	getKeyCheckLimitMode,
	getKeyCheckLimits,
	isKeyCheckingRequest,
	isKeyStatusPath,
} = await load("middleware/key-checks.js");
const { getInferenceApiOrigin } = await load("middleware/rejection-log.js");
const { concurrencyLimitMessage } = await load("lib/inflight-scope.js");
const { gates } = await import("../../scripts/export/gates.mjs");
const require = createRequire(`${WT}/apps/gateway/package.json`);
const installed = (name) => import(pathToFileURL(require.resolve(name)).href);
const { Hono } = await installed("hono");
const { getRequestListener } = await installed("@hono/node-server");

/** `process.env` with these values while `read` runs. */
function within(env, read) {
	const before = { ...process.env };
	Object.assign(process.env, env);
	try {
		return read();
	} finally {
		process.env = before;
	}
}

/** The address a handler sees, or null when Node.js refuses the request itself. */
async function address(target, host) {
	let seen = null;
	const app = new Hono();
	app.use("*", async (c) => {
		const url = c.req.url;
		const at = url.indexOf("?");
		const hash = url.indexOf("#");
		const query =
			at === -1 || (hash !== -1 && hash < at)
				? ""
				: url.slice(at, hash === -1 ? undefined : hash);
		seen = { path: c.req.path, query, nul: url.includes("%00") };
		return c.body(null);
	});
	const outgoing = { writeHead() {}, end() {}, on() {}, once() {} };
	await getRequestListener(app.fetch, { overrideGlobalObjects: false })(
		{ method: "GET", url: target, headers: { host }, rawHeaders: [] },
		outgoing,
	);
	return seen;
}

const targets = [
	"/",
	"/v1/models",
	"/v1/models?a=1",
	"/v1/models?",
	"/v1/models#x?y",
	"/v1/models?a#b",
	"/v1/%6dodels",
	"/v1/models%2Fx",
	"/v1/a%20b",
	"/v1/%25",
	"/v1/%2525?x=%25",
	"/v1/%00",
	"/v1/models?x=%00",
	"/v1/models#%00",
	"/v1/%E2%82%AC",
	"/v1/%E2%82",
	"/v1/%41%FF%42",
	"/v1/%41/%FF/%42",
	"/v1/%zz",
	"/v1/%",
	"/v1/%4",
	"/v1/%41%4",
	"/v1/%5C%",
	"/v1/%%36%31",
	"/v1/./models",
	"/v1/../v1/models",
	"/v1/..",
	"/v1/.",
	"/v1/...",
	"/v1/%2e%2e/models",
	"/v1/.well",
	"//v1/models",
	"//evil.example/v1",
	"/v1//models",
	"/v1/models/",
	"/v1/a\\b",
	"/v1/models?a\\b",
	'/v1/a"b',
	"/v1/a<b>",
	"/v1/a|b",
	"/v1/a^b`c{d}",
	"/v1/models?q=a'b\"c",
	"/v1/a;b=c,d",
	"/v1/a@b:c",
	"/v1/%3F%23%2F%3B%3A",
	"/V1/Models",
	"http://other.example/v1/models?a=1",
	"https://other.example:444/v1/%6dodels",
	"http://",
	"http://a b/",
	"http://other.example/a\\b",
	"ftp://other.example/",
	"*",
	"v1/models",
];
const hosts = [
	"localhost",
	"localhost:4001",
	"api.example.com",
	"a_b.example:80",
	"api.example.com:65535",
	"api.example.com:70000",
	"API.Example.com",
	"API.Example.com:4001",
	"127.0.0.1:19002",
	"0x7f.1",
	"127.1",
	"[::1]",
	"[::1]:4001",
	"",
	"a b",
	"a/b",
	"user@host",
	"a:b",
	"a:",
	"a?b",
	"a#b",
	"\u00e4.example",
];
const addresses = [];
for (const target of targets) {
	addresses.push([target, "localhost", await address(target, "localhost")]);
}
for (const host of hosts) {
	for (const target of ["/v1/models?a=1", "/v1/../%6d", "*"]) {
		addresses.push([target, host, await address(target, host)]);
	}
}

const paths = [
	"/",
	"/v1",
	"/v1/",
	"/v1/key",
	"/v1/key/",
	"/v1/keys",
	"/v1/credits",
	"/v1/ai/credits",
	"/v4/credits",
	"/v4/ai/credits",
	"/v5/credits",
	"/v1/ai/ai/credits",
	"/v/credits",
	"/v1/nope",
	"/v1/chat",
	"/v1/chat/completionsx",
	"/v1/internal/airside/inference",
	"/v1/internal/airside/inference/x",
	...shared.PATH_RATE_LIMITS.flatMap(({ prefix }) => [
		prefix,
		`${prefix}/a`,
		`${prefix}/a/cancel`,
	]),
	"/mcp",
	"/oauth/token",
];
const asked = [...new Set(paths)].flatMap((path) =>
	["GET", "POST", "DELETE"].map((method) => [
		path,
		method,
		{
			key: shared.resolvePathRateLimit(path, method)?.key ?? null,
			origin: getInferenceApiOrigin(path, method) ?? null,
			status: isKeyStatusPath(path),
			checks: isKeyCheckingRequest(path, method),
		},
	]),
);

const LISTS = [
	"https://app.example.com",
	" https://app.example.com , https://*.chat.example,,http://localhost:*",
	"*",
	"https://*.example.com",
];
const APP = ["https://app.example.com", "http://app.example.com"];
const ORIGINS = [
	...APP,
	"https://a.chat.example",
	"https://chat.example",
	"https://.chat.example",
	"https://a.b.chat.example",
	"https://achat.example",
	"http://localhost:3000",
	"*",
	"null",
	"",
];
const REQUESTED = [
	undefined,
	"authorization, X-LLMGateway-Team,x-llmgateway-team, x-llmgateway-, x-llmgateway--a, x-llmgateway-a_b,X-LLMGATEWAY-9-",
	Array.from({ length: 40 }, (_, i) => `x-llmgateway-n${i}`).join(","),
];
const browsers = [];
for (const list of LISTS) {
	process.env.GATEWAY_CORS_ORIGINS = list;
	for (const origin of ORIGINS) {
		for (const requested of APP.includes(origin) ? REQUESTED : [undefined]) {
			const app = new Hono();
			app.use("*", corsMiddleware);
			app.get("/", (c) => c.text("ok"));
			const headers = {
				...(origin && { origin }),
				...(requested && { "access-control-request-headers": requested }),
			};
			const lines = async (method) =>
				[...(await app.request("/", { method, headers })).headers]
					.filter(([name]) => name !== "content-type")
					.map((entry) => entry.join(": "));
			browsers.push({
				list,
				origin,
				requested: requested ?? "",
				allowed: isAllowedOrigin(parseAllowedOrigins(list), origin),
				get: await lines("GET"),
				options: await lines("OPTIONS"),
			});
		}
	}
}
delete process.env.GATEWAY_CORS_ORIGINS;

const checks = [
	{},
	{ GATEWAY_KEY_CHECK_LIMITS: " Enforce " },
	{ GATEWAY_KEY_CHECK_LIMITS: "on" },
	...["0", "-1", "1.9", "1e2", "0x10", "", " ", "abc", "Infinity"].map(
		(value) => ({
			GATEWAY_KEY_CHECK_LIMITS: "monitor",
			GATEWAY_KEY_STATUS_RPM_PER_KEY: value,
			GATEWAY_KEY_STATUS_FAILED_PER_IP: value,
		}),
	),
].map((env) =>
	within(env, () => ({
		env,
		mode: getKeyCheckLimitMode(),
		...getKeyCheckLimits(),
	})),
);

const buckets = [
	"203.0.113.9",
	" 203.0.113.9 ",
	"010.1.2.3",
	"::ffff:203.0.113.9",
	"2001:DB8:0:12::1",
	"::1",
	"fe80::1%eth0",
	"Unknown",
	"",
].map((ip) => [ip, getIpRateLimitBucket(ip)]);

const TYPES = [
	undefined,
	"",
	"application/json",
	"multipart/form-data; boundary=x",
	" Multipart/Form-Data ",
	"application/x-www-form-urlencoded; charset=utf-8",
	"text/plain",
];
const BODIES = [
	"",
	"{}",
	'{"a":"\\u0000"}',
	'{"a":"\\\\u0000"}',
	'{"a":"\\\\\\u0000"}',
	"a=%00",
	"a=\0",
	`${"[".repeat(256)}${"]".repeat(256)}`,
	`${"[".repeat(257)}${"]".repeat(257)}`,
	`"${"[".repeat(300)}"`,
];
const bodies = ["GET", "HEAD", "POST", "DELETE"].flatMap((method) =>
	TYPES.flatMap((contentType) => {
		const type = checkedBodyType({ method, contentType });
		return BODIES.map((text) => ({
			method,
			type: contentType ?? null,
			text,
			nul: Boolean(type) && bodyContainsNul(text, type),
			deep: type === "json" && jsonExceedsDepth(text),
		}));
	}),
);

const CLASSES = {
	regular: { kind: "default", devPlan: "none", chatPlan: "none" },
	dev: { kind: "devpass" },
	chat: { kind: "chat", devPlan: "pro" },
	devPlan: { kind: "default", devPlan: "pro", chatPlan: "pro" },
	chatPlan: { kind: "default", devPlan: "none", chatPlan: "pro" },
	empty: { kind: "default", devPlan: "", chatPlan: "" },
};
const LIMIT_ENV = [
	{},
	{
		GATEWAY_RATE_LIMIT_EMBEDDINGS_RPM: "7",
		GATEWAY_RATE_LIMIT_DEV_EMBEDDINGS_RPM: "0",
		GATEWAY_RATE_LIMIT_CHATPLAN_FILES_UPLOAD_RPM: "x",
		GATEWAY_ORG_INFLIGHT_LIMIT_DEV: "3",
		GATEWAY_ORG_IMAGES_INFLIGHT_LIMIT_CHATPLAN: "9",
		GATEWAY_ORG_VIDEOS_INFLIGHT_LIMIT_ENTERPRISE: "0",
		GATEWAY_SPEND_TIER_0_VIDEO_INFLIGHT_LIMIT: "4",
	},
];
const limits = LIMIT_ENV.flatMap((env) =>
	Object.entries(CLASSES).map(([name, org]) =>
		within(env, () => {
			const plan = shared.getPlanClass(org);
			return {
				env,
				name,
				org,
				plan,
				rpm: Object.fromEntries(
					shared.PATH_RATE_LIMITS.map((config) => [
						config.key,
						shared.getBaseLimit(config, plan),
					]),
				),
				slots: [false, true].map((enterprise) => [
					shared.getOrgInflightLimit(plan, enterprise),
					shared.getOrgMediaInflightLimit("images", plan, enterprise),
					shared.getOrgMediaInflightLimit("videos", plan, enterprise),
				]),
			};
		}),
	),
);
const words = [undefined, "images", "videos"].map((kind) =>
	concurrencyLimitMessage(3, kind),
);

writeFileSync(
	`${GOLDEN_OUT}/gates.json`,
	JSON.stringify({
		gates,
		addresses,
		asked,
		browsers,
		checks,
		buckets,
		bodies,
		limits,
		words,
	}),
);
process.exit(0);
