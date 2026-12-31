import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { AirsideError } from "@/lib/airside-errors.js";
import { isAdminAllowlistedEmail } from "@/middleware/admin.js";

import { db, sql } from "@llmgateway/db";

import {
	staleApprovalHistory,
	pendingLegacyBrandingId,
} from "./airside-approval-state.js";

export const approvalHistoryType = z.enum([
	"claim",
	"claim_revocation",
	"listing",
	"price",
	"landing_fee",
	"metadata",
	"branding",
	"delisting",
	"relisting",
	"certification",
	"provider_key",
	"carrier_settings",
	"company_settings",
	"ownership",
	"audit_report",
]);
export const approvalHistoryStatus = z.enum([
	"pending",
	"approved",
	"rejected",
	"withdrawn",
	"revoked",
	"closed",
	"uploaded",
	"superseded",
]);
const dateTime = z.iso.datetime();
/** Postgres has no year zero and takes no endless fractions. */
const queryTime = dateTime
	.max(40)
	.refine((value) => !value.startsWith("0000"), "Invalid year");
const decisionMode = z.enum(["manual", "automatic", "withdrawn"]);
const values = z.record(z.string(), z.unknown()).nullable();

export const approvalHistoryQuery = z.object({
	type: approvalHistoryType.optional(),
	status: approvalHistoryStatus.optional(),
	auditHistory: z.enum(["true", "false"]).optional(),
	from: queryTime.optional(),
	to: queryTime.optional(),
	limit: z.coerce.number().int().min(1).max(100).optional(),
	cursor: z.string().max(512).optional(),
});

export const approvalHistoryItem = z.object({
	id: z.string(),
	type: approvalHistoryType,
	status: approvalHistoryStatus,
	providerId: z.string().nullable(),
	modelName: z.string().nullable(),
	requestedAt: dateTime.nullable(),
	requestedBy: z.string().nullable(),
	// The name of the Airside API key it was filed with.
	requestedApiKey: z.string().nullable(),
	decidedAt: dateTime.nullable(),
	decidedBy: z.string().nullable(),
	decidedApiKey: z.string().nullable(),
	decisionMode: decisionMode.nullable(),
	oldValue: values,
	newValue: values,
	note: z.string().nullable(),
	requestNote: z.string().nullable(),
});

export const approvalHistoryPage = z.object({
	items: z.array(approvalHistoryItem),
	nextCursor: z.string().nullable(),
	recordedSince: dateTime.nullable(),
});

type Item = z.infer<typeof approvalHistoryItem>;
type HistoryRow = Omit<Item, "requestedBy" | "decidedBy" | "decidedApiKey"> & {
	requestedName: string | null;
	requestedEmail: string | null;
	platformRequest: boolean;
	fromModelsEndpoint: boolean;
	withdrawnName: string | null;
	withdrawnEmail: string | null;
	platformWithdrawal: boolean;
	withdrawnApiKey: string | null;
	sortAt: string;
};

const cursorSchema = z.tuple([queryTime, z.string().regex(/^[\w:.-]{1,200}$/)]);

function parseCursor(cursor: string) {
	try {
		return cursorSchema.parse(
			JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")),
		);
	} catch {
		throw new HTTPException(400, { message: "Invalid filing history cursor." });
	}
}

const utc = sql.raw(`'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`);

export async function listAirsideApprovalHistory(
	providerCompanyId: string,
	{
		type,
		status,
		auditHistory,
		from,
		to,
		limit = 30,
		cursor,
	}: z.infer<typeof approvalHistoryQuery> = {},
): Promise<z.infer<typeof approvalHistoryPage>> {
	if (from && to && Date.parse(from) >= Date.parse(to)) {
		throw new AirsideError(
			"invalid_request",
			"`to` must be later than `from`.",
			"The filing period must end after it starts.",
		);
	}
	// Old console tabs and clients with closed enums cannot read the new statuses.
	const includeAudit =
		auditHistory === "true" ||
		type === "audit_report" ||
		status === "uploaded" ||
		status === "superseded";
	const after = cursor ? parseCursor(cursor) : null;
	const [result, coverage] = await Promise.all([
		db.execute<HistoryRow>(sql`
			WITH added AS (
				SELECT h.*, coalesce(stale.status, h.status) AS outcome,
					CASE WHEN stale.id IS NULL THEN h.decided_at END AS outcome_at,
					CASE WHEN stale.id IS NULL THEN h.note END AS outcome_note,
					CASE WHEN stale.status = 'approved' THEN 'manual' ELSE h.decision_mode END AS outcome_mode
				FROM provider_approval_history h
				LEFT JOIN (${staleApprovalHistory(providerCompanyId)}) stale ON stale.id = h.id
				WHERE h.provider_company_id = ${providerCompanyId}
			), history (id, type, status, provider_id, model_name, requested_at, requested_by,
				platform_request, decided_at, decision_mode, old_value, new_value, note, sort_at, withdrawn_by, platform_withdrawal, request_note, from_models_endpoint, requested_key, withdrawn_key) AS (
				SELECT CASE WHEN type = 'claim' THEN 'claim:' || subject_id
						WHEN split_part(id, ':', 1) IN ('price', 'relist', 'delist', 'key', 'branding') THEN id
						ELSE 'history:' || id END,
					type, outcome, provider_id, model_name, requested_at, requested_by,
					requested_by_platform, outcome_at, outcome_mode, old_value, new_value, outcome_note,
					coalesce(requested_at,
						CASE WHEN id LIKE 'branding:%' THEN (SELECT created_at FROM provider_claim
							WHERE provider_claim.id = added.subject_id AND provider_claim.provider_company_id = added.provider_company_id) END,
						decided_at, created_at), withdrawn_by, withdrawn_by_platform, request_note, false, requested_via_api_key_id, withdrawn_via_api_key_id FROM added
				UNION ALL
				SELECT 'price:' || p.id,
					CASE p.kind WHEN 'initial' THEN 'listing' WHEN 'metadata' THEN 'metadata' ELSE 'price' END,
					CASE WHEN p.status = 'rejected' AND (p.carrier_withdrawal IS NOT NULL OR (p.review_note = 'Model delisted' AND p.reviewed_by IS NULL)) THEN 'withdrawn' ELSE p.status END, m.provider_id, m.model_name, p.created_at, CASE WHEN p.requested_by_platform = false THEN p.requested_by END,
					coalesce(p.requested_by_platform, p.auto_approved AND p.requested_by IS NULL), p.reviewed_at,
					CASE WHEN p.status = 'rejected' AND (p.carrier_withdrawal IS NOT NULL OR (p.review_note = 'Model delisted' AND p.reviewed_by IS NULL)) THEN 'withdrawn'
						WHEN p.status = 'approved' AND (p.auto_approved OR p.review_note LIKE 'Auto-approved: region % removed by the carrier'
						OR (p.kind = 'initial' AND p.review_note = 'Imported from the catalogue')) THEN 'automatic'
						WHEN p.status <> 'pending' THEN 'manual' END,
					p.history_old_value,
					CASE WHEN p.kind = 'metadata' THEN p.metadata ELSE jsonb_build_object(
						'inputPrice', p.input_price, 'outputPrice', p.output_price, 'cachedInputPrice', p.cached_input_price,
						'requestPrice', p.request_price, 'regionPrices', p.region_prices) || coalesce(p.metadata, '{}'::jsonb) END,
					CASE WHEN p.status = 'rejected' AND (p.carrier_withdrawal IS NOT NULL OR (p.review_note = 'Model delisted' AND p.reviewed_by IS NULL)) THEN NULL ELSE p.review_note END,
					p.created_at, p.carrier_withdrawal->>'userId', coalesce((p.carrier_withdrawal->>'platform')::boolean, false), p.note,
					coalesce(p.from_models_endpoint, p.auto_approved AND p.requested_by IS NULL AND p.requested_by_platform IS NULL
						AND p.note = ${"Price published on the carrier's /v1/models."}, false),
					p.requested_via_api_key_id, p.carrier_withdrawal->>'apiKeyId'
				FROM provider_price_filing p
				JOIN provider_draft_model m ON m.id = p.draft_model_id AND m.provider_company_id = p.provider_company_id
				WHERE p.provider_company_id = ${providerCompanyId}
				UNION ALL
				SELECT 'fare:' || id, 'landing_fee',
					CASE WHEN status = 'rejected' AND (carrier_withdrawal IS NOT NULL OR (review_note = 'Model delisted' AND reviewed_by IS NULL)) THEN 'withdrawn' ELSE status END, provider_id, model_id, created_at,
					CASE WHEN initiated_by = 'carrier' AND requested_by_platform = false THEN requested_by END,
					initiated_by = 'admin' OR coalesce(requested_by_platform, false), reviewed_at,
					CASE WHEN status = 'rejected' AND (carrier_withdrawal IS NOT NULL OR (review_note = 'Model delisted' AND reviewed_by IS NULL)) THEN 'withdrawn'
						WHEN auto_approved THEN 'automatic' WHEN status <> 'pending' THEN 'manual' END,
					CASE WHEN previous_margin_percent IS NOT NULL OR previous_discount_percent IS NOT NULL
						THEN jsonb_strip_nulls(jsonb_build_object('landingFee', previous_margin_percent::text, 'trafficDiscount', previous_discount_percent::text)) END,
					jsonb_build_object('landingFee', margin_percent::text, 'trafficDiscount', discount_percent::text, 'clearsOverride', clears_override),
					CASE WHEN status = 'rejected' AND (carrier_withdrawal IS NOT NULL OR (review_note = 'Model delisted' AND reviewed_by IS NULL)) THEN NULL ELSE review_note END,
					created_at, carrier_withdrawal->>'userId', coalesce((carrier_withdrawal->>'platform')::boolean, false), NULL, false,
					requested_via_api_key_id, carrier_withdrawal->>'apiKeyId'
				FROM provider_routing_filing WHERE provider_company_id = ${providerCompanyId}
				UNION ALL
				SELECT 'claim:' || id, 'claim',
					CASE WHEN status IN ('active', 'revoked') THEN 'approved' ELSE status END,
					provider_id, NULL, created_at, CASE WHEN requested_by_platform = false THEN claimed_by END,
					coalesce(requested_by_platform, false),
					CASE WHEN status <> 'revoked' THEN reviewed_at END,
					CASE WHEN status <> 'pending' THEN 'manual' END,
					NULL, jsonb_build_object('registration', kind, 'status', 'active'),
					CASE WHEN status <> 'revoked' THEN review_note END, created_at, NULL, false, NULL, false, NULL, NULL
				FROM provider_claim
				WHERE provider_company_id = ${providerCompanyId}
					AND NOT EXISTS (SELECT 1 FROM added a WHERE a.type = 'claim' AND a.subject_id = provider_claim.id)
				UNION ALL
				SELECT 'claim-revoked:' || c.id, 'claim_revocation', 'revoked', c.provider_id, NULL, NULL, NULL, true,
					c.revoked_at, 'manual', jsonb_build_object('status', 'active'), jsonb_build_object('status', 'revoked'),
					NULL, c.revoked_at, NULL, false, NULL, false, NULL, NULL
				FROM provider_claim c WHERE c.provider_company_id = ${providerCompanyId} AND c.revoked_at IS NOT NULL
					AND NOT EXISTS (SELECT 1 FROM added a WHERE a.type = 'claim_revocation' AND a.subject_id = c.id)
				UNION ALL
				SELECT 'history:audit:' || encode(sha256(convert_to(r.id, 'UTF8')), 'hex'), 'audit_report', 'uploaded',
					c.provider_id, NULL, date_trunc('milliseconds', r.created_at), r.uploaded_by, false, NULL, NULL, NULL,
					jsonb_build_object('reportType', r.kind), NULL, r.created_at, NULL, false, NULL, false, NULL, NULL
				FROM provider_audit_report r JOIN provider_claim c ON c.id = r.provider_claim_id
				WHERE c.provider_company_id = ${providerCompanyId}
					AND NOT EXISTS (SELECT 1 FROM added a WHERE a.type = 'audit_report' AND a.subject_id = r.id)
				UNION ALL
				SELECT 'certificate:' || cert.id, 'certification', 'approved', cert.provider_id, NULL,
					upload.requested_at, upload.requested_by, coalesce(upload.requested_by_platform, true),
					cert.issued_at, 'manual', NULL, jsonb_build_object('certificate', cert.certificate_number,
						'expiresAt', to_char(cert.expires_at, ${utc})), NULL, coalesce(upload.requested_at, cert.issued_at), NULL, false, NULL, false, NULL, NULL
				FROM provider_certification cert JOIN provider_claim c ON c.id = cert.provider_claim_id
				LEFT JOIN LATERAL (
					SELECT requested_at, requested_by, requested_by_platform FROM added
					WHERE type = 'audit_report' AND provider_id = cert.provider_id
						AND new_value->>'certificate' = cert.certificate_number
					ORDER BY requested_at DESC, id DESC LIMIT 1
				) upload ON true
				WHERE c.provider_company_id = ${providerCompanyId}
				UNION ALL
				SELECT 'certificate-revoked:' || cert.id, 'certification', ending.status, cert.provider_id, NULL, NULL, NULL, true,
					cert.revoked_at, 'manual', jsonb_build_object('certificate', cert.certificate_number),
					jsonb_build_object('status', ending.status), NULL, cert.revoked_at, NULL, false, NULL, false, NULL, NULL
				FROM provider_certification cert JOIN provider_claim c ON c.id = cert.provider_claim_id
				CROSS JOIN LATERAL (
					SELECT CASE WHEN EXISTS (
						SELECT 1 FROM provider_certification replacement
						JOIN provider_claim next_claim ON next_claim.id = replacement.provider_claim_id
						WHERE next_claim.provider_company_id = c.provider_company_id
							AND replacement.provider_id = cert.provider_id AND replacement.id <> cert.id
							AND replacement.issued_at = cert.revoked_at
							AND cert.revoke_reason = 'Superseded by ' || replacement.certificate_number
					) THEN 'superseded' ELSE 'revoked' END AS status
				) ending
				WHERE c.provider_company_id = ${providerCompanyId} AND cert.revoked_at IS NOT NULL
				UNION ALL
				SELECT 'delist:' || m.id || ':' || floor(extract(epoch FROM m.delisted_at) * 1000)::bigint, 'delisting', 'approved', m.provider_id, m.model_name,
					NULL, NULL, m.delist_reason IS DISTINCT FROM 'removed', m.delisted_at,
					CASE WHEN m.delist_reason = 'removed' THEN 'automatic' ELSE 'manual' END,
					NULL, jsonb_build_object('status', 'delisted'), NULL, m.delisted_at, NULL, false, NULL, false, NULL, NULL
				FROM provider_draft_model m WHERE m.provider_company_id = ${providerCompanyId} AND m.delisted_at IS NOT NULL
					AND NOT EXISTS (SELECT 1 FROM added a WHERE a.type = 'delisting' AND a.subject_id = m.id AND date_trunc('milliseconds', a.decided_at) = date_trunc('milliseconds', m.delisted_at))
				UNION ALL
				SELECT 'relist:' || m.id || ':' || floor(extract(epoch FROM coalesce(m.relist_requested_at, m.relist_reviewed_at)) * 1000)::bigint, 'relisting', CASE WHEN m.relist_requested_at IS NULL THEN 'rejected' ELSE 'pending' END,
					m.provider_id, m.model_name, m.relist_requested_at, NULL, false, m.relist_reviewed_at,
					CASE WHEN m.relist_requested_at IS NULL THEN 'manual' END,
					jsonb_build_object('status', 'delisted'), jsonb_build_object('status', 'active'), m.relist_review_note,
					coalesce(m.relist_requested_at, m.relist_reviewed_at), NULL, false, NULL, false, NULL, NULL
				FROM provider_draft_model m WHERE m.provider_company_id = ${providerCompanyId}
					AND (m.relist_requested_at IS NOT NULL OR m.relist_reviewed_at IS NOT NULL)
					AND NOT EXISTS (SELECT 1 FROM added a WHERE a.type = 'relisting' AND a.subject_id = m.id
						AND ((a.outcome = 'pending' AND date_trunc('milliseconds', a.requested_at) = date_trunc('milliseconds', m.relist_requested_at))
						OR date_trunc('milliseconds', a.outcome_at) = date_trunc('milliseconds', m.relist_reviewed_at)))
				UNION ALL
				SELECT ${pendingLegacyBrandingId}, 'branding', 'pending', c.provider_id, NULL, NULL, NULL, false, NULL, NULL,
					NULL, jsonb_strip_nulls(jsonb_build_object('name', c.pending_branding->>'name',
						'logo', CASE WHEN c.pending_branding ? 'logoUrl' THEN 'Changed' END,
						'icon', CASE WHEN c.pending_branding ? 'iconUrl' THEN 'Changed' END)), NULL, c.created_at, NULL, false, NULL, false, NULL, NULL
				FROM provider_claim c WHERE c.provider_company_id = ${providerCompanyId} AND c.pending_branding IS NOT NULL
					AND NOT EXISTS (SELECT 1 FROM added a WHERE a.type = 'branding' AND a.subject_id = c.id AND a.outcome = 'pending')
				UNION ALL
				SELECT 'key:' || k.id, 'provider_key', 'pending', c.provider_id, NULL, k.created_at, NULL, false, NULL, NULL,
					jsonb_build_object('key', CASE WHEN c.provider_key_id IS NULL THEN 'Not configured' ELSE 'Configured' END),
					jsonb_build_object('key', 'New credential'), NULL, k.created_at, NULL, false, NULL, false, NULL, NULL
				FROM provider_claim c JOIN provider_key k ON k.id = c.pending_provider_key_id
				WHERE c.provider_company_id = ${providerCompanyId}
					AND NOT EXISTS (SELECT 1 FROM added a WHERE a.type = 'provider_key' AND a.subject_id = k.id AND a.outcome = 'pending')
			)
			SELECT h.id, h.type, h.status, h.provider_id AS "providerId", h.model_name AS "modelName",
				to_char(h.requested_at, ${utc}) AS "requestedAt", u.name AS "requestedName", u.email AS "requestedEmail",
				h.platform_request AS "platformRequest", to_char(h.decided_at, ${utc}) AS "decidedAt", h.decision_mode AS "decisionMode",
				h.old_value AS "oldValue", h.new_value AS "newValue", h.note, h.request_note AS "requestNote",
				h.from_models_endpoint AS "fromModelsEndpoint", to_char(date_trunc('milliseconds', h.sort_at), ${utc}) AS "sortAt",
				h.platform_withdrawal AS "platformWithdrawal", w.name AS "withdrawnName", w.email AS "withdrawnEmail",
				rk.name AS "requestedApiKey", wk.name AS "withdrawnApiKey"
			FROM history h LEFT JOIN "user" u ON u.id = h.requested_by LEFT JOIN "user" w ON w.id = h.withdrawn_by
				LEFT JOIN provider_company_api_key rk ON rk.id = h.requested_key AND rk.provider_company_id = ${providerCompanyId}
				LEFT JOIN provider_company_api_key wk ON wk.id = h.withdrawn_key AND wk.provider_company_id = ${providerCompanyId}
			WHERE true
				${includeAudit ? sql`` : sql`AND h.status NOT IN ('uploaded', 'superseded')`}
				${type ? sql`AND h.type = ${type}` : sql``}
				${status ? sql`AND h.status = ${status}` : sql``}
				${from ? sql`AND coalesce(h.requested_at, h.decided_at) >= ${from}::timestamp` : sql``}
				${to ? sql`AND coalesce(h.requested_at, h.decided_at) < ${to}::timestamp` : sql``}
				${after ? sql`AND (date_trunc('milliseconds', h.sort_at), h.id) < (${after[0]}::timestamp, ${after[1]})` : sql``}
			ORDER BY date_trunc('milliseconds', h.sort_at) DESC, h.id DESC LIMIT ${limit + 1}
		`),
		db.execute<{ since: string | null }>(sql`
			SELECT to_char(least(
				(SELECT min(created_at) FROM provider_approval_history WHERE provider_company_id = ${providerCompanyId}),
				(SELECT min(created_at) FROM provider_claim WHERE provider_company_id = ${providerCompanyId} AND requested_by_platform IS NOT NULL),
				(SELECT min(created_at) FROM provider_price_filing WHERE provider_company_id = ${providerCompanyId} AND (history_old_value IS NOT NULL OR (kind = 'initial' AND metadata IS NOT NULL))),
				(SELECT min(created_at) FROM provider_routing_filing WHERE provider_company_id = ${providerCompanyId} AND previous_margin_percent IS NOT NULL)
			), ${utc}) AS since
		`),
	]);
	const page = result.rows.slice(0, limit);
	const last = page.at(-1);
	return {
		items: page.map(
			({
				requestedName,
				requestedEmail,
				platformRequest,
				fromModelsEndpoint,
				withdrawnName,
				withdrawnEmail,
				platformWithdrawal,
				withdrawnApiKey,
				sortAt: _sortAt,
				...item
			}) => ({
				...item,
				requestedBy: fromModelsEndpoint
					? "Carrier’s model endpoint"
					: displayActor(requestedName, requestedEmail, platformRequest),
				decidedBy:
					item.decisionMode === "manual"
						? "LLM Gateway"
						: item.decisionMode === "withdrawn"
							? displayActor(withdrawnName, withdrawnEmail, platformWithdrawal)
							: null,
				decidedApiKey:
					item.decisionMode === "withdrawn" ? withdrawnApiKey : null,
			}),
		),
		nextCursor:
			result.rows.length > limit && last
				? Buffer.from(JSON.stringify([last.sortAt, last.id])).toString(
						"base64url",
					)
				: null,
		recordedSince: coverage.rows[0]?.since ?? null,
	};
}

function displayActor(
	name: string | null,
	email: string | null,
	platform: boolean,
) {
	return platform || (email && isAdminAllowlistedEmail(email))
		? "LLM Gateway"
		: name;
}
