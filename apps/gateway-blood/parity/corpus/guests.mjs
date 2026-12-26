// guests/*: end users of a developer's project, who come with the token of a session and pay from a wallet of their own.
import { casesWith, HELLO, say } from "../lib/cases.mjs";
import { fail, speak } from "../lib/formats.mjs";
import { FOUR, FOUR_PROVIDERS, textModels } from "../lib/providers.mjs";
import { GUEST_TENANTS, orgId, token } from "../lib/seed.mjs";

const { chat, both } = casesWith({
	env: "all",
	model: FOUR.id,
	upstream: speak(),
	// The cost of what was logged stays held until the worker bills it.
	leavesHeld: true,
});
const [FIRST] = FOUR_PROVIDERS;
const OTHER = textModels.find(
	({ id, free, stability }) => id !== FOUR.id && !free && !stability,
).id;

for (const tenant of Object.keys(GUEST_TENANTS)) {
	both(`guests/${tenant}/standard`, {}, { tenant });
	chat(`guests/${tenant}/other-model`, { model: OTHER }, { tenant });
	chat(
		`guests/${tenant}/named`,
		{ model: `${FIRST}/${FOUR.id}` },
		{ tenant, coldOnly: true },
	);
	chat(`guests/${tenant}/auto`, { model: "auto" }, { tenant, coldOnly: true });
}

const tenant = "guest_paying";
chat("guests/unknown", {}, { headers: { Authorization: "Bearer es_nobody" } });
chat(
	"guests/bad-body",
	{ temperature: "hot" },
	{ tenant, coldOnly: true, expect: 400 },
);
chat(
	"guests/header",
	{},
	{
		tenant,
		headers: { Authorization: null, "x-api-key": token(tenant) },
	},
);
chat(
	"guests/session",
	{},
	{ tenant, headers: { "x-session-id": "guest-session-1" } },
);
chat("guests/alias-of-provider", { model: `custom/${FOUR.id}` }, { tenant });

for (const [name, Origin] of [
	["listed", "https://shop.example"],
	["other", "https://elsewhere.example"],
	["empty", ""],
]) {
	chat(
		`guests/origin-${name}`,
		{},
		{
			tenant: "guest_origin",
			headers: { Origin },
			expect: name === "other" ? 403 : 200,
		},
	);
	chat(`guests/origin-${name}-of-anybody`, {}, { tenant, headers: { Origin } });
}

// Failures ------------------------------------------------------------------------------------

for (const status of [400, 429, 500]) {
	both(
		`guests/fails-${status}`,
		{},
		{ tenant, upstream: [fail(status), speak()], poisons: true },
	);
}

// The caps of the developer's organization ------------------------------------------------------

const day = () => new Date().toISOString().slice(0, 10);
const spent = (owner, daily, monthly) => async (redis) => {
	await redis.set(
		`spend_cap:daily:${orgId(owner)}:${day()}`,
		daily,
		"EX",
		172_800,
	);
	await redis.set(
		`spend_cap:monthly:${orgId(owner)}:${day().slice(0, 7)}`,
		monthly,
		"EX",
		3_024_000,
	);
};
/** Until a time that is the same for both gateways. */
const IN_2096 = 4_000_000_000_000;
const holds =
	(owner, field, micros, until = IN_2096) =>
	async (redis) => {
		await redis.hset(`spend_hold:${owner}`, field, `${micros}|${until}`);
	};
const all =
	(...steps) =>
	async (redis) => {
		for (const step of steps) {
			await step(redis);
		}
	};
const LARGE = { ...say(HELLO.content), max_tokens: 60_000 };
for (const owner of [
	"guest_paying",
	"guest_poor",
	"guest_old",
	"guest_enterprise",
	"guest_devpass",
]) {
	const wallet = `wallet:parity-wallet-${owner}`;
	// Comes before the ids of log rows, which are random.
	const [ROW, VIDEO] = ["log:!parity", "video:!parity"];
	for (const [name, before] of Object.entries({
		"cap-of-the-day": spent(owner, "100000", "100000"),
		"cap-of-the-month": spent(owner, "0", "100000"),
		"others-hold": holds(orgId(owner), "parity-hold", 900_000_000),
		"wallet-holds": holds(wallet, ROW, 4_999_999),
		"wallet-holds-and-others": all(
			holds(wallet, ROW, 4_999_999),
			holds(orgId(owner), "parity-hold", 900_000_000),
		),
		"wallet-holds-and-cap": all(
			holds(wallet, ROW, 4_999_999),
			spent(owner, "100000", "100000"),
		),
		"wallet-held-a-video": all(
			holds(wallet, VIDEO, 4_999_999),
			spent(owner, "100000", "100000"),
		),
		"wallet-held-long-ago": all(
			holds(wallet, ROW, 4_999_999, 1_000),
			spent(owner, "100000", "100000"),
		),
	})) {
		chat(`guests/${owner}/${name}`, LARGE, { tenant: owner, before });
	}
}
