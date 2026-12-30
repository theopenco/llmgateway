/** What guardrails ask a classifier (`src/guards.blood`), and which characters are letters or numbers to JavaScript. */
const { harmfulContentQuestions, injectionQuestion, jailbreakQuestion } =
	await import(
		new URL(
			"../../../gateway/node_modules/@llmgateway/guardrails/dist/rules/index.js",
			import.meta.url,
		).href
	);

/** Where they begin and where they end, by turns. */
const letters = [];
for (let code = 0; code <= 0x110000; code++) {
	const is =
		code < 0x110000 && /^[\p{L}\p{N}]$/u.test(String.fromCodePoint(code));
	if (is !== (letters.length % 2 === 1)) {
		letters.push(code);
	}
}

export const guardrails = {
	injection: injectionQuestion,
	jailbreak: jailbreakQuestion,
	harmful: Object.entries(harmfulContentQuestions),
	letters,
};
