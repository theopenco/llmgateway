// Golden cases for gateway.discounts: random rule tables resolved by the compiled TypeScript.
// Rows are written as the query cache holds them and decoded the way drizzle does on a cache hit.
import { writeFileSync } from "node:fs";

const { WT, GOLDEN_OUT } = process.env;
const { resolveEffectiveDiscount } = await import(
	`${WT}/packages/db/dist/discount-helpers.js`
);

let state = 7;
const random = () => {
	state = (state + 0x6d2b79f5) | 0;
	let t = Math.imul(state ^ (state >>> 15), 1 | state);
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
	return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = (list) => list[Math.floor(random() * list.length)];

const NOW = Date.parse("2026-12-23T23:31:16.005Z");
Date.now = () => NOW;
const ORG = "test-org-id";
const PERCENTS = [
	"0.10",
	"0",
	"1",
	"0.333333",
	"0.075",
	"0.20",
	"1.01",
	"-0.1",
	"NaN",
	"0.25",
];
const EXPIRES = [
	null,
	null,
	null,
	"2026-12-23 23:31:16.00547",
	"2026-12-23 23:31:16.004999",
	"2026-12-23 23:31:16.005",
	"2026-12-23 23:31:16",
	"2026-12-23 23:31:16.1",
	"2027-01-01 00:00:00",
	"2028-02-29 12:00:00.5",
	"2024-02-29 00:00:00",
	"1999-12-31 23:59:59.999999",
	"12026-01-01 00:00:00",
	"infinity",
	"0044-03-15 00:00:00 BC",
];
const cases = [];
for (let i = 0; i < 3000; i++) {
	const rows = Array.from({ length: Math.floor(random() * 6) }, (_, n) => [
		`d${n}`,
		pick([null, null, ORG, "other-org"]),
		pick([null, "openai", "openai", "anthropic"]),
		pick([null, "gpt-4o-mini", "gpt-4o-mini", "gpt-4o"]),
		pick(PERCENTS),
		pick([[], [], ["web_search"]]),
		pick(EXPIRES),
	]);
	const carrier = Array.from({ length: Math.floor(random() * 3) }, (_, n) => [
		`c${n}`,
		pick(["openai", "openai", "anthropic"]),
		pick([null, "gpt-4o-mini", "gpt-4o"]),
		pick(["0", "0.05", "0.5", "1.5"]),
	]);
	const org = pick([ORG, ORG, ORG, ""]);
	const effective = resolveEffectiveDiscount(
		rows.map(
			([
				id,
				organizationId,
				provider,
				model,
				discountPercent,
				excludedCostTypes,
				expiresAt,
			]) => ({
				id,
				organizationId,
				provider,
				model,
				discountPercent,
				excludedCostTypes,
				expiresAt: expiresAt === null ? null : new Date(`${expiresAt}+0000`),
			}),
		),
		carrier.map(([id, providerId, modelId, discountPercent]) => ({
			id,
			providerId,
			modelId,
			discountPercent,
		})),
		org,
		"openai",
		"gpt-4o-mini",
	);
	cases.push([
		rows,
		carrier,
		org,
		[effective.discount, ...(effective.excludedCostTypes ?? [])],
	]);
}
writeFileSync(
	`${GOLDEN_OUT}/costs-discounts.json`,
	`{"now":${NOW},"cases":[\n${cases.map((c) => JSON.stringify(c)).join(",\n")}\n]}\n`,
);
console.log(
	cases.length,
	Object.entries(Object.groupBy(cases, (c) => c[3][0])).map(([k, v]) => [
		k,
		v.length,
	]),
);
process.exit(0);
