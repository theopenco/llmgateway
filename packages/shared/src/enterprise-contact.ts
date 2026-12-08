// Answers on the enterprise contact form. Browser-safe: the form, the API and
// the admin dashboard read the same options.
export const ENTERPRISE_CONTACT_SEATS = [
	"1-3",
	"4-10",
	"11-25",
	"26-100",
	"101-500",
	"500+",
] as const;

export type EnterpriseContactSeats = (typeof ENTERPRISE_CONTACT_SEATS)[number];

// Teams of up to 3 seats fit the free plan, so the form offers them no call.
export const FREE_PLAN_SEATS: EnterpriseContactSeats = "1-3";

// Buckets from before the free-plan cutoff moved to 3 seats. Forms opened
// before a deploy can still send them; "3-10" stays bookable.
export const LEGACY_ENTERPRISE_CONTACT_SEATS = {
	"1-2": "1-3",
	"3-10": "4-10",
} as const satisfies Record<string, EnterpriseContactSeats>;

export const ACCEPTED_ENTERPRISE_CONTACT_SEATS = [
	...ENTERPRISE_CONTACT_SEATS,
	"1-2",
	"3-10",
] as const;

/** Maps a submitted seat bucket, legacy ones included, to a current one. */
export function normalizeEnterpriseContactSeats(
	seats: (typeof ACCEPTED_ENTERPRISE_CONTACT_SEATS)[number],
): EnterpriseContactSeats {
	return seats === "1-2" || seats === "3-10"
		? LEGACY_ENTERPRISE_CONTACT_SEATS[seats]
		: seats;
}

export const ENTERPRISE_CONTACT_NEEDS = [
	"sso",
	"access_control",
	"audit_logs",
	"compliance",
	"guardrails",
	"white_label",
	"self_host",
	"volume_pricing",
	"support",
	"resell",
	"gateway_api",
	"embed",
] as const;

export type EnterpriseContactNeed = (typeof ENTERPRISE_CONTACT_NEEDS)[number];

// `enterprise: false` needs are covered by the free plan.
export const ENTERPRISE_CONTACT_NEED_DETAILS: Readonly<
	Record<EnterpriseContactNeed, { label: string; enterprise: boolean }>
> = {
	sso: { label: "SSO (SAML / OIDC) and SCIM", enterprise: true },
	access_control: {
		label: "Teams, roles and member budgets",
		enterprise: true,
	},
	audit_logs: { label: "Audit logs and SIEM streams", enterprise: true },
	compliance: {
		label: "Compliance policies and zero data retention",
		enterprise: true,
	},
	guardrails: { label: "Guardrails", enterprise: true },
	white_label: { label: "White-label chat app", enterprise: true },
	self_host: {
		label: "Self-hosting with enterprise features",
		enterprise: true,
	},
	volume_pricing: {
		label: "Volume pricing, invoicing and procurement",
		enterprise: true,
	},
	support: { label: "Dedicated support and SLA", enterprise: true },
	// Reselling needs our prior written permission (terms of use), so it
	// goes to a call.
	resell: { label: "Reselling API access to models", enterprise: true },
	gateway_api: {
		label: "Just the gateway: one API for every model",
		enterprise: false,
	},
	embed: {
		label: "Building it into my own product or app",
		enterprise: false,
	},
};

export type FreePlanReason = "seats" | "needs";

/** Why the free plan fits an inquiry better than a sales call, or null. */
export function enterpriseContactFreePlanReason(answers: {
	seats?: string | null;
	needs?: readonly EnterpriseContactNeed[] | null;
}): FreePlanReason | null {
	if (answers.seats === FREE_PLAN_SEATS) {
		return "seats";
	}
	const needs = answers.needs ?? [];
	if (
		needs.length > 0 &&
		!needs.some((need) => ENTERPRISE_CONTACT_NEED_DETAILS[need].enterprise)
	) {
		return "needs";
	}
	return null;
}

export function enterpriseContactNeedLabels(
	needs: readonly string[] | null | undefined,
): string[] {
	return (needs ?? []).map((need) =>
		need in ENTERPRISE_CONTACT_NEED_DETAILS
			? ENTERPRISE_CONTACT_NEED_DETAILS[need as EnterpriseContactNeed].label
			: need,
	);
}
