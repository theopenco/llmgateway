// What a gateway tells its operators about a case: the lines of its process log, and which metrics have moved.
import { closeSync, fstatSync, openSync, readSync } from "node:fs";

import { sleep } from "./stack.mjs";

/** How long something took differs from run to run. */
const MOVING = /^(?:durationMs|timeToFirst\w+)$/;
/** observe.mjs looks at these. */
const TRACE =
	/^(?:logging\.googleapis\.com\/|traceId$|spanId$|traceFlags$|time$)/;
/** Lines only one of the two can write: how it holds its connections and what it has read at its start. */
const OWN_LINES = /^(?:Catalogue read|Redis is back|<-- .*)$/;
/** Durations, and what only one of the two processes has. */
const OWN_METRICS =
	/_(?:sum|bucket)(?:\{| )|db_pool|gateway_blood_|^(?:process|nodejs)_/;

/** Ids, ports and long numbers are made anew for each side. */
const plain = (text) =>
	text
		.replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/g, "<id>")
		.replace(/\b[A-Za-z0-9_-]{20,}\b/g, "<id>")
		.replace(/(127\.0\.0\.1|localhost):\d+/g, "$1:<port>")
		.replace(/\b\d{10,}(?:\.\d+)?\b/g, "<number>");

const settled = (value, key = "") => {
	if (MOVING.test(key)) {
		return typeof value;
	}
	if (Array.isArray(value)) {
		return value.map((item) => settled(item));
	}
	if (value && typeof value === "object") {
		// An error is `{}` in a line of pino, or its class and stack; Blood tells its message in both places.
		if (key === "err" || key === "error") {
			return "an error";
		}
		return Object.fromEntries(
			Object.keys(value)
				.sort()
				.map((name) => [name, settled(value[name], name)]),
		);
	}
	return typeof value === "string" ? plain(value) : value;
};

function linesOf(text) {
	const lines = [];
	for (const one of text.split("\n")) {
		if (one === "") {
			continue;
		}
		let line;
		try {
			line = JSON.parse(one);
		} catch {
			// Outside of production TypeScript writes for people.
			continue;
		}
		if (line.level >= 30 && !OWN_LINES.test(line.msg)) {
			const { level, severity, msg, name, ...fields } = line;
			for (const key of Object.keys(fields)) {
				if (TRACE.test(key)) {
					delete fields[key];
				}
			}
			lines.push(
				`${severity} ${plain(msg ?? "")} ${JSON.stringify(settled(fields))}`,
			);
		}
	}
	return lines;
}

async function samples(port) {
	const answer = await fetch(`http://127.0.0.1:${port}/metrics`).catch(
		() => undefined,
	);
	const found = new Map();
	for (const line of (await answer?.text())?.split("\n") ?? []) {
		if (line !== "" && !line.startsWith("#") && !OWN_METRICS.test(line)) {
			const at = line.lastIndexOf(" ");
			found.set(line.slice(0, at), Number(line.slice(at + 1)));
		}
	}
	return found;
}

/** Listens from now on. The answer tells what was heard until it is called. */
export async function listen({ logPath, metricsPort }) {
	const file = openSync(logPath, "r");
	const from = fstatSync(file).size;
	const before = await samples(metricsPort);
	return async () => {
		// A reactor hands on what it has counted when it has nothing else to do.
		await sleep(300);
		const bytes = Buffer.alloc(Math.max(0, fstatSync(file).size - from));
		readSync(file, bytes, 0, bytes.length, from);
		closeSync(file);
		const metrics = [];
		for (const [name, value] of await samples(metricsPort)) {
			const moved = value - (before.get(name) ?? 0);
			if (moved !== 0) {
				const labels = name.replace(/"[^"]*"/g, plain);
				metrics.push(`${labels} ${moved > 0 ? "+" : ""}${moved}`);
			}
		}
		return { lines: linesOf(bytes.toString("utf8")), metrics };
	};
}

/** What only one side has told, each with the side that did. */
export function untold(a, b) {
	const found = [];
	for (const kind of ["lines", "metrics"]) {
		const rest = [...b[kind]];
		for (const text of a[kind]) {
			const at = rest.indexOf(text);
			if (at < 0) {
				found.push(`only A ${kind}: ${text}`);
			} else {
				rest.splice(at, 1);
			}
		}
		found.push(...rest.map((text) => `only B ${kind}: ${text}`));
	}
	return found;
}

/** Prints the differences, the most frequent first, each with the first case that has it. */
export function printUntold(all) {
	const groups = new Map();
	for (const { name, texts } of all) {
		for (const text of texts) {
			const group = groups.get(text) ?? { count: 0, name };
			group.count++;
			groups.set(text, group);
		}
	}
	const sorted = [...groups].sort(([, a], [, b]) => b.count - a.count);
	console.log(`\ntold to operators by one side only: ${sorted.length} texts`);
	for (const [text, { count, name }] of sorted) {
		console.log(
			`told ${String(count).padStart(4)} ${text.slice(0, 700)}   [${name}]`,
		);
	}
}
