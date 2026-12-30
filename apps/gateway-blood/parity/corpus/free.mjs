// free/*: models that cost nothing. The catalogue has switched all of them off, so the gateways of this
// environment run with them switched on again (lib/revive.mjs).
import { casesWith, fill } from "../lib/cases.mjs";
import { fail, speak } from "../lib/formats.mjs";
import { ROUTES_TENANTS } from "../lib/routes-seed.mjs";
import { orgId } from "../lib/seed.mjs";

const PLAIN = "glm-4.5-flash";
/** Those that revive.mjs gave the higher allowance and a price per request. */
const HIGH = "atria-dawn-preview";
const PRICED = "glm-4.7-flash-free";

const { chat, both } = casesWith({
	env: "free",
	model: PLAIN,
	tenant: "free_plain",
	upstream: speak(),
});

for (const model of [PLAIN, HIGH, PRICED, "claude-haiku-4-5-free"]) {
	both(`free/model/${model}`, { model }, { expect: 200 });
}
chat("free/model/pinned", { model: `zai/${PLAIN}` }, { expect: 200 });
for (const tenant of Object.keys(ROUTES_TENANTS)) {
	if (tenant.startsWith("free_")) {
		for (const model of [PLAIN, PRICED]) {
			chat(`free/${tenant}/${model}`, { model }, { tenant });
		}
	}
}

// The allowance ----------------------------------------------------------------------------------

const windowOf = (tenant, model) =>
	`rate_limit:free_model:${orgId(tenant)}:${model}`;
for (const [tenant, model, limit, seconds] of [
	["free_plain", PLAIN, 20, 60],
	["free_plain", HIGH, 100, 60],
	["free_nocredits", PLAIN, 5, 600],
	["free_nocredits", HIGH, 50, 600],
]) {
	const name = `free/allowance/${tenant}/${model}`;
	const before = (count, ageMs) => ({
		tenant,
		before: fill(windowOf(tenant, model), count, ageMs),
	});
	chat(`${name}/last`, { model }, { ...before(limit - 1, 5000), expect: 200 });
	chat(`${name}/used-up`, { model }, { ...before(limit, 5000), expect: 429 });
	chat(
		`${name}/room-again`,
		{ model },
		{ ...before(limit, seconds * 1000 + 5000), expect: 200 },
	);
}
chat(
	"free/allowance/broken",
	{},
	{ before: (redis) => redis.set(windowOf("free_plain", PLAIN), "text") },
);

// Failures: the allowance is told with them, and nobody else serves the model ---------------------

for (const status of [400, 401, 429, 500]) {
	both(
		`free/fails-${status}`,
		{},
		{ upstream: [fail(status), speak()], poisons: true },
	);
}
chat("free/refused-late", { max_tokens: 10_000_000 });
