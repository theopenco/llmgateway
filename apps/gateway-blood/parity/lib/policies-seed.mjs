// Tenants with compliance policies, of the organization, of the key or of both.
import { FOUR, FOUR_PROVIDERS } from "./providers.mjs";

const [FIRST, SECOND, THIRD, FOURTH] = FOUR_PROVIDERS;
const KEEPS_NOTHING = { zeroDataRetention: true };
const policy = (rules) => JSON.stringify({ enabled: true, ...rules });
const ours = (rules, more) => ({
	...more,
	org: { provider_compliance_policy: policy(rules), ...more?.org },
});
const theirs = (rules, more) => ({
	...more,
	key: { provider_compliance_policy: policy(rules) },
});
const HYBRID = { mode: "hybrid" };
const OWN_KEYS = [
	{ provider: FIRST },
	{ provider: THIRD },
	{ provider: "quiver", description: "drawings" },
];
const acme = (attestation) => ({
	project: { mode: "api-keys" },
	providerKeys: [
		{
			provider: "custom",
			name: "acme",
			base_url: "http://127.0.0.1:{port}",
			compliance_attestation: attestation && JSON.stringify(attestation),
		},
	],
});
const ATTESTED = {
	apiTraining: false,
	promptLogging: false,
	retentionPeriod: "0 days",
	soc2: 2,
	headquarters: "CH",
};

/** Rules, and whom of the four they leave, if anybody. */
const RULES = {
	open: {},
	soc2: { requireSoc2: true },
	soc2_two: { requireSoc2Type2: true },
	iso: { requireIso27001: true },
	either: { requireSoc2OrIso27001: true },
	gdpr: { requireGdpr: true },
	training: { blockApiTraining: true },
	logging: { blockPromptLogging: true },
	nothing_kept: KEEPS_NOTHING,
	stealth: { blockStealthProviders: true },
	china: { allowedCountries: ["CN"] },
	switzerland: { allowedCountries: ["CH"] },
	two_blocked: { blockedProviders: [FIRST, SECOND] },
	one_allowed: { allowedProviders: [FOURTH] },
	nobody: { allowedProviders: ["nobody"] },
	model_blocked: { blockedModels: [FOUR.id] },
	model_other: { allowedModels: ["another-model"] },
	model_only: { allowedModels: [FOUR.id] },
	model_auto: { allowedModels: ["auto", FOUR.id] },
	auto_blocked: { blockedModels: ["auto"] },
	several: {
		requireGdpr: true,
		blockPromptLogging: true,
		blockedProviders: [FIRST],
	},
};

/** The events of an organization, which are gone afterwards. */
export async function takeViolations(database, organizationId) {
	const { rows } = await database.query(
		`delete from guardrail_violation where organization_id = $1
		returning length(id) as id, organization_id, log_id, rule_id, rule_name, category, action_taken, matched_pattern, matched_content,
			content_hash, api_key_id, model, created_at > now() at time zone 'utc' - interval '1 minute' as is_new`,
		[organizationId],
	);
	return rows;
}

export const POLICY_TENANTS = {
	policy_off: {
		org: {
			provider_compliance_policy: JSON.stringify({
				enabled: false,
				blockedProviders: FOUR_PROVIDERS,
			}),
		},
	},
	// Nobody writes such a one, and it counts as switched off.
	policy_unsaid: {
		org: {
			provider_compliance_policy: JSON.stringify({
				blockedProviders: FOUR_PROVIDERS,
			}),
		},
	},
	...Object.fromEntries(
		Object.entries(RULES).map(([name, rules]) => [
			`policy_${name}`,
			ours(rules),
		]),
	),
	policy_key_nothing: theirs(KEEPS_NOTHING),
	policy_key_blocked: theirs(RULES.two_blocked),
	policy_both: {
		...ours(RULES.soc2),
		...theirs({ blockedProviders: [FOURTH] }),
	},
	policy_both_nobody: {
		...ours({ allowedProviders: [FIRST] }),
		...theirs({ allowedProviders: [SECOND] }),
	},
	policy_hybrid: ours(RULES.training, {
		project: HYBRID,
		providerKeys: OWN_KEYS,
	}),
	policy_own_keys: ours(RULES.training, {
		project: { mode: "api-keys" },
		providerKeys: OWN_KEYS,
	}),
	// Who keeps nothing owes nothing for it.
	policy_broke: ours(KEEPS_NOTHING, {
		org: { credits: "0" },
		project: { mode: "api-keys" },
		providerKeys: [{ provider: THIRD }],
	}),
	policy_enterprise: ours(RULES.gdpr, { org: { plan: "enterprise" } }),
	policy_denied: ours(RULES.gdpr, {
		rules: [["deny_providers", { providers: [FOURTH] }]],
	}),
	policy_restricted: ours(RULES.soc2, {
		org: {
			provider_access_restriction: JSON.stringify({
				mode: "allow",
				providers: [SECOND, FOURTH],
				models: [],
				mappings: [],
			}),
		},
	}),
	policy_coding: ours(RULES.training, {
		org: {
			kind: "devpass",
			dev_plan: "pro",
			dev_plan_credits_limit: "158",
			credits: "0",
		},
	}),
	policy_attested: ours(RULES.soc2, acme(ATTESTED)),
	policy_attested_abroad: ours(RULES.china, acme(ATTESTED)),
	policy_unattested: ours(RULES.open, acme(null)),
	policy_custom_blocked: ours(
		{ blockedProviders: ["custom:acme"] },
		acme(ATTESTED),
	),
	policy_custom_model: ours({ blockedModels: ["acme/m"] }, acme(ATTESTED)),
	policy_custom_listed: ours({ allowedModels: ["acme/m"] }, acme(ATTESTED)),
};
