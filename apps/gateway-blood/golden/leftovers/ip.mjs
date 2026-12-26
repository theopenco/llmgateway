// Addresses and ranges in every notation, and whether TypeScript finds the one in the other: leftovers-ip.json.
// Usage: WT=<worktree with the built TypeScript> TESTDATA=<folder> node ip.mjs
import { writeFileSync } from "node:fs";

const { WT, TESTDATA } = process.env;
const { ipMatchesCidr } = await import(
	`${WT}/packages/shared/dist/client-ip.js`
);

let state = 7;
const below = (n) => {
	state = (state * 48271) % 2147483647;
	return state % n;
};
const pick = (list) => list[below(list.length)];

const FIXED = [
	...["203.0.113.7", "010.0.0.1", "08.1.1.1", "0x0a.0.0.1", "0xa000001"],
	...["167772161", "10.1", "10.0.1", "10.0.65536", "4294967296", "1.2.3.256"],
	...["::ffff:10.0.0.1", "::10.0.0.1", "::ffff:a00:1", "10.0.0.1%eth0"],
	...["::", "::1", "1::", "fe80::1%eth0", "fe80::1%", "::1%en-0", "2001:db8::"],
	...[
		"1:2:3:4:5:6:7:8",
		"1:2:3:4:5:6:7:8:",
		"::1:2:3:4:5:6:7:8",
		"1:2:3::4:5:6:7:8",
	],
	...[
		"1:2:3:4:5:6:7::",
		"1:2:3:4:5:6:7",
		"1::2::3",
		":::",
		"::::",
		":1::",
		":1",
	],
	...[
		"1:2:3:4:5:6:1.2.3.4",
		"1::1.2.3.4",
		"::1:1.2.3.4",
		"1:2:3:4:5:6:7:1.2.3.4",
	],
	...[
		"::1.2.3.0x10",
		"::1.2.3.010",
		"::1.2.3.300",
		"::ffff:1.2.3",
		"12345::",
		"::g",
	],
	...[
		"",
		" ",
		"10.0.0.1 ",
		"nonsense",
		"1..2",
		".1",
		"1.",
		"0x",
		"0",
		"00",
		"0x.1.1.1",
	],
	...["::1.2.3.4%a", "2001:DB8::A", "::FFFF:1.2.3.4", "1.2.3.4:80", "[::1]"],
];
const PREFIXES = [
	...["0", "8", "16", "24", "32", "33", "64", "128", "129", "", " 8 ", "0x8"],
	...[
		"8.5",
		"0.1",
		"1e1",
		"-1",
		"-0",
		"NaN",
		"Infinity",
		"8/9",
		"08",
		"+8",
		"a",
	],
];
const byte = () =>
	pick([
		String(below(256)),
		String(below(300)),
		`0${below(400).toString(8)}`,
		`0x${below(300).toString(16)}`,
		"08",
	]);
const group = () => below(0x10000).toString(16);
function address() {
	const kind = below(4);
	if (kind === 0) {
		return pick(FIXED);
	}
	if (kind === 1) {
		return Array.from({ length: 1 + below(5) }, byte).join(".");
	}
	const groups = Array.from({ length: 1 + below(9) }, group);
	if (below(2)) {
		groups.splice(below(groups.length + 1), 0, "");
	}
	const text = groups.join(":");
	const end = kind === 3 ? `:${byte()}.${byte()}.${byte()}.${byte()}` : "";
	return `${pick(["", "", ":"])}${text}${end}`;
}

const cases = [];
const add = (ip, cidr) => cases.push([ip, cidr, ipMatchesCidr(ip, cidr)]);
for (const ip of FIXED) {
	// Found in itself: the address can be read. The first or second half says which one it is.
	add(ip, `${ip}/32`);
	for (const range of ["0.0.0.0/0", "::/0", "10.0.0.0/8", "::/1", "0::/96"]) {
		add(ip, range);
	}
}
for (const prefix of PREFIXES) {
	add("10.129.3.4", `10.0.0.0/${prefix}`);
	add("2001:db8::1", `2001:db0::/${prefix}`);
}
add("10.0.0.1", "10.0.0.1");
while (cases.length < 3000) {
	const ip = address();
	add(ip, `${below(3) ? ip : address()}/${pick(["32", "128", "8", "0"])}`);
}
writeFileSync(`${TESTDATA}/leftovers-ip.json`, `${JSON.stringify(cases)}\n`);
