// Records what `fetch` of Node.js makes of base URLs and keys as nobody should write them: where it goes and with which
// header, or what it throws. Nothing leaves this process. Usage: GOLDEN_OUT=<folder> node odd.mjs
import { writeFileSync } from "node:fs";

const BASES = [
	"https://API.Example.com/v1//",
	"https://a.b:443",
	"http://a.b:443",
	"http://127.0.0.1:8080/x",
	"https://a.b:0",
	"https://a.b:25",
	"https://a.b:70000",
	"https://a.b:x",
	"https://a.b:",
	"https://[::1]",
	"https://[2001:DB8::0:1]:8443/v1",
	"https://[::1",
	"https://1.2.3",
	"https://0x7f.1",
	"https://127.0.0.01",
	"https://127.0.0.256",
	"https://a.b/../c",
	"https://a.b/./c/%2E%2e/d",
	"https://a.b/ c",
	"https://a.b/v1?x=1 2&y='",
	"https://a.b/#c",
	"https://a.b\\c",
	"https://bücher.example/ü",
	"https://a.b/\r\nx: y",
	" https://a.b/v1 ",
	"https:a.b",
	"https:///a.b",
	"https://user@a.b",
	"https://user:pass@a.b",
	"https://",
	"/",
	"nonsense",
	"ftp://a.b",
	"ws://a.b",
	"mailto:a",
	"https://a b",
	"https://a.b/{x}|^`",
];
const KEYS = [
	"sk plain",
	" sk ",
	"sk\t1\n",
	"schlüssel-ÿ",
	"sk-abc…wxyz",
	"sk-🔑",
	"sk\n1",
	"sk\r1",
	"sk\u00001",
	"\u00a0sk",
	"“sk”",
];

let sent;
const dispatcher = {
	dispatch({ origin, path, headers }, handler) {
		const lines = Object.entries(headers).filter(([name]) =>
			/^(authorization|x-key)$/i.test(name),
		);
		sent = [new URL(origin).host, path, ...lines.flat()].join(" ");
		handler.onConnect?.(() => {});
		handler.onError?.(new Error("enough"));
		return true;
	},
};

async function outcome(base, key) {
	sent = undefined;
	const url = `${base.replace(/\/+$/, "")}/chat`;
	try {
		await fetch(url, {
			method: "POST",
			redirect: "error",
			headers: { Authorization: `Bearer ${key}`, "x-key": key },
			body: "{}",
			dispatcher,
		});
	} catch ({ message, cause }) {
		if (sent) {
			return { base, key, sent };
		}
		const code = cause?.code ? ` (code: ${cause.code})` : "";
		return {
			base,
			key,
			error: message,
			...(cause && { why: `${cause.name}: ${cause.message}${code}` }),
		};
	}
	throw new Error(`answered: ${url}`);
}

const cases = [];
for (const base of BASES) {
	cases.push(await outcome(base, "sk"));
}
for (const key of KEYS) {
	cases.push(await outcome("https://a.b", key));
}
cases.push(await outcome("nonsense", "sk…"));
cases.push(await outcome("https://user@a.b", "sk…"));
cases.push(await outcome("ftp://a.b", "sk…"));
cases.push(await outcome("https://a.b:25", "sk\n1"));
writeFileSync(
	`${process.env.GOLDEN_OUT}/endpoint-odd.json`,
	`${JSON.stringify(cases)}\n`,
);
