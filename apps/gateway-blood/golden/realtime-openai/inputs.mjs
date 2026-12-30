// What the compiled TypeScript makes of tools and pictures in realtime events: apps/gateway/src/realtime/mcp.ts and
// image-input.ts, with DNS made of paper and without fetching anything.
//   node inputs.mjs            writes testdata/voices-inputs.json
import { writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

process.env.LOG_LEVEL = "silent";
const dist = `${process.env.WT}/apps/gateway/dist/realtime`;
let hosts = [];
globalThis.lookUp = async (url) => {
	hosts.push(new URL(url).hostname);
};
registerHooks({
	resolve(specifier, context, next) {
		if (
			specifier === "@llmgateway/shared/url-safety-node" &&
			context.parentURL?.endsWith("/realtime/mcp.js")
		) {
			return {
				url: "data:text/javascript,export const assertSafeResolvedUserUrl = globalThis.lookUp;",
				shortCircuit: true,
			};
		}
		return next(specifier, context);
	},
});
const { validateRealtimeTools } = await import(
	pathToFileURL(`${dist}/mcp.js`).href
);
const { prepareRealtimeImageInput } = await import(
	pathToFileURL(`${dist}/image-input.js`).href
);
const signal = new AbortController().signal;

// --- Tools ---
const mcp = (more) => ({
	type: "mcp",
	server_label: "s",
	server_url: "https://mcp.example.com/x",
	...more,
});
const urls = [
	"https://a.example.com",
	"HTTPS://A.Example.com:8443/x?y#z",
	" https://a.example.com ",
	"https://a.example.com.",
	"https:a.example.com",
	"https:\\\\a.example.com\\x",
	"https://münchen.example",
	"https://xn--mnchen-3ya.example",
	"http://a.example.com",
	"ftp://a.example.com",
	"//a.example.com",
	"",
	"x",
	"https://",
	"https:// a",
	"https://a b",
	"https://a%20b",
	"https://[",
	"wss://a.example.com",
	"data:text/plain,x",
	"javascript:1",
	"https://localhost",
	"https://LOCALHOST:1",
	"https://localhost.",
	"https://x.localhost",
	"https://metadata",
	"https://metadata.google.internal",
	"https://x.internal",
	"https://x.local",
	"https://local",
	"https://internal.example.com",
	"https://127.0.0.1",
	"https://127.1",
	"https://2130706433",
	"https://0x7f.1",
	"https://017700000001",
	"https://10.1.2.3",
	"https://172.15.0.1",
	"https://172.16.0.1",
	"https://172.32.0.1",
	"https://192.168.1.1",
	"https://169.254.169.254",
	"https://100.64.0.1",
	"https://100.128.0.1",
	"https://0.0.0.0",
	"https://224.0.0.1",
	"https://255.255.255.255",
	"https://8.8.8.8",
	"https://1.1.1.1:443",
	"https://192.0.2.1",
	"https://192.0.0.1",
	"https://198.18.0.1",
	"https://198.51.100.1",
	"https://203.0.113.9",
	"https://192.88.99.1",
	"https://256.1.1.1",
	"https://1.2.3.4.5",
	"https://１２７.0.0.1",
	"https://[::1]",
	"https://[::]",
	"https://[::ffff:127.0.0.1]",
	"https://[::ffff:8.8.8.8]",
	"https://[fe80::1]",
	"https://[fc00::1]",
	"https://[2606:4700::1111]",
	"https://[64:ff9b::7f00:1]",
	"https://[64:ff9b::808:808]",
	"https://[2001:db8::1]",
	"https://[2002::1]",
	"https://[ff02::1]",
	"https://[::8.8.8.8]",
	"https://[1::2::3]",
	"https://u@a.example.com",
	"https://u:p@a.example.com",
	"https://:p@a.example.com",
	"https://@a.example.com",
	"https://u:p@10.0.0.1",
	"https://a.example.com/@x",
	"https://a.example.com/\ud800",
	"https://a.example.com/\u0000",
];
const headers = [
	{},
	{ "x-a": "b" },
	{ a: 1 },
	{ a: null },
	null,
	[],
	"x",
	{ "a b": "c" },
	{ "a:b": "c" },
	{ "a\u00a0b": "c" },
	{ "a\u3000": "c" },
	{ "\ufeffa": "c" },
	{ é: "c" },
	{ "😀": "c" },
	{ "": "c" },
	{ a: "b\nc" },
	{ a: "b\r" },
	{ a: "b\u2028" },
	{ a: "\ud800" },
	{ Host: "x" },
	{ CONNECTION: "x" },
	{ "transfer-encoding": "x" },
	{ "Content-Length": "1" },
	{ "content-type": "x" },
	{ "x-host": "y" },
	{ hoſt: "x" },
];
const toolLists = [
	undefined,
	null,
	[],
	{},
	"x",
	0,
	false,
	[null],
	[1],
	["x"],
	[[]],
	[{}],
	[{ type: "function" }],
	[{ type: "function", x: 1, name: null }],
	[{ type: "web_search" }],
	[{ type: 5 }],
	[mcp()],
	[mcp({ connector_id: "c" })],
	[mcp({ server_label: "" })],
	[mcp({ server_label: " \u00a0\n" })],
	[mcp({ server_label: 5 })],
	[mcp({ server_label: undefined })],
	[mcp({ server_url: undefined })],
	[mcp({ server_url: 5 })],
	[
		mcp({
			server_description: 1,
			authorization: {},
			allowed_tools: 5,
			require_approval: "never",
			defer_loading: true,
		}),
	],
	[mcp(), mcp({ server_url: "https://b.example.com" }), { type: "x" }],
	[
		{ type: "function" },
		mcp(),
		{ type: "function" },
		5,
		mcp({ server_url: "http://x" }),
	],
	[mcp({ server_url: "https://10.0.0.1" }), mcp()],
	...urls.map((server_url) => [mcp({ server_url })]),
	...headers.map((given) => [mcp({ headers: given })]),
];
const tools = [];
for (const list of toolLists) {
	for (const provider of [
		"openai",
		...(tools.length < 60 ? ["azure", "xai"] : []),
	]) {
		hosts = [];
		const wrong = await validateRealtimeTools(list, provider, signal);
		tools.push([
			JSON.stringify({ tools: list }),
			provider,
			hosts,
			wrong ? [wrong.code, wrong.message] : null,
		]);
	}
}

// --- Pictures ---
const mapping = {
	realtime: true,
	vision: true,
	imageInputPrice: "1",
	cachedImageInputPrice: "1",
};
const says = (...content) => ({ type: "message", content });
const picture = (image_url, more) => ({
	type: "input_image",
	image_url,
	...more,
});
const gif = "data:image/gif;base64,R0lGODlh";
const inputs = [
	undefined,
	null,
	"x",
	{},
	[],
	[null, 1, "x", [], {}],
	[says()],
	[{ content: "x" }],
	[{ content: { type: "input_image" } }],
	[says(null, 1, "input_image", { type: "input_text" })],
	[says(picture(gif))],
	[
		says(picture(gif, { detail: "low", 1: 2 }), {
			type: "input_text",
			text: "\ud800",
		}),
		says(picture("DATA:IMAGE/PNG;BASE64,iVBORw0KGgo="), picture(gif)),
	],
	[[picture(gif)], { content: [picture(gif)], content2: 1 }],
	...[
		"data:image/png;base64,",
		"data:image/png;base64,=",
		"data:image/png;base64,A===",
		"data:image/png;base64,A==",
		"data:image/png;base64,AA=A",
		"data:image/png;base64,A-_A",
		"data:image/png;base64,AA A",
		"data:image/png;base64,AAAA\n",
		"data:image/png,AAAA",
		"data:image/png;x=y;base64,AAAA",
		"data:image/jpg;base64,AAAA",
		"data:image/jpeg;base64,/9j/",
		"data:image/webp;base64,UklG",
		"data:image/bmp;base64,AAAA",
		"data:application/octet-stream;base64,R0lGODlh",
		"http://a.example.com/x.png",
		"ftp://x",
		"",
		"https:/x",
		" https://x",
		5,
		null,
		undefined,
		{},
	].map((url) => [says(picture(url))]),
	[says(picture(gif), picture("nope"))],
];
const shown = [];
for (const input of inputs) {
	const event = structuredClone({ input });
	const wrong = await prepareRealtimeImageInput(event.input, mapping, signal);
	shown.push([
		JSON.stringify({ input }),
		wrong ? [wrong.code, wrong.message] : JSON.stringify(event),
	]);
}
// Sizes around the 10 MB all pictures of an event may have, as the lengths of their base64 and how it ends.
const most = (10 * 1024 * 1024 * 4) / 3;
const sizes = [];
for (const list of [
	[[Math.floor(most) - 1, "="]],
	[[Math.floor(most), ""]],
	[[Math.floor(most) + 1, "=="]],
	[[Math.floor(most) + 2, ""]],
	[[Math.floor(most) + 3, "="]],
	[
		[most / 2 - 2, ""],
		[most / 2 - 2, ""],
	],
	[
		[7_000_000, ""],
		[6_981_010, "=="],
	],
	[
		[7_000_000, ""],
		[6_981_014, "=="],
	],
	[
		[7_000_000, ""],
		[6_981_013, ""],
	],
	[
		[7_000_000, ""],
		[6_981_017, ""],
	],
	[
		[13_981_013, ""],
		[1, ""],
	],
	[
		[13_981_013, ""],
		[2, ""],
	],
	[
		[13_981_013, ""],
		[4, ""],
	],
]) {
	const given = list.map(([size, end]) => [Math.floor(size), end]);
	const wrong = await prepareRealtimeImageInput(
		[
			says(
				...given.map(([size, end]) =>
					picture(`data:image/png;base64,${"A".repeat(size)}${end}`),
				),
			),
		],
		mapping,
		signal,
	);
	sizes.push([given, wrong ? wrong.message : null]);
}

const written = JSON.stringify({ tools, pictures: shown, sizes });
writeFileSync(`${process.env.TESTDATA}/voices-inputs.json`, written);
console.log(
	"inputs",
	tools.length,
	shown.length,
	sizes.length,
	written.length,
	"bytes",
);
process.exit(0);
