// Posts security-review findings as inline review comments, skipping any
// finding that is already on the PR, and writes the high-severity findings
// whose threads are still open to findings-open.json for the failing step.
// Replaces the scanner's own scripts/comment-pr-findings.js, which stops
// posting altogether once one security comment exists.
//
// Identity of a finding: path, category, message and the text of the flagged
// source line. Two findings with the same message on different code get
// different keys; the same finding on identical code at two lines gets one key
// per line (numbered in line order); a line that only moved keeps its key.
// Threads count only
// while GitHub still anchors them to unchanged code (not outdated): once the
// flagged line is edited, the next scan posts a fresh comment and a previous
// resolution no longer clears it.
//
// Used by security-review.yml via actions/github-script; testable with plain
// node (node .github/scripts/security-review-comment.test.mjs).

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

export const MARKER = "🤖 **Security Issue:";
const KEY_MARKER = /<!-- security-finding:([0-9a-f]{16}) -->/;

export function readSourceLine(path, line) {
	try {
		return readFileSync(path, "utf8").split("\n")[line - 1] ?? "";
	} catch {
		return "";
	}
}

// occurrence numbers identical findings on identical code at different lines
// in the same scan (0 for the first), so each gets its own thread.
export function findingKey({
	path,
	category,
	message,
	source,
	occurrence = 0,
}) {
	const parts = [path, category, message.trim(), source.trim()];
	if (occurrence > 0) {
		parts.push(String(occurrence));
	}
	return createHash("sha256")
		.update(parts.join("\0"))
		.digest("hex")
		.slice(0, 16);
}

export function buildComment(
	finding,
	readLine = readSourceLine,
	occurrence = 0,
) {
	const file = finding.file || finding.path;
	const line = finding.line || finding.start?.line || 1;
	const message =
		finding.description ||
		finding.extra?.message ||
		"Security vulnerability detected";
	const severity = String(finding.severity || "HIGH").toUpperCase();
	const category = finding.category || "security_issue";
	const exploit =
		finding.exploit_scenario || finding.extra?.metadata?.exploit_scenario;
	const recommendation =
		finding.recommendation || finding.extra?.metadata?.recommendation;
	const key = findingKey({
		path: file,
		category,
		message,
		source: readLine(file, line),
		occurrence,
	});

	let body = `<!-- security-finding:${key} -->\n${MARKER} ${message}**\n\n`;
	body += `**Severity:** ${severity}\n`;
	body += `**Category:** ${category}\n`;
	if (exploit) {
		body += `\n**Exploit Scenario:** ${exploit}\n`;
	}
	if (recommendation) {
		body += `\n**Recommendation:** ${recommendation}\n`;
	}
	return { path: file, line, side: "RIGHT", body, severity, key };
}

// Key carried by an existing comment body, if it is one of ours.
// Builds every finding's comment, numbering identical findings on identical
// code by line order so two live occurrences never share a thread.
export function buildComments(findings, readLine = readSourceLine) {
	const base = findings.map((f) => buildComment(f, readLine));
	const lines = new Map();
	for (const c of base) {
		lines.set(c.key, [...(lines.get(c.key) ?? []), c.line]);
	}
	return findings.map((finding, i) => {
		const c = base[i];
		const distinct = [...new Set(lines.get(c.key))].sort((a, b) => a - b);
		const occurrence = distinct.indexOf(c.line);
		return occurrence > 0 ? buildComment(finding, readLine, occurrence) : c;
	});
}

// Key carried by an existing comment body, if it is one of ours.
export function existingKey(body) {
	return body?.match(KEY_MARKER)?.[1];
}

// threads: [{ isResolved, isOutdated, body }] for the PR's review threads.
export function selectNew(findings, threads, changedFiles, readLine) {
	const changed = new Set(changedFiles);
	const seen = new Set(
		threads
			.filter((t) => !t.isOutdated)
			.map((t) => existingKey(t.body))
			.filter((k) => k !== undefined),
	);
	const out = [];
	for (const comment of buildComments(findings, readLine)) {
		if (!changed.has(comment.path) || seen.has(comment.key)) {
			continue;
		}
		seen.add(comment.key);
		out.push(comment);
	}
	return out;
}

// High-severity findings whose thread is still open. Resolving a thread with
// a reason is how a false positive clears the check. A finding with no
// still-anchored thread at all (its file is not in the PR, or GitHub refused
// every comment) cannot be resolved, so it is reported, not counted.
export function openHighFindings(findings, threads, readLine) {
	const anchored = new Map(
		threads
			.filter((t) => !t.isOutdated)
			.map((t) => [existingKey(t.body), t.isResolved])
			.filter(([k]) => k !== undefined),
	);
	const open = new Map();
	const unanchored = new Map();
	for (const c of buildComments(findings, readLine)) {
		if (c.severity !== "HIGH") {
			continue;
		}
		const entry = { path: c.path, line: c.line, key: c.key };
		if (!anchored.has(c.key)) {
			unanchored.set(c.key, entry);
		} else if (anchored.get(c.key) === false) {
			open.set(c.key, entry);
		}
	}
	return { open: [...open.values()], unanchored: [...unanchored.values()] };
}

const THREADS_QUERY = `
query ($owner: String!, $repo: String!, $number: Int!, $after: String) {
	repository(owner: $owner, name: $repo) {
		pullRequest(number: $number) {
			reviewThreads(first: 100, after: $after) {
				pageInfo { hasNextPage endCursor }
				nodes {
					isResolved
					isOutdated
					comments(first: 1) { nodes { body } }
				}
			}
		}
	}
}`;

async function listThreads(github, owner, repo, number) {
	const out = [];
	let after = null;
	do {
		const data = await github.graphql(THREADS_QUERY, {
			owner,
			repo,
			number,
			after,
		});
		const threads = data.repository.pullRequest.reviewThreads;
		for (const thread of threads.nodes) {
			out.push({
				isResolved: thread.isResolved,
				isOutdated: thread.isOutdated,
				body: thread.comments.nodes[0]?.body,
			});
		}
		after = threads.pageInfo.hasNextPage ? threads.pageInfo.endCursor : null;
	} while (after);
	return out;
}

export async function postFindings({ github, context, core }) {
	const { owner, repo } = context.repo;
	const number = context.payload.pull_request.number;
	const findings = JSON.parse(readFileSync("findings.json", "utf8"));
	writeFileSync("findings-open.json", "[]");
	if (findings.length === 0) {
		core.info("no findings to post");
		return;
	}
	const files = await github.paginate(github.rest.pulls.listFiles, {
		owner,
		repo,
		pull_number: number,
		per_page: 100,
	});
	let threads = await listThreads(github, owner, repo, number);
	const comments = selectNew(
		findings,
		threads,
		files.map((f) => f.filename),
	);
	core.info(`${findings.length} finding(s), ${comments.length} new`);
	if (comments.length > 0) {
		await postReview(
			github,
			owner,
			repo,
			number,
			context.payload.pull_request.head.sha,
			comments,
			core,
		);
		threads = await listThreads(github, owner, repo, number);
	}
	const { open, unanchored } = openHighFindings(findings, threads);
	writeFileSync("findings-open.json", JSON.stringify(open, null, "\t"));
	core.info(`${open.length} high-severity finding(s) with an open thread`);
	for (const { path, line } of unanchored) {
		core.warning(
			`high-severity finding on ${path}:${line} has no review thread (file not in the PR, or the comment was rejected); not counted as open`,
		);
	}
}

// Only a 422 means GitHub rejected the anchor (line or file outside the diff).
// Anything else (5xx, rate limit, network) is rethrown so the step fails
// instead of letting a high-severity finding pass without a thread.
function isRejectedAnchor(error) {
	return error?.status === 422;
}

export async function postReview(
	github,
	owner,
	repo,
	number,
	head,
	comments,
	core,
) {
	try {
		await github.rest.pulls.createReview({
			owner,
			repo,
			pull_number: number,
			commit_id: head,
			event: "COMMENT",
			comments: comments.map(({ path, line, side, body }) => ({
				path,
				line,
				side,
				body,
			})),
		});
	} catch (error) {
		if (!isRejectedAnchor(error)) {
			throw error;
		}
		// A line outside the diff fails the whole review; post one by one and
		// keep the rest. A line GitHub still rejects gets a file-level comment
		// so the finding has a thread the author can resolve.
		core.warning(
			`review failed (${error.message}); posting comments individually`,
		);
		for (const { path, line, side, body } of comments) {
			try {
				await github.rest.pulls.createReviewComment({
					owner,
					repo,
					pull_number: number,
					commit_id: head,
					path,
					line,
					side,
					body,
				});
			} catch (lineError) {
				if (!isRejectedAnchor(lineError)) {
					throw lineError;
				}
				core.warning(
					`could not comment on ${path}:${line} (${lineError.message}); posting a file-level comment`,
				);
				try {
					await github.rest.pulls.createReviewComment({
						owner,
						repo,
						pull_number: number,
						commit_id: head,
						path,
						subject_type: "file",
						body: `${body}\n_Reported at line ${line}, outside this PR's diff._\n`,
					});
				} catch (fileError) {
					if (!isRejectedAnchor(fileError)) {
						throw fileError;
					}
					core.warning(`could not comment on ${path}: ${fileError.message}`);
				}
			}
		}
	}
}
