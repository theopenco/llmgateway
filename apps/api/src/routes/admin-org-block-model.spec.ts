/**
 * Model-based check of organization blocks and the child-safety review queue.
 * Seeded random sequences of operations run through the real admin routes,
 * review functions and backfill script over one owner with three
 * organizations and shared members, some steps made as main made them (no
 * block records). After every step the invariants below are checked against
 * a small model of which admin blocks are in force; after the sequence the
 * review queue and the admin routes must lead every organization back out.
 *
 * Invariants (names appear in failures):
 * - status: an organization is blocked exactly when an admin block of it is
 *   in force or a review case holds a suspension of it.
 * - orphan-suspension: no suspension state without a case holding it.
 * - refused-without-hold: "restore it from the review queue" only while a
 *   case holds a suspension.
 * - owner-restricted: the owner of a suspended organization stays restricted.
 * - held-member: a member of an organization a block (not a disable) holds
 *   stays deactivated.
 * - manual-member: a member deactivated for another reason keeps that status
 *   and reason (main's own block relabelled every member, so not after one).
 * - customer-visible: visible reasons are the fixed customer texts; no
 *   internal comment or category in the customer audit log.
 * - sign-in-retained: every successful sign-in's address is recorded.
 * - route-out: the queue and the admin routes return everything to active.
 *
 * BLOCK_MODEL_SEED and BLOCK_MODEL_SEQUENCES override the defaults.
 * BLOCK_MODEL_REPORT=<file> collects the first violation of every sequence
 * into that file instead of failing at the first.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import {
	and,
	db,
	decideChildSafetyReviewCase,
	eq,
	findChildSafetyRestriction,
	inArray,
	isNull,
	openChildSafetyReviewCase,
	tables,
} from "@llmgateway/db";
import { ACCOUNT_BLOCK_REASONS } from "@llmgateway/shared/account-block";
import { CHILD_SAFETY_REVIEW_BLOCK_REASON } from "@llmgateway/shared/child-safety-review";

import type * as PaymentsModule from "@/routes/payments.js";

const stripeMock = vi.hoisted(() => ({
	subscriptions: { cancel: vi.fn() },
}));

vi.mock("@/routes/payments.js", async (importOriginal) => {
	const original = await importOriginal<typeof PaymentsModule>();
	return { ...original, getStripe: () => stripeMock };
});

const SEED = Number(process.env.BLOCK_MODEL_SEED ?? 20261221);
const SEQUENCES = Number(process.env.BLOCK_MODEL_SEQUENCES ?? 200);
const REPORT = process.env.BLOCK_MODEL_REPORT;

const PASSWORD = "admin@example.com1A";
const MARKER = "INTERNAL-ONLY-model-5e1d";
const UNBLOCK_MARKER = "INTERNAL-ONLY-model-unblock-8a0c";
const DISPUTE = "A payment dispute on this account";
const REASONS: readonly string[] = ACCOUNT_BLOCK_REASONS;
const SCRIPTS_DIR = resolve("packages/scripts");
const BURST = 60;

type OrgKey = "A" | "B" | "S";
type UserKey = "O" | "M" | "Q";
const ORG_KEYS: OrgKey[] = ["A", "B", "S"];
// O owns A and S; M owns B and is a member of A; Q, deactivated for another
// reason, is a member of A and B. Blocking A blocks B and S with it.
type Role = NonNullable<(typeof tables.userOrganization.$inferInsert)["role"]>;
const MEMBERSHIPS: [UserKey, OrgKey, Role][] = [
	["O", "A", "owner"],
	["M", "A", "developer"],
	["Q", "A", "developer"],
	["M", "B", "owner"],
	["Q", "B", "developer"],
	["O", "S", "owner"],
];
const OWNER: Record<OrgKey, UserKey> = { A: "O", B: "M", S: "O" };

interface Ctx {
	p: string;
	rand: () => number;
	/** Admin blocks in force: "own", "disable" or "cascade:<parent>". */
	tokens: Record<OrgKey, Set<string>>;
	qTouchedByMain: boolean;
	log: string[];
	last?: { org?: OrgKey; status: number; message: string };
}

interface Violation {
	invariant: string;
	detail: string;
}

let cookie: string;
let burstNo = 0;
let tmp: string;

function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function pick<T>(ctx: Ctx, items: readonly T[]): T {
	return items[Math.floor(ctx.rand() * items.length)]!;
}

const orgId = (ctx: Ctx, key: OrgKey) => `${ctx.p}-${key}`;
const userId = (ctx: Ctx, key: UserKey) => `${ctx.p}-${key.toLowerCase()}`;

async function setUp(ctx: Ctx) {
	const admin = await db.query.account.findFirst({
		where: { id: { eq: "test-account-id" } },
		columns: { password: true },
	});
	await db.insert(tables.organization).values(
		ORG_KEYS.map((key) => ({
			id: orgId(ctx, key),
			name: `Org ${orgId(ctx, key)}`,
			billingEmail: `${orgId(ctx, key)}@block-model.test`,
			credits: "0",
		})),
	);
	for (const key of ["O", "M", "Q"] as const) {
		const id = userId(ctx, key);
		await db.insert(tables.user).values({
			id,
			name: id,
			email: `${id}@block-model.test`,
			emailVerified: true,
			...(key === "Q" ? { status: "deactivated", blockReason: DISPUTE } : {}),
		});
		await db.insert(tables.account).values({
			id: `${id}-account`,
			providerId: "credential",
			accountId: id,
			userId: id,
			password: admin!.password,
		});
	}
	await db.insert(tables.userOrganization).values(
		MEMBERSHIPS.map(([user, org, role]) => ({
			userId: userId(ctx, user),
			organizationId: orgId(ctx, org),
			role,
		})),
	);
}

async function adminRequest(
	ctx: Ctx,
	org: OrgKey,
	path: string,
	method: string,
	body: Record<string, unknown>,
): Promise<number> {
	const res = await app.request(
		`/admin/organizations/${orgId(ctx, org)}${path}`,
		{
			method,
			headers: { Cookie: cookie, "Content-Type": "application/json" },
			body: JSON.stringify(body),
		},
	);
	const text = await res.text();
	let message = text;
	try {
		message = (JSON.parse(text) as { message?: string }).message ?? text;
	} catch {
		// Not JSON; keep the text.
	}
	ctx.last = { org, status: res.status, message };
	return res.status;
}

function lift(ctx: Ctx, org: OrgKey) {
	ctx.tokens[org].clear();
	for (const key of ORG_KEYS) {
		ctx.tokens[key].delete(`cascade:${org}`);
	}
}

/** Organizations an open block of `org` cascaded to. */
async function cascadedFrom(ctx: Ctx, org: OrgKey): Promise<OrgKey[]> {
	const b = tables.organizationBlock;
	const own = await db
		.select({ id: b.id })
		.from(b)
		.where(and(eq(b.organizationId, orgId(ctx, org)), isNull(b.unblockedAt)));
	if (own.length === 0) {
		return [];
	}
	const children = await db
		.select({ organizationId: b.organizationId })
		.from(b)
		.where(
			and(
				inArray(
					b.parentBlockId,
					own.map((row) => row.id),
				),
				isNull(b.unblockedAt),
			),
		);
	return ORG_KEYS.filter((key) =>
		children.some((row) => row.organizationId === orgId(ctx, key)),
	);
}

async function block(ctx: Ctx, org: OrgKey) {
	const status = await adminRequest(ctx, org, "/block", "POST", {
		category: "content_policy",
		internalComment: MARKER,
	});
	if (status === 200) {
		ctx.tokens[org].add("own");
		for (const child of await cascadedFrom(ctx, org)) {
			ctx.tokens[child].add(`cascade:${org}`);
		}
	}
	return status;
}

async function unblock(ctx: Ctx, org: OrgKey, keep: boolean) {
	const status = await adminRequest(ctx, org, "/unblock", "POST", {
		internalComment: UNBLOCK_MARKER,
		...(keep ? { keepHeldMembers: true } : {}),
	});
	if (status === 200) {
		lift(ctx, org);
	}
	return status;
}

async function restoreMembers(ctx: Ctx, org: OrgKey, keep: boolean) {
	return await adminRequest(ctx, org, "/restore-members", "POST", {
		internalComment: UNBLOCK_MARKER,
		...(keep ? { keepHeldMembers: true } : {}),
	});
}

/** An organization with a case in that state, if any. */
async function orgWithCase(
	ctx: Ctx,
	status: "open" | "suspended",
): Promise<OrgKey> {
	const withCase: OrgKey[] = [];
	for (const key of ORG_KEYS) {
		if (await decidableCase(ctx, key, status)) {
			withCase.push(key);
		}
	}
	return pick(ctx, withCase.length ? withCase : ORG_KEYS);
}

/** The organization's case in a state a reviewer can decide. */
async function decidableCase(
	ctx: Ctx,
	org: OrgKey,
	status: "open" | "suspended",
) {
	const [row] = await db
		.select({ id: tables.childSafetyReviewCase.id })
		.from(tables.childSafetyReviewCase)
		.where(
			and(
				eq(tables.childSafetyReviewCase.organizationId, orgId(ctx, org)),
				eq(tables.childSafetyReviewCase.status, status),
			),
		)
		.limit(1);
	return row?.id;
}

async function decide(
	ctx: Ctx,
	org: OrgKey,
	decision: "suspend" | "dismiss" | "restore",
) {
	const caseId = await decidableCase(
		ctx,
		org,
		decision === "restore" ? "suspended" : "open",
	);
	if (!caseId) {
		return "no case";
	}
	ctx.last = undefined;
	await decideChildSafetyReviewCase(
		caseId,
		decision,
		{ userId: "test-user-id", email: "admin@example.com" },
		null,
	);
	return "decided";
}

async function openCase(ctx: Ctx, org: OrgKey, autoSuspend: boolean) {
	ctx.last = undefined;
	const opened = await openChildSafetyReviewCase(
		{
			organizationId: orgId(ctx, org),
			source: "content_filter",
			trigger: "minors_and_csam",
			requestId: `req-${ctx.p}-${ctx.log.length}`,
			score: 0.99,
		},
		autoSuspend ? { autoSuspend: true } : {},
	);
	return opened.suspended ? "suspended" : "review only";
}

async function deleteRecords(organizationIds: string[]) {
	await db
		.delete(tables.organizationBlock)
		.where(inArray(tables.organizationBlock.organizationId, organizationIds));
}

/** Main's block: the route, then main's unconditional writes and no records. */
async function blockOnMain(ctx: Ctx, org: OrgKey) {
	const status = await adminRequest(ctx, org, "/block", "POST", {
		category: "content_policy",
		internalComment: MARKER,
	});
	if (status !== 200) {
		return status;
	}
	const children = await cascadedFrom(ctx, org);
	const blocked = [org, ...children];
	await deleteRecords(blocked.map((key) => orgId(ctx, key)));
	await db
		.update(tables.organization)
		.set({ status: "deleted", blockReason: REASONS[0] })
		.where(
			inArray(
				tables.organization.id,
				blocked.map((key) => orgId(ctx, key)),
			),
		);
	const members = MEMBERSHIPS.filter(([, o]) => o === org).map(([u]) => u);
	await db
		.update(tables.user)
		.set({ status: "deactivated", blockReason: REASONS[0] })
		.where(
			inArray(
				tables.user.id,
				members.map((key) => userId(ctx, key)),
			),
		);
	if (members.includes("Q")) {
		ctx.qTouchedByMain = true;
	}
	ctx.tokens[org].add("own");
	for (const child of children) {
		ctx.tokens[child].add(`cascade:${org}`);
	}
	return status;
}

/** Main's re-enable: the organization only; its audit entry may be lost. */
async function reenableOnMain(ctx: Ctx, org: OrgKey, audited: boolean) {
	const [row] = await db
		.select({ status: tables.organization.status })
		.from(tables.organization)
		.where(eq(tables.organization.id, orgId(ctx, org)));
	if ((row?.status ?? "active") === "active" || (await holds(ctx, org))) {
		return "skipped";
	}
	await db
		.update(tables.organization)
		.set({ status: "active", blockReason: null })
		.where(eq(tables.organization.id, orgId(ctx, org)));
	if (audited) {
		await db.insert(tables.auditLog).values({
			organizationId: orgId(ctx, org),
			userId: "test-user-id",
			action: "organization.update",
			resourceType: "organization",
			resourceId: orgId(ctx, org),
			metadata: { previousStatus: "deleted", newStatus: "active" },
		});
	}
	ctx.tokens[org].clear();
	return audited ? "audited" : "no audit entry";
}

function backfill(ctx: Ctx) {
	ctx.last = undefined;
	const input = join(tmp, `${ctx.p}.json`);
	writeFileSync(
		input,
		JSON.stringify(
			ORG_KEYS.map((key) => ({
				organizationId: orgId(ctx, key),
				category: "content_policy",
				internalComment: MARKER,
			})),
		),
	);
	try {
		execFileSync(
			resolve(SCRIPTS_DIR, "node_modules/.bin/tsx"),
			["src/backfill-block-notes.ts", "--input", input, "--apply"],
			{ cwd: SCRIPTS_DIR, env: process.env, stdio: "pipe" },
		);
		return "applied";
	} catch {
		return "refused";
	}
}

/** Parallel sign-ins of an active member from distinct addresses. */
async function signInBurst(ctx: Ctx): Promise<Violation[]> {
	const users = await db.query.user.findMany({
		where: { id: { in: [userId(ctx, "O"), userId(ctx, "M")] } },
		columns: { id: true, status: true },
	});
	const active = users.find((u) => u.status === "active");
	ctx.log.push(`sign-in burst ${active ? active.id : "skipped"}`);
	if (!active) {
		return [];
	}
	burstNo += 1;
	const ips = Array.from(
		{ length: BURST },
		(_, i) => `198.18.${burstNo % 250}.${i + 1}`,
	);
	const results = await Promise.all(
		ips.map(
			async (ip) =>
				await app.request("/auth/sign-in/email", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"X-Forwarded-For": ip,
					},
					body: JSON.stringify({
						email: `${active.id}@block-model.test`,
						password: PASSWORD,
					}),
				}),
		),
	);
	const signedIn = ips.filter((_, i) => results[i]!.status === 200);
	let recorded = 0;
	for (let attempt = 0; attempt < 50; attempt++) {
		const rows = await db
			.select({ ip: tables.signInRecord.ipAddress })
			.from(tables.signInRecord)
			.where(
				and(
					eq(tables.signInRecord.userId, active.id),
					inArray(tables.signInRecord.ipAddress, signedIn),
				),
			);
		recorded = rows.length;
		if (recorded >= signedIn.length) {
			return [];
		}
		await new Promise((r) => setTimeout(r, 100));
	}
	return [
		{
			invariant: "sign-in-retained",
			detail: `${signedIn.length - recorded} of ${signedIn.length} sign-in addresses not recorded`,
		},
	];
}

async function holds(ctx: Ctx, org: OrgKey): Promise<boolean> {
	const c = tables.childSafetyReviewCase;
	const rows = await db
		.select({ status: c.status, suspendedAt: c.suspendedAt })
		.from(c)
		.where(eq(c.organizationId, orgId(ctx, org)));
	return rows.some(
		(row) =>
			row.status === "suspended" ||
			(row.status === "open" && row.suspendedAt !== null),
	);
}

const DEACTIVATING = (token: string) =>
	token === "own" || token.startsWith("cascade:");

async function check(ctx: Ctx): Promise<Violation[]> {
	const violations: Violation[] = [];
	const add = (invariant: string, detail: string) =>
		violations.push({ invariant, detail });
	const orgs = await db.query.organization.findMany({
		where: { id: { in: ORG_KEYS.map((key) => orgId(ctx, key)) } },
		columns: { id: true, status: true, blockReason: true },
	});
	const users = await db.query.user.findMany({
		where: {
			id: { in: (["O", "M", "Q"] as const).map((k) => userId(ctx, k)) },
		},
		columns: { id: true, status: true, blockReason: true },
	});
	const userOf = (key: UserKey) =>
		users.find((u) => u.id === userId(ctx, key))!;
	const held: Record<OrgKey, boolean> = { A: false, B: false, S: false };
	for (const key of ORG_KEYS) {
		const org = orgs.find((o) => o.id === orgId(ctx, key))!;
		held[key] = await holds(ctx, key);
		const blocked = (org.status ?? "active") !== "active";
		const expected = ctx.tokens[key].size > 0 || held[key];
		const state = `${key} ${org.status}/${org.blockReason}, blocks [${[...ctx.tokens[key]].join(",")}], case holds ${held[key]}`;
		if (
			!held[key] &&
			org.status === "inactive" &&
			org.blockReason === CHILD_SAFETY_REVIEW_BLOCK_REASON
		) {
			add("orphan-suspension", state);
		} else if (blocked !== expected) {
			add("status", state);
		}
		if (
			org.blockReason !== null &&
			org.blockReason !== CHILD_SAFETY_REVIEW_BLOCK_REASON &&
			!REASONS.includes(org.blockReason)
		) {
			add("customer-visible", `${key} reason ${org.blockReason}`);
		}
		if (
			held[key] &&
			!(await findChildSafetyRestriction(userId(ctx, OWNER[key])))
		) {
			add("owner-restricted", `${OWNER[key]} of ${key}`);
		}
	}
	if (
		ctx.last &&
		ctx.last.org &&
		ctx.last.status === 409 &&
		ctx.last.message.includes("review queue") &&
		!held[ctx.last.org]
	) {
		add("refused-without-hold", `${ctx.last.org}: ${ctx.last.message}`);
	}
	for (const key of ["O", "M"] as const) {
		const u = userOf(key);
		const holding = MEMBERSHIPS.filter(([m]) => m === key).find(([, o]) =>
			[...ctx.tokens[o]].some(DEACTIVATING),
		);
		if (holding && u.status !== "deactivated") {
			add("held-member", `${key} active while ${holding[1]} is blocked`);
		}
		if (u.blockReason !== null && !REASONS.includes(u.blockReason)) {
			add("customer-visible", `${key} reason ${u.blockReason}`);
		}
	}
	const q = userOf("Q");
	if (
		!ctx.qTouchedByMain &&
		(q.status !== "deactivated" || q.blockReason !== DISPUTE)
	) {
		add("manual-member", `Q ${q.status}/${q.blockReason}`);
	}
	const audit = await db.query.auditLog.findMany({
		where: { organizationId: { in: ORG_KEYS.map((key) => orgId(ctx, key)) } },
		columns: { metadata: true },
	});
	const text = JSON.stringify(audit);
	if (
		[MARKER, UNBLOCK_MARKER, "content_policy"].some((s) => text.includes(s))
	) {
		add("customer-visible", "internal text in the customer audit log");
	}
	return violations;
}

/** The way out: the queue decides every case, then the admin routes. */
async function drain(ctx: Ctx): Promise<Violation[]> {
	for (const key of ORG_KEYS) {
		while (await decidableCase(ctx, key, "open")) {
			await decide(ctx, key, "dismiss");
		}
		while (await decidableCase(ctx, key, "suspended")) {
			await decide(ctx, key, "restore");
		}
	}
	for (let round = 0; round < 3; round++) {
		for (const key of ORG_KEYS) {
			const org = await db.query.organization.findFirst({
				where: { id: { eq: orgId(ctx, key) } },
				columns: { status: true },
			});
			if ((org?.status ?? "active") !== "active") {
				await unblock(ctx, key, true);
			} else {
				await restoreMembers(ctx, key, true);
			}
		}
	}
	const violations: Violation[] = [];
	const orgs = await db.query.organization.findMany({
		where: { id: { in: ORG_KEYS.map((key) => orgId(ctx, key)) } },
		columns: { id: true, status: true, blockReason: true },
	});
	for (const org of orgs) {
		if ((org.status ?? "active") !== "active") {
			violations.push({
				invariant: "route-out",
				detail: `${org.id} stays ${org.status}/${org.blockReason}; last answer ${ctx.last?.status} ${ctx.last?.message}`,
			});
		}
	}
	for (const key of ["O", "M"] as const) {
		const u = await db.query.user.findFirst({
			where: { id: { eq: userId(ctx, key) } },
			columns: { status: true },
		});
		if (u?.status !== "active") {
			violations.push({
				invariant: "route-out",
				detail: `${key} ${u?.status}`,
			});
		}
		if (await findChildSafetyRestriction(userId(ctx, key))) {
			violations.push({ invariant: "route-out", detail: `${key} restricted` });
		}
	}
	ctx.last = undefined;
	return [...violations, ...(await check(ctx))];
}

type Op = [weight: number, run: (ctx: Ctx) => Promise<string | number>];

/** A suspension as main made it: no block record. */
async function suspendOnMain(ctx: Ctx, org: OrgKey) {
	const result = await openCase(ctx, org, true);
	await db
		.delete(tables.organizationBlock)
		.where(
			and(
				eq(tables.organizationBlock.organizationId, orgId(ctx, org)),
				eq(tables.organizationBlock.source, "child_safety_review"),
			),
		);
	return result;
}

const OPS: Op[] = [
	[
		4,
		async (ctx) => {
			const org = pick(ctx, ORG_KEYS);
			return `block ${org}: ${await block(ctx, org)}`;
		},
	],
	[
		4,
		async (ctx) => {
			const org = pick(ctx, ORG_KEYS);
			const keep = ctx.rand() < 0.5;
			return `unblock ${org}${keep ? " keep" : ""}: ${await unblock(ctx, org, keep)}`;
		},
	],
	[
		1,
		async (ctx) => {
			const org = pick(ctx, ORG_KEYS);
			const status = await adminRequest(ctx, org, "/status", "PATCH", {
				status: "deleted",
				category: "other",
				internalComment: MARKER,
			});
			if (status === 200) {
				ctx.tokens[org].add("disable");
			}
			return `disable ${org}: ${status}`;
		},
	],
	[
		1,
		async (ctx) => {
			const org = pick(ctx, ORG_KEYS);
			const keep = ctx.rand() < 0.5;
			const before = await db.query.organization.findFirst({
				where: { id: { eq: orgId(ctx, org) } },
				columns: { status: true },
			});
			const status = await adminRequest(ctx, org, "/status", "PATCH", {
				status: "active",
				internalComment: UNBLOCK_MARKER,
				...(keep ? { keepHeldMembers: true } : {}),
			});
			// Re-enabling an active organization changes nothing.
			if (status === 200 && (before?.status ?? "active") !== "active") {
				lift(ctx, org);
			}
			return `re-enable ${org}${keep ? " keep" : ""}: ${status}`;
		},
	],
	[
		1,
		async (ctx) => {
			const org = pick(ctx, ORG_KEYS);
			return `reason ${org}: ${await adminRequest(ctx, org, "/block-reason", "PATCH", { reason: pick(ctx, REASONS) })}`;
		},
	],
	[
		1,
		async (ctx) => {
			const org = pick(ctx, ORG_KEYS);
			const keep = ctx.rand() < 0.5;
			return `restore-members ${org}${keep ? " keep" : ""}: ${await restoreMembers(ctx, org, keep)}`;
		},
	],
	[
		3,
		async (ctx) => {
			const org = pick(ctx, ORG_KEYS);
			const auto = ctx.rand() < 0.6;
			return `case ${org}${auto ? " auto" : ""}: ${await openCase(ctx, org, auto)}`;
		},
	],
	[
		2,
		async (ctx) => {
			const org = await orgWithCase(ctx, "open");
			return `confirm ${org}: ${await decide(ctx, org, "suspend")}`;
		},
	],
	[
		2,
		async (ctx) => {
			const org = await orgWithCase(ctx, "open");
			return `dismiss ${org}: ${await decide(ctx, org, "dismiss")}`;
		},
	],
	[
		2,
		async (ctx) => {
			const org = await orgWithCase(ctx, "suspended");
			return `restore ${org}: ${await decide(ctx, org, "restore")}`;
		},
	],
	[0.15, async (ctx) => `backfill: ${backfill(ctx)}`],
];

function choose(ctx: Ctx, ops: Op[]): Op[1] {
	const total = ops.reduce((sum, [w]) => sum + w, 0);
	let x = ctx.rand() * total;
	for (const [w, run] of ops) {
		x -= w;
		if (x < 0) {
			return run;
		}
	}
	return ops[ops.length - 1]![1];
}

async function runSequence(
	index: number,
): Promise<{ log: string[]; violation?: Violation }> {
	const ctx: Ctx = {
		p: `model-${SEED}-${index}`,
		rand: mulberry32(Math.imul(SEED ^ index, 2654435761)),
		tokens: { A: new Set(), B: new Set(), S: new Set() },
		qTouchedByMain: false,
		log: [],
	};
	await setUp(ctx);
	// History from before this change: per organization, maybe blocked on
	// main (and maybe re-enabled, its audit entry maybe lost), maybe suspended.
	const main: (() => Promise<string>)[] = [];
	for (const org of ORG_KEYS) {
		if (ctx.rand() < 0.4) {
			main.push(
				async () => `main block ${org}: ${await blockOnMain(ctx, org)}`,
			);
			if (ctx.rand() < 0.5) {
				const audited = ctx.rand() < 0.5;
				main.push(
					async () =>
						`main re-enable ${org}: ${await reenableOnMain(ctx, org, audited)}`,
				);
			}
		}
		if (ctx.rand() < 0.2) {
			main.push(
				async () => `main suspension ${org}: ${await suspendOnMain(ctx, org)}`,
			);
		}
	}
	const steps = 4 + Math.floor(ctx.rand() * 5);
	// A burst of sign-ins is slow: one sequence in 25.
	const burstAt = index % 25 === 3 ? Math.floor(ctx.rand() * steps) : -1;
	const plan: (() => Promise<Violation[]>)[] = [
		...main.map((run) => async () => {
			ctx.log.push(await run());
			return [];
		}),
		...Array.from({ length: steps }, (_, step) =>
			step === burstAt
				? async () => await signInBurst(ctx)
				: async () => {
						ctx.log.push(String(await choose(ctx, OPS)(ctx)));
						return [];
					},
		),
	];
	for (const run of plan) {
		const violations = await run();
		violations.push(...(await check(ctx)));
		if (violations.length > 0) {
			return { log: ctx.log, violation: violations[0] };
		}
	}
	ctx.log.push("drain");
	const [violation] = await drain(ctx);
	return { log: ctx.log, violation };
}

describe("organization blocks, model-based", () => {
	beforeAll(async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "admin@example.com";
		cookie = await createTestUser();
		stripeMock.subscriptions.cancel.mockResolvedValue({ status: "canceled" });
		tmp = mkdtempSync(join(tmpdir(), "block-model-"));
	});

	afterAll(async () => {
		rmSync(tmp, { recursive: true, force: true });
		await deleteAll();
	});

	it(`keeps every invariant over ${SEQUENCES} sequences (seed ${SEED})`, async () => {
		const found: { sequence: number; log: string[]; violation: Violation }[] =
			[];
		const samples: string[][] = [];
		for (let index = 0; index < SEQUENCES; index++) {
			const { log, violation } = await runSequence(index);
			if (samples.length < 8) {
				samples.push(log);
			}
			if (!violation) {
				continue;
			}
			found.push({ sequence: index, log, violation });
			if (!REPORT) {
				break;
			}
		}
		if (REPORT) {
			const byInvariant: Record<string, number> = {};
			for (const f of found) {
				byInvariant[f.violation.invariant] =
					(byInvariant[f.violation.invariant] ?? 0) + 1;
			}
			writeFileSync(
				REPORT,
				JSON.stringify(
					{ seed: SEED, sequences: SEQUENCES, byInvariant, found, samples },
					null,
					2,
				),
			);
		}
		const first = found[0];
		expect(
			first,
			first &&
				`seed ${SEED}, sequence ${first.sequence}: ${first.violation.invariant} (${first.violation.detail}) after\n${first.log.join("\n")}`,
		).toBeUndefined();
	}, 1_800_000);
});
