// Turns raw runs into the summary block and the readable report.
import { describe, median, round } from "./lib.mjs";

// Redis executes commands on one thread; near one core it has nothing left to give.
const REDIS_LIMIT_CORES = 0.85;

const JSON_METRICS = {
	rps: (run) => run.load.rps,
	p50_ms: (run) => run.load.latency?.p50_ms,
	p95_ms: (run) => run.load.latency?.p95_ms,
	p99_ms: (run) => run.load.latency?.p99_ms,
	max_ms: (run) => run.load.latency?.max_ms,
};
const STREAM_METRICS = {
	streams_per_s: (run) => run.load.rps,
	ttft_p50_ms: (run) => run.load.ttft?.p50_ms,
	ttft_p99_ms: (run) => run.load.ttft?.p99_ms,
	total_p50_ms: (run) => run.load.latency?.p50_ms,
	total_p99_ms: (run) => run.load.latency?.p99_ms,
};
const PACED_METRICS = {
	added_ttft_p50_ms: (run) => run.load.added_ttft?.p50_ms,
	added_ttft_p99_ms: (run) => run.load.added_ttft?.p99_ms,
	added_gap_p99_ms: (run) => run.load.added_gap?.p99_ms,
	token_delay_p50_ms: (run) => run.load.token_delay?.p50_ms,
	token_delay_p99_ms: (run) => run.load.token_delay?.p99_ms,
	cpu_pct: (run) => run.gateway?.cpu_pct,
	rss_mb: (run) => run.gateway?.rss_mb,
	footprint_mb: (run) => run.gateway?.footprint_mb,
};
const LONG_METRICS = {
	cpu_pct: (run) => run.gateway?.cpu_pct,
	rss_mb: (run) => run.gateway?.rss_mb,
	peak_rss_mb: (run) => run.gateway?.peak_rss_mb,
	footprint_mb: (run) => run.gateway?.footprint_mb,
	delay_p50_ms: (run) => run.load.delay?.p50_ms,
	delay_p99_ms: (run) => run.load.delay?.p99_ms,
	delay_max_ms: (run) => run.load.delay?.max_ms,
	question_p50_ms: (run) => run.load.question?.p50_ms,
	question_p99_ms: (run) => run.load.question?.p99_ms,
};
const CPU_METRICS = {
	cpu_us_per_request: (run) => run.gateway?.cpu_us_per_request,
	instructions_per_request: (run) => run.gateway?.instructions_per_request,
};

/** What a cell is read for, by the first part of its name. */
const metricsOf = (cell) =>
	({
		json: JSON_METRICS,
		endpoint: { ...JSON_METRICS, ...CPU_METRICS },
		overhead: JSON_METRICS,
		stream: STREAM_METRICS,
		paced: PACED_METRICS,
		long: LONG_METRICS,
		cpu: CPU_METRICS,
	})[cell.split(".")[0]];

const isLowerBetter = (metric) => !["rps", "streams_per_s"].includes(metric);

/** cell -> side -> metric -> {median, min, max, iqr, n}, from valid runs only. */
function spreads(runs) {
	const table = {};
	for (const cell of new Set(runs.map((run) => run.cell))) {
		table[cell] = {};
		for (const side of new Set(
			runs.filter((run) => run.cell === cell).map((run) => run.side),
		)) {
			const usable = runs.filter(
				(run) => run.cell === cell && run.side === side && run.valid,
			);
			table[cell][side] = Object.fromEntries(
				Object.entries(metricsOf(cell))
					.map(([name, read]) => [name, describe(usable.map(read))])
					.filter(([, value]) => value),
			);
		}
	}
	return table;
}

/** Second side divided by first, per round, so drift between rounds cancels out. */
function pairedRatios(runs, [first, second]) {
	const table = {};
	for (const cell of new Set(runs.map((run) => run.cell))) {
		table[cell] = {};
		for (const [name, read] of Object.entries(metricsOf(cell))) {
			const ratios = [];
			for (const run of runs) {
				if (run.cell !== cell || run.side !== first.label || !run.valid) {
					continue;
				}
				const other = runs.find(
					(candidate) =>
						candidate.cell === cell &&
						candidate.side === second.label &&
						candidate.round === run.round &&
						candidate.valid,
				);
				if (other && read(run) > 0) {
					ratios.push(read(other) / read(run));
				}
			}
			const spread = describe(ratios);
			if (spread) {
				table[cell][name] = spread;
			}
		}
	}
	return table;
}

/** cell -> side -> median cores used by the gateway and by Redis. */
function coresUsed(runs, labels) {
	const table = {};
	for (const run of runs) {
		if (!run.valid || !run.cores || table[run.cell]) {
			continue;
		}
		table[run.cell] = Object.fromEntries(
			labels.map((label) => {
				const used = runs
					.filter(
						(other) =>
							other.valid && other.cell === run.cell && other.side === label,
					)
					.map(({ cores }) => cores);
				return [
					label,
					{
						gateway: describe(used.map(({ gateway }) => gateway))?.median,
						redis: describe(used.map(({ redis }) => redis))?.median,
					},
				];
			}),
		);
	}
	return table;
}

function overheads(runs, label) {
	const perRound = [];
	for (const run of runs) {
		if (run.cell !== "overhead" || run.side !== label || !run.valid) {
			continue;
		}
		const base = runs.find(
			(other) =>
				other.cell === "overhead" &&
				other.side === "direct" &&
				other.round === run.round &&
				other.valid,
		);
		if (base) {
			perRound.push(run.load.latency.p50_ms - base.load.latency.p50_ms);
		}
	}
	return describe(perRound);
}

export function summarize({ runs, sides, details }) {
	const table = spreads(runs);
	const labels = sides.map(({ label }) => label);
	const bySide = (read) => {
		const entries = labels
			.map((label) => [label, read(label)])
			.filter(([, value]) => value !== undefined && value !== null);
		return entries.length ? Object.fromEntries(entries) : undefined;
	};
	const medians = (cell, names) =>
		bySide((label) => {
			const metrics = table[cell]?.[label];
			return metrics && Object.keys(metrics).length
				? Object.fromEntries(
						names.map((name) => [name, metrics[name]?.median ?? null]),
					)
				: undefined;
		});
	const group = (prefix, names) => {
		const found = Object.keys(table)
			.filter((cell) => cell.startsWith(`${prefix}.`))
			.map((cell) => [cell.slice(prefix.length + 1), medians(cell, names)])
			.filter(([, value]) => value);
		return found.length ? Object.fromEntries(found) : undefined;
	};
	const memoryOf = (phase, field) =>
		bySide((label) => {
			const samples = details.memory?.[label]?.[phase];
			return samples?.length
				? round(median(samples.map((sample) => sample[field])))
				: undefined;
		});
	const memoryBlock = (field) =>
		details.memory && {
			idle: memoryOf("idle", field),
			load: memoryOf("load", field),
			after: memoryOf("after", field),
		};
	const cold = (phase) =>
		bySide((label) => {
			const values = details.cold_start_ms?.[label]?.[phase];
			return values?.length ? round(median(values)) : undefined;
		});
	const summary = {
		json: group("json", ["rps", "p50_ms", "p95_ms", "p99_ms"]),
		endpoint: group("endpoint", ["rps", "p99_ms", "cpu_us_per_request"]),
		stream: medians("stream", [
			"streams_per_s",
			"ttft_p50_ms",
			"ttft_p99_ms",
			"total_p50_ms",
		]),
		paced: group("paced", [
			"added_ttft_p50_ms",
			"added_ttft_p99_ms",
			"added_gap_p99_ms",
			"cpu_pct",
			"rss_mb",
		]),
		long: group("long", Object.keys(LONG_METRICS)),
		cpu_us_per_request: bySide(
			(label) => table.cpu?.[label]?.cpu_us_per_request?.median,
		),
		memory_mb: memoryBlock("rss_mb"),
		memory_footprint_mb: memoryBlock("footprint_mb"),
		cold_start_ms: details.cold_start_ms && {
			ready: cold("ready"),
			first_completion: cold("first_completion"),
		},
		overhead_ms: bySide((label) => overheads(runs, label)?.median),
		artifact_mb: bySide((label) => details.artifact?.[label]?.total_mb),
		redis_commands_per_request: bySide(
			(label) => details.redis?.json?.[label]?.commands,
		),
	};
	details.cores = coresUsed(runs, labels);
	details.spread = table;
	details.paired_ratio = pairedRatios(runs, sides);
	details.overhead_spread = bySide((label) => overheads(runs, label));
	return summary;
}

const cellText = (value) =>
	value === undefined || value === null ? "-" : String(value);

const markdownTable = (header, rows) =>
	[
		`| ${header.join(" | ")} |`,
		`| ${header.map((_, index) => (index ? "---:" : "---")).join(" | ")} |`,
		...rows.map((row) => `| ${row.map(cellText).join(" | ")} |`),
		"",
	].join("\n");

const spreadText = (value) =>
	value && `${value.median} (${value.min} to ${value.max})`;

/** Worse, better or noise: the whole range of paired ratios must agree on a side. */
function verdict(ratio, metric) {
	if (!ratio || ratio.n < 5) {
		return "too few rounds";
	}
	if (ratio.min <= 1 && ratio.max >= 1) {
		return "within noise";
	}
	return ratio.max < 1 === isLowerBetter(metric) ? "better" : "worse";
}

function headroomLine({ headroom }, runs, field) {
	const isStream = field === "stream_direct_per_s";
	const rates = runs
		.filter(
			(run) =>
				run.valid &&
				run.side !== "direct" &&
				(isStream ? run.cell === "stream" : run.cell.startsWith("json.")),
		)
		.map((run) => run.load.rps);
	if (!headroom || rates.length === 0) {
		return undefined;
	}
	const ratio = headroom[field] / Math.max(...rates);
	return `${isStream ? "Streams" : "JSON"}: provider alone ${headroom[field]}/s, fastest gateway run ${round(Math.max(...rates))}/s, headroom ${round(ratio)}x${ratio < 3 ? " (**TOO LOW, the provider or client may be the limit**)" : ""}.`;
}

export function renderMarkdown(results) {
	const { sides, runs, details, machine, versions, notes } = results;
	const [first, second] = sides.map(({ label }) => label);
	const invalid = runs.filter((run) => !run.valid);
	const repeated = invalid.filter((run) => run.repeated);
	const busy = runs.filter((run) => run.busy);
	const out = [
		`# Gateway benchmark: ${first} vs ${second}`,
		"",
		`${results.date}, commit ${versions.commit.slice(0, 9)}${versions.dirty ? " (dirty)" : ""}, ${machine.cpu} (${machine.performance_cores}P+${machine.efficiency_cores}E), ${machine.memory_gb} GB, ${machine.os}, Node ${versions.node}, ${versions.blood || "no blood"}.`,
		"",
		`Runs: ${runs.length}, invalid: ${invalid.length}${repeated.length ? ` (${repeated.length} measured again)` : ""}, on a busy machine: ${busy.length}. Load at start: ${machine.load_at_start.join(", ")}.`,
		"",
	];
	for (const field of ["json_direct_rps", "stream_direct_per_s"]) {
		const line = headroomLine(details, runs, field);
		if (line) {
			out.push(line, "");
		}
	}
	if (details.same_response) {
		out.push(
			`Same response bytes apart from ids: ${Object.entries(
				details.same_response,
			)
				.map(([name, same]) => `${name} ${same ? "yes" : "**NO**"}`)
				.join(", ")}.`,
			"",
		);
	}
	if (busy.length > runs.length / 3) {
		out.push(
			"**The machine was busy for much of this. Treat every number as indicative only.**",
			"",
		);
	}
	for (const [cell, table] of Object.entries(details.spread ?? {})) {
		const hasDirect = "direct" in table;
		out.push(
			`## ${cell}`,
			"",
			markdownTable(
				[
					"median (min to max)",
					first,
					second,
					...(hasDirect ? ["no gateway"] : []),
					`${second} / ${first}`,
					"verdict",
				],
				Object.keys(metricsOf(cell)).map((metric) => {
					const ratio = details.paired_ratio[cell]?.[metric];
					return [
						metric,
						spreadText(table[first]?.[metric]),
						spreadText(table[second]?.[metric]),
						...(hasDirect ? [spreadText(table.direct?.[metric])] : []),
						spreadText(ratio),
						verdict(ratio, metric),
					];
				}),
			),
		);
	}
	const { summary } = results;
	const single = [
		["overhead p50 at 1 connection, ms", summary.overhead_ms],
		["memory idle, resident MB", summary.memory_mb?.idle],
		["memory at 64 connections, resident MB", summary.memory_mb?.load],
		["memory after load, resident MB", summary.memory_mb?.after],
		["memory idle, footprint MB", summary.memory_footprint_mb?.idle],
		[
			"memory at 64 connections, footprint MB",
			summary.memory_footprint_mb?.load,
		],
		["memory after load, footprint MB", summary.memory_footprint_mb?.after],
		["cold start to GET /livez 200, ms", summary.cold_start_ms?.ready],
		[
			"cold start to first completion, ms",
			summary.cold_start_ms?.first_completion,
		],
		["size on disk, MB", summary.artifact_mb],
		[
			"of that, files actually loaded, MB",
			details.artifact && {
				[first]: details.artifact[first]?.loaded_mb,
				[second]: details.artifact[second]?.loaded_mb,
			},
		],
		[
			"runtime on top (Node binary), MB",
			details.artifact && {
				[first]: details.artifact[first]?.runtime_mb,
				[second]: details.artifact[second]?.runtime_mb,
			},
		],
		["Redis commands per JSON request", summary.redis_commands_per_request],
		[
			"Redis round trips per JSON request",
			details.redis && {
				[first]: details.redis.json[first].round_trips,
				[second]: details.redis.json[second].round_trips,
			},
		],
		[
			"Redis commands per 100-token stream",
			details.redis && {
				[first]: details.redis.stream[first].commands,
				[second]: details.redis.stream[second].commands,
			},
		],
	].filter(([, values]) => values);
	if (single.length) {
		out.push(
			"## Single numbers",
			"",
			markdownTable(
				["median", first, second],
				single.map(([name, values]) => [name, values[first], values[second]]),
			),
		);
	}
	const cores = Object.entries(details.cores ?? {}).map(([cell, bySide]) => [
		cell,
		bySide[first]?.gateway,
		bySide[second]?.gateway,
		bySide[first]?.redis,
		bySide[second]?.redis,
		[first, second]
			.filter((label) => bySide[label]?.redis >= REDIS_LIMIT_CORES)
			.join(", ") || "no",
	]);
	if (cores.length) {
		out.push(
			"## What was busy",
			"",
			`CPU cores used during the load, median. Redis runs commands on one thread: from ${REDIS_LIMIT_CORES} cores up it is the limit, and throughput there says how fast Redis is, not how fast the gateway could go.`,
			"",
			markdownTable(
				[
					"cell",
					`gateway ${first}`,
					`gateway ${second}`,
					`Redis ${first}`,
					`Redis ${second}`,
					"limited by Redis",
				],
				cores,
			),
		);
	}
	const work = Object.keys(details.spread ?? {}).map((cell) => {
		const of = (label, read) =>
			describe(
				runs
					.filter((run) => run.cell === cell && run.side === label && run.redis)
					.map((run) => read(run.redis)),
			)?.median;
		return [
			cell,
			of(first, (redis) => redis.commands_per_request),
			of(second, (redis) => redis.commands_per_request),
			of(first, (redis) => redis.cache_misses_per_request),
			of(second, (redis) => redis.cache_misses_per_request),
		];
	});
	if (work.length) {
		out.push(
			"## Same work under load",
			"",
			"Redis commands (Lua internals included) and query-cache misses per request.",
			"",
			markdownTable(
				[
					"cell",
					`commands ${first}`,
					`commands ${second}`,
					`misses ${first}`,
					`misses ${second}`,
				],
				work,
			),
		);
	}
	const differences = ["json", "stream"].flatMap((kind) =>
		(details.redis?.[kind]?.differences ?? []).map((row) => [
			`${kind}: \`${row.command.replaceAll("|", "\\|")}\``,
			row[first],
			row[second],
		]),
	);
	if (differences.length) {
		out.push(
			"## Redis commands that differ",
			"",
			markdownTable(["per request", first, second], differences),
		);
	}
	if (details.tool_cross_check) {
		out.push(
			"## wrk against the harness client",
			"",
			markdownTable(
				["pass", "wrk rps", "harness rps", "wrk p50 ms", "harness p50 ms"],
				details.tool_cross_check.map((row, index) => [
					index + 1,
					row.wrk_rps,
					row.loadgen_rps,
					row.wrk_p50_ms,
					row.loadgen_p50_ms,
				]),
			),
		);
	}
	if (invalid.length) {
		out.push(
			"## Invalid runs (left out of every median)",
			"",
			...invalid.map(
				(run) =>
					`- ${run.cell}, round ${run.round + 1}, ${run.side}: ${run.problems.join("; ")}`,
			),
			"",
		);
	}
	if (notes.length) {
		out.push("## Notes", "", ...notes.map((text) => `- ${text}`), "");
	}
	return `${out.join("\n").trimEnd()}\n`;
}
