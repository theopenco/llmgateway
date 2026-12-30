// plans/*: organizations with a coding plan (DevPass) or a chat plan: what they may ask for, and what still pays.
import { casesWith, fill, inflight, SYSTEM, WEATHER } from "../lib/cases.mjs";
import { fail, speak } from "../lib/formats.mjs";
import { FOUR, FOUR_PROVIDERS, shared, textModels } from "../lib/providers.mjs";
import { orgId, PLAN_TENANTS } from "../lib/seed.mjs";

const { chat, both } = casesWith({
	env: "all",
	model: FOUR.id,
	upstream: speak(),
	coldOnly: true,
});

const isDear = ({ id }) => shared.isPremiumModel(id);
const caches = ({ cachedInputPrice }) => cachedInputPrice !== undefined;
const plain = textModels.filter(({ free, stability }) => !free && !stability);
const coding = plain.filter((model) => shared.isCodingModel(model));
/** A premium model of several providers. */
export const PREMIUM = coding.find(
	(model) => isDear(model) && model.providers.length > 2,
).id;
/** Some of its providers have no price for cached input; of the second only one has. */
const PARTLY = coding.find(
	({ providers }) =>
		providers.filter(caches).length > 1 && !providers.every(caches),
).id;
const ONCE = coding.find(
	({ providers }) =>
		providers.filter(caches).length === 1 && providers.length > 1,
)?.id;
const UNCACHED = plain.find((model) => !shared.isCodingModel(model)).id;
const FRONTIER = plain.find(
	({ id }) => !shared.isChatPlanModelAllowed("starter", id),
).id;

for (const tenant of Object.keys(PLAN_TENANTS)) {
	both(`plans/${tenant}/standard`, {}, { tenant, coldOnly: false });
	chat(`plans/${tenant}/premium`, { model: PREMIUM }, { tenant });
	chat(`plans/${tenant}/auto`, { model: "auto" }, { tenant });
}

// What coding plans leave out ------------------------------------------------------------------

const tenant = "dev_fresh";
const [FIRST] = FOUR_PROVIDERS;
const agent = { "User-Agent": "opencode/1.0.0" };
both("plans/coding/partly-cached", { model: PARTLY }, { tenant });
if (ONCE) {
	both("plans/coding/one-cached", { model: ONCE }, { tenant });
}
chat("plans/coding/uncached", { model: UNCACHED }, { tenant, expect: 403 });
chat(
	"plans/coding/image-model",
	{ model: "gemini-2.5-flash-image" },
	{ tenant, expect: 403 },
);
chat(
	"plans/coding/named",
	{ model: `${FIRST}/${FOUR.id}` },
	{ tenant, expect: 403 },
);
chat(
	"plans/coding/named-and-routed",
	{ model: `${FIRST}/${FOUR.id}`, routing: "latency" },
	{ tenant, expect: 400 },
);
for (const routing of ["auto", "price", "throughput", "latency"]) {
	chat(
		`plans/coding/routing-${routing}`,
		{ routing },
		{ tenant, expect: ["auto", "price"].includes(routing) ? 200 : 400 },
	);
}
for (const target of ["preferred_max_latency", "preferred_min_throughput"]) {
	chat(`plans/coding/${target}`, { [target]: 5 }, { tenant, expect: 400 });
}
chat(
	"plans/coding/agent",
	{ tools: [WEATHER] },
	{ tenant, headers: agent, expect: 200 },
);
chat(
	"plans/coding/session",
	{},
	{ tenant, headers: { ...agent, "x-session-id": "coding" }, warmUp: 1 },
);
// A replayed answer with reasoning is looked up before the model is refused.
chat(
	"plans/coding/replayed",
	{
		model: UNCACHED,
		messages: [
			SYSTEM,
			{
				role: "assistant",
				content: null,
				tool_calls: [
					{
						id: "call_1",
						type: "function",
						function: { name: "get_weather", arguments: "{}" },
					},
				],
			},
			{ role: "tool", tool_call_id: "call_1", content: "Rain" },
		],
		tools: [WEATHER],
	},
	{ tenant, expect: 403 },
);
for (const status of [401, 429, 500]) {
	chat(
		`plans/coding/fails-${status}`,
		{},
		{ tenant, upstream: [fail(status), speak()], poisons: true },
	);
	chat(
		`plans/coding/fails-premium-${status}`,
		{ model: PREMIUM },
		{
			tenant: "dev_hybrid",
			upstream: [fail(status), speak()],
			poisons: true,
		},
	);
}

// What chat plans leave out --------------------------------------------------------------------

for (const owner of ["chat_starter", "chat_plus"]) {
	chat(`plans/${owner}/frontier`, { model: FRONTIER }, { tenant: owner });
	chat(
		`plans/${owner}/named`,
		{ model: `${FIRST}/${FOUR.id}` },
		{ tenant: owner },
	);
	chat(
		`plans/${owner}/images`,
		{ model: "gemini-2.5-flash-image" },
		{ tenant: owner },
	);
}

// The limits of plans --------------------------------------------------------------------------

for (const [owner, rpm, slots] of [
	["dev_fresh", 120, 50],
	["chat_plus", 60, 10],
]) {
	const minute = `rate_limit:org_path:${orgId(owner)}:chat_completions`;
	chat(
		`plans/${owner}/last-of-the-minute`,
		{},
		{ tenant: owner, before: fill(minute, rpm - 1, 30_000), expect: 200 },
	);
	chat(
		`plans/${owner}/minute-used-up`,
		{},
		{ tenant: owner, before: fill(minute, rpm, 30_000), expect: 429 },
	);
	chat(
		`plans/${owner}/slots-full`,
		{},
		{
			tenant: owner,
			before: fill(inflight(owner), slots, 30_000),
			leavesHeld: true,
			expect: 429,
		},
	);
}
