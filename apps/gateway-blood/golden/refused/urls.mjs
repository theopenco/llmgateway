// Which URLs a client, an organization or a provider may name, and what is wrong with the others (`url-safety.ts`), with a name
// server made of paper (`url-safety-node.ts`). Writes refused-urls.json.
import dns from "node:dns/promises";
import { writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { pathToFileURL } from "node:url";

let found = [];
const asked = [];
dns.lookup = async (name) => {
	asked.push(name);
	const next = found.length > 1 ? found.shift() : found[0];
	if (typeof next === "string") {
		throw Object.assign(new Error(`getaddrinfo ${next} ${name}`), {
			code: next,
			syscall: "getaddrinfo",
		});
	}
	return next.map((address) => ({
		address,
		family: address.includes(":") ? 6 : 4,
	}));
};
syncBuiltinESMExports();
delete process.env.ALLOW_INSECURE_PROVIDER_URLS;

const root = process.env.WT
	? pathToFileURL(`${process.env.WT}/`)
	: new URL("../../../../", import.meta.url);
const shared = async (name) =>
	await import(new URL(`packages/shared/dist/${name}.js`, root).href);
const { assertSafeUserUrl, hasOtherUrlScheme, REFUSED_URL_MESSAGE } =
	await shared("url-safety");
const { assertSafeResolvedUserUrl, requestCustomerUrl } =
	await shared("url-safety-node");

const HOSTS = [
	...[
		"example.com",
		"EXAMPLE.com.",
		"localhost",
		"LocalHost",
		"localhost.",
		"localhost..",
		"metadata",
		"metadata.",
		"x.localhost",
		"x.localhost.",
		"a.local",
		"a.local.",
	],
	...[
		"metadata.google.internal",
		"a.internal",
		"internal",
		"local.example.com",
		"metadata.example.com",
	],
	...[
		"10.0.0.1",
		"10.1",
		"127.1",
		"0x7f.1",
		"2130706433",
		"0",
		"8.8.8.8",
		"134744072",
		"100.64.0.1",
		"100.128.0.1",
	],
	...[
		"169.254.169.254",
		"172.15.0.1",
		"172.16.0.1",
		"172.31.255.255",
		"172.32.0.1",
		"192.168.1.1",
		"192.0.0.1",
	],
	...[
		"192.0.2.9",
		"192.0.1.1",
		"192.88.99.1",
		"198.18.0.1",
		"198.19.9.9",
		"198.20.0.1",
		"198.51.100.1",
		"203.0.113.5",
	],
	...[
		"223.255.255.255",
		"224.0.0.1",
		"255.255.255.255",
		"1.2.3.4.",
		"256.1.1.1",
		"1.2.3.4.5",
		"\u{ff11}\u{ff10}.0.0.1",
	],
	...[
		"[::]",
		"[::1]",
		"[::ffff:10.0.0.1]",
		"[::ffff:8.8.8.8]",
		"[::8.8.8.8]",
		"[64:ff9b::a00:1]",
		"[64:ff9b::808:808]",
	],
	...[
		"[64:ff9b:1::1]",
		"[2002::1]",
		"[2001::1]",
		"[2001:200::1]",
		"[2001:db8::1]",
		"[3fff::1]",
		"[3fff:1000::1]",
	],
	...[
		"[100::1]",
		"[100:0:0:1::1]",
		"[fe80::1]",
		"[fec0::1]",
		"[fc00::1]",
		"[fdff::1]",
		"[ff02::1]",
		"[2606:4700::1111]",
	],
	...[
		"",
		"a b",
		"ex%61mple.com",
		"%31%30.0.0.1",
		"bücher.example",
		"user:pw@example.com",
		"user@example.com:8443",
		":pw@example.com",
		"@example.com",
		"user:pw@10.0.0.1",
		"example.com:8443",
		"example.com:x",
	],
];
const URLS = [
	...HOSTS.map((host) => `https://${host}/a.ogg`),
	...[
		"http://example.com",
		"HTTPS://example.com",
		"HTTP://10.0.0.1",
		"ftp://example.com",
		"wss://example.com:9/x",
		"https:example.com",
		"https:/example.com",
		"http:example.com",
	],
	...[
		"https:\\\\example.com\\a",
		" https://example.com ",
		" http://example.com",
		"https://example.com/a[1].mp3",
		"https://10.0.0.1/a[1]",
		"a+b.c-1://x",
		"1a://x",
		"://x",
		"é://x",
		"httpss://x",
	],
	...[
		"ht\ntps://example.com",
		"data:audio/wav;base64,AA",
		"//example.com",
		"example.com",
		"https://",
		"https://#a",
		"",
		"file:///etc/passwd",
		"javascript:alert(1)",
	],
];
const PUBLIC = "8.8.8.8";
const LOOKUPS = {
	"public.example": [[PUBLIC]],
	"both.example": [[PUBLIC, "2606:4700::1111"]],
	"inside.example": [["10.20.30.40"]],
	"mixed.example": [[PUBLIC, "10.20.30.40", "127.0.0.1"]],
	"mapped.example": [["::ffff:10.20.30.40"]],
	"metadata.example": [["169.254.169.254"]],
	"nobody.example": [[]],
	"missing.example": ["ENOTFOUND"],
	"no-data.example": ["ENODATA"],
	"failing.example": ["EAI_AGAIN"],
	"broken.example": ["EAI_FAIL"],
	"recovering.example": ["EAI_AGAIN", [PUBLIC]],
	"gone.example": ["EAI_AGAIN", "ENOTFOUND"],
	"dotted.example.": [[PUBLIC]],
	"[2606:4700::1111]": ["ENOTFOUND"],
};
const refusal = async (check) => {
	try {
		await check();
		return null;
	} catch (error) {
		if (
			error.message !== REFUSED_URL_MESSAGE ||
			error.name !== "RefusedUrlError"
		) {
			throw error;
		}
		return error.refusal;
	}
};
const texts = [];
for (const url of URLS) {
	texts.push({
		url,
		refusal: await refusal(() => assertSafeUserUrl(url)),
		// A request finds out about the login as well.
		request: await refusal(
			async () =>
				await requestCustomerUrl(assertSafeUserUrl(url), async () => {}),
		),
		other: hasOtherUrlScheme(url),
	});
}
const lookups = [];
for (const [host, answers] of Object.entries(LOOKUPS)) {
	found = [...answers];
	asked.length = 0;
	const said = await refusal(() =>
		assertSafeResolvedUserUrl(`https://${host}/x`),
	);
	const last = answers.at(-1);
	lookups.push({
		host,
		asked: [...asked],
		addrs: typeof last === "string" ? [] : last,
		fault: typeof last === "string" ? last : null,
		refusal: said,
	});
}
writeFileSync(
	`${process.env.TESTDATA}/refused-urls.json`,
	`${JSON.stringify({ message: REFUSED_URL_MESSAGE, texts, lookups })}\n`,
);
