import type { paths } from "./api/v1";

type Item =
	paths["/airside/filings"]["get"]["responses"][200]["content"]["application/json"]["items"][number];

export const APPROVAL_TYPES = {
	claim: "Carrier claim",
	claim_revocation: "Carrier claim revoked",
	listing: "New listing",
	price: "Model price",
	landing_fee: "Landing fee",
	metadata: "Model metadata",
	branding: "Branding",
	delisting: "Delisting",
	relisting: "Relisting",
	certification: "Certification",
	audit_report: "Audit report",
	provider_key: "Provider credential",
	carrier_settings: "Carrier settings",
	company_settings: "Company settings",
	ownership: "Company ownership",
} satisfies Record<Item["type"], string>;
