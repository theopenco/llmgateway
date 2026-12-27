// Which values TypeScript takes for each setting of the content filter, as one digit per value.
import { dist, save } from "./lib.mjs";

const { contentFilterSettingsSchema: schema, parseContentFilterSettings } =
	await dist("packages/shared/dist/index.js");

const values = [
	...[true, false, null, "true", {}, { enabled: true }, { enabled: 1 }],
	...[-1, 0, 0.005, 0.01, 0.1, 0.4, 0.5, 0.9, 1, 1.5, 2, 3, 99.5, 100, 101],
	...[199, 200, 999, 1000, 1001, 1500.5, 3650, 3651, 10_000, 10_001],
	...[30_000, 30_001, 1e9, 1e300],
	...["openai", "jev", "internal", "off", "monitor", "enforce", "full"],
	...["latest_turn", "open", "closed", "closed_low_trust", "csam", ""],
	...[[], ["openai"], ["openai", "jev"], ["openai", 1], [null], ["x"]],
	...[["csam"], ["csam", "cyber"], ["csam", "x"], ["violence"]],
];
/** One value out of bounds makes TypeScript fall back to the defaults for all, so this one does not come back. */
const taken = (settings) => {
	const [name, value] =
		"sampleRatePercent" in settings
			? ["csamScoreThreshold", 0.123]
			: ["sampleRatePercent", 12.3];
	const read = parseContentFilterSettings(
		JSON.stringify({ [name]: value, ...settings }),
	);
	return read[name] === value ? "1" : "0";
};
const judge = (names, wrap) =>
	Object.fromEntries(
		names.map((name) => [
			name,
			values.map((value) => taken(wrap({ [name]: value }))).join(""),
		]),
	);
const groups = Object.entries(schema.shape)
	.map(([name, inner]) => [name, inner.unwrap?.().shape])
	.filter(([, shape]) => shape);

save("settings", {
	values,
	alone: judge([...Object.keys(schema.shape), "unknown"], (field) => field),
	inside: Object.fromEntries(
		groups.map(([group, shape]) => [
			group,
			judge([...Object.keys(shape), "unknown"], (field) => ({
				[group]: field,
			})),
		]),
	),
});
process.exit(0);
