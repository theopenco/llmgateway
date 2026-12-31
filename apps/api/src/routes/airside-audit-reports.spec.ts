import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { app } from "@/index.js";
import { buildPdf, LOCKED_PDF_TRAILER } from "@/testing-pdf.js";
import { createTestUser, deleteAll } from "@/testing.js";
import * as discordUtils from "@/utils/discord.js";

import { db, eq, tables } from "@llmgateway/db";

const COMPANY_ID = "audit-report-company";
const CLAIM_ID = "audit-report-claim";
const CARRIER_ID = "audit-report-carrier";

const LINKS = {
	website: "https://audit-report.example",
	privacyPolicyUrl: "https://audit-report.example/privacy",
	termsUrl: "https://audit-report.example/terms",
};

interface Report {
	id: string;
	kind: string;
	fileName: string;
	size: number;
	uploadedAt: string;
}

interface Claim {
	profileUpdatedAt: string | null;
	profile: Record<string, unknown>;
	auditReports: Report[];
	auditReportsMissing: string[];
}

const pdf = (text: string) => buildPdf([[text]]);

function attach(content: Buffer, fileName = "report.pdf") {
	return { fileName, contentBase64: content.toString("base64") };
}

describe("audit reports behind carrier certifications", () => {
	let cookie: string;

	const get = (path: string) =>
		app.request(path, { headers: { Cookie: cookie } });

	const save = (body: Record<string, unknown>) =>
		app.request(`/airside/claims/${CLAIM_ID}/profile`, {
			method: "PATCH",
			headers: { Cookie: cookie, "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});

	const saved = async (body: Record<string, unknown>) => {
		const response = await save(body);
		expect(response.status).toBe(200);
		return ((await response.json()) as { claim: Claim }).claim;
	};

	const refusal = async (body: Record<string, unknown>) => {
		const response = await save(body);
		return {
			status: response.status,
			message: ((await response.json()) as { message: string }).message,
		};
	};

	const listed = async () => {
		const response = await get("/airside/companies");
		const { companies } = (await response.json()) as {
			companies: { claims: Claim[] }[];
		};
		return companies[0].claims[0];
	};

	const setClaim = async (
		values: Partial<typeof tables.providerClaim.$inferInsert>,
	) => {
		await db
			.update(tables.providerClaim)
			.set(values)
			.where(eq(tables.providerClaim.id, CLAIM_ID));
	};

	beforeEach(async () => {
		vi.stubEnv("ADMIN_FULL_ACCESS_EMAILS", "");
		vi.stubEnv("ADMIN_SUPPORT_EMAILS", "");
		vi.stubEnv("ADMIN_VIEWER_EMAILS", "");
		vi.spyOn(discordUtils, "notifyAirsideFiling").mockResolvedValue(undefined);
		cookie = await createTestUser();
		await db
			.insert(tables.providerCompany)
			.values({ id: COMPANY_ID, name: "Audit Report Co" });
		await db.insert(tables.providerCompanyMember).values({
			providerCompanyId: COMPANY_ID,
			userId: "test-user-id",
		});
		await db.insert(tables.providerClaim).values({
			id: CLAIM_ID,
			providerCompanyId: COMPANY_ID,
			providerId: CARRIER_ID,
			kind: "custom",
			matchedDomain: "audit-report.example",
			customName: "Audit Report Carrier",
			customBaseUrl: "https://audit-report.example",
			status: "active",
			...LINKS,
		});
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		await deleteAll();
	});

	it.each([
		[{ soc2: 1 }, "SOC 2 Type I report"],
		[{ soc2: 2 }, "SOC 2 Type II report"],
		[{ iso27001: true }, "ISO 27001 certificate"],
	])("refuses to state %j without its report", async (body, document) => {
		expect(await refusal({ ...body, legalEntity: "Saved GmbH" })).toEqual({
			status: 400,
			message: `Attach your ${document} to state this certification, or set it later once you have it.`,
		});
		const { profile } = await listed();
		expect(profile).toMatchObject({
			legalEntity: null,
			soc2: null,
			iso27001: null,
		});
		expect(discordUtils.notifyAirsideFiling).not.toHaveBeenCalled();
	});

	it("saves everything else, GDPR and HIPAA included, without a report", async () => {
		const claim = await saved({
			gdpr: true,
			hipaa: true,
			soc2: 0,
			iso27001: false,
		});
		expect(claim.profile).toMatchObject({
			gdpr: true,
			hipaa: true,
			soc2: 0,
			iso27001: false,
		});
		expect(claim.auditReports).toEqual([]);
		expect(claim.auditReportsMissing).toEqual([]);
	});

	it("stores a report with the claim it proves and returns it to the crew", async () => {
		const content = pdf("Type II");
		const claim = await saved({
			soc2: 2,
			auditReports: { soc2_type2: attach(content, "SOC 2 (näïve) – it's.pdf") },
		});
		expect(claim.profile.soc2).toBe(2);
		expect(claim.auditReports).toEqual([
			{
				id: expect.any(String),
				kind: "soc2_type2",
				fileName: "SOC 2 (näïve) – it's.pdf",
				size: content.length,
				uploadedAt: expect.any(String),
			},
		]);
		expect(await listed()).toMatchObject({
			auditReports: claim.auditReports,
			auditReportsMissing: [],
		});
		expect(discordUtils.notifyAirsideFiling).toHaveBeenCalledExactlyOnceWith({
			kind: "audit-report",
			id: CLAIM_ID,
			providerId: CARRIER_ID,
			page: "airside-certification",
		});

		const response = await get(
			`/airside/claims/${CLAIM_ID}/audit-reports/${claim.auditReports[0].id}`,
		);
		expect(response.status).toBe(200);
		expect(Buffer.from(await response.arrayBuffer()).equals(content)).toBe(
			true,
		);
		expect(Object.fromEntries(response.headers)).toMatchObject({
			"content-type": "application/pdf",
			"content-disposition":
				"inline; filename*=UTF-8''SOC%202%20%28n%C3%A4%C3%AFve%29%20%E2%80%93%20it%27s.pdf",
			"cache-control": "private, no-store",
			"x-content-type-options": "nosniff",
		});
	});

	it("records only the type, time and sender of each upload, even after replacement or removal", async () => {
		const reports = {
			soc2_type2: attach(pdf("Private audit"), "confidential.pdf"),
			iso27001: attach(pdf("Private certificate")),
		};
		const first = await saved({
			soc2: 2,
			iso27001: true,
			auditReports: reports,
		});
		await saved({ gdpr: true });
		const next = await saved({
			auditReports: {
				iso27001: {
					...attach(pdf("New audit")),
					previousReportId: first.auditReports.find(
						(report) => report.kind === "iso27001",
					)!.id,
				},
			},
		});
		await saved({ soc2: 0, iso27001: false });
		const response = await get(
			`/airside/filings?providerCompanyId=${COMPANY_ID}&type=audit_report`,
		);
		expect(response.status).toBe(200);
		const { items } = await response.json();
		expect(items).toHaveLength(3);
		for (const report of [
			...first.auditReports,
			...next.auditReports.filter((item) => item.kind === "iso27001"),
		]) {
			expect(items).toContainEqual(
				expect.objectContaining({
					status: "uploaded",
					requestedBy: "Test User",
					requestedAt: report.uploadedAt.replace("Z", "000Z"),
					newValue: { reportType: report.kind },
					decidedAt: null,
					decidedBy: null,
				}),
			);
			expect(JSON.stringify(items)).not.toContain(report.id);
		}
		const stored = await db.query.providerApprovalHistory.findMany();
		expect(stored).toHaveLength(3);
		expect(JSON.stringify([stored, items])).not.toMatch(
			/\.pdf|Private|fileName|content|JVBER/,
		);
	});

	it("needs the report of the type that is stated", async () => {
		await saved({
			soc2: 1,
			auditReports: { soc2_type1: attach(pdf("Type I")) },
		});
		expect(await refusal({ soc2: 2 })).toMatchObject({
			status: 400,
			message: expect.stringContaining("SOC 2 Type II report"),
		});
		expect(
			(
				await refusal({
					soc2: 2,
					auditReports: { soc2_type1: attach(pdf("Type I")) },
				})
			).status,
		).toBe(409);
		expect((await listed()).auditReports).toMatchObject([
			{ kind: "soc2_type1" },
		]);
		expect(await db.$count(tables.providerApprovalHistory)).toBe(1);

		const upgraded = await saved({
			soc2: 2,
			auditReports: {
				soc2_type2: {
					...attach(pdf("Type II")),
					previousReportId: (await listed()).auditReports[0].id,
				},
			},
		});
		expect(upgraded.auditReports).toMatchObject([{ kind: "soc2_type2" }]);
	});

	it("keeps the profile and the reports on file when one of two is missing", async () => {
		expect(
			await refusal({
				soc2: 2,
				iso27001: true,
				auditReports: { soc2_type2: attach(pdf("Type II")) },
			}),
		).toMatchObject({
			status: 400,
			message: expect.stringContaining("ISO 27001 certificate"),
		});
		expect(await listed()).toMatchObject({
			profile: { soc2: null, iso27001: null },
			auditReports: [],
		});
	});

	it("keeps one receipt and notification for a retry but replaces a changed PDF", async () => {
		const body = (version: string, previousReportId: string | null) => ({
			iso27001: true,
			auditReports: { iso27001: { ...attach(pdf(version)), previousReportId } },
		});
		const original = body("First", null);
		const [first, retry] = await Promise.all([
			saved(original),
			saved(original),
		]);
		expect(retry.auditReports).toEqual(first.auditReports);
		expect((await saved(original)).auditReports).toEqual(first.auditReports);
		expect(await db.$count(tables.providerApprovalHistory)).toBe(1);
		expect(discordUtils.notifyAirsideFiling).toHaveBeenCalledTimes(1);
		const next = body("Later", first.auditReports[0].id);
		const replacement = await saved(next);
		expect((await saved(next)).auditReports).toEqual(replacement.auditReports);
		expect((await save(original)).status).toBe(409);
		expect((await listed()).auditReports).toEqual(replacement.auditReports);
		expect(replacement.auditReports[0].id).not.toBe(first.auditReports[0].id);
		expect(await db.$count(tables.providerApprovalHistory)).toBe(2);
		expect(discordUtils.notifyAirsideFiling).toHaveBeenCalledTimes(2);
	});

	it("does not let a delayed legacy upload overwrite its replacement", async () => {
		const original = {
			iso27001: true,
			auditReports: { iso27001: attach(pdf("A")) },
		};
		const first = await saved(original);
		const replacement = await saved({
			auditReports: {
				iso27001: {
					...attach(pdf("B")),
					previousReportId: first.auditReports[0].id,
				},
			},
		});
		expect((await save(original)).status).toBe(409);
		expect((await listed()).auditReports).toEqual(replacement.auditReports);
		expect(await db.$count(tables.providerApprovalHistory)).toBe(2);
	});

	it("refuses a first upload replayed after withdrawal, but accepts a fresh submission", async () => {
		const original = {
			iso27001: true,
			auditReports: {
				iso27001: { ...attach(pdf("A")), previousReportId: null },
			},
		};
		await saved(original);
		const withdrawn = await saved({ iso27001: false });
		expect((await save(original)).status).toBe(409);
		expect(await listed()).toMatchObject({
			profile: { iso27001: false },
			auditReports: [],
		});
		expect(await db.$count(tables.providerApprovalHistory)).toBe(1);
		const refreshed = {
			iso27001: true,
			auditReports: {
				iso27001: {
					...original.auditReports.iso27001,
					previousProfileUpdatedAt: withdrawn.profileUpdatedAt,
				},
			},
		};
		expect((await saved(refreshed)).auditReports).toHaveLength(1);
		await saved({ iso27001: false });
		expect((await save(refreshed)).status).toBe(409);
	});

	it("replaces a report without touching the profile", async () => {
		const first = await saved({
			iso27001: true,
			auditReports: { iso27001: attach(pdf("2025"), "2025.pdf") },
		});
		const { profileUpdatedAt } = (await db.query.providerClaim.findFirst({
			where: { id: { eq: CLAIM_ID } },
		}))!;
		const renewed = await saved({
			auditReports: {
				iso27001: {
					...attach(pdf("2026"), "2026.pdf"),
					previousReportId: first.auditReports[0].id,
				},
			},
		});
		expect(renewed.auditReports).toMatchObject([
			{ kind: "iso27001", fileName: "2026.pdf" },
		]);
		expect(
			(await db.query.providerClaim.findFirst({
				where: { id: { eq: CLAIM_ID } },
			}))!.profileUpdatedAt,
		).toEqual(profileUpdatedAt);
		const old = await get(
			`/airside/claims/${CLAIM_ID}/audit-reports/${first.auditReports[0].id}`,
		);
		expect(old.status).toBe(404);
	});

	it("deletes only the report of a certification that is no longer stated", async () => {
		await saved({
			soc2: 2,
			iso27001: true,
			auditReports: {
				soc2_type2: attach(pdf("Type II")),
				iso27001: attach(pdf("ISO")),
			},
		});
		const kept = await saved({ statusPageUrl: "https://status.example" });
		expect(kept.auditReports).toHaveLength(2);

		const claim = await saved({ soc2: 0 });
		expect(claim.auditReports).toMatchObject([{ kind: "iso27001" }]);
		expect(await db.$count(tables.providerAuditReport)).toBe(1);
		await saved({ iso27001: null });
		expect(await db.$count(tables.providerAuditReport)).toBe(0);
	});

	it("never leaves a certification without its report when two saves race", async () => {
		for (let round = 0; round < 5; round++) {
			await saved({
				soc2: 2,
				auditReports: {
					soc2_type2: {
						...attach(pdf("Type II")),
						previousProfileUpdatedAt: (await listed()).profileUpdatedAt,
					},
				},
			});
			const [withdrawn] = await Promise.all([
				save({ soc2: 0 }),
				save({ soc2: 2 }),
			]);
			expect(withdrawn.status).toBe(200);
			expect(await listed()).toMatchObject({
				profile: { soc2: 0 },
				auditReports: [],
				auditReportsMissing: [],
			});
		}
	});

	it("refuses a report for a certification the profile does not state", async () => {
		expect(
			await refusal({
				iso27001: false,
				auditReports: { iso27001: attach(pdf("ISO")) },
			}),
		).toEqual({
			status: 409,
			message:
				"Your profile does not state the certification your ISO 27001 certificate proves. Reload the page and attach it again.",
		});

		// Renewed in a tab opened before a teammate moved to Type II.
		const { auditReports } = await saved({
			soc2: 2,
			auditReports: { soc2_type2: attach(pdf("Type II")) },
		});
		expect(
			(
				await refusal({
					auditReports: { soc2_type1: attach(pdf("Type I, renewed")) },
				})
			).status,
		).toBe(409);
		expect((await listed()).auditReports).toEqual(auditReports);
	});

	it.each([
		["is not a PDF", Buffer.from("<html>report</html>")],
		["could not be opened", Buffer.from("%PDF-1.4 without a document")],
		["is password protected", buildPdf([["locked"]], LOCKED_PDF_TRAILER)],
	])("refuses a file a reviewer cannot read: %s", async (reason, content) => {
		const error = await refusal({
			iso27001: true,
			auditReports: { iso27001: attach(content, "confidential.pdf") },
		});
		expect(error.status).toBe(400);
		expect(error.message).toContain(`ISO 27001 certificate ${reason}`);
		expect(error.message).not.toContain("confidential.pdf");
		expect((await listed()).profile.iso27001).toBeNull();
	});

	it("takes a report at the size limit and refuses a larger one", async () => {
		const small = pdf("ISO");
		const padded = (size: number) =>
			attach(Buffer.concat([small, Buffer.alloc(size - small.length, "\n")]));
		const claim = await saved({
			iso27001: true,
			auditReports: { iso27001: padded(10_000_000) },
		});
		expect(claim.auditReports[0].size).toBe(10_000_000);
		const tooLarge = { status: 413, message: "A report can be up to 10 MB." };
		expect(
			await refusal({ auditReports: { iso27001: padded(10_000_001) } }),
		).toEqual(tooLarge);
		expect(
			(await save({ auditReports: { iso27001: padded(10_000_003) } })).status,
		).toBe(400);
		expect(
			await refusal({
				auditReports: {
					soc2_type2: padded(11_000_000),
					iso27001: padded(11_000_000),
				},
			}),
		).toEqual(tooLarge);
	});

	it("flags certifications stated before reports were required, without blocking edits", async () => {
		await setClaim({ soc2: 2, iso27001: true });
		expect(await listed()).toMatchObject({
			auditReports: [],
			auditReportsMissing: ["soc2_type2", "iso27001"],
		});
		const edited = await saved({ statusPageUrl: "https://status.example" });
		expect(edited).toMatchObject({
			profile: { soc2: 2, iso27001: true },
			auditReportsMissing: ["soc2_type2", "iso27001"],
		});
		const attached = await saved({
			auditReports: { soc2_type2: attach(pdf("Type II")) },
		});
		expect(attached).toMatchObject({
			auditReports: [{ kind: "soc2_type2" }],
			auditReportsMissing: ["iso27001"],
		});
	});

	it("asks nothing for a certification LLM Gateway reviewed, and accepts its report", async () => {
		await setClaim({ kind: "catalogue", providerId: "mistral" });
		expect(await listed()).toMatchObject({
			profile: { soc2: 2, iso27001: true },
			auditReportsMissing: [],
		});
		const attached = await saved({
			auditReports: { soc2_type2: attach(pdf("Type II")) },
		});
		expect(attached.auditReports).toMatchObject([{ kind: "soc2_type2" }]);

		// Declaring another value and going back to the reviewed one.
		expect((await saved({ soc2: 0 })).auditReports).toEqual([]);
		expect((await refusal({ soc2: 2 })).status).toBe(400);
		expect(await saved({ soc2: null })).toMatchObject({
			profile: { soc2: 2 },
			auditReports: [],
			auditReportsMissing: [],
		});
	});

	it("files no claim or registration that already states a certification", async () => {
		await deleteAll();
		cookie = await createTestUser();
		await db
			.update(tables.user)
			.set({ email: "ops@mistral.ai" })
			.where(eq(tables.user.id, "test-user-id"));
		const post = (path: string, body: unknown) =>
			app.request(path, {
				method: "POST",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify(body),
			});
		const created = await post("/airside/companies", {
			name: "Mistral Ops",
			acceptTerms: true,
		});
		const { company } = (await created.json()) as { company: { id: string } };
		const claimed = await post("/airside/claims", {
			providerCompanyId: company.id,
			providerId: "mistral",
			profile: { iso27001: true },
		});
		expect(claimed.status).toBe(400);
		const registered = await post("/airside/carriers", {
			providerCompanyId: company.id,
			providerId: "mistral-labs",
			name: "Mistral Labs",
			baseUrl: "https://labs.mistral.ai",
			profile: { ...LINKS, soc2: 2 },
		});
		expect(registered.status).toBe(400);
		expect(await db.$count(tables.providerClaim)).toBe(0);
	});

	it("shows a report to nobody outside the crew and full-access admins", async () => {
		const { auditReports } = await saved({
			soc2: 2,
			auditReports: { soc2_type2: attach(pdf("Type II"), "type-2.pdf") },
		});
		const crewPath = `/airside/claims/${CLAIM_ID}/audit-reports/${auditReports[0].id}`;
		const adminPath = `/admin/airside/audit-reports/${auditReports[0].id}`;

		expect((await app.request(crewPath)).status).toBe(401);
		expect((await app.request(adminPath)).status).toBe(401);
		expect((await get(adminPath)).status).toBe(403);

		await db
			.delete(tables.providerCompanyMember)
			.where(eq(tables.providerCompanyMember.userId, "test-user-id"));
		expect((await get(crewPath)).status).toBe(404);
		expect(
			(
				await get(
					`/airside/filings?providerCompanyId=${COMPANY_ID}&type=audit_report`,
				)
			).status,
		).toBe(404);

		for (const role of ["SUPPORT", "VIEWER"]) {
			vi.stubEnv(`ADMIN_${role}_EMAILS`, "admin@example.com");
			expect((await get(adminPath)).status).toBe(403);
			const listing = await get("/admin/airside/certifications");
			expect(await listing.json()).toMatchObject({
				carriers: [
					{
						auditReports: [
							{
								id: auditReports[0].id,
								kind: "soc2_type2",
								fileName: "type-2.pdf",
								uploadedByEmail: "admin@example.com",
							},
						],
						auditReportsMissing: [],
					},
				],
			});
			vi.stubEnv(`ADMIN_${role}_EMAILS`, "");
		}

		vi.stubEnv("ADMIN_FULL_ACCESS_EMAILS", "admin@example.com");
		const opened = await get(adminPath);
		expect(opened.status).toBe(200);
		expect(opened.headers.get("content-type")).toBe("application/pdf");
		expect(Buffer.from(await opened.arrayBuffer()).equals(pdf("Type II"))).toBe(
			true,
		);
		expect((await get("/admin/airside/audit-reports/unknown")).status).toBe(
			404,
		);
	});

	it("lists a pending claim's reports in the review queue", async () => {
		await setClaim({ status: "pending" });
		await saved({
			iso27001: true,
			auditReports: { iso27001: attach(pdf("ISO"), "iso.pdf") },
		});
		expect(discordUtils.notifyAirsideFiling).toHaveBeenLastCalledWith(
			expect.objectContaining({ page: "airside-filings" }),
		);
		vi.stubEnv("ADMIN_FULL_ACCESS_EMAILS", "admin@example.com");
		const queue = await get("/admin/airside/claims?status=pending");
		const text = await queue.text();
		expect(JSON.parse(text)).toMatchObject({
			claims: [
				{
					id: CLAIM_ID,
					auditReports: [{ kind: "iso27001", fileName: "iso.pdf" }],
					auditReportsMissing: [],
				},
			],
		});
		expect(text).not.toContain("content");

		await db.delete(tables.providerAuditReport);
		const overdue = await get("/admin/airside/claims?status=pending");
		expect(await overdue.json()).toMatchObject({
			claims: [{ auditReports: [], auditReportsMissing: ["iso27001"] }],
		});
	});
});
