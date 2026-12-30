// Changes of main ported after the first version: errors about the platform's account, and the replacement
// that the refusal of a retired model names.
import { reply } from "../lib/answers.mjs";
import { casesWith, HELLO, SYSTEM } from "../lib/cases.mjs";

const { both, chat } = casesWith({
	model: "openai/gpt-4o-mini",
	env: "openai",
});

const status = (code, error) => reply(JSON.stringify(error), { status: code });
const BILLING = {
	type: "function",
	function: {
		name: "billing",
		description: "Opens a bill",
		parameters: { type: "object", properties: {} },
	},
};
const refusal = (message, more = {}) => ({
	error: {
		message,
		type: "invalid_request_error",
		param: null,
		code: null,
		...more,
	},
});

both(
	"account/refused",
	{},
	{ upstream: status(400, refusal("Unknown field x")) },
);
both(
	"account/refused-names-account",
	{},
	{
		upstream: status(
			400,
			refusal("Look at your billing page", {
				param: "messages",
				code: "invalid_value",
			}),
		),
	},
);
both(
	"account/refused-quotes-request",
	{ messages: [SYSTEM, HELLO], tools: [BILLING] },
	{ upstream: status(400, refusal("Function billing is not valid")) },
);
both(
	"account/refused-names-project",
	{ tools: [BILLING] },
	{
		upstream: status(
			400,
			refusal("billing is off for project 123456789", { code: "billing_off" }),
		),
	},
);

chat(
	"account/retired-with-replacement",
	{ model: "tencent/hy4-flash" },
	{ expect: 410 },
);
chat(
	"account/retired-without-prefix",
	{ model: "tencent/hy4-flash", stream: true },
	{ expect: 410 },
);
