// Thins the generated golden data: node thin.mjs <folder as generated> <output folder>.
// Every named edge case and every distinct outcome stays; repeats and fields no test reads go.
// Files that were not generated this time are left alone.
import {
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	writeFileSync,
} from "node:fs";

const [from, to] = process.argv.slice(2);
mkdirSync(to, { recursive: true });
const has = (name) => existsSync(`${from}/${name}.json`);
const load = (name) => JSON.parse(readFileSync(`${from}/${name}.json`, "utf8"));
const done = new Set();
const save = (name, value) => {
	done.add(`${name}.json`);
	writeFileSync(`${to}/${name}.json`, `${JSON.stringify(value)}\n`);
};
/** Keeps an item as long as it still shows a feature fewer than `times` earlier ones had. */
const cover = (items, features, times = 1) => {
	const seen = new Map();
	return items.filter((item) => {
		const fresh = features(item).filter(
			(feature) => (seen.get(feature) ?? 0) < times,
		);
		for (const feature of fresh) {
			seen.set(feature, (seen.get(feature) ?? 0) + 1);
		}
		return fresh.length > 0;
	});
};
const pairs = (values) =>
	values.flatMap((a, i) =>
		values.slice(i + 1).map((b, j) => `${i} ${a} ${i + j + 1} ${b}`),
	);
const without = (item, ...keys) =>
	Object.fromEntries(
		Object.entries(item).filter(([key]) => !keys.includes(key)),
	);
const size = (n) =>
	n === null ? "none" : n === 0 ? "0" : `e${Math.floor(Math.log10(n))}`;
const counts = {};

// --- costs ---
if (has("costs-cases")) {
	const { texts, quotes, cases, holds } = load("costs-cases");
	const kind = (quote) =>
		quote
			.map((price) =>
				price === null ? "none" : Number(price) === 0 ? "0" : "x",
			)
			.join(" ");
	const often = (discount) =>
		cases.filter((item) => item[7] === discount).length > 20
			? discount
			: "rare";
	const known = new Map(
		[...new Set(cases.map((item) => item[7]))].map((discount) => [
			discount,
			often(discount),
		]),
	);
	const kept = cover(
		cases,
		([
			quote,
			prompt,
			completion,
			cached,
			reasoning,
			promptText,
			completionText,
			discount,
			,
			retain,
			costs,
		]) => [
			...pairs([
				kind(quotes[quote]),
				size(prompt),
				size(completion),
				cached === null
					? "none"
					: cached === 0
						? "0"
						: cached === prompt
							? "all"
							: cached > prompt
								? "more"
								: "part",
				reasoning === null ? "none" : reasoning === 0 ? "0" : "x",
				known.get(discount),
				retain,
			]),
			`text ${promptText} ${prompt === null || prompt === 0}`,
			`answer ${completionText} ${completion === null || completion === 0}`,
			`shape ${costs.map((cost) => (cost === null ? "none" : typeof cost)).join(" ")}`,
			...costs.map((cost, i) =>
				typeof cost === "number"
					? `size ${i} ${String(cost).replace(/\d/g, "").slice(0, 3)} ${Math.floor(Math.log10(cost || 1))}`
					: "",
			),
		],
	);
	const keptHolds = cover(holds, ([quote, prompt, asked, discount, result]) =>
		pairs([
			kind(quotes[quote]),
			size(prompt),
			asked === null ? "none" : asked < 0 ? "minus" : size(asked),
			known.get(discount) ?? "rare",
			result.map((n) => (n === null ? "none" : size(n))).join(" "),
		]),
	);
	const used = [
		...new Set([...kept, ...keptHolds].map((item) => item[0])),
	].sort((a, b) => a - b);
	const at = new Map(used.map((quote, i) => [quote, i]));
	save("costs-cases", {
		texts,
		quotes: used.map((quote) => quotes[quote]),
		cases: kept.map((item) => [
			at.get(item[0]),
			...item.slice(1, 8),
			...item.slice(9),
		]),
		holds: keptHolds.map(([quote, ...rest]) => [at.get(quote), ...rest]),
	});
	Object.assign(counts, {
		costs: kept.length,
		holds: keptHolds.length,
		quotes: used.length,
	});
}
if (has("costs-decimal")) {
	const shape = (text) =>
		`${text.replace(/e.*/, "").replace(".", "").length} ${(text.split(".")[1] ?? "").replace(/e.*/, "").length > 0} ${/e-/.test(text) ? "e" : ""}`;
	const kept = cover(load("costs-decimal"), ([a, b, product, sum]) => [
		`${shape(a)} * ${shape(b)}`,
		`${shape(product)} + ${shape(sum)}`,
		`exponent ${product.split("e")[1]}`,
		`exponent sum ${sum.split("e")[1]}`,
	]);
	const step = Math.max(1, Math.floor(kept.length / 1200));
	save(
		"costs-decimal",
		kept.filter((_, i) => i % step === 0),
	);
	counts.decimal = kept.filter((_, i) => i % step === 0).length;
	counts.decimalCovered = kept.length;
}
if (has("costs-discounts")) {
	const { now, cases } = load("costs-discounts");
	const kept = cover(
		cases,
		([rows, carrier, org, result]) => [
			`${rows.length} ${carrier.length} ${org}`,
			...rows.flatMap(
				([, owner, provider, model, percent, excluded, expires]) => [
					`${owner} ${provider} ${model} ${org}`,
					`${percent} ${expires}`,
					`${excluded} ${percent}`,
				],
			),
			...carrier.map(([, ...rule]) => `carrier ${rule}`),
			`${result} ${carrier.length > 0}`,
			`${rows
				.map((row) => `${row[1]} ${row[2]} ${row[3]}`)
				.filter((row) => !/other|anthropic|gpt-4o$/.test(row))
				.slice(0, 2)}`,
		],
		2,
	);
	save("costs-discounts", { now, cases: kept });
	counts.discounts = kept.length;
}
if (has("costs-rows")) {
	const { rows, reasons } = load("costs-rows");
	// Without retention a row only loses its texts, so these stand for the rest.
	const bare =
		/^(plain|cached|no-usage|empty|error-finish|error-no-usage|abort-empty|killed|killed-empty|unfinished-reasoning|canceled) none$/;
	// These differ only in what the row copies, which does not depend on streaming.
	const copied =
		/^(long|bare-model|gpt-4\.1|params|params-odd|unicode|agent|length|filter|odd-finish) /;
	const seenRows = new Set();
	const kept = rows.filter(({ name }) => {
		if (name.endsWith(" none") && !bare.test(name)) {
			return false;
		}
		return !copied.test(name) || (!seenRows.has(name) && seenRows.add(name));
	});
	const byProvider = Map.groupBy(reasons, (item) => item[0]);
	const seen = new Set();
	const keptReasons = [...byProvider.values()].flatMap((items) => {
		const mapping = items.map((item) => item[2]).join();
		if (seen.has(mapping)) {
			return items.slice(0, 5);
		}
		seen.add(mapping);
		return items;
	});
	save("costs-rows", { rows: kept, reasons: keptReasons });
	Object.assign(counts, {
		rows: kept.length,
		reasons: keptReasons.length,
		reasonMappings: seen.size,
	});
}

// --- routing ---
if (has("route-scores")) {
	const cases = load("route-scores");
	const kept = cover(cases, (item) => {
		const [provider, model] = item.label.split("/");
		return [
			item.label,
			...pairs([
				JSON.stringify(item.rows)
					.replaceAll(`"${model}"`, "")
					.replaceAll(`"${provider}"`, ""),
				item.stream,
				item.explores,
				JSON.stringify(item.noFallback),
				item.uptimeAllows,
			]),
			...pairs([
				item.percent,
				item.attempts.length,
				item.explores,
				item.stream,
			]),
			`${item.promptTokens}`,
		];
	});
	save("route-scores", kept);
	counts.scores = kept.length;
}
if (has("route-decisions")) {
	let bare = 0;
	const seen = new Set();
	const kept = load("route-decisions").filter((item) => {
		if (item.why === "BareModel") {
			return bare++ % 12 === 0;
		}
		const key = `${item.model} ${item.why} ${item.native !== undefined} ${item.error?.message}`;
		return !seen.has(key) && seen.add(key);
	});
	save("route-decisions", kept);
	counts.decisions = kept.length;
}

// --- answers ---
const LOG = [
	"id",
	"routing",
	"content",
	"responseSize",
	"finishReason",
	"unifiedFinishReason",
	"promptTokens",
	"completionTokens",
	"totalTokens",
	"reasoningTokens",
	"cachedTokens",
	"inputCost",
	"outputCost",
	"cachedInputCost",
	"cacheWriteInputCost",
	"requestCost",
	"webSearchCost",
	"contentFilterCost",
	"cost",
	"discount",
	"dataStorageCost",
];
const read = (item) => ({
	...item,
	log: Object.fromEntries(
		LOG.filter((key) => key in item.log).map((key) => [key, item.log[key]]),
	),
});
if (has("transform-completions")) {
	const { completions, deferred } = load("transform-completions");
	const kept = completions.filter(({ name }) => !/^random \d\d$/.test(name));
	save("transform-completions", {
		completions: kept.map(read),
		deferred: deferred.map(({ name, upstream, reason }) => ({
			name,
			upstream,
			reason,
		})),
	});
	Object.assign(counts, {
		completions: kept.length,
		completionsDeferred: deferred.length,
	});
}
if (has("transform-streams")) {
	const { promptTokensEstimate, streams, failures } = load("transform-streams");
	const kept = streams.filter(
		({ name }) =>
			name !== "two hundred" && !/^random (text )?[1-9]$/.test(name),
	);
	const shown = [
		"empty stop",
		"empty no finish",
		"finish error",
		"malformed",
		"malformed at end",
		"bare word",
		"cut off",
		"cut mid event",
	];
	save("transform-streams", {
		promptTokensEstimate,
		streams: kept.map(read),
		failures: failures.map((item) =>
			shown.includes(item.name)
				? without(item, "status")
				: without(item, "status", "client"),
		),
	});
	Object.assign(counts, { streams: kept.length, failures: failures.length });
}
if (has("transform-providers")) {
	const { promptTokensEstimate, cases } = load("transform-providers");
	const providers = new Map();
	const outcome = ({ label, client, row, deferred }) => {
		if (deferred) {
			return "deferred";
		}
		const {
			usedModelMapping,
			finishReason,
			unifiedFinishReason,
			reasoningContent,
			content,
			promptTokens,
			completionTokens,
			totalTokens,
			reasoningTokens,
			cachedTokens,
			usedServiceTier,
			responseSize,
		} = JSON.parse(row);
		const seen = client
			.replaceAll(/"metadata":\{.*?"discount":[^}]*\}/g, "")
			.replaceAll(/"\w*cost\w*":[^,{}\]]+/g, "")
			.replaceAll(/chatcmpl-\d+/g, "")
			.replaceAll(/"created":\d+/g, "")
			.replaceAll(label, "")
			.replaceAll(/case-\d+/g, "");
		return JSON.stringify(
			[
				seen,
				finishReason,
				unifiedFinishReason,
				reasoningContent,
				content,
				promptTokens,
				completionTokens,
				totalTokens,
				reasoningTokens,
				cachedTokens,
				usedServiceTier,
				responseSize,
			].map((part) =>
				typeof part === "string" ? part.replaceAll(usedModelMapping, "") : part,
			),
		);
	};
	const seen = new Set();
	const kept = cases.filter((item) => {
		const [provider] = item.label.split("/");
		const kind = item.name.slice(item.label.length + 1);
		const fresh = [`${kind} ${outcome(item)}`];
		if (/ (json plain|stream thinks)$/.test(item.name)) {
			fresh.push(`${provider} ${kind}`);
		}
		const keep = fresh.some((key) => !seen.has(key));
		for (const key of fresh) {
			seen.add(key);
		}
		if (keep) {
			providers.set(provider, (providers.get(provider) ?? 0) + 1);
		}
		return keep;
	});
	save("transform-providers", {
		promptTokensEstimate,
		cases: kept.map((item) =>
			item.deferred ? without(item, "client", "row", "requestId") : item,
		),
	});
	Object.assign(counts, {
		providers: Object.fromEntries(providers),
		served: kept.filter((item) => !item.deferred).length,
		handedBack: kept.filter((item) => item.deferred).length,
		kinds: new Set(kept.map((item) => item.name.slice(item.label.length + 1)))
			.size,
		allKinds: new Set(
			cases.map((item) => item.name.slice(item.label.length + 1)),
		).size,
	});
}
if (has("transform-tools")) {
	const { requests, refused, answers } = load("transform-tools");
	save("transform-tools", {
		requests: requests.map((item) => without(item, "routing")),
		refused: refused.map((item) => without(item, "status")),
		answers: answers.map((item) =>
			item.deferred
				? without(item, "status", "sawError", "client", "row", "requestId")
				: without(item, "status", "sawError"),
		),
	});
}
if (has("transform-requests")) {
	const { requests, refused, jsonTexts, userAgents } =
		load("transform-requests");
	save("transform-requests", {
		requests,
		refused: refused.map((item) => without(item, "status")),
		jsonTexts,
		userAgents,
	});
}

// --- data ---
if (has("data-auth")) {
	const { tokens, fingerprints } = load("data-auth");
	save("data-auth", { tokens, fingerprints });
}
if (has("data-limits")) {
	const { requests, ...rest } = load("data-limits");
	// TypeScript answers refused requests and counts them, so neither is this gateway's concern.
	save("data-limits", {
		...rest,
		requests: requests.map((item) => ({
			...without(item, "body", "handler"),
			headers: item.status === 200 ? item.headers : [],
			commands: item.commands.filter(
				({ args }) => !["hincrby", "expire"].includes(args[0]),
			),
		})),
	});
}
if (has("data-queries")) {
	const { version, queries, typed, lookups } = load("data-queries");
	// The statements never vary, so odd ids prove more than further plain ones.
	const kept = queries.filter(
		({ name, set }) =>
			name !== "organization_fresh" &&
			(!/^(0|O+)$/.test(set.org) ||
				[
					"api_key",
					"organization",
					"airside_listings",
					"rate_limits",
					"provider_metrics",
				].includes(name)),
	);
	save("data-queries", { version, queries: kept, typed, lookups });
	counts.queries = kept.length;
}
for (const file of readdirSync(from)) {
	if (!done.has(file)) {
		save(file.slice(0, -5), load(file.slice(0, -5)));
	}
}
console.log(counts);
