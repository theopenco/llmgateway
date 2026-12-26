// Which addresses a client or a provider may name (`assertSafeContentUrl`), before DNS is asked. Writes audio-urls.json.
import { writeFileSync } from "node:fs";

import { load } from "./load.mjs";

const { assertSafeContentUrl } = await load(
	"packages/shared/dist/url-safety.js",
);
const HOSTS = [
	...[
		"example.com",
		"EXAMPLE.com.",
		"localhost",
		"LocalHost",
		"localhost.",
		"metadata",
		"x.localhost",
		"a.local",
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
		"example.com:8443",
		"example.com:x",
	],
];
const urls = [
	...HOSTS.map((host) => `https://${host}/a.ogg`),
	...[
		"http://example.com",
		"HTTPS://example.com",
		"ftp://example.com",
		"https:example.com",
		"https:/example.com",
	],
	...[
		"https:\\\\example.com\\a",
		" https://example.com ",
		"https://example.com/a[1].mp3",
		"https://10.0.0.1/a[1]",
	],
	...[
		"ht\ntps://example.com",
		"data:audio/wav;base64,AA",
		"//example.com",
		"example.com",
		"https://",
		"https://#a",
	],
];
writeFileSync(
	`${process.env.TESTDATA}/audio-urls.json`,
	`${JSON.stringify(
		urls.map((url) => {
			try {
				return [url, null, assertSafeContentUrl(url).hostname];
			} catch (error) {
				return [url, error.message, null];
			}
		}),
	)}\n`,
);
