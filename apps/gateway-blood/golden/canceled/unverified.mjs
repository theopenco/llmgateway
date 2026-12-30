// How the setting about accounts without a verified address is read, and what it says of actions: unverified.json.
// Usage: WT=<worktree with the built TypeScript> TESTDATA=<folder> node unverified.mjs
import { writeFileSync } from "node:fs";

const { WT, TESTDATA } = process.env;
const {
	parseSettingObject,
	parseUnverifiedAccountSettings,
	unverifiedActionVerdict,
} = await import(`${WT}/packages/shared/dist/unverified-accounts.js`);

const MODES = [
	...["off", "monitor", "new", "all", "enforce", " ALL ", "New", "", "x"],
	...[null, 1, true, ["all"], undefined],
];
const SINCE = [
	...["2026-01-02T03:04:05.678Z", "2026-01-02", " 2026-01-02T03:04:05Z "],
	...["2026-01-02T03:04:05+02:00", "Jan 2 2026", "", " ", "nonsense", null],
	...[1767323045678, undefined],
];
const stored = [
	...[
		"",
		"null",
		"[]",
		"{",
		"1",
		'"all"',
		"{}",
		'{"unverifiedKeys":"\\ud83d"}',
	],
	...MODES.map((unverifiedActions) => JSON.stringify({ unverifiedActions })),
	...MODES.map((unverifiedKeys) => JSON.stringify({ unverifiedKeys })),
	...SINCE.flatMap((unverifiedActionsSince) =>
		["new", "all"].map((unverifiedActions) =>
			JSON.stringify({
				unverifiedActions,
				unverifiedActionsSince,
				unverifiedKeys: "monitor",
			}),
		),
	),
];
const CREATED = [
	"2026-01-02T03:04:05.677Z",
	"2026-01-02T03:04:05.678Z",
	"2026-01-01T00:00:00.000Z",
];

const cases = stored.map((text) => {
	const settings = parseUnverifiedAccountSettings(parseSettingObject(text));
	return {
		text,
		actions: settings.unverifiedActions,
		keys: settings.unverifiedKeys,
		verdicts: CREATED.map((createdAt) => [
			Date.parse(createdAt),
			unverifiedActionVerdict(settings, { emailVerified: false, createdAt }),
		]),
	};
});
writeFileSync(`${TESTDATA}/unverified.json`, `${JSON.stringify(cases)}\n`);
process.stdout.write(`${cases.length} cases\n`);
