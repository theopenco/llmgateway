import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/index.js";
import { listAirsideApprovalHistory } from "@/lib/airside-approval-history.js";
import { buildPdf } from "@/testing-pdf.js";
import { createTestUser } from "@/testing.js";
import * as discord from "@/utils/discord.js";

import { db, eq, sql, tables } from "@llmgateway/db";

const originalAdminEmails = process.env.ADMIN_FULL_ACCESS_EMAILS;
const originalViewerEmails = process.env.ADMIN_VIEWER_EMAILS;
const CARRIER_ID = "airworthy-spec-carrier";
const COMPANY_ID = "airworthy-spec-company";
const CLAIM_ID = "airworthy-spec-claim";

const COMPLETE_PROFILE = {
	website: "https://airworthy-spec.example",
	privacyPolicyUrl: "https://airworthy-spec.example/privacy",
	termsUrl: "https://airworthy-spec.example/terms",
	legalEntity: "Airworthy Spec B.V.",
	headquarters: "NL",
	apiTraining: false,
	promptLogging: false,
	retentionPeriod: "None",
	gdpr: true,
	soc2: 2,
	iso27001: null,
	hipaa: null,
	profileUpdatedAt: new Date(),
};

interface Carrier {
	claimId: string;
	missingKeys: string[];
	auditReports: { id: string }[];
	certification: {
		id: string;
		certificateNumber: string;
		state: string;
		driftedKeys: string[];
		issuedByEmail: string | null;
	} | null;
	history: { certificateNumber: string; revokeReason: string | null }[];
}

async function clearFixtures() {
	await db
		.delete(tables.providerClaim)
		.where(eq(tables.providerClaim.id, CLAIM_ID));
	await db
		.delete(tables.providerCompany)
		.where(eq(tables.providerCompany.id, COMPANY_ID));
	await db.delete(tables.provider).where(eq(tables.provider.id, CARRIER_ID));
}

describe("Airworthy certification", () => {
	let cookie: string;

	const REVIEWED = {
		legalEntity: COMPLETE_PROFILE.legalEntity,
		headquarters: COMPLETE_PROFILE.headquarters,
		apiTraining: COMPLETE_PROFILE.apiTraining,
		promptLogging: COMPLETE_PROFILE.promptLogging,
		retentionPeriod: COMPLETE_PROFILE.retentionPeriod,
		gdpr: COMPLETE_PROFILE.gdpr,
		soc2: COMPLETE_PROFILE.soc2,
		iso27001: COMPLETE_PROFILE.iso27001,
		hipaa: COMPLETE_PROFILE.hipaa,
	};

	const certify = (
		attested: Record<string, unknown> = REVIEWED,
		auditReportIds?: string[],
		previousCertificateId?: string,
		claimId = CLAIM_ID,
		previousCertificateStatus?: "active" | "revoked",
	) =>
		app.request(`/admin/airside/claims/${claimId}/certification`, {
			method: "POST",
			headers: { Cookie: cookie, "Content-Type": "application/json" },
			body: JSON.stringify({
				reviewNote: "DPA, registry extract and SOC 2 report",
				attested,
				auditReportIds,
				previousCertificateId,
				previousCertificateStatus,
			}),
		});

	const fileReport = async (id: string) => {
		await db
			.delete(tables.providerAuditReport)
			.where(eq(tables.providerAuditReport.providerClaimId, CLAIM_ID));
		await db.insert(tables.providerAuditReport).values({
			id,
			providerClaimId: CLAIM_ID,
			kind: "soc2_type2",
			fileName: `${id}.pdf`,
			size: 4,
			content: Buffer.from("%PDF"),
		});
	};

	const revoke = (id: string) =>
		app.request(`/admin/airside/certifications/${id}/revoke`, {
			method: "POST",
			headers: { Cookie: cookie, "Content-Type": "application/json" },
			body: JSON.stringify({ reason: "Retention claim withdrawn" }),
		});

	const adminCarrier = async () => {
		const response = await app.request("/admin/airside/certifications", {
			headers: { Cookie: cookie },
		});
		expect(response.status).toBe(200);
		const { carriers } = (await response.json()) as { carriers: Carrier[] };
		return carriers.find((carrier) => carrier.claimId === CLAIM_ID);
	};

	const publicCertificate = async () => {
		const response = await app.request("/internal/providers");
		const { providers } = (await response.json()) as {
			providers: {
				id: string;
				airsideCertification: { certificateNumber: string } | null;
			}[];
		};
		return providers.find((provider) => provider.id === CARRIER_ID)
			?.airsideCertification;
	};

	beforeEach(async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "admin@example.com";
		delete process.env.ADMIN_VIEWER_EMAILS;
		cookie = await createTestUser();
		await clearFixtures();
		await db.insert(tables.provider).values({
			id: CARRIER_ID,
			name: "Airworthy Spec Carrier",
			description: "test",
		});
		await db.insert(tables.providerCompany).values({
			id: COMPANY_ID,
			name: "Airworthy Spec Co",
		});
		await db.insert(tables.providerClaim).values({
			id: CLAIM_ID,
			providerCompanyId: COMPANY_ID,
			providerId: CARRIER_ID,
			kind: "custom",
			matchedDomain: "airworthy-spec.example",
			customName: "Airworthy Spec Carrier",
			customBaseUrl: "https://airworthy-spec.example/v1",
			status: "active",
			...COMPLETE_PROFILE,
		});
	});

	afterEach(async () => {
		await clearFixtures();
		process.env.ADMIN_FULL_ACCESS_EMAILS = originalAdminEmails;
		if (originalViewerEmails === undefined) {
			delete process.env.ADMIN_VIEWER_EMAILS;
		} else {
			process.env.ADMIN_VIEWER_EMAILS = originalViewerEmails;
		}
	});

	test("refuses a carrier whose profile leaves a required claim unstated", async () => {
		await db
			.update(tables.providerClaim)
			.set({ headquarters: null, retentionPeriod: null })
			.where(eq(tables.providerClaim.id, CLAIM_ID));

		const response = await certify();
		expect(response.status).toBe(400);
		expect(((await response.json()) as { message: string }).message).toBe(
			"The carrier's profile must state its headquarters and retention period before it can be certified.",
		);
		expect((await adminCarrier())?.missingKeys).toEqual([
			"headquarters",
			"retentionPeriod",
		]);
		expect(await publicCertificate()).toBeNull();
	});

	test("issues a certificate that the provider page shows", async () => {
		const response = await certify();
		expect(response.status).toBe(200);
		const { carrier } = (await response.json()) as { carrier: Carrier };
		expect(carrier.certification).toMatchObject({
			state: "valid",
			driftedKeys: [],
			issuedByEmail: "admin@example.com",
		});
		expect(carrier.certification?.certificateNumber).toMatch(
			/^AW1-\d{4}-[2-9A-HJ-NP-Z]{6}$/,
		);

		expect(await publicCertificate()).toMatchObject({
			certificateNumber: carrier.certification?.certificateNumber,
			attested: { headquarters: "NL", apiTraining: false, soc2: 2 },
		});

		expect((await revoke(carrier.certification!.id)).status).toBe(200);
		const { items } = await listAirsideApprovalHistory(COMPANY_ID, {
			type: "certification",
		});
		expect(items).toHaveLength(2);
		expect(items).toEqual(
			expect.arrayContaining(
				["approved", "revoked"].map((status) =>
					expect.objectContaining({
						status,
						decidedAt: expect.any(String),
						decidedBy: "LLM Gateway",
						requestedAt: null,
						requestedBy: "LLM Gateway",
						note: null,
					}),
				),
			),
		);
		expect(JSON.stringify(items)).not.toMatch(
			/admin@example.com|registry extract|Retention claim withdrawn/,
		);
	});

	test("refuses to certify values the reviewer never saw", async () => {
		await db
			.update(tables.providerClaim)
			.set({ promptLogging: true, iso27001: true })
			.where(eq(tables.providerClaim.id, CLAIM_ID));

		const response = await certify();
		expect(response.status).toBe(409);
		expect(((await response.json()) as { message: string }).message).toBe(
			"The carrier changed its prompt logging policy and ISO 27001 status since you opened the review. Reload and review the new values.",
		);
		expect((await adminCarrier())?.certification).toBeNull();
		expect(await publicCertificate()).toBeNull();
	});

	test("refuses to certify on a report the reviewer never opened", async () => {
		await fileReport("report-2025");
		const [report] = (await adminCarrier())!.auditReports;
		await fileReport("report-2026");

		for (const opened of [[report.id], [], undefined]) {
			const response = await certify(REVIEWED, opened);
			expect(response.status).toBe(409);
			expect(((await response.json()) as { message: string }).message).toBe(
				"The carrier changed its audit reports since you opened the review. Reload and review them again.",
			);
		}
		expect((await adminCarrier())?.certification).toBeNull();
		expect((await certify(REVIEWED, ["report-2026"])).status).toBe(200);
	});

	test("keeps a legacy upload's identity and date on first issue, not on renewal", async () => {
		await fileReport("legacy");
		const uploads = () =>
			listAirsideApprovalHistory(COMPANY_ID, { type: "audit_report" });
		const [before] = (await uploads()).items;
		expect(before).toMatchObject({
			requestedBy: null,
			requestedAt: expect.any(String),
			newValue: { reportType: "soc2_type2" },
		});
		const issued = await certify(REVIEWED, ["legacy"]);
		const { carrier } = (await issued.json()) as { carrier: Carrier };
		expect(
			(await certify(REVIEWED, ["legacy"], carrier.certification!.id)).status,
		).toBe(200);
		expect((await uploads()).items).toMatchObject([
			{ id: before.id, requestedAt: before.requestedAt },
		]);
		const { items } = await listAirsideApprovalHistory(COMPANY_ID, {
			type: "certification",
			status: "approved",
		});
		expect(items).toMatchObject([
			{ requestedAt: null },
			{ requestedAt: before.requestedAt, requestedBy: null },
		]);
	});

	test("only the next review sees a report queued behind issuance", async () => {
		vi.spyOn(discord, "notifyAirsideFiling").mockResolvedValue(undefined);
		await db
			.insert(tables.providerCompanyMember)
			.values({ providerCompanyId: COMPANY_ID, userId: "test-user-id" });
		const running: (Response | Promise<Response>)[] = [];
		const waitForLock = (count: number) =>
			vi.waitUntil(
				async () => {
					const { rows } = await db.execute<{ count: number }>(sql`
						SELECT count(*)::int AS count FROM pg_stat_activity
						WHERE datname = current_database() AND wait_event_type = 'Lock'
					`);
					return rows[0].count >= count;
				},
				{ timeout: 5000 },
			);
		try {
			await db.transaction(async (tx) => {
				await tx
					.select({ id: tables.providerClaim.id })
					.from(tables.providerClaim)
					.where(eq(tables.providerClaim.id, CLAIM_ID))
					.for("update");
				running.push(certify());
				await waitForLock(1);
				process.env.ADMIN_FULL_ACCESS_EMAILS = "";
				running.push(
					app.request(`/airside/claims/${CLAIM_ID}/profile`, {
						method: "PATCH",
						headers: { Cookie: cookie, "Content-Type": "application/json" },
						body: JSON.stringify({
							auditReports: {
								soc2_type2: {
									fileName: "report.pdf",
									contentBase64: buildPdf([["Renewal"]]).toString("base64"),
								},
							},
						}),
					}),
				);
				await waitForLock(2);
			});
			const [issued, uploaded] = await Promise.all(running);
			expect([issued.status, uploaded.status]).toEqual([200, 200]);
			const first = (await issued.json()).carrier.certification;
			const [report] = (await uploaded.json()).claim.auditReports;
			process.env.ADMIN_FULL_ACCESS_EMAILS = "admin@example.com";
			const renewed = await certify(REVIEWED, [report.id], first.id);
			expect(renewed.status).toBe(200);
			const second = (await renewed.json()).carrier.certification;
			process.env.ADMIN_FULL_ACCESS_EMAILS = "";
			const { items } = await listAirsideApprovalHistory(COMPANY_ID, {
				type: "certification",
				status: "approved",
			});
			expect(items).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						id: `certificate:${first.id}`,
						requestedAt: null,
					}),
					expect.objectContaining({
						id: `certificate:${second.id}`,
						requestedBy: "Test User",
						requestedAt: report.uploadedAt.replace("Z", "000Z"),
					}),
				]),
			);
		} finally {
			await Promise.allSettled(running);
			vi.restoreAllMocks();
		}
	}, 15000);

	test("recognizes a replacement after the same company reclaims its provider", async () => {
		expect((await certify()).status).toBe(200);
		const [previous] = await db
			.update(tables.providerClaim)
			.set({ status: "revoked" })
			.where(eq(tables.providerClaim.id, CLAIM_ID))
			.returning();
		const [current] = await db
			.insert(tables.providerClaim)
			.values({ ...previous, id: undefined, status: "active" })
			.returning();
		expect((await certify(REVIEWED, [], undefined, current.id)).status).toBe(
			200,
		);
		expect(
			(await listAirsideApprovalHistory(COMPANY_ID, { status: "superseded" }))
				.items,
		).toHaveLength(1);
	});

	test("hides the stamp once the carrier changes an attested claim", async () => {
		await certify();
		await db
			.update(tables.providerClaim)
			.set({ promptLogging: true })
			.where(eq(tables.providerClaim.id, CLAIM_ID));

		expect(await publicCertificate()).toBeNull();
		expect((await adminCarrier())?.certification).toMatchObject({
			state: "drifted",
			driftedKeys: ["promptLogging"],
		});
	});

	test("keeps a certificate issued before HIPAA could be declared until the carrier declares it", async () => {
		await certify();
		const { hipaa: _hipaa, ...legacyAttested } = REVIEWED;
		await db
			.update(tables.providerCertification)
			.set({ attested: legacyAttested as typeof REVIEWED & { soc2: 2 } })
			.where(eq(tables.providerCertification.providerId, CARRIER_ID));

		expect(await publicCertificate()).toMatchObject({
			attested: { hipaa: null },
		});
		expect((await adminCarrier())?.certification?.state).toBe("valid");

		await db
			.update(tables.providerClaim)
			.set({ hipaa: true })
			.where(eq(tables.providerClaim.id, CLAIM_ID));

		expect(await publicCertificate()).toBeNull();
		expect((await adminCarrier())?.certification).toMatchObject({
			state: "drifted",
			driftedKeys: ["hipaa"],
		});
	});

	test("accepts a review that predates the HIPAA claim unless the carrier has declared it", async () => {
		const { hipaa: _hipaa, ...legacyReview } = REVIEWED;
		await db
			.update(tables.providerClaim)
			.set({ hipaa: true })
			.where(eq(tables.providerClaim.id, CLAIM_ID));
		expect((await certify(legacyReview)).status).toBe(409);

		await db
			.update(tables.providerClaim)
			.set({ hipaa: null })
			.where(eq(tables.providerClaim.id, CLAIM_ID));
		expect((await certify(legacyReview)).status).toBe(200);
	});

	test("hides an expired certificate", async () => {
		await certify();
		await db
			.update(tables.providerCertification)
			.set({ expiresAt: new Date(Date.now() - 1000) })
			.where(eq(tables.providerCertification.providerId, CARRIER_ID));

		expect(await publicCertificate()).toBeNull();
		expect((await adminCarrier())?.certification?.state).toBe("expired");
	});

	test("re-certifying supersedes the previous certificate", async () => {
		const count = () =>
			db.$count(
				tables.providerCertification,
				eq(tables.providerCertification.providerClaimId, CLAIM_ID),
			);
		const first = ((await (await certify()).json()) as { carrier: Carrier })
			.carrier.certification;
		expect((await certify()).status).toBe(409);
		expect(await count()).toBe(1);
		const renew = () => certify(REVIEWED, [], first!.id);
		const second = ((await (await renew()).json()) as { carrier: Carrier })
			.carrier;
		expect((await renew()).status).toBe(409);
		expect(await count()).toBe(2);

		expect(second.certification?.certificateNumber).not.toBe(
			first?.certificateNumber,
		);
		expect(second.history).toEqual([
			expect.objectContaining({
				certificateNumber: first?.certificateNumber,
				revokeReason: `Superseded by ${second.certification?.certificateNumber}`,
			}),
		]);
		const active = await db.query.providerCertification.findMany({
			where: { providerId: { eq: CARRIER_ID }, status: { eq: "active" } },
		});
		expect(active).toHaveLength(1);
		const history = (status: "superseded" | "revoked") =>
			listAirsideApprovalHistory(COMPANY_ID, { type: "certification", status });
		expect((await history("revoked")).items).toEqual([]);
		expect((await history("superseded")).items).toMatchObject([
			{
				id: `certificate-revoked:${first!.id}`,
				oldValue: { certificate: first!.certificateNumber },
				newValue: { status: "superseded" },
				note: null,
			},
		]);
		expect((await revoke(second.certification!.id)).status).toBe(200);
		expect((await history("revoked")).items).toMatchObject([
			{
				oldValue: { certificate: second.certification!.certificateNumber },
				newValue: { status: "revoked" },
			},
		]);
	});

	test("a renewal opened before revocation cannot put the stamp back", async () => {
		await fileReport("unchanged");
		const issued = await certify(REVIEWED, ["unchanged"]);
		const { carrier } = (await issued.json()) as { carrier: Carrier };
		const previous = carrier.certification!.id;
		const renew = () => certify(REVIEWED, ["unchanged"], previous);
		expect((await revoke(previous)).status).toBe(200);
		expect((await renew()).status).toBe(409);
		expect((await adminCarrier())?.certification).toBeNull();
		expect(await publicCertificate()).toBeNull();
		const fresh = await certify(
			REVIEWED,
			["unchanged"],
			previous,
			CLAIM_ID,
			"revoked",
		);
		expect(fresh.status).toBe(200);
		expect((await adminCarrier())?.certification?.id).not.toBe(previous);
	});

	test("rejects a stale review when the newer revoked certificate was issued on a slower clock", async () => {
		expect((await certify()).status).toBe(200);
		const first = (await adminCarrier())!.certification!;
		expect((await revoke(first.id)).status).toBe(200);
		const submitReview = () =>
			certify(REVIEWED, [], first.id, CLAIM_ID, "revoked");

		try {
			vi.setSystemTime(new Date(Date.now() - 60_000));
			expect((await submitReview()).status).toBe(200);
		} finally {
			vi.useRealTimers();
		}
		const second = (await adminCarrier())!.certification!;
		const revoked = await revoke(second.id);
		expect(revoked.status).toBe(200);
		const { carrier } = (await revoked.json()) as { carrier: Carrier };
		const latest = { id: second.id, status: "revoked" };
		expect.soft(carrier.history[0]).toMatchObject(latest);
		expect.soft((await adminCarrier())?.history[0]).toMatchObject(latest);
		expect((await submitReview()).status).toBe(409);
	});

	test("revoking removes the stamp, and a second revoke conflicts", async () => {
		const { carrier } = (await (await certify()).json()) as {
			carrier: Carrier;
		};
		const id = carrier.certification?.id ?? "";

		const response = await revoke(id);
		expect(response.status).toBe(200);
		expect(
			((await response.json()) as { carrier: Carrier }).carrier.certification,
		).toBeNull();
		expect(await publicCertificate()).toBeNull();

		expect((await revoke(id)).status).toBe(409);
	});

	test("read-only admins can list but not certify", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "";
		process.env.ADMIN_VIEWER_EMAILS = "admin@example.com";

		expect(await adminCarrier()).toBeDefined();
		expect((await certify()).status).toBe(403);
		expect(await publicCertificate()).toBeNull();
	});
});
