// What zod makes of thousands of values, for schemas that use every rule gateway.zod knows, and what `new URL` makes of addresses.
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";

import { rulesOf } from "./export.mjs";

const { WT, TESTDATA } = process.env;
const { z } = createRequire(`${WT}/apps/gateway/package.json`)("zod");

const node = z.lazy(() =>
	z.object({ name: z.string(), nodes: z.array(node).optional() }),
);
const functions = {
	even: (value) => value % 2 === 0,
	named: (value) => Boolean(value.a || value.b),
	gone: (value) => value ?? undefined,
	list: (value) => value ?? [],
	doubled: (value) => value * 2,
	typed: (value) =>
		value && typeof value === "object" && !("type" in value)
			? { ...value, type: "text" }
			: value,
};
const { even, named, gone, list, doubled, typed } = functions;

const SCHEMAS = {
	plain: z.object({
		text: z.string().min(2).max(4),
		count: z.number().int().min(1).max(5).default(3),
		ratio: z.number().positive().lte(1).optional(),
		on: z.boolean().nullable(),
		kind: z.enum(["a", "b", "c"]).optional(),
		only: z.literal("x").nullish(),
		any: z.unknown().optional(),
	}),
	strict: z
		.object({ a: z.string().optional(), b: z.null().optional() })
		.strict(),
	loose: z
		.object({ b: z.number(), a: z.string().optional() })
		.passthrough()
		.optional(),
	lists: z
		.object({
			few: z.array(z.string().min(1)).min(1).max(3),
			more: z.array(z.number()).length(2).optional(),
			pair: z.tuple([z.string(), z.number().optional()]).optional(),
		})
		.catchall(z.number()),
	union: z.object({
		stop: z.union([z.string(), z.array(z.string()).max(2)]),
		part: z
			.union([
				z.object({ type: z.literal("text"), text: z.string() }),
				z.object({ type: z.literal("image"), url: z.string().min(1) }),
			])
			.optional(),
		either: z.union([z.string().min(3), z.number()]).optional(),
	}),
	choice: z.discriminatedUnion("type", [
		z.object({ type: z.literal("text"), text: z.string() }),
		z.object({ type: z.enum(["image", "file"]), url: z.string() }).strict(),
	]),
	record: z.object({
		tags: z.record(z.string().max(3), z.string().max(4)).optional(),
		fixed: z.record(z.enum(["x", "y"]), z.number()).optional(),
		nested: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
	}),
	formats: z.object({
		url: z.string().max(40, "too long").url("no address").optional(),
		date: z.string().date().optional(),
		id: z
			.string()
			.regex(/^[a-f0-9]{4}$/)
			.optional(),
		data: z.string().startsWith("data:").optional(),
		name: z.string().trim().toLowerCase().min(1).optional(),
		mail: z.string().email().optional(),
	}),
	functions: z
		.object({
			n: z.number().refine(even, "has to be even").optional(),
			a: z.string().nullable().optional().transform(gone).optional(),
			b: z.array(z.string()).nullish().transform(list),
			c: z.number().transform(doubled).pipe(z.number().max(10)).optional(),
			d: z.boolean().catch(false).optional(),
		})
		.refine(named, { message: "name one", path: ["a"] }),
	before: z.array(
		z.preprocess(
			typed,
			z.discriminatedUnion("type", [
				z.object({ type: z.literal("text"), text: z.string() }),
				z.object({ type: z.literal("tree"), root: node }),
			]),
		),
	),
	both: z.intersection(
		z.object({ a: z.string().optional() }).strict(),
		z.object({ b: z.number() }).strict(),
	),
	numbers: z.object({
		above: z.number().gt(0.5).lt(1e21),
		safe: z.number().int(),
	}),
};

const FULL = {
	plain: [
		{
			text: "abc",
			count: 2,
			ratio: 0.5,
			on: true,
			kind: "b",
			only: "x",
			any: { z: 1, 1: 2 },
			more: 1,
		},
		{ on: null, text: "😀😀" },
		{ on: false, text: "abc", only: null },
	],
	strict: [{ a: "x", b: null }, {}, { a: "x", c: 1, d: 2 }, { __proto__x: 1 }],
	loose: [{ x: 1, a: "s", b: 2, 7: [], 3: null }, { b: 1 }],
	lists: [
		{ few: ["a", "b"], more: [1, 2], pair: ["a", 1], extra: 5 },
		{ few: ["a"], pair: ["a"] },
		{ few: ["", "b", "c", "d"], more: [1] },
	],
	union: [
		{ stop: "x", part: { type: "text", text: "t" }, either: 1 },
		{ stop: ["a", "b", "c"], part: { type: "image", url: "" }, either: "ab" },
	],
	choice: [
		{ type: "text", text: "t", more: 1 },
		{ type: "file", url: "u" },
	],
	record: [
		{
			tags: { abc: "d", 10: "x", 9: "y" },
			fixed: { x: 1, y: 2 },
			nested: { a: { b: 1 } },
		},
		{ tags: { abcd: "efghi" }, fixed: { x: 1, z: 2 } },
	],
	formats: [
		{
			url: " https://a.example/x ",
			date: "2024-02-29",
			id: "0af9",
			data: "data:x",
			name: "  ABc ",
			mail: "a@b.co",
		},
		{
			url: "nothing",
			date: "2023-02-29",
			id: "xyz",
			data: "x",
			name: "  ",
			mail: "a",
		},
		{ url: `https://a.example/${"x".repeat(40)}` },
	],
	functions: [
		{ n: 2, a: "x", b: ["y"], c: 3, d: true },
		{ n: 3, a: null, b: null, c: 6, d: "x" },
		{ a: "x" },
	],
	before: [
		[
			{ text: "a" },
			{ type: "tree", root: { name: "n", nodes: [{ name: "m" }] } },
		],
	],
	both: [
		{ a: "x", b: 1 },
		{ a: "x", b: 1, c: 2 },
	],
	numbers: [{ above: 1, safe: 3 }],
};
const RAW = "\u0001raw:";
const VALUES = [
	null,
	true,
	0,
	-1,
	1.5,
	99,
	9007199254740993,
	-9007199254740993,
	"",
	"x",
	[],
	[1],
	["a", "b", "c", "d"],
	{},
	{ type: "x" },
	{ length: 1 },
	`${RAW}1e999`,
	`${RAW}-1e999`,
];
const text = (value) =>
	JSON.stringify(value).replace(/"\\u0001raw:([^"]+)"/g, "$1");
function* paths(value, at = []) {
	yield at;
	if (value && typeof value === "object") {
		for (const key of Object.keys(value)) {
			yield* paths(value[key], [...at, key]);
		}
	}
}
const changed = (body, at, change) => {
	const box = { root: structuredClone(body) };
	const full = ["root", ...at];
	const parent = full.slice(0, -1).reduce((found, key) => found[key], box);
	change(parent, full.at(-1));
	return box.root;
};

const cases = Object.entries(SCHEMAS).map(([name, schema]) => {
	const inputs = new Set();
	for (const body of FULL[name]) {
		inputs.add(text(body));
		for (const at of paths(body)) {
			for (const value of VALUES) {
				inputs.add(
					text(
						changed(body, at, (parent, key) => {
							parent[key] = value;
						}),
					),
				);
			}
			if (at.length > 0) {
				inputs.add(
					text(
						changed(body, at, (parent, key) => {
							delete parent[key];
						}),
					),
				);
			}
		}
	}
	const seen = new Map();
	const results = [];
	for (const input of inputs) {
		const result = schema.safeParse(JSON.parse(input));
		const shown = result.success
			? { value: JSON.stringify(result.data) }
			: { issues: JSON.stringify(result.error.issues) };
		// One example more of the same issues proves nothing.
		const key = result.success
			? shown.value
			: result.error.issues
					.map((issue) => `${issue.path} ${issue.message}`)
					.join();
		if (seen.has(key) && seen.get(key) > 0) {
			continue;
		}
		seen.set(key, 1);
		results.push([input, shown.value ?? null, shown.issues ?? null]);
	}
	return { name, rules: JSON.stringify(rulesOf(schema, functions)), results };
});
const pretty = SCHEMAS.union.safeParse({ stop: 1, part: {}, either: '"a' });
writeFileSync(
	`${TESTDATA}/zod.json`,
	`${JSON.stringify({ cases, message: pretty.error.message })}\n`,
);
console.log(
	cases.map(({ name, results }) => `${name} ${results.length}`).join(", "),
);

const HOSTS = [
	"example.com",
	"EXAMPLE.com",
	"example.com.",
	"a..b",
	"",
	"127.0.0.1",
	"127.1",
	"2130706433",
	"0x7f.1",
	"0177.0.0.01",
	"1.2.3.4.5",
	"256.1.1.1",
	"1.2.3",
	"09.1.1.1",
	"1e1",
	"0x",
	"a.0x1",
	"4294967296",
	"4294967295",
	"1.2.3.4.",
	"[::1]",
	"[::]",
	"[1::]",
	"[2001:db8:0:0:1:0:0:1]",
	"[1:2:3:4:5:6:7:8]",
	"[1:2:3:4:5:6:7:8:9]",
	"[1:2:3:4:5:6:7]",
	"[::ffff:10.0.0.1]",
	"[::1.2.3.04]",
	"[::1.2.3]",
	"[1::2::3]",
	"[:1]",
	"[1:]",
	"[::1",
	"::1]",
	"[::g]",
	"[12345::]",
	"[0:0:1:0:0:0:1:0]",
	"a b",
	"a%20b",
	"%65xample.com",
	"ex%ZZ.com",
	"ex%.com",
	"a_b.com",
	"a|b",
	"a^b",
	"a<b",
	"bücher.example",
	"BÜCHER.example",
	"日本語。jp",
	"ａｂｃ.example",
	"xn--bcher-kva.example",
	"xn--a.example",
	"xn--.example",
	"xn--0.example",
	"пример.рф",
	"münchen.de",
	"-a-.b",
	"a\u00adb.com",
	"localhost",
	"LOCALHOST",
	"%00",
	"a%2fb",
	"a%41.com",
	"*.x",
	"a'b",
	"a;b",
	"a&b",
	"a,b",
	"a$b",
	"(a)",
	"a!b",
	"~a",
	'a"b',
	"a`b",
	"a{b}",
];
const ADDRESSES = [
	...HOSTS.flatMap((host) => [`https://${host}/x`, `foo://${host}/x`]),
	...["https", "http", "ws", "wss", "ftp", "foo", "file"].flatMap((scheme) =>
		[
			"80",
			"443",
			"21",
			"0",
			"65535",
			"65536",
			"",
			"8x",
			"00080",
			"99999999999999999999",
		].map((port) => `${scheme}://h:${port}/`),
	),
	...[
		"/",
		"",
		"/a/b/../c",
		"/a/./b/.",
		"/a/b/..",
		"/../..",
		"/%2e%2E/x",
		"/a/%2e",
		"/a//b",
		"/a b",
		"/é😀",
		"/a%zz",
		"/{a}|b",
		"/a?b=c d&e='é#f g`",
		"?q",
		"#f",
		"/a\\b\\..\\c",
		'/;=@[]:^`"<>',
		"/a?",
		"/a#",
		"/a?#",
		"/C|/x",
		"/C:/../x",
		"/a/.%2e/b",
		"/...",
		"/.a",
		"/a\t\nb",
	].flatMap((rest) => [
		`https://h${rest}`,
		`foo://h${rest}`,
		`file://${rest}`,
		`file://h${rest}`,
		`foo:${rest}`,
		`https:${rest}`,
	]),
	"",
	"x",
	"//h/x",
	"https",
	"https:",
	"https:/",
	"https://",
	"https:h",
	"https:/h/x",
	"https:///h",
	"https:\\\\h\\x",
	"HTTPS://H/X",
	" https://h/ ",
	"\u0000https://h/\u001f",
	"ht\ntps://h/",
	"h-t+t.p1://a",
	"1http://a",
	"ht_tp://a",
	"https://u@h/",
	"https://u:p@h/",
	"https://u:@h/",
	"https://:p@h/",
	"https://@h/",
	"https://:@h/",
	"https://u@@h/",
	"https://u:p:q@h/",
	"https://ü:é@h/",
	"https://u;=@h/",
	"https://u@/",
	"foo://u@/",
	"foo://:80/",
	"foo://",
	"foo:///x",
	"foo:/x",
	"foo:x y ?q",
	"foo: #f",
	"foo:x\u0001é",
	"mailto:a@b.c",
	"data:text/plain,a b",
	"javascript:alert(1)",
	"blob:https://h/x",
	"file:x",
	"file:/x",
	"file:///x",
	"file://localhost/x",
	"file:C:/x",
	"file:///C|/a/../..",
	"file://C:/x",
	"file:\\\\h\\x",
	"foo:/..//x",
	"foo:/.//x",
	"https://h/x\ud83d",
	"http:example.com",
	"https:/path",
	"https://[::1]:443/",
	"https://[::1]:8443/",
	"http://localhost:3000/callback",
	"cursor://anysphere.cursor-retrieval/oauth/callback",
	"vscode:callback",
	"http://127.0.0.1:33418",
	"https://a.b/c?d=e&f",
];
const urls = [...new Set(ADDRESSES)].map((address) => {
	const url = URL.parse(address);
	if (!url) {
		return [address, null];
	}
	const { href, hostname, host, origin, protocol, pathname } = url;
	url.searchParams.set("state", "a b&é=+*~'");
	url.searchParams.set("f", "2");
	return [
		address,
		href,
		hostname,
		host,
		origin === "null" || !origin.startsWith(protocol) ? "null" : origin,
		pathname,
		url.href,
	];
});
writeFileSync(`${TESTDATA}/url.json`, `${JSON.stringify(urls)}\n`);
console.log(
	"addresses",
	urls.length,
	"taken",
	urls.filter(([, href]) => href).length,
);
