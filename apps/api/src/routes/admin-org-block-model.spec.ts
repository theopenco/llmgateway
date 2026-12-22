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
 * - released: after an unblock or re-enable, a member of a lifted
 *   organization that no block in force holds is active again. Exempt: a
 *   member a block made on main of another organization left deactivated.
 * - manual-member: a member deactivated by hand keeps that status and reason,
 *   in every state. What is knowable: main's own block overwrote the status
 *   and reason of every member, so a member deactivated by hand before a
 *   block made on main is indistinguishable from one it deactivated; the
 *   check holds for every member deactivated by hand after that.
 * - customer-visible: visible reasons are the fixed customer texts; no
 *   internal comment or category in the customer audit log.
 * - sign-in-retained: every successful sign-in's address is recorded.
 * - route-out: the queue and the admin routes return everything to active,
 *   except members deactivated by hand.
 *
 * Operations include a customer deleting its organization, a member
 * deactivated by hand mid-sequence, and concurrent operations: a reviewer's
 * decision interleaved with an admin operation (the decision holds the
 * organization row while the admin operation reads), and two admin
 * operations on organizations sharing a member.
 *
 * CI runs one seed. BLOCK_MODEL_SEEDS=all runs the nine seeds of ALL_SEEDS
 * (or a comma-separated list); BLOCK_MODEL_SEED and BLOCK_MODEL_SEQUENCES
 * override the defaults. BLOCK_MODEL_REPORT=<file.json> collects the first
 * violation of every sequence (per seed, <file>-<seed>.json when several)
 * instead of failing at the first:
 *   BLOCK_MODEL_SEEDS=all pnpm exec vitest run apps/api/src/routes/admin-org-block-model.spec.ts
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
	sql,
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

const ALL_SEEDS = [
	20261221, 424242, 20261222, 987654321, 196608, 5000000, 1, 7, 31337000,
];
const SEEDS =
	process.env.BLOCK_MODEL_SEEDS === "all"
		? ALL_SEEDS
		: process.env.BLOCK_MODEL_SEEDS
			? process.env.BLOCK_MODEL_SEEDS.split(",").map(Number)
			: [Number(process.env.BLOCK_MODEL_SEED ?? ALL_SEEDS[0])];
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
type UserKey = "O" | "M" | "Q" | "N";
const USER_KEYS: UserKey[] = ["O", "M", "Q", "N"];
const ORG_KEYS: OrgKey[] = ["A", "B", "S"];
// O owns A and S; M owns B and is a member of A; Q, deactivated for another
// reason, is a member of A and B. Blocking A blocks S with it, and B too
// unless N, in half the sequences, is a member of B only.
type Role = NonNullable<(typeof tables.userOrganization.$inferInsert)["role"]>;
const MEMBERSHIPS: [UserKey, OrgKey, Role][] = [
	["O", "A", "owner"],
	["M", "A", "developer"],
	["Q", "A", "developer"],
	["M", "B", "owner"],
	["Q", "B", "developer"],
	["O", "S", "owner"],
];
const N_IN_B: [UserKey, OrgKey, Role] = ["N", "B", "developer"];
const OWNER: Record<OrgKey, UserKey> = { A: "O", B: "M", S: "O" };

interface Ctx {
	p: string;
	rand: () => number;
	/** Admin blocks in force: "own", "disable" or "cascade:<parent>". */
	tokens: Record<OrgKey, Set<string>>;
	memberships: [UserKey, OrgKey, Role][];
	/** Members deactivated by hand; they keep that status and reason. */
	manual: Set<UserKey>;
	/** Organizations whose block made on main deactivated the member. */
	mainBlockedBy: Record<UserKey, Set<OrgKey>>;
	/** Organizations the last step lifted (unblock or re-enable). */
	lifted: OrgKey[];
	/** Members a disable keeps holding: deactivated by a block when it was made. */
	disableHeld: Record<OrgKey, Set<UserKey>>;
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

/** Mostly an organization in the wanted state; any one otherwise. */
async function pickOrg(ctx: Ctx, blocked: boolean): Promise<OrgKey> {
	const orgs = await db.query.organization.findMany({
		where: { id: { in: ORG_KEYS.map((key) => orgId(ctx, key)) } },
		columns: { id: true, status: true },
	});
	const wanted = ORG_KEYS.filter(
		(key) =>
			((orgs.find((o) => o.id === orgId(ctx, key))?.status ?? "active") !==
				"active") ===
			blocked,
	);
	return pick(ctx, wanted.length > 0 && ctx.rand() < 0.8 ? wanted : ORG_KEYS);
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
	for (const key of USER_KEYS) {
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
		ctx.memberships.map(([user, org, role]) => ({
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
	ctx.disableHeld[org].clear();
	ctx.lifted.push(org);
	for (const key of ORG_KEYS) {
		if (
			ctx.tokens[key].delete(`cascade:${org}`) &&
			ctx.tokens[key].size === 0
		) {
			ctx.lifted.push(key);
		}
	}
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const membersOf = (ctx: Ctx, org: OrgKey) =>
	ctx.memberships.filter(([, o]) => o === org).map(([u]) => u);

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
	const members = membersOf(ctx, org);
	await db
		.update(tables.user)
		.set({ status: "deactivated", blockReason: REASONS[0] })
		.where(
			inArray(
				tables.user.id,
				members.map((key) => userId(ctx, key)),
			),
		);
	for (const member of members) {
		// Main overwrote the member's status and reason: unknowable from now.
		ctx.manual.delete(member);
		ctx.mainBlockedBy[member].add(org);
	}
	ctx.tokens[org].add("own");
	for (const child of children) {
		ctx.tokens[child].add(`cascade:${org}`);
	}
	return status;
}

/** Main's re-enable: the organization only; its audit entry may be lost. */
async function reenableOnMain(
	ctx: Ctx,
	org: OrgKey,
	audited: boolean,
	membersByHand: boolean,
) {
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
	// Staff reactivated its members by hand, those nothing else holds.
	if (membersByHand) {
		for (const member of membersOf(ctx, org)) {
			const free = ctx.memberships
				.filter(([u]) => u === member)
				.every(([, o]) => ![...ctx.tokens[o]].some(DEACTIVATING));
			if (free && !ctx.manual.has(member)) {
				await db
					.update(tables.user)
					.set({ status: "active", blockReason: null })
					.where(eq(tables.user.id, userId(ctx, member)));
				ctx.mainBlockedBy[member].clear();
			}
		}
	}
	return `${audited ? "audited" : "no audit entry"}${membersByHand ? ", members by hand" : ""}`;
}

/** Staff deactivate an active member by hand, for another reason. */
async function deactivateByHand(ctx: Ctx) {
	const users = await db.query.user.findMany({
		where: { id: { in: USER_KEYS.map((k) => userId(ctx, k)) } },
		columns: { id: true, status: true },
	});
	const active = USER_KEYS.filter(
		(k) => users.find((u) => u.id === userId(ctx, k))?.status === "active",
	);
	if (active.length === 0) {
		return "by hand: nobody active";
	}
	const key = pick(ctx, active);
	await db
		.update(tables.user)
		.set({ status: "deactivated", blockReason: DISPUTE })
		.where(eq(tables.user.id, userId(ctx, key)));
	ctx.manual.add(key);
	ctx.mainBlockedBy[key].clear();
	return `deactivate ${key} by hand`;
}

/** The owner deletes the organization through the customer route. */
async function customerDelete(ctx: Ctx, org: OrgKey) {
	const login = await app.request("/auth/sign-in/email", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"X-Forwarded-For": "198.51.100.7",
		},
		body: JSON.stringify({
			email: `${userId(ctx, OWNER[org])}@block-model.test`,
			password: PASSWORD,
		}),
	});
	if (login.status !== 200) {
		return `customer delete ${org}: owner cannot sign in`;
	}
	const res = await app.request(`/orgs/${orgId(ctx, org)}`, {
		method: "DELETE",
		headers: { Cookie: login.headers.get("set-cookie") ?? "" },
	});
	ctx.last = { org, status: res.status, message: await res.text() };
	if (res.status === 200) {
		ctx.tokens[org].add("customer");
	}
	return `customer delete ${org}: ${res.status}`;
}

async function backfill(ctx: Ctx) {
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
	} catch {
		return "refused";
	}
	// By design the backfill records a block from before records as the
	// organization's own, also one it was blocked with: it is unblocked
	// separately from then on.
	const recorded = await db
		.select({ organizationId: tables.organizationBlock.organizationId })
		.from(tables.organizationBlock)
		.where(
			and(
				inArray(
					tables.organizationBlock.organizationId,
					ORG_KEYS.map((key) => orgId(ctx, key)),
				),
				eq(tables.organizationBlock.source, "backfill"),
				isNull(tables.organizationBlock.unblockedAt),
			),
		);
	for (const key of ORG_KEYS) {
		if (recorded.some((row) => row.organizationId === orgId(ctx, key))) {
			for (const token of [...ctx.tokens[key]]) {
				if (token.startsWith("cascade:")) {
					ctx.tokens[key].delete(token);
				}
			}
			ctx.tokens[key].add("own");
		}
	}
	return "applied";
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
			id: { in: USER_KEYS.map((k) => userId(ctx, k)) },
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
	for (const key of USER_KEYS) {
		const u = userOf(key);
		if (ctx.manual.has(key)) {
			if (u.status !== "deactivated" || u.blockReason !== DISPUTE) {
				add("manual-member", `${key} ${u.status}/${u.blockReason}`);
			}
			continue;
		}
		const holding = ctx.memberships
			.filter(([m]) => m === key)
			.find(
				([, o]) =>
					[...ctx.tokens[o]].some(DEACTIVATING) ||
					(ctx.tokens[o].has("disable") && ctx.disableHeld[o].has(key)),
			);
		if (holding && u.status !== "deactivated") {
			add("held-member", `${key} active while ${holding[1]} is blocked`);
		}
		// Lifted to active: a case may still hold one lifted along.
		const liftedNow = ctx.lifted.filter((o) => !held[o]);
		const lifted = liftedNow.find((o) => membersOf(ctx, o).includes(key));
		const leftByMain = [...ctx.mainBlockedBy[key]].some(
			(o) => !liftedNow.includes(o),
		);
		if (lifted && !holding && !leftByMain && u.status === "deactivated") {
			add("released", `${key} still deactivated after lifting ${lifted}`);
		}
		if (u.status === "active") {
			ctx.mainBlockedBy[key].clear();
		}
		if (u.blockReason !== null && !REASONS.includes(u.blockReason)) {
			add("customer-visible", `${key} reason ${u.blockReason}`);
		}
	}
	ctx.lifted = [];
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
	for (const key of USER_KEYS) {
		const u = await db.query.user.findFirst({
			where: { id: { eq: userId(ctx, key) } },
			columns: { status: true },
		});
		if (!ctx.manual.has(key) && u?.status !== "active") {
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

async function disable(ctx: Ctx, org: OrgKey) {
	const status = await adminRequest(ctx, org, "/status", "PATCH", {
		status: "deleted",
		category: "other",
		internalComment: MARKER,
	});
	if (status === 200) {
		// Read after it: a concurrent operation may have changed them before.
		const users = await db.query.user.findMany({
			where: { id: { in: membersOf(ctx, org).map((k) => userId(ctx, k)) } },
			columns: { id: true, status: true },
		});
		ctx.tokens[org].add("disable");
		// A disable deactivates nobody but keeps holding the members a block
		// kept deactivated when it was made.
		for (const key of membersOf(ctx, org)) {
			const deactivated =
				users.find((u) => u.id === userId(ctx, key))?.status === "deactivated";
			const blocked = ctx.memberships.some(
				([u, o]) => u === key && [...ctx.tokens[o]].some(DEACTIVATING),
			);
			if (deactivated && blocked && !ctx.manual.has(key)) {
				ctx.disableHeld[org].add(key);
			}
		}
	}
	return status;
}

async function reenable(ctx: Ctx, org: OrgKey, keep: boolean) {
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
	return status;
}

/** Admin operations that run concurrently with another operation. */
const RACERS: [string, (ctx: Ctx, org: OrgKey) => Promise<number>][] = [
	["block", block],
	["unblock", async (ctx, org) => await unblock(ctx, org, false)],
	["unblock keep", async (ctx, org) => await unblock(ctx, org, true)],
	["disable", disable],
	["re-enable keep", async (ctx, org) => await reenable(ctx, org, true)],
];

async function lockWaiters(): Promise<number> {
	const result = await db.execute(
		sql`select count(*)::int as n from pg_stat_activity
			where datname = current_database() and wait_event_type = 'Lock'`,
	);
	const [first] = Array.isArray(result) ? result : [result];
	return Number(first?.rows[0]?.n ?? 0);
}

async function waitUntil(done: () => Promise<boolean>, ms: number) {
	const until = Date.now() + ms;
	while (Date.now() < until && !(await done())) {
		await sleep(5);
	}
}

/**
 * A reviewer's decision interleaved with an admin operation: the decision
 * holds the organization row and waits on its case row (held here), the
 * admin operation runs meanwhile, then the decision goes on.
 */
async function raceDecision(ctx: Ctx) {
	const decision = pick(ctx, ["suspend", "dismiss", "restore"] as const);
	const state = decision === "restore" ? "suspended" : "open";
	const x = await orgWithCase(ctx, state);
	// Mostly an organization whose block cascaded to it, lifted at once.
	const parents = ORG_KEYS.filter((k) => ctx.tokens[x].has(`cascade:${k}`));
	const lifting = parents.length > 0 && ctx.rand() < 0.7;
	const y = lifting ? pick(ctx, parents) : pick(ctx, ORG_KEYS);
	const [name, run] = lifting
		? pick(
				ctx,
				RACERS.filter(([n]) => n !== "block" && n !== "disable"),
			)
		: pick(ctx, RACERS);
	const caseId = await decidableCase(ctx, x, state);
	if (!caseId) {
		return `race ${decision}: no case`;
	}
	let release = () => {};
	const released = new Promise<void>((r) => (release = r));
	let locked = () => {};
	const isLocked = new Promise<void>((r) => (locked = r));
	const holder = db.transaction(async (tx) => {
		await tx
			.select({ id: tables.childSafetyReviewCase.id })
			.from(tables.childSafetyReviewCase)
			.where(eq(tables.childSafetyReviewCase.id, caseId))
			.for("update");
		locked();
		await released;
	});
	await isLocked;
	const decided = decideChildSafetyReviewCase(
		caseId,
		decision,
		{ userId: "test-user-id", email: "admin@example.com" },
		null,
	).then(
		() => "decided",
		(error: Error) => `failed: ${error.message}`,
	);
	await waitUntil(async () => (await lockWaiters()) >= 1, 1000);
	let adminDone = false;
	const admin = run(ctx, y).finally(() => {
		adminDone = true;
	});
	await waitUntil(async () => adminDone || (await lockWaiters()) >= 2, 1000);
	release();
	const [d, a] = await Promise.all([decided, admin]);
	await holder;
	ctx.last = undefined;
	return `race ${decision} ${x} (${d}) with ${name} ${y}: ${a}`;
}

/** Two admin operations at once on organizations sharing a member. */
async function raceAdmin(ctx: Ctx) {
	const [x, y] = pick(ctx, [
		["A", "B"],
		["B", "A"],
		["A", "S"],
		["S", "A"],
	] as const);
	const [n1, r1] = pick(ctx, RACERS);
	const [n2, r2] = pick(ctx, RACERS);
	const delay = Math.floor(ctx.rand() * 10);
	const [s1, s2] = await Promise.all([
		r1(ctx, x),
		sleep(delay).then(async () => await r2(ctx, y)),
	]);
	ctx.last = undefined;
	return `concurrently ${n1} ${x}: ${s1} and ${n2} ${y}: ${s2}`;
}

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
			const org = await pickOrg(ctx, false);
			return `block ${org}: ${await block(ctx, org)}`;
		},
	],
	[
		4,
		async (ctx) => {
			const org = await pickOrg(ctx, true);
			const keep = ctx.rand() < 0.5;
			return `unblock ${org}${keep ? " keep" : ""}: ${await unblock(ctx, org, keep)}`;
		},
	],
	[
		1,
		async (ctx) => {
			const org = await pickOrg(ctx, false);
			return `disable ${org}: ${await disable(ctx, org)}`;
		},
	],
	[
		1,
		async (ctx) => {
			const org = await pickOrg(ctx, true);
			const keep = ctx.rand() < 0.5;
			return `re-enable ${org}${keep ? " keep" : ""}: ${await reenable(ctx, org, keep)}`;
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
	[1, async (ctx) => `backfill: ${await backfill(ctx)}`],
	[1, async (ctx) => await deactivateByHand(ctx)],
	[1, async (ctx) => await customerDelete(ctx, pick(ctx, ORG_KEYS))],
	[2, async (ctx) => await raceDecision(ctx)],
	[2, async (ctx) => await raceAdmin(ctx)],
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
	seed: number,
	index: number,
): Promise<{ log: string[]; violation?: Violation }> {
	const ctx: Ctx = {
		p: `model-${seed}-${index}`,
		rand: mulberry32(
			Math.imul(seed, 2654435761) ^ Math.imul(index + 1, 2246822519),
		),
		tokens: { A: new Set(), B: new Set(), S: new Set() },
		memberships: [...MEMBERSHIPS],
		manual: new Set(["Q"]),
		mainBlockedBy: { O: new Set(), M: new Set(), Q: new Set(), N: new Set() },
		lifted: [],
		disableHeld: { A: new Set(), B: new Set(), S: new Set() },
		log: [],
	};
	if (ctx.rand() < 0.5) {
		ctx.memberships.push(N_IN_B);
	}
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
				const membersByHand = ctx.rand() < 0.5;
				main.push(
					async () =>
						`main re-enable ${org}: ${await reenableOnMain(ctx, org, audited, membersByHand)}`,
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

	it.each(SEEDS)(
		`keeps every invariant over ${SEQUENCES} sequences (seed %i)`,
		async (seed) => {
			const found: {
				sequence: number;
				log: string[];
				violation: Violation;
			}[] = [];
			const samples: string[][] = [];
			for (let index = 0; index < SEQUENCES; index++) {
				const { log, violation } = await runSequence(seed, index);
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
					SEEDS.length > 1
						? REPORT.replace(/(\.json)?$/, `-${seed}.json`)
						: REPORT,
					JSON.stringify(
						{ seed, sequences: SEQUENCES, byInvariant, found, samples },
						null,
						2,
					),
				);
			}
			const first = found[0];
			expect(
				first,
				first &&
					`seed ${seed}, sequence ${first.sequence}: ${first.violation.invariant} (${first.violation.detail}) after\n${first.log.join("\n")}`,
			).toBeUndefined();
		},
		1_800_000,
	);
});
