// node .github/scripts/pr-risk.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
	classifyRisk,
	gateDecision,
	gateRisk,
	labelRisk,
	latestCodeRabbitLevel,
	parseCodeRabbitLevel,
	pickReviewer,
	publishGate,
} from "./pr-risk.mjs";

const file = (filename, additions = 1, deletions = 1) => ({
	filename,
	additions,
	deletions,
});
const review = (login, commit_id, state = "APPROVED") => ({
	user: { login },
	commit_id,
	state,
});
const sha = "abc1234567";

assert.equal(parseCodeRabbitLevel("**Merge Risk:** **⚪ Minimal**"), "low");
assert.equal(parseCodeRabbitLevel("**Merge Risk:** **🟡 Moderate**"), "medium");
assert.equal(parseCodeRabbitLevel("**Merge Risk:** **🔴 High**"), "high");
assert.equal(parseCodeRabbitLevel("nothing"), undefined);

const risk = (files, codeRabbitLevel, author) =>
	classifyRisk({ files, codeRabbitLevel, author }).risk;
assert.equal(risk([file("README.md")], "low", "smakosh"), "low");
assert.equal(risk([file("README.md")], "low", "someone"), "medium");
assert.equal(risk([file("apps/gateway/src/x.ts")], "low", "smakosh"), "medium");
assert.equal(
	risk([file("packages/db/migrations/x.sql")], undefined, "smakosh"),
	"high",
);
assert.equal(risk([file("apps/api/src/stripe.ts")], "low", "smakosh"), "high");
assert.equal(
	risk(
		[file("a.ts", 600, 500), file("pnpm-lock.yaml", 9000, 0)],
		"low",
		"smakosh",
	),
	"medium",
);
assert.equal(risk([file("a.ts")], "high", "smakosh"), "high");
assert.equal(
	risk(
		[
			{
				...file("docs/x.sql"),
				previous_filename: "packages/db/migrations/x.sql",
			},
		],
		"low",
		"smakosh",
	),
	"high",
);

assert.equal(pickReviewer(3, "smakosh"), "steebchen");
assert.equal(pickReviewer(4, "steebchen"), "smakosh");

assert.equal(labelRisk(["risk: high", "bug"]), "high");
assert.equal(labelRisk(["bug"]), undefined);

const gate = (risk, author, reviews) =>
	gateDecision({ risk, author, reviews, headSha: sha }).state;
assert.equal(gate("low", "smakosh", []), "success");
assert.equal(gate("medium", "smakosh", []), "success");
assert.equal(gate("high", "smakosh", []), "failure");
assert.equal(gate("high", "smakosh", [review("steebchen", sha)]), "success");
assert.equal(gate("high", "smakosh", [review("smakosh", sha)]), "failure");
assert.equal(gate("high", "smakosh", [review("steebchen", "old")]), "failure");
assert.equal(
	gate("high", "smakosh", [
		review("steebchen", sha),
		review("steebchen", sha, "CHANGES_REQUESTED"),
	]),
	"failure",
);
assert.equal(
	gate("high", "smakosh", [
		review("steebchen", sha),
		review("steebchen", sha, "COMMENTED"),
	]),
	"success",
);
assert.equal(
	gate("high", "smakosh", [
		review("steebchen", sha, "CHANGES_REQUESTED"),
		review("steebchen", sha, "DISMISSED"),
	]),
	"failure",
);
assert.equal(gate("low", "outsider", []), "failure");
assert.equal(gate("low", "outsider", [review("rando", sha)]), "failure");
assert.equal(gate("low", "outsider", [review("smakosh", sha)]), "success");
assert.equal(
	gate("high", "outsider", [
		review("smakosh", sha),
		review("steebchen", sha, "CHANGES_REQUESTED"),
	]),
	"failure",
);

const rabbit = (level, updated_at, login = "coderabbitai[bot]") => ({
	user: { login },
	body: `**Merge Risk:** **${level}**`,
	updated_at,
});
assert.equal(latestCodeRabbitLevel([]), undefined);
assert.equal(
	latestCodeRabbitLevel([
		rabbit("🔵 Low", "2026-01-02T00:00:00Z"),
		rabbit("🔴 High", "2026-01-01T00:00:00Z"),
	]),
	"low",
);
assert.equal(
	latestCodeRabbitLevel([rabbit("🔴 High", "2026-01-01T00:00:00Z", "someone")]),
	undefined,
);

// Removing a risk label cannot lower CodeRabbit's tier; a low rating keeps the
// trusted-author low path.
const tier = (codeRabbitLevel, labels) =>
	gateRisk({
		files: [file("README.md")],
		author: "smakosh",
		codeRabbitLevel,
		labels,
	}).risk;
assert.equal(tier("high", []), "high");
assert.equal(tier("low", []), "low");
assert.equal(tier(undefined, []), "low");
assert.equal(tier("low", ["risk: high"]), "high");
assert.equal(
	gateRisk({
		files: [file(".github/workflows/x.yml")],
		author: "smakosh",
		codeRabbitLevel: "low",
		labels: ["risk: low"],
	}).risk,
	"high",
);

// publishGate against a fake Octokit client.
function fakeGitHub({ comments = [], labels = [], failOn } = {}) {
	const statuses = [];
	const list = (name, data) => async () => {
		if (failOn === name) {
			throw new Error(`${name} failed`);
		}
		return data;
	};
	return {
		statuses,
		paginate: (method, params) => method(params),
		rest: {
			pulls: {
				get: async () => ({
					data: {
						head: { sha },
						user: { login: "smakosh" },
						labels: labels.map((name) => ({ name })),
					},
				}),
				listFiles: list("listFiles", [file("README.md")]),
				listReviews: list("listReviews", []),
			},
			issues: { listComments: list("listComments", comments) },
			repos: {
				createCommitStatus: async ({ sha: at, state, context }) => {
					assert.equal(at, sha);
					assert.equal(context, "risk-gate");
					statuses.push(state);
				},
			},
		},
	};
}
const publish = async (github) => {
	await publishGate({ github, owner: "o", repo: "r", number: 1 });
	return github.statuses;
};
assert.deepEqual(await publish(fakeGitHub()), ["pending", "success"]);
// CodeRabbit rated it high and the label was removed: still red.
assert.deepEqual(
	await publish(
		fakeGitHub({ comments: [rabbit("🔴 High", "2026-01-01T00:00:00Z")] }),
	),
	["pending", "failure"],
);
// A failure part-way leaves pending, never an earlier success.
const failing = fakeGitHub({ failOn: "listComments" });
await assert.rejects(publish(failing), /listComments failed/);
assert.deepEqual(failing.statuses, ["pending"]);

// Workflow wiring the functions above rely on.
const workflow = readFileSync(
	new URL("../workflows/pr-risk.yml", import.meta.url),
	"utf8",
);
const job = (name, next) =>
	workflow.slice(
		workflow.indexOf(`\n  ${name}:\n`),
		workflow.indexOf(`\n  ${next}:\n`),
	);
// GitHub blocks pull_request_target in public repositories, so PR events reach
// the gate through the relay.
assert.doesNotMatch(workflow, /^ {2}pull_request_target:/m);
assert.match(
	workflow,
	/workflow_run:\n {4}workflows:\n {6}- pr-review-relay\n/,
);
const relay = readFileSync(
	new URL("../workflows/pr-review-relay.yml", import.meta.url),
	"utf8",
);
const pullRequestEvents = relay.slice(
	relay.indexOf("\n  pull_request:\n"),
	relay.indexOf("\n  pull_request_review:\n"),
);
for (const type of [
	"opened",
	"reopened",
	"synchronize",
	"labeled",
	"unlabeled",
]) {
	assert.match(pullRequestEvents, new RegExp(`- ${type}$`, "m"));
}
// One concurrency group per PR for every gate trigger.
assert.match(
	job("gate", "merge-queue"),
	/group: pr-risk-gate-\$\{\{ needs\.resolve\.outputs\.number \}\}\n/,
);
assert.equal(workflow.match(/group: pr-risk-gate-/g).length, 1);
// The gate still runs when classify fails.
assert.match(job("resolve", "gate"), /needs\.classify\.result != 'skipped'/);
// classify holds the gate at pending before it changes any label.
const classify = job("classify", "resolve");
assert.ok(classify.includes('state: "pending"'));
assert.ok(
	classify.indexOf('state: "pending"') < classify.indexOf("removeLabel"),
);
assert.ok(classify.indexOf('state: "pending"') < classify.indexOf("addLabels"));

console.log("pr-risk: all assertions passed");
