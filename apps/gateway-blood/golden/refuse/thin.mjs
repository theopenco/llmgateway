// node thin.mjs <folder as generated> <output folder>: every distinct outcome of the refusal goldens
// and a sample of the repeats. The answers are written as they were recorded.
import { readFileSync, writeFileSync } from "node:fs";

const [from, to] = process.argv.slice(2);
const load = (name) => JSON.parse(readFileSync(`${from}/${name}.json`, "utf8"));
const save = (name, value) =>
	writeFileSync(`${to}/${name}.json`, `${JSON.stringify(value)}\n`);
/** The first item of every outcome and each `step`th of the others. */
const thin = (items, outcome, step) => {
	const seen = new Set();
	return items.filter((item, i) => {
		const key = outcome(item);
		const fresh = !seen.has(key);
		seen.add(key);
		return fresh || i % step === 0;
	});
};

save(
	"refuse-validation",
	thin(
		load("refuse-validation"),
		(item) =>
			(item.issues ?? "accepted").replaceAll(/"path":"[^"]*"/g, (path) =>
				path.replaceAll(/\d+/g, "#"),
			),
		14,
	),
);
const budgets = load("refuse-budgets");
save("refuse-budgets", {
	...budgets,
	keys: thin(
		budgets.keys,
		([, value, unit, , ...rest]) => JSON.stringify([value, unit, rest]),
		20,
	),
	members: thin(budgets.members, (item) => JSON.stringify(item.policies), 9),
});
// A row without the fields every refusal leaves as they are would prove less, so there are two files.
const answers = load("refuse-answers").filter(
	(item) => item.response !== "HTTP/1.1 200",
);
const isVariant = (item) => /^unable|, bare stream$/.test(item.name);
save(
	"refuse-answers",
	answers.filter((item) => !isVariant(item)),
);
save("refuse-variants", answers.filter(isVariant));
save("refuse-rows", load("refuse-rows"));
