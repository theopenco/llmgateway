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

export const STATUSES = {
	pending: { label: "Pending review", variant: "pending" },
	approved: { label: "Approved", variant: "success" },
	rejected: { label: "Rejected", variant: "destructive" },
	withdrawn: { label: "Withdrawn", variant: "outline" },
	revoked: { label: "Revoked", variant: "destructive" },
	superseded: { label: "Superseded", variant: "outline" },
	uploaded: { label: "Uploaded", variant: "secondary" },
	closed: { label: "Closed · outcome unavailable", variant: "outline" },
} as const;

export function approvalTypeLabel(type: string) {
	return Object.hasOwn(APPROVAL_TYPES, type)
		? APPROVAL_TYPES[type as keyof typeof APPROVAL_TYPES]
		: "Other request";
}

export function approvalStatus(status: string) {
	return Object.hasOwn(STATUSES, status)
		? STATUSES[status as keyof typeof STATUSES]
		: ({ label: "Unknown status", variant: "outline" } as const);
}
