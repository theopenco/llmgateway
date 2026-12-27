// sponsored/*: the first call of a new account, for which the platform's own API vouches. It costs nothing.
import { casesWith } from "../lib/cases.mjs";
import { fail, speak } from "../lib/formats.mjs";
import { FOUR } from "../lib/providers.mjs";
import { SPONSOR_SECRET } from "../lib/seed.mjs";

const { chat, both } = casesWith({
	env: "free",
	model: FOUR.id,
	upstream: speak(),
});
/** One that lib/revive.mjs switches on again. */
const FREE = "glm-4.5-flash";
const HEADERS = { "x-onboarding-sponsor": SPONSOR_SECRET };

for (const tenant of [
	"nocredits",
	"free_nocredits",
	"free_unverified",
	"free_hybrid_nocredits",
	"free_byok",
	"free_enterprise",
	"dev_spent",
	"dev_day",
	"chat_spent",
	"custom_hybrid_broke",
]) {
	both(`sponsored/${tenant}/standard`, {}, { tenant, headers: HEADERS });
	chat(
		`sponsored/${tenant}/free`,
		{ model: FREE },
		{ tenant, headers: HEADERS },
	);
	chat(
		`sponsored/${tenant}/auto`,
		{ model: "auto" },
		{ tenant, headers: HEADERS },
	);
}
const tenant = "nocredits";
for (const [name, shown] of Object.entries({
	wrong: "something-else",
	longer: `${SPONSOR_SECRET}x`,
	empty: "",
})) {
	chat(
		`sponsored/secret-${name}`,
		{},
		{ tenant, headers: { "x-onboarding-sponsor": shown }, expect: 402 },
	);
}
for (const status of [400, 429, 500]) {
	both(
		`sponsored/fails-${status}`,
		{},
		{
			tenant,
			headers: HEADERS,
			upstream: [fail(status), speak()],
			poisons: true,
		},
	);
}
both(
	"sponsored/filtered",
	{},
	{ tenant, headers: HEADERS, upstream: speak({ finish: "filter" }) },
);
