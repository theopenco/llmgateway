// mode/*, iam/* and limits/*: whose key pays, who may call what, and who has had enough.
import { completion, reply, usageOf } from "../lib/answers.mjs";
import { casesWith } from "../lib/cases.mjs";
import { fail, speak } from "../lib/formats.mjs";
import { FOUR, FOUR_PROVIDERS, textRoutes } from "../lib/providers.mjs";
import {
	IAM_TENANTS,
	KEY_TENANTS,
	LIMIT_TENANTS,
	SHARED_LIMIT,
} from "../lib/seed.mjs";

const { chat, both } = casesWith({
	env: "all",
	model: FOUR.id,
	upstream: speak(),
});
const [FIRST, SECOND, THIRD] = FOUR_PROVIDERS.map((id) => `${id}/${FOUR.id}`);

// Provider keys of the customer ----------------------------------------------------------------

const firstOf = (provider) =>
	`${provider}/${textRoutes.find((route) => route.provider === provider).model.id}`;
/** What to ask for besides a bare name, by the set of keys the tenant has. */
const ASKED = {
	region: [firstOf("alibaba"), firstOf("aws-bedrock")],
	settings: [firstOf("azure"), firstOf("cloudflare"), firstOf("google-vertex")],
};
for (const tenant of Object.keys(KEY_TENANTS)) {
	const set = tenant.split("_")[1];
	both(`mode/${tenant}/bare`, {}, { tenant });
	for (const model of ASKED[set] ?? [FIRST, SECOND]) {
		chat(`mode/${tenant}/${model}`, { model }, { tenant });
	}
	chat(`mode/${tenant}/auto`, { model: "auto" }, { tenant });
}
for (const mode of ["byok", "hybrid"]) {
	// A key at its limit drops out, and the next key or the platform's own takes over.
	for (const set of ["capped", "modelcapped"]) {
		const tenant = `${mode}_${set}`;
		chat(`mode/${tenant}/reached`, {}, { tenant, warmUp: 1 });
		chat(
			`mode/${tenant}/reached-${SECOND}`,
			{ model: SECOND },
			{ tenant, warmUp: 1 },
		);
	}
	chat(
		`mode/${mode}_roundrobin/second-turn`,
		{},
		{ tenant: `${mode}_roundrobin`, warmUp: 1 },
	);
	for (const set of ["one", "several"]) {
		const tenant = `${mode}_${set}`;
		for (const status of [401, 429, 500]) {
			chat(
				`mode/${tenant}/fails-${status}`,
				{},
				{ tenant, upstream: [fail(status), speak()], poisons: true },
			);
		}
	}
}

// Access rules ---------------------------------------------------------------------------------

const headers = { "x-forwarded-for": "203.0.113.7" };
for (const tenant of Object.keys(IAM_TENANTS)) {
	const status = tenant.endsWith("_stops") ? 403 : undefined;
	const expect = tenant.endsWith("_passes") ? 200 : status;
	chat(`iam/${tenant}/bare`, {}, { tenant, headers, expect });
	chat(`iam/${tenant}/auto`, { model: "auto" }, { tenant, headers });
	if (/providers|scopes|left|two/.test(tenant)) {
		for (const model of [FIRST, SECOND]) {
			chat(`iam/${tenant}/${model}`, { model }, { tenant, headers });
		}
	}
}
for (const type of ["allow", "deny"]) {
	chat(
		`iam/no-client-ip/${type}`,
		{},
		{ tenant: `iam_key_${type}_ip_cidrs_passes` },
	);
}
chat(
	"iam/refused-stream",
	{ stream: true },
	{ tenant: "iam_key_deny_models_stops", headers, expect: 403 },
);

// Rate limits per provider and model -----------------------------------------------------------

for (const tenant of Object.keys(LIMIT_TENANTS)) {
	chat(`limits/${tenant}/first`, {}, { tenant });
	both(`limits/${tenant}/reached`, {}, { tenant, warmUp: 1 });
	for (const model of [FIRST, THIRD]) {
		chat(`limits/${tenant}/reached-${model}`, { model }, { tenant, warmUp: 1 });
	}
	chat(
		`limits/${tenant}/reached-no-fallback`,
		{ model: FIRST },
		{ tenant, warmUp: 1, headers: { "x-no-fallback": "true" } },
	);
	chat(
		`limits/${tenant}/reached-session`,
		{},
		{ tenant, warmUp: 1, headers: { "x-session-id": "limited" } },
	);
}
both("limits/shared/reached", { model: SHARED_LIMIT }, { warmUp: 1 });
// What counts against a limit for tokens is the total the provider names, or the prompt a filter refused.
chat(
	"limits/tokens/larger-total",
	{ model: FIRST },
	{
		tenant: "limit_tokens",
		upstream: reply(completion({ usage: usageOf(16, { total_tokens: 4000 }) })),
	},
);
both(
	"limits/tokens/filtered",
	{ model: FIRST },
	{
		tenant: "limit_tokens",
		upstream: fail(400, "rejected: content_policy_violation"),
	},
);
