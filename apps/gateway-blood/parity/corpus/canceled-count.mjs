// canceled/count/*: prompts whose tokens the gateway counts itself, in many scripts, for models with and without a public
// tokenizer, short ones and ones that are counted in part. And errors of Bedrock that are about the platform's account.
import { reply, silence } from "../lib/answers.mjs";
import { casesWith } from "../lib/cases.mjs";
import { leave, long, MODELS, patient, said, user } from "./canceled.mjs";

const TEXTS = {
	german: "Größe und Würde: alle Menschen sind frei geboren. ",
	chinese: "人人生而自由，在尊严和权利上一律平等。",
	arabic: "يولد جميع الناس أحرارًا متساوين. ",
	hindi: "सभी मनुष्यों को गौरव और अधिकार। ",
	apart: "Mọi người đều sinh ra tự do. ".normalize("NFD"),
	emoji: "👩‍👩‍👧‍👦 👨🏽‍💻 🇩🇪 ok 🙂🙂 ",
	json: '{"id": 12345, "ok": [true, null, -1.5e3], "é": "\\n"}\n',
	base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ",
	dashes: "-",
	halves: "a\ud83db \ude00c ",
};
const KINDS = {
	openai: MODELS.openai,
	claude: MODELS.claude,
	google: MODELS.google,
};
const upTo = (text, length) =>
	text.repeat(Math.ceil(length / text.length)).slice(0, length);

for (const [name, text] of Object.entries(TEXTS)) {
	for (const [kind, model] of Object.entries(KINDS)) {
		leave(
			`count/${name}/${kind}`,
			[{ model, messages: [user(upTo(text, 6000))] }],
			{
				upstream: silence(),
			},
		);
	}
}
for (const [kind, model] of Object.entries(KINDS)) {
	// More than is counted whole, in one text and in many.
	leave(
		`count/sampled/${kind}`,
		[
			{
				model,
				messages: [
					user(upTo(TEXTS.chinese, 200_000)),
					said,
					user(upTo(TEXTS.json, 180_000)),
				],
			},
		],
		{ upstream: silence(), after: { ms: 1500 }, settleMs: 2500 },
	);
	leave(
		`count/sampled-texts/${kind}`,
		[
			{
				model,
				messages: Array.from({ length: 300 }, (_, index) =>
					index % 2
						? said
						: user(
								upTo(Object.values(TEXTS)[(index / 2) % 9], 100 + index * 17),
							),
				).concat(user("LAST")),
			},
		],
		{ upstream: silence(), after: { ms: 1500 }, settleMs: 2500 },
	);
	// What the provider has counted for the first turn lowers what is counted of the second.
	const first = { model, messages: [user(upTo(TEXTS.json, 9000))] };
	leave(
		`count/later/${kind}`,
		[
			first,
			{
				model,
				messages: [
					...first.messages,
					said,
					user(`LAST ${upTo(TEXTS.german, 5000)}`),
				],
			},
		],
		{ upstream: patient },
	);
}

const DESCRIBED = {
	type: "function",
	function: {
		name: "write_größe",
		description: long(60, "Writes"),
		parameters: {
			type: "object",
			required: ["name"],
			properties: {
				name: { type: "string", description: "数字" },
				mode: { enum: ["text", 1, null] },
				items: {
					type: "array",
					items: { type: "string", description: "inner" },
				},
			},
		},
	},
};
const CALLED = {
	role: "assistant",
	content: null,
	tool_calls: [
		{
			id: "call_1",
			type: "function",
			function: {
				name: "write_größe",
				arguments: JSON.stringify({
					name: long(400),
					data: upTo(TEXTS.base64, 900),
				}),
			},
		},
	],
};
const MARK = { type: "ephemeral" };
for (const kind of ["openai", "claude", "bedrock", "steps"]) {
	const model = MODELS[kind];
	const result = { role: "tool", tool_call_id: "call_1", content: "Done." };
	leave(
		`count/tools/${kind}`,
		[
			{
				model,
				tools: [DESCRIBED],
				messages: [user(long(900)), CALLED, result],
			},
		],
		{ upstream: silence() },
	);
	leave(
		`count/tools-marked/${kind}`,
		[
			{
				model,
				tools: [DESCRIBED],
				messages: [
					user([
						{
							type: "text",
							text: upTo(TEXTS.german, 30_000),
							cache_control: MARK,
						},
					]),
					CALLED,
					result,
				],
			},
		],
		{ upstream: silence() },
	);
}

const { both } = casesWith({ env: "all", model: MODELS.bedrock });
const refused = (code, message, type) =>
	reply({ message }, { status: code, headers: { "x-amzn-errortype": type } });
for (const [name, message] of Object.entries({
	"no-bedrock": "Access to Bedrock models is not allowed for this account.",
	"no-model": "The provided model identifier is invalid.",
	"names-model": "Validation: the provided model identifier is invalid.",
	"blank-text": "The text field in the ContentBlock object is blank.",
})) {
	both(
		`account/bedrock/${name}`,
		{},
		{ upstream: refused(400, message, "ValidationException") },
	);
	both(
		`account/bedrock/${name}-403`,
		{},
		{ upstream: refused(403, message, "AccessDeniedException") },
	);
}
