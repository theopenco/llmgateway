import { HTTPException } from "hono/http-exception";
import { getDocumentProxy } from "unpdf";
import { z } from "zod";

import {
	and,
	db,
	desc,
	eq,
	inArray,
	notInArray,
	tables,
	type cdb,
} from "@llmgateway/db";
import {
	AUDIT_REPORT_KINDS,
	AUDIT_REPORT_LABELS,
	AUDITED_CERTIFICATIONS,
	type AuditedCertification,
	type AuditReportKind,
	MAX_AUDIT_REPORT_BYTES,
	MAX_AUDIT_REPORT_SIZE_LABEL,
	requiredAuditReport,
} from "@llmgateway/shared/airside-audit-reports";

import { hasPdfHeader } from "./file-extract.js";

import type { Context } from "hono";

type CacheTransaction = Parameters<Parameters<typeof cdb.transaction>[0]>[0];
type AuditReportRow = typeof tables.providerAuditReport.$inferSelect;
type StatedCertifications = Parameters<typeof requiredAuditReport>[1];

/** A report as every listing shows it: without the file itself. */
export type AuditReportMetadata = Omit<AuditReportRow, "content">;

export const AUDIT_REPORT_METADATA = { columns: { content: false } } as const;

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
	fileName: z.string().trim().min(1).max(255),
	contentBase64: z
		.string()
		.min(1)
		.max(MAX_AUDIT_REPORT_BASE64_CHARS, AUDIT_REPORT_TOO_LARGE),
});

/** PDFs attached to a profile save, by the certification each one proves. */
export const auditReportUploadsSchema = z.object({
	soc2: auditReportUploadSchema.optional(),
	iso27001: auditReportUploadSchema.optional(),
});

export const auditedCertificationSchema = z.enum(AUDITED_CERTIFICATIONS);

export const auditReportSchema = z.object({
	id: z.string(),
	kind: z.enum(AUDIT_REPORT_KINDS),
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

/**
 * Certifications the carrier states itself without the matching report on
 * file. Only claims saved before reports were required can have any.
 */
export function unprovenCertifications(
	declared: StatedCertifications,
	reports: readonly { kind: AuditReportKind }[],
): AuditedCertification[] {
	return AUDITED_CERTIFICATIONS.filter((certification) => {
		const kind = requiredAuditReport(certification, declared);
		return kind !== null && !reports.some((report) => report.kind === kind);
	});
}

const UNSTATED_MESSAGES: Record<AuditedCertification, string> = {
	soc2: "Set SOC 2 to Type I or Type II to attach its report.",
	iso27001: "Set ISO 27001 to Yes to attach its certificate.",
};

function missingReportError(kind: AuditReportKind) {
	return new HTTPException(400, {
		message: `Attach your ${AUDIT_REPORT_LABELS[kind]} to state this certification, or set it later once you have it.`,
	});
}

/** Filing a claim takes no files, so it cannot state a certification. */
export function assertNoAuditedCertifications(
	profile: StatedCertifications | undefined,
) {
	for (const certification of AUDITED_CERTIFICATIONS) {
		const kind = requiredAuditReport(certification, profile ?? {});
		if (kind) {
			throw missingReportError(kind);
		}
	}
}

export interface AttachedReport {
	fileName: string;
	content: Buffer;
}

async function readPdf(
	fileName: string,
	contentBase64: string,
): Promise<AttachedReport> {
	const content = Buffer.from(contentBase64, "base64");
	if (!hasPdfHeader(content)) {
		throw new HTTPException(400, {
			message: `${fileName} is not a PDF. Attach the document as a PDF.`,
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
					? `${fileName} is password protected. Attach a copy that opens without a password.`
					: `${fileName} could not be opened. Export the PDF again and attach the new file.`,
		});
	}
	return { fileName, content };
}

/** Decodes the attached files, refusing any a reviewer could not open. */
export async function readAuditReports(
	uploads: z.infer<typeof auditReportUploadsSchema> | undefined,
): Promise<Partial<Record<AuditedCertification, AttachedReport>>> {
	const attached: Partial<Record<AuditedCertification, AttachedReport>> = {};
	for (const certification of AUDITED_CERTIFICATIONS) {
		const upload = uploads?.[certification];
		if (upload) {
			attached[certification] = await readPdf(
				upload.fileName,
				upload.contentBase64,
			);
		}
	}
	return attached;
}

/**
 * Brings a claim's reports in line with the profile being saved: stores the
 * attached ones and deletes those the profile no longer states. Refuses a
 * certification `stated` in this save whose report is neither attached nor on
 * file. The caller holds the claim's row lock.
 */
export async function syncAuditReports(
	tx: CacheTransaction,
	save: {
		claimId: string;
		profile: StatedCertifications;
		stated: StatedCertifications;
		attached: Partial<Record<AuditedCertification, AttachedReport>>;
		uploadedBy: string;
	},
): Promise<void> {
	const report = tables.providerAuditReport;
	const onFile = await tx
		.select({ kind: report.kind })
		.from(report)
		.where(eq(report.providerClaimId, save.claimId))
		.$withCache(false);
	const kept: AuditReportKind[] = [];
	const added: (typeof report.$inferInsert)[] = [];
	for (const certification of AUDITED_CERTIFICATIONS) {
		const kind = requiredAuditReport(certification, save.profile);
		const file = save.attached[certification];
		if (file) {
			if (!kind) {
				throw new HTTPException(400, {
					message: UNSTATED_MESSAGES[certification],
				});
			}
			added.push({
				providerClaimId: save.claimId,
				kind,
				fileName: file.fileName,
				size: file.content.length,
				content: file.content,
				uploadedBy: save.uploadedBy,
			});
		} else if (kind && onFile.some((row) => row.kind === kind)) {
			kept.push(kind);
		} else {
			const missing = requiredAuditReport(certification, save.stated);
			if (missing) {
				throw missingReportError(missing);
			}
		}
	}
	if (onFile.length > kept.length) {
		await tx
			.delete(report)
			.where(
				and(
					eq(report.providerClaimId, save.claimId),
					notInArray(report.kind, kept),
				),
			);
	}
	if (added.length > 0) {
		await tx.insert(report).values(added);
	}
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
