// How long TypeScript takes to count the prompts of `gateway.tokens_probe`, in the same words.
//   WT=<worktree with dist/> LOG_LEVEL=error node golden/canceled/tokens-time.mjs
const { WT } = process.env;
const { countTokens } = await import(
	`${WT}/apps/gateway/dist/chat/tools/count-prompt-tokens.js`
);
const { createPause } = await import(
	`${WT}/apps/gateway/dist/chat/tools/prompt-digest.js`
);

const LONG = 10 * 1024 * 1024;
const LETTERS =
	"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
let state = 7;
const upTo = (part, units) => part.repeat(Math.floor(units / part.length));
const texts = {
	english: upTo(
		" All human beings are born free and equal in dignity and rights. They are endowed with reason and conscience.",
		LONG,
	),
	chinese: upTo(
		"人人生而自由，在尊严和权利上一律平等。他们赋有理性和良心，并应以兄弟关系的精神相对待。",
		LONG,
	),
	base64: Array.from({ length: LONG }, () => {
		state = (state * 48271) % 2147483647;
		return LETTERS[state % 64];
	}).join(""),
	dashes: upTo("-", LONG),
	nfd: upTo(
		"Mọi người đều sinh ra tự do và bình đẳng. ".normalize("NFD"),
		LONG,
	),
	marks: upTo("\u0301\u0323", 262_144),
	caseless: upTo("中A", 262_144),
};
for (const [name, text] of Object.entries(texts)) {
	for (const [kind, model] of [
		["published", "gpt-5"],
		["other", "other"],
	]) {
		let best = Infinity;
		let least;
		for (let round = 0; round < 5; round++) {
			const began = performance.now();
			[{ least }] = await countTokens([[text]], model, createPause());
			best = Math.min(best, performance.now() - began);
		}
		process.stderr.write(
			`${name} ${kind} ${least}: ${Math.round(best * 1000)} us\n`,
		);
	}
}
process.exit(0);
