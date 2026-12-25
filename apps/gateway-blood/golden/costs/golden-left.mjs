// Golden cases for streams their client has left (stream_left.blood): random streams, step by step, and the
// output the compiled TypeScript bills for each. Run through generate.sh.
import { writeFileSync } from "node:fs";

const { WT, GOLDEN_OUT } = process.env;
const {
	canceledStreamOutputTokens,
	measureStreamedOutput,
	nextImageReport,
	nextStreamedOutputCount,
} = await import(
	`${WT}/apps/gateway/dist/chat/tools/canceled-stream-output-tokens.js`
);

let state = 0x2545f491;
const random = () => {
	state = (state + 0x6d2b79f5) | 0;
	let t = Math.imul(state ^ (state >>> 15), 1 | state);
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
	return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const int = (n) => Math.floor(random() * n);
const pick = (list) => list[int(list.length)];
const text = () => [
	pick(["word", "a", "é", "😀", "語", '{"k":']),
	pick([0, 1, 1, 3, 40, 900]),
];
const SIZES = [
	[],
	[1290],
	[1120, 747, 1120, 1680, 2520],
	[1290, 560, 2000],
	[0, 1000],
];

const KINDS = ["text", "text", "thought", "refusal", "call", "image"];

/** One stream: what each event brings and counts. Some mostly think, and count little else. */
function streamOf() {
	const sizes = pick(SIZES);
	const thinks = random() < 0.3;
	const kinds = thinks ? ["thought", "thought", "thought", pick(KINDS)] : KINDS;
	const steps = [];
	let counted = 0;
	for (let i = 1 + int(7); i > 0; i--) {
		const kind = pick(kinds);
		if (kind === "image") {
			steps.push([kind, 1 + int(3)]);
		} else if (kind === "call") {
			steps.push([kind, pick(["a", "b"]), pick(["", "save"]), ...text()]);
		} else {
			steps.push([kind, ...text()]);
		}
		if (random() < 0.45) {
			counted = Math.max(0, counted + int(400) - (thinks ? 150 : 0));
			const tokens = pick([null, 0, 1, counted, counted, counted]);
			const thought = pick(
				thinks
					? [tokens, tokens, null]
					: [null, null, 0, tokens, int(counted + 1)],
			);
			const size = pick(sizes.length ? sizes : [0, 700]);
			const images = pick([null, null, size * int(4), size + 560, int(5000)]);
			steps.push(["count", tokens, thought, images, i === 1 || !steps[2]]);
		}
	}
	return { sizes, steps, most: pick([null, null, 0, 50, 700, 100_000]) };
}

function bill({ sizes, steps, most }) {
	const s = { text: "", thought: "", refusal: "", image: 0 };
	const calls = new Map();
	let last = null;
	let report = null;
	const delivered = () =>
		measureStreamedOutput({
			text: s.text + s.refusal,
			reasoning: s.thought,
			toolCalls: calls.size ? [...calls.values()] : null,
			imageCount: s.image,
			imageByteSize: 0,
			tokensPerImage: sizes[0] ?? 0,
			imageReport: report,
		});
	for (const [kind, ...step] of steps) {
		if (kind === "image") {
			s.image += step[0];
		} else if (kind === "call") {
			const [id, name, unit, times] = step;
			const known = calls.get(id);
			if (known) {
				known.function.arguments += unit.repeat(times);
			} else {
				calls.set(id, { function: { name, arguments: unit.repeat(times) } });
			}
		} else if (kind === "count") {
			const [tokens, reasoningTokens, imageTokens, isOpening] = step;
			if (imageTokens !== null) {
				report = nextImageReport(report, imageTokens, s.image, sizes[0], sizes);
			}
			if (tokens !== null) {
				const covered = delivered();
				if (imageTokens !== null) {
					covered.imageTokens = imageTokens;
				}
				last = nextStreamedOutputCount(
					last,
					{ tokens, reasoningTokens, isOpening },
					covered,
				);
			}
		} else {
			s[kind] += step[0].repeat(step[1]);
		}
	}
	return [
		canceledStreamOutputTokens({
			lastCount: last,
			delivered: delivered(),
			maxOutput: most ?? Infinity,
		}),
		report && delivered().imageTokens,
	];
}

const cases = Array.from({ length: 1500 }, () => {
	const stream = streamOf();
	return [stream.sizes, stream.steps, stream.most, bill(stream)];
});
writeFileSync(`${GOLDEN_OUT}/costs-left.json`, JSON.stringify(cases));
console.log(`${cases.length} streams left`);
process.exit(0);
