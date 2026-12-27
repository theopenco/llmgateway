// What the compiled TypeScript makes of an answer to `POST /v1/videos` that is over already. Needs no server.

import { writeFileSync } from "node:fs";

import { load, privates } from "../../scripts/export/videos.mjs";

const { getReportedVideoError } = await load(
	"packages/shared/dist/video-job-errors.js",
);

const ends = [
	{},
	{ done: true },
	{ done: "true" },
	{ done: 1 },
	...[
		"completed",
		"SUCCESS",
		"failed",
		"Error",
		"canceled",
		"expired",
		"queued",
		"running",
		"",
		null,
		5,
	].map((status) => ({ status })),
	{ done: true, status: "queued" },
	{ done: false, status: "done" },
];
const reports = [
	{},
	{ error: null },
	{ error: "" },
	{ error: "Down" },
	{ error: "half \ud83d" },
	{ error: 5 },
	{ error: true },
	{ error: {} },
	{ error: [] },
	{ error: ["Down"] },
	{ error: { code: "", message: "" } },
	{ error: { code: 0, message: null } },
	{ error: { code: 13 } },
	{ error: { message: "No room", details: [1] } },
	{ error: { code: "x", message: "" } },
	{ error: { code: [], other: 1 } },
	{ error: { status: "FAILED" } },
	{ errors: [] },
	{ errors: "Down" },
	{ errors: { 0: { message: "x" } } },
	{ errors: ["First", "Second"] },
	{ errors: [{ message: "First" }, { message: "Second" }] },
	{ errors: [null, { message: "Second" }], error: { message: "Other" } },
	{ errors: [""], error: "Other" },
	{ errors: [0] },
	{ errors: [{}], error: { message: "Hidden" } },
	{ errors: [{ code: 1 }], error: { message: "Hidden" } },
	{ errors: [["x"]], error: "Hidden" },
];
const answers = [];
for (const end of ends) {
	for (const report of reports) {
		for (const answer of [
			{ id: "v", ...end, ...report },
			{ ...report, ...end, model: "m" },
		]) {
			const error = privates.getFinishedVideoError(answer);
			answers.push([
				JSON.stringify(answer),
				JSON.stringify(getReportedVideoError(answer)),
				// As `POST /v1/videos` stores it.
				JSON.stringify(error ? { ...answer, status: "failed", error } : answer),
			]);
		}
	}
}
writeFileSync(
	`${process.env.TESTDATA}/videos-finished.json`,
	`${JSON.stringify(answers)}\n`,
);
process.stdout.write(`videos-finished: ${answers.length} answers\n`);
process.exit(0);
