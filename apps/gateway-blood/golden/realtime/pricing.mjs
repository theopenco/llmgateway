// Records `realtime/pricing.ts` and `realtime/duration-meter.ts` over made-up usage, sound and broken, into
// testdata/realtime-pricing.json. Needs WT, a checkout with a built gateway.
import { writeFileSync } from "node:fs";

const { WT, TESTDATA } = process.env;
const pricing = await import(`${WT}/apps/gateway/dist/realtime/pricing.js`);
const { RealtimeDurationMeter } = await import(
	`${WT}/apps/gateway/dist/realtime/duration-meter.js`
);
const { models } = await import(`${WT}/packages/models/dist/index.js`);

let state = 20_251_225;
const random = () => {
	state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
	return state / 2_147_483_648;
};
const below = (n) => Math.floor(random() * n);
const pick = (list) => list[below(list.length)];

const mappings = models
	.flatMap((model) => model.providers)
	.filter((mapping) => mapping.realtime === true);
const PRICED = [
	...["inputPrice", "cachedInputPrice", "inputAudioPrice"],
	...["cachedInputAudioPrice", "imageInputPrice", "cachedImageInputPrice"],
	...["outputPrice", "outputAudioPrice", "requestPrice"],
	...["inputAudioHourPrice", "inputTextItemPrice"],
];
const pricesOf = (mapping) => {
	const prices = {};
	for (const name of PRICED) {
		if (mapping[name] !== undefined && random() > 0.04) {
			prices[name] = mapping[name];
		}
	}
	if (random() < 0.04) {
		prices.requestPrice = pick(["0.01", "0.0", "1e-3"]);
	}
	return prices;
};

/** Usage that adds up, with the odd grok tokens. */
function sound() {
	const most = pick([3, 900, 2_000_000]);
	const [text, audio, image] = [below(most), below(most), below(most)];
	const cached = [text, audio, image].map((n) => pick([0, n, below(n + 1)]));
	const [said, spoken] = [below(most), below(most)];
	const grok = random() < 0.2 ? below(text + 1) : undefined;
	return {
		total_tokens: text + audio + image + said + spoken,
		input_tokens: text + audio + image,
		output_tokens: said + spoken,
		input_token_details: {
			text_tokens: text - (grok ?? 0),
			audio_tokens: audio,
			image_tokens: image,
			grok_tokens: grok,
			cached_tokens: cached[0] + cached[1] + cached[2],
			cached_tokens_details: {
				text_tokens: cached[0],
				audio_tokens: cached[1],
				image_tokens: cached[2],
			},
		},
		output_token_details: { text_tokens: said, audio_tokens: spoken },
		billable_audio_seconds: pick([undefined, 0, 12, 3.75, below(4_000)]),
	};
}

const BROKEN = [null, "7", -1, 1.5, 1e300, true, [], {}, 0, undefined];
/** The same with one place spoilt. */
function spoilt() {
	const usage = sound();
	const owner = pick([
		usage,
		usage.input_token_details,
		usage.input_token_details.cached_tokens_details,
		usage.output_token_details,
	]);
	owner[pick(Object.keys(owner))] = pick(BROKEN);
	return usage;
}

const texts = (costs) =>
	Object.fromEntries(
		Object.entries(costs).map(([key, value]) => [key, value.toString()]),
	);
const judged = (result, field) =>
	result.ok ? { value: result[field] } : { reason: result.reason };

const usages = [];
const roots = [undefined, null, 5, "x", [], {}, { total_tokens: null }];
for (let i = 0; i < 260; i++) {
	const usage =
		i < roots.length ? roots[i] : random() < 0.6 ? sound() : spoilt();
	const wire =
		usage === undefined ? undefined : JSON.parse(JSON.stringify(usage));
	const prices = pricesOf(pick(mappings));
	const snapshot = pricing.buildRealtimePriceSnapshot(prices);
	const discount = pick(["0", "0.1", "0.333333", "1"]);
	const [seconds, items] = [pick([0, 0.5, 17, 3_599.25]), below(4)];
	const plain = pricing.normalizeRealtimeUsage(wire);
	const timed = pricing.normalizeDurationRealtimeUsage(wire);
	const counts = plain.ok ? plain.usage : timed.ok ? timed.usage : undefined;
	const cut = (priced) =>
		priced.ok
			? {
					value: texts(
						pricing.applyRealtimeDiscount(
							priced.costs,
							new priced.costs.totalCost.constructor(discount),
						),
					),
				}
			: { reason: priced.reason };
	usages.push({
		usage: wire,
		prices,
		snapshot,
		discount,
		seconds,
		items,
		plain: judged(plain, "usage"),
		timed: timed.ok
			? { value: timed.usage, seconds: timed.billableAudioSeconds }
			: { reason: timed.reason },
		priced: counts && cut(pricing.priceRealtimeUsage(counts, snapshot)),
		pricedByTime:
			counts &&
			cut(pricing.priceDurationRealtimeUsage(counts, seconds, items, snapshot)),
	});
}

const FORMATS = [
	...[undefined, null, 4, "pcm16", "g711_ulaw", "g711_alaw", "opus", {}],
	...[{ type: "audio/pcm" }, { type: "audio/pcm", rate: 16_000 }],
	...[{ type: "audio/pcm", rate: -1 }, { type: "audio/pcmu" }],
	...[{ type: "audio/pcma" }, { type: "audio/opus" }, { type: null }],
];
const meters = [];
for (let i = 0; i < 60; i++) {
	const meter = new RealtimeDurationMeter();
	let now = 1_766_000_000_000;
	const steps = [];
	for (let n = below(14); n >= 0; n--) {
		now += below(5_000);
		const kind = pick(["start", "format", "audio", "increase", "commit"]);
		const step = { kind, now };
		if (kind === "start") {
			meter.start(now);
		} else if (kind === "format") {
			step.format = pick(FORMATS);
			meter.setInputFormat(step.format);
		} else if (kind === "audio") {
			step.audio = "A".repeat(below(99) * 4) + pick(["", "AA==", "AAA=", "="]);
			meter.addInputAudio(step.audio, now);
		} else {
			step.total = pick([0, 3, 9.5, below(60)]);
			step.increase = meter.increase(step.total);
			if (kind === "commit") {
				meter.commit(step.total, now);
			}
		}
		step.unreported = meter.unreportedSeconds(now + 1_500);
		steps.push(step);
	}
	meters.push(steps);
}

writeFileSync(
	`${TESTDATA}/realtime-pricing.json`,
	`${JSON.stringify({ usages, meters })}\n`,
);
process.exit(0);
