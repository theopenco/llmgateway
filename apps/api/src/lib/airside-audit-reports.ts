import { createHash } from "node:crypto";

import { HTTPException } from "hono/http-exception";
import { getDocumentProxy } from "unpdf";
import { z } from "zod";

import { and, db, desc, eq, inArray, sql, tables } from "@llmgateway/db";
import {
	AUDIT_REPORT_KINDS,
	AUDIT_REPORT_LABELS,
	AUDITED_CERTIFICATIONS,
	type AuditReportKind,
	MAX_AUDIT_REPORT_BYTES,
	MAX_AUDIT_REPORT_SIZE_LABEL,
	requiredAuditReport,
} from "@llmgateway/shared/airside-audit-reports";

import { hasPdfHeader } from "./file-extract.js";

import type { Context } from "hono";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type AuditReportRow = typeof tables.providerAuditReport.$inferSelect;
type StatedCertifications = Parameters<typeof requiredAuditReport>[1];

/** A report as every listing shows it: without the file itself. */
export type AuditReportMetadata = Omit<AuditReportRow, "content">;

export const AUDIT_REPORT_METADATA = { columns: { content: false } } as const;

export const auditUploadColumns: Pick<
	typeof tables.providerAuditReport,
	"id" | "kind" | "createdAt" | "uploadedBy"
> = {
	id: tables.providerAuditReport.id,
	kind: tables.providerAuditReport.kind,
	createdAt: tables.providerAuditReport.createdAt,
	uploadedBy: tables.providerAuditReport.uploadedBy,
};

const BASE64_BYTES_PER_GROUP = 3;
const BASE64_CHARS_PER_GROUP = 4;
const MAX_AUDIT_REPORT_BASE64_CHARS =
	Math.ceil(MAX_AUDIT_REPORT_BYTES / BASE64_BYTES_PER_GROUP) *
	BASE64_CHARS_PER_GROUP;
const MAX_REPORTS_BODY_BYTES =
	AUDITED_CERTIFICATIONS.length * MAX_AUDIT_REPORT_BASE64_CHARS;
const PROFILE_FIELDS_BYTES = 64 * 1024;

/** Room for one report per certification and the profile saved with them. */
export const MAX_PROFILE_BODY_BYTES =
	MAX_REPORTS_BODY_BYTES + PROFILE_FIELDS_BYTES;

export const AUDIT_REPORT_TOO_LARGE = `A report can be up to ${MAX_AUDIT_REPORT_SIZE_LABEL}.`;

const auditReportUploadSchema = z.object({
	previousReportId: z.string().nullable().optional(),
	previousProfileUpdatedAt: z.iso.datetime().nullable().optional(),
	fileName: z.string().trim().min(1).max(255),
	contentBase64: z
		.string()
		.min(1)
		.max(MAX_AUDIT_REPORT_BASE64_CHARS, AUDIT_REPORT_TOO_LARGE),
});

/** PDFs attached to a profile save, by the statement each one proves. */
export const auditReportUploadsSchema = z
	.object({
		soc2_type1: auditReportUploadSchema,
		soc2_type2: auditReportUploadSchema,
		iso27001: auditReportUploadSchema,
	})
	.partial();

export const auditReportKindSchema = z.enum(AUDIT_REPORT_KINDS);

export const auditReportSchema = z.object({
	id: z.string(),
	kind: auditReportKindSchema,
	fileName: z.string(),
	size: z.number(),
	uploadedAt: z.string(),
});

export const adminAuditReportSchema = auditReportSchema.extend({
	uploadedByEmail: z.string().nullable(),
});

export type AdminAuditReport = z.infer<typeof adminAuditReportSchema>;

export function serializeAuditReport(
	row: Pick<AuditReportRow, "id" | "kind" | "fileName" | "size" | "createdAt">,
) {
	return {
		id: row.id,
		kind: row.kind,
		fileName: row.fileName,
		size: row.size,
		uploadedAt: row.createdAt.toISOString(),
	};
}

/** Every claim's reports with who attached them, for admins. */
export async function adminAuditReportsByClaim(
	claimIds: string[],
): Promise<Map<string, AdminAuditReport[]>> {
	const byClaim = new Map<string, AdminAuditReport[]>();
	if (claimIds.length === 0) {
		return byClaim;
	}
	const report = tables.providerAuditReport;
	const rows = await db
		.select({
			claimId: report.providerClaimId,
			id: report.id,
			kind: report.kind,
			fileName: report.fileName,
			size: report.size,
			createdAt: report.createdAt,
			uploadedByEmail: tables.user.email,
		})
		.from(report)
		.leftJoin(tables.user, eq(tables.user.id, report.uploadedBy))
		.where(inArray(report.providerClaimId, claimIds))
		// SOC 2 before ISO 27001, as on the profile.
		.orderBy(desc(report.kind));
	for (const row of rows) {
		const reports = byClaim.get(row.claimId) ?? [];
		reports.push({
			...serializeAuditReport(row),
			uploadedByEmail: row.uploadedByEmail,
		});
		byClaim.set(row.claimId, reports);
	}
	return byClaim;
}

function requiredReports(profile: StatedCertifications): AuditReportKind[] {
	return AUDITED_CERTIFICATIONS.flatMap(
		(certification) => requiredAuditReport(certification, profile) ?? [],
	);
}

/**
 * Reports missing behind what the carrier states itself. Only claims saved
 * before reports were required can miss any.
 */
export function missingAuditReports(
	declared: StatedCertifications,
	reports: readonly { kind: AuditReportKind }[],
): AuditReportKind[] {
	return requiredReports(declared).filter(
		(kind) => !reports.some((report) => report.kind === kind),
	);
}

function assertNothingMissing([kind]: AuditReportKind[]) {
	if (kind) {
		throw new HTTPException(400, {
			message: `Attach your ${AUDIT_REPORT_LABELS[kind]} to state this certification, or set it later once you have it.`,
		});
	}
}

/** Filing a claim takes no files, so it cannot state a certification. */
export function assertNoAuditedCertifications(
	profile: StatedCertifications | undefined,
) {
	assertNothingMissing(requiredReports(profile ?? {}));
}

interface AttachedReport {
	kind: AuditReportKind;
	previousReportId?: string | null;
	previousProfileUpdatedAt?: string | null;
	fileName: string;
	content: Buffer;
}

/** Decodes the attached files, refusing any a reviewer could not open. */
export async function readAuditReports(
	uploads: z.infer<typeof auditReportUploadsSchema> | undefined,
): Promise<AttachedReport[]> {
	const attached: AttachedReport[] = [];
	for (const kind of AUDIT_REPORT_KINDS) {
		const upload = uploads?.[kind];
		if (upload) {
			const content = Buffer.from(upload.contentBase64, "base64");
			await assertReadablePdf(kind, content);
			attached.push({
				kind,
				fileName: upload.fileName,
				content,
				previousReportId: upload.previousReportId,
				previousProfileUpdatedAt: upload.previousProfileUpdatedAt,
			});
		}
	}
	return attached;
}

async function assertReadablePdf(kind: AuditReportKind, content: Buffer) {
	const label = AUDIT_REPORT_LABELS[kind];
	if (content.length > MAX_AUDIT_REPORT_BYTES) {
		throw new HTTPException(413, { message: AUDIT_REPORT_TOO_LARGE });
	}
	if (!hasPdfHeader(content)) {
		throw new HTTPException(400, {
			message: `The ${label} is not a PDF. Attach the document as a PDF.`,
		});
	}
	try {
		// A copy: pdf.js takes over the buffer it is given.
		const pdf = await getDocumentProxy(new Uint8Array(content), {
			verbosity: 0,
		});
		await pdf.destroy();
	} catch (error) {
		throw new HTTPException(400, {
			message:
				error instanceof Error && error.name === "PasswordException"
					? `The ${label} is password protected. Attach a copy that opens without a password.`
					: `The ${label} could not be opened. Export the PDF again and attach the new file.`,
		});
	}
}

/**
 * Brings a claim's reports in line with the profile being saved: stores the
 * attached ones and deletes those the profile no longer states. Refuses a
 * certification `stated` in this save whose report is neither attached nor on
 * file, and a report for one the profile does not state. The caller holds the
 * claim's row lock.
 */
export async function syncAuditReports(
	tx: Transaction,
	save: {
		claim: Pick<
			typeof tables.providerClaim.$inferSelect,
			"id" | "providerCompanyId" | "providerId" | "profileUpdatedAt"
		>;
		profile: StatedCertifications;
		stated: StatedCertifications;
		attached: AttachedReport[];
		uploadedBy: string;
	},
) {
	const report = tables.providerAuditReport;
	const required = requiredReports(save.profile);
	for (const { kind } of save.attached) {
		if (!required.includes(kind)) {
			throw new HTTPException(409, {
				message: `Your profile does not state the certification your ${AUDIT_REPORT_LABELS[kind]} proves. Reload the page and attach it again.`,
			});
		}
	}
	const onFile = await tx
		.select({
			...auditUploadColumns,
			digest: save.attached.length
				? sql<string>`encode(sha256(${report.content}), 'hex')`
				: sql<null>`NULL`,
		})
		.from(report)
		.where(eq(report.providerClaimId, save.claim.id));
	assertNothingMissing(
		missingAuditReports(save.stated, [...onFile, ...save.attached]),
	);
	// Both SOC 2 types occupy the same slot. A withdrawn report leaves an empty
	// slot again, so older forms without a profile version can only fill it once.
	const sameSlot = (a: AuditReportKind, b: AuditReportKind) =>
		(a === "iso27001") === (b === "iso27001");
	const history = tables.providerApprovalHistory;
	const previousUploads = save.attached.some(
		(file) =>
			!file.previousReportId && file.previousProfileUpdatedAt === undefined,
	)
		? await tx
				.selectDistinct({
					kind: sql<AuditReportKind>`${history.newValue}->>'reportType'`,
				})
				.from(history)
				.where(
					and(
						eq(history.providerCompanyId, save.claim.providerCompanyId),
						eq(history.providerId, save.claim.providerId),
						eq(history.type, "audit_report"),
					),
				)
		: [];
	// A retry after a lost answer must keep the original report and receipt.
	const fresh = save.attached.filter(
		({ kind, content, previousReportId, previousProfileUpdatedAt }) => {
			const prior = onFile.find((row) => sameSlot(row.kind, kind));
			if (
				prior?.kind === kind &&
				prior.uploadedBy === save.uploadedBy &&
				prior.digest === createHash("sha256").update(content).digest("hex")
			) {
				return false;
			}
			const staleEmptySlot =
				!prior &&
				(previousProfileUpdatedAt === undefined
					? previousUploads.some((row) => sameSlot(row.kind, kind))
					: previousProfileUpdatedAt !==
						(save.claim.profileUpdatedAt?.toISOString() ?? null));
			if (
				staleEmptySlot ||
				(previousReportId ?? null) !== (prior?.id ?? null)
			) {
				throw new HTTPException(409, {
					message:
						"The audit report changed. Reload and check the current report before replacing it.",
				});
			}
			return true;
		},
	);
	const removed = onFile.filter(
		({ kind }) =>
			!required.includes(kind) ||
			fresh.some((attached) => attached.kind === kind),
	);
	if (removed.length > 0) {
		await tx.delete(report).where(
			and(
				eq(report.providerClaimId, save.claim.id),
				inArray(
					report.id,
					removed.map(({ id }) => id),
				),
			),
		);
	}
	if (!fresh.length) {
		return { removed, uploaded: [] };
	}
	// This statement starts after the claim lock. Separate consecutive receipts
	// even when their times round to the same millisecond in the JS driver.
	const createdAt = sql`greatest(statement_timestamp() AT TIME ZONE 'UTC',
		(SELECT max(created_at) + interval '1 millisecond' FROM provider_audit_report
		 WHERE provider_claim_id = ${save.claim.id}))`;
	const uploaded = await tx
		.insert(report)
		.values(
			fresh.map(({ kind, fileName, content }) => ({
				providerClaimId: save.claim.id,
				createdAt,
				kind,
				fileName,
				size: content.length,
				content,
				uploadedBy: save.uploadedBy,
			})),
		)
		.returning(auditUploadColumns);
	return { removed, uploaded };
}

const HEADER_UNSAFE_CHARS = /['()*]/g;

/** The PDF for the browser's own viewer, never cached: it is confidential. */
export function auditReportResponse(
	c: Context,
	report: Pick<AuditReportRow, "fileName" | "content">,
) {
	const fileName = encodeURIComponent(report.fileName).replace(
		HEADER_UNSAFE_CHARS,
		(char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
	);
	return c.body(new Uint8Array(report.content), 200, {
		"Content-Type": "application/pdf",
		"Content-Disposition": `inline; filename*=UTF-8''${fileName}`,
		"Cache-Control": "private, no-store",
		"X-Content-Type-Options": "nosniff",
	});
}
