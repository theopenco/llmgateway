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
/** Writes the part of the catalogue that the routes with these labels need beside their cases. */
const saveCatalogue = (name, labels) => {
	const whole = JSON.parse(
		readFileSync(new URL("../catalogue.json", import.meta.url), "utf8"),
	);
	const wanted = new Set(labels);
	const models = whole.models
		.map((model) => ({
			...model,
			aliases: [],
			providers: model.providers.filter(({ providerId }) =>
				wanted.has(`${providerId}/${model.id}`),
			),
		}))
		.filter((model) => model.providers.length > 0);
	const used = new Set(
		models.flatMap((model) => model.providers.map((p) => p.providerId)),
	);
	save(name, {
		...whole,
		models,
		providers: whole.providers.filter(({ id }) => used.has(id)),
	});
};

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
if (has("costs-left")) {
	/** For every count of reasoning alone: how it stands to the one before, and what that one covered. */
	const alone = (steps) => {
		const found = [];
		let before = "none";
		let last = 0;
		for (const [at, [kind, tokens, thought]] of steps.entries()) {
			if (kind !== "count" || !tokens) {
				continue;
			}
			if (tokens === thought) {
				found.push(`alone ${Math.sign(tokens - last)} after ${before}`);
			}
			const covered = new Set(steps.slice(0, at).map(([name]) => name));
			before = `${tokens === thought} ${[...covered].sort()}`;
			last = tokens;
		}
		return found;
	};
	const kept = cover(load("costs-left"), ([sizes, steps, most, bill]) => [
		...alone(steps),
		...pairs([sizes.length, String(most), size(bill[0]), size(bill[1])]),
		...steps.map(([kind, , , , ...rest], at) =>
			kind === "count"
				? `${steps[at - 1]?.[0]} ${steps[at].slice(1, 4).map(size).join(" ")} ${rest}`
				: `${kind} after ${steps[at - 1]?.[0]}`,
		),
	]);
	save("costs-left", kept);
}
if (has("costs-prices")) {
	const { quotes, cases, refused, holds, baselines, images } =
		load("costs-prices");
	// Every quote stays in each of its bands and periods, one quote of every kind with everything else.
	const kind = ({ schedule, bands, ...rest }) =>
		`${JSON.stringify(schedule)} ${bands.length} ${Object.keys(bands[0].rates)} ${rest.flex} ${rest.priority} ${rest.contentFilter} ${rest.request}`;
	const kept = {
		quotes,
		cases: cover(cases, ([quote, now, counts, how, , costs]) => [
			`${quote} ${costs[12]} ${costs[13]}`,
			...(costs[7] === null
				? []
				: [
						`${kind(quotes[quote])} ${how.slice(0, 3)}`,
						`searches ${how.slice(3)} ${quotes[quote].webSearch}`,
						`${counts.slice(2).map((n) => (n === null ? "none" : n === 0 ? "0" : n > counts[0] ? "more" : "x"))}`,
						`${JSON.stringify(quotes[quote].schedule)} ${new Date(now).toISOString()}`,
					]),
		]),
		refused: cover(refused, ([quote, , prompt, discount]) => [
			`${kind(quotes[quote])} ${size(prompt)}`,
			discount,
		]),
		holds: cover(holds, ([quote, , prompt, asked, sent, tier]) => [
			`${quote}`,
			`${size(prompt)} ${size(asked && Math.abs(asked))} ${size(sent)}`,
			`${kind(quotes[quote])} ${tier}`,
		]),
		baselines: baselines.slice(0, 60),
		images,
	};
	save("costs-prices", kept);
	counts.prices = Object.values({ ...kept, images: images.cases }).map(
		(items) => items.length,
	);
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
if (has("log-ends")) {
	// Without retention a row only loses its texts, so one of each kind stands for the rest. Arguments that are no
	// JSON never get here: only TypeScript refuses them.
	const rows = load("log-ends").filter(
		({ name }) =>
			!/^invalid long .|^bad arguments|^(timeout|fallback|own key).* none$|^(plain|tier long|explicit cache|mistral length|sensitive|service tier|fallback the other way|limited|unauthorized|gemini safety|hybrid|own key|canceled early long) streamed/.test(
				name,
			),
	);
	const kept = cover(rows, ({ name, kind }) => [
		name.endsWith(" none")
			? `${kind} ${name.includes(" streamed")} none`
			: name,
		`${name} ${kind}`.replace(/.* none /, "none "),
	]);
	save("log-ends", kept);
	counts.ends = kept.length;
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
for (const name of ["answer-whole", "answer-streams"].filter(has)) {
	const { cases, ...rest } = load(name);
	// Most of what clients get is the same from case to case, so each piece is stored once.
	const cut = (text) => text.split(/(?=data: |,"usage":|,"metadata":)/);
	const uses = new Map();
	for (const { client } of cases.flatMap(({ results }) => results)) {
		for (const piece of cut(client)) {
			uses.set(piece, (uses.get(piece) ?? 0) + 1);
		}
	}
	const shared = [...uses]
		.filter(([piece, times]) => times > 1 && piece.length > 20)
		.map(([piece]) => piece);
	const places = new Map(shared.map((piece, at) => [piece, at]));
	const present = (item) =>
		Object.fromEntries(
			Object.entries(item).filter(([, value]) => value !== null),
		);
	save(name, {
		...rest,
		shared,
		cases: cases.map((item) => ({
			...item,
			results: item.results.map((result) => ({
				...without(result, "status", "attempts"),
				client: cut(result.client).map((piece) => places.get(piece) ?? piece),
				row: present(result.row),
			})),
		})),
	});
	counts[name] = cases.length;
}
if (has("transform-completions")) {
	const { completions } = load("transform-completions");
	const kept = completions.filter(({ name }) => !/^random \d\d$/.test(name));
	save("transform-completions", {
		completions: kept.map(read),
	});
	counts.completions = kept.length;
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
	const seen = new Set();
	const kept = cases.filter((item) => {
		const [provider] = item.label.split("/");
		const kind = item.name.slice(item.label.length + 1);
		// How the ways of reading differ is in answer-*.json; these have whole rows.
		const fresh = [kind];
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
		cases: kept,
	});
	saveCatalogue(
		"transform-providers-catalogue",
		kept.map(({ label }) => label),
	);
	Object.assign(counts, {
		providers: Object.fromEntries(providers),
		served: kept.length,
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
	saveCatalogue(
		"transform-tools-catalogue",
		[requests, refused, answers].flat().map(({ label }) => label),
	);
}
if (has("transform-requests")) {
	const { requests, refused, jsonTexts } = load("transform-requests");
	save("transform-requests", {
		requests,
		refused: refused.map((item) => without(item, "status")),
		jsonTexts,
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
