import { sql } from "@llmgateway/db";

import type { SQL } from "@llmgateway/db";

function imageReference(value: SQL) {
	return sql`CASE WHEN ${value} IS NOT NULL THEN 'Image ' || left(encode(sha256(convert_to(${value}, 'UTF8')), 'hex'), 12) END`;
}

const liveBranding = sql`jsonb_build_object(
	'name', coalesce(c.custom_name, c.provider_id), 'logo', ${imageReference(sql`c.logo_url`)}, 'icon', ${imageReference(sql`c.icon_url`)}
)`;
const pendingBranding = sql`(
	CASE WHEN c.pending_branding ? 'name' THEN jsonb_build_object('name', c.pending_branding->'name') ELSE '{}'::jsonb END ||
	CASE WHEN c.pending_branding ? 'logoUrl' THEN jsonb_build_object('logo', ${imageReference(sql`c.pending_branding->>'logoUrl'`)}) ELSE '{}'::jsonb END ||
	CASE WHEN c.pending_branding ? 'iconUrl' THEN jsonb_build_object('icon', ${imageReference(sql`c.pending_branding->>'iconUrl'`)}) ELSE '{}'::jsonb END
)`;

export function staleApprovalHistory(
	companyId: string,
	subject?: { type: string; subjectId: string },
) {
	// Older pods decide on the live rows without writing approval history.
	const relistRejected = sql`h.type = 'relisting' AND m.relist_reviewed_at >= h.requested_at`;
	return sql`
		SELECT h.id,
			CASE
				WHEN h.type = 'branding' AND ${liveBranding} @> h.new_value THEN 'approved'
				WHEN h.type = 'branding' AND c.pending_branding IS NULL THEN 'rejected'
				WHEN h.type = 'relisting' AND m.status = 'active' THEN 'approved'
				WHEN ${relistRejected} THEN 'rejected'
				WHEN h.type = 'provider_key' AND EXISTS (
					SELECT 1 FROM provider_claim key_claim WHERE key_claim.provider_company_id = h.provider_company_id
						AND key_claim.provider_id = h.provider_id AND key_claim.provider_key_id = h.subject_id
				) THEN 'approved'
				ELSE 'closed'
			END AS status,
			CASE WHEN ${relistRejected} THEN m.relist_reviewed_at END AS decided_at,
			CASE WHEN ${relistRejected} THEN m.relist_review_note END AS note
		FROM provider_approval_history h
		LEFT JOIN provider_claim c ON h.type = 'branding' AND c.id = h.subject_id AND c.provider_company_id = h.provider_company_id
		LEFT JOIN provider_draft_model m ON h.type = 'relisting' AND m.id = h.subject_id AND m.provider_company_id = h.provider_company_id
		WHERE h.provider_company_id = ${companyId} AND h.status = 'pending'
			${subject ? sql`AND h.type = ${subject.type} AND h.subject_id = ${subject.subjectId}` : sql``}
			AND CASE h.type
				WHEN 'branding' THEN c.pending_branding IS NULL OR ${pendingBranding} IS DISTINCT FROM h.new_value
				WHEN 'relisting' THEN date_trunc('milliseconds', m.relist_requested_at) IS DISTINCT FROM date_trunc('milliseconds', h.requested_at)
				WHEN 'provider_key' THEN NOT EXISTS (
					SELECT 1 FROM provider_claim key_claim WHERE key_claim.provider_company_id = h.provider_company_id
						AND key_claim.provider_id = h.provider_id AND key_claim.pending_provider_key_id = h.subject_id
				)
				ELSE false
			END
	`;
}

export function legacyListingEventId(
	type: "delist" | "relist",
	modelId: string,
	time: Date,
) {
	return `${type}:${modelId}:${time.getTime()}`;
}

export function legacyBrandingEventId(
	companyId: SQL,
	claimId: SQL,
	snapshot: SQL,
) {
	const prefix = sql`('branding:' || ${claimId} || ':' || encode(sha256(convert_to((${snapshot})::text, 'UTF8')), 'hex') || ':')`;
	return sql`${prefix} || (SELECT count(*) FROM provider_approval_history prior
		WHERE prior.provider_company_id = ${companyId} AND prior.type = 'branding' AND prior.subject_id = ${claimId}
			AND starts_with(prior.id, ${prefix}))`;
}

export const pendingLegacyBrandingId = legacyBrandingEventId(
	sql`c.provider_company_id`,
	sql`c.id`,
	pendingBranding,
);
