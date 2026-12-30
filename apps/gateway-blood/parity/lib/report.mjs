// Accepted differences, the summary table and report.json.
import { readFileSync, writeFileSync } from "node:fs";

/**
 * accepted.json is a list of { case, area, path, reason, a?, b?, goesOn?, answered?, bodyOver? }. `case` and `path` are
 * regular expressions that must match completely; `a` and `b`, when given, must match the two values,
 * `goesOn` asks for a value of A that begins with all of B's, `answered` limits a rule to requests whose client
 * heard an answer, or to those whose client left before it did, and `bodyOver` to requests with more bytes than that.
 * Every rule needs a reason, and a rule that matched nothing is reported.
 */
export function loadAccepted(file) {
	return JSON.parse(readFileSync(file, "utf8")).map((rule, index) => {
		for (const field of ["case", "area", "path", "reason"]) {
			if (!rule[field]) {
				throw new Error(`${file}: rule ${index} has no "${field}"`);
			}
		}
		const whole = (pattern) => new RegExp(`^(?:${pattern})$`, "s");
		return {
			...rule,
			used: 0,
			matches: (name, { answered = false, bytes = 0 }, difference) =>
				whole(rule.case).test(name) &&
				(rule.answered === undefined || rule.answered === answered) &&
				(rule.bodyOver === undefined || bytes > rule.bodyOver) &&
				rule.area === difference.area &&
				whole(rule.path).test(difference.path) &&
				(rule.goesOn === undefined || rule.goesOn === difference.goesOn) &&
				(rule.a === undefined || whole(rule.a).test(difference.a)) &&
				(rule.b === undefined || whole(rule.b).test(difference.b)),
		};
	});
}

/** Splits differences into those a rule accepts and those that fail the case. `run` is { served, bytes }. */
export function judge(name, run, differences, accepted) {
	const failures = [];
	const allowed = [];
	for (const difference of differences) {
		const rule = accepted.find((candidate) =>
			candidate.matches(name, run, difference),
		);
		if (rule) {
			rule.used++;
			allowed.push({ ...difference, reason: rule.reason });
		} else {
			failures.push(difference);
		}
	}
	return { failures, allowed };
}

const AREAS = ["response", "upstream", "log", "redis", "mirror", "state"];

export function printHeader(width) {
	console.log(
		`${"case".padEnd(width)} ${"state".padEnd(7)} ${AREAS.map((area) => area.padEnd(9)).join("")}${"trips A/B".padEnd(11)}verdict`,
	);
}

export function printResult(result, width) {
	const cell = (area) => {
		const failed = result.failures.filter(
			(difference) => difference.area === area,
		).length;
		const allowed = result.allowed.filter(
			(difference) => difference.area === area,
		).length;
		if (failed) {
			return `${failed} diff`;
		}
		if (area === "redis" && result.commandOrder === "reordered") {
			return "ok~order";
		}
		return allowed ? "accepted" : "ok";
	};
	console.log(
		`${result.case.padEnd(width)} ${result.state.padEnd(7)} ${AREAS.map((area) => cell(area).padEnd(9)).join("")}${`${result.roundTrips.a}/${result.roundTrips.b}`.padEnd(11)}${result.error ? `ERROR ${result.error}` : result.verdict}${result.attempt ? ` (attempt ${result.attempt})` : ""}`,
	);
}

export function printFailures(results, limit = 12) {
	for (const result of results.filter(({ verdict }) => verdict === "FAIL")) {
		console.log(`\n--- ${result.case} (${result.state})`);
		for (const { area, path, a, b, detail } of result.failures.slice(
			0,
			limit,
		)) {
			console.log(`  [${area}] ${path}`);
			if (detail) {
				console.log(detail.replace(/^/gm, "    "));
			}
			if (!detail?.includes("\n")) {
				console.log(`    A: ${a}\n    B: ${b}`);
			}
		}
		if (result.failures.length > limit) {
			console.log(`  … ${result.failures.length - limit} more in the report`);
		}
	}
}

/** What was accepted in cases that passed is named but not shown: over all cases it is more than a string can hold. */
export function writeReport(file, report) {
	const results = report.results.map((result) =>
		result.verdict === "FAIL"
			? result
			: {
					...result,
					allowed: result.allowed?.map(({ area, path }) => ({ area, path })),
				},
	);
	writeFileSync(
		file,
		`${JSON.stringify({ ...report, results }, null, "\t")}\n`,
	);
}

/**
 * The same failure in many cases, once: grouped by area, path and values, with ids of tenants and
 * hashes of cache keys left out. The groups with the most cases come first.
 */
export function groupFailures(results) {
	const general = (text) =>
		String(text)
			.replace(/parity-(token|org|key|user|project|member)-\w+/g, "parity-$1-*")
			.replace(/\b(?:[0-9a-f]{32}|[0-9a-f]{64})\b/g, "<hash>");
	const groups = new Map();
	for (const { case: name, state, failures } of results) {
		for (const { area, path, a, b } of failures) {
			const listed =
				area === "mirror" ||
				path.endsWith("commands") ||
				path.endsWith("order");
			const key = [
				area,
				general(path),
				...(listed ? [] : [general(a), general(b)]),
			].join("\n");
			const group = groups.get(key) ?? {
				area,
				path: general(path),
				a: general(a),
				b: general(b),
				cases: [],
			};
			group.cases.push(`${name} (${state})`);
			groups.set(key, group);
		}
	}
	return [...groups.values()].sort((x, y) => y.cases.length - x.cases.length);
}

/** Per group of cases ("route", "retry"): how many there are, how they were answered, and what went wrong. */
export function summariseGroups(results) {
	const summary = {};
	for (const { case: name, status, verdict } of results) {
		const group = (summary[name.split("/")[0]] ??= {
			cases: new Set(),
			comparisons: 0,
			failed: 0,
			statuses: {},
		});
		group.cases.add(name);
		group.comparisons++;
		if (verdict === "FAIL") {
			group.failed++;
		}
		if (status !== undefined) {
			group.statuses[status] = (group.statuses[status] ?? 0) + 1;
		}
	}
	for (const group of Object.values(summary)) {
		group.cases = group.cases.size;
	}
	return summary;
}

export function printGroupSummary(summary) {
	const row = (cells) =>
		console.log(
			`  ${cells[0].padEnd(12)}${cells
				.slice(1, 4)
				.map((cell) => String(cell).padStart(17))
				.join("")}   ${cells[4]}`,
		);
	console.log("\nGroups:");
	row(["group", "cases", "comparisons", "failed", "statuses"]);
	for (const [name, group] of Object.entries(summary)) {
		const { cases, comparisons, failed, statuses } = group;
		const seen = Object.entries(statuses).map(
			([status, times]) => `${status || "none"}: ${times}`,
		);
		row([name, cases, comparisons, failed, seen.join(", ")]);
	}
}

export function printGroups(groups) {
	console.log("\nDifferences, grouped:");
	for (const { area, path, a, b, cases } of groups) {
		console.log(`  ${String(cases.length).padStart(4)}x [${area}] ${path}`);
		console.log(`        A: ${a.slice(0, 160)}\n        B: ${b.slice(0, 160)}`);
		console.log(
			`        in ${cases.slice(0, 5).join(", ")}${cases.length > 5 ? ", …" : ""}`,
		);
	}
}
