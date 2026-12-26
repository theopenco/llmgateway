/** The tools the gateway tells by their headers, for `src/source.blood`. */
import { readFileSync } from "node:fs";

const packages = new URL("../../../../packages/", import.meta.url);
const logSources = new URL(
	"../../../gateway/dist/lib/normalize-log-source.js",
	import.meta.url,
);
const {
	CLAW_FORK_PATTERN,
	CODING_AGENTS,
	getSupportedAgentsList,
	LEGACY_LOUNGE_SOURCE,
	LOUNGE_SOURCE,
} = await import(new URL("shared/dist/index.js", packages).href);
const { BATCH_SOURCE } = await import(
	new URL("shared/dist/batch.js", packages).href
);
const { normalizeLogSource } = await import(logSources.href);

/** The parts of a regular expression that `matches` in source.blood knows. */
const PARTS = /\\b|\\[/.]|\[[ \w-]+\]\??|[\w /-]|\^|\$/g;

/** Writes a word boundary as `|` and drops the backslashes. Anything else it cannot say stops the export. */
function pattern({ source, flags }) {
	const parts = source.match(PARTS) ?? [];
	if (flags !== "i" || parts.join("") !== source) {
		throw new Error(`source.blood cannot read /${source}/${flags}`);
	}
	return parts
		.map((part) => (part === "\\b" ? "|" : part.replaceAll("\\", "")))
		.join("");
}

/**
 * What the log says for every name it knows. The module does not export its list, so the texts in it are
 * tried one by one.
 */
function loggedNames() {
	const texts = readFileSync(logSources, "utf8").matchAll(/"([^"\n]+)"/g);
	const names = new Set([
		...CODING_AGENTS.flatMap(({ id, xSourceValues }) => [id, ...xSourceValues]),
		...[LOUNGE_SOURCE, LEGACY_LOUNGE_SOURCE, BATCH_SOURCE],
		...[...texts].map(([, text]) => text),
	]);
	return Object.fromEntries(
		[...names]
			.map((name) => [name, normalizeLogSource(name)])
			.filter(([, logged]) => logged !== null),
	);
}

export const agents = {
	list: CODING_AGENTS.map(
		({
			id,
			xSourceValues,
			userAgentPatterns,
			titleValues = [],
			refererPatterns = [],
		}) => ({
			id,
			names: xSourceValues,
			products: userAgentPatterns.map(pattern),
			sites: refererPatterns.map(pattern),
			titles: titleValues,
		}),
	),
	forks: pattern(CLAW_FORK_PATTERN),
	forkName: normalizeLogSource("some-claw-fork"),
	logged: loggedNames(),
	supported: getSupportedAgentsList(),
};
