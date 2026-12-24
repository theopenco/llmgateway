/**
 * Model-based check of organization blocks and the child-safety review queue.
 * Seeded random sequences of operations run through the real admin routes and
 * review functions over one owner with three organizations and shared members,
 * some of them blocked before block records existed. After every step the
 * invariants below are checked against a small model of which blocks are in
 * force; after the sequence the review queue and the admin routes must lead
 * every organization back out.
 *
 * Invariants (names appear in failures):
 * - status: an organization is blocked exactly when an admin block, a disable
 *   or its owner's deletion is in force, or a review case holds it suspended.
 * - orphan-suspension: no suspension state without a case holding it.
 * - refused-without-hold: "restore it from the review queue" only while a
 *   case holds the organization.
 * - owner-restricted: the owner of a suspended organization stays restricted.
 * - held-member: a member of an organization an admin block holds is
 *   deactivated.
 * - released: a member a recorded block deactivated is active again as soon as
 *   no block holds them.
 * - silent-hold: an unblock that leaves a held member deactivated says so
 *   first, by refusing until that is confirmed.
 * - hold-ignored: no unblock succeeds while a review case holds the
 *   organization.
 * - unpicked: a member no record accounts for (a block from before records)
 *   comes back only when an admin picks them.
 * - manual-member: a member deactivated by hand never comes back, and keeps
 *   the reason unless a block from before records overwrote it.
 * - blocked-answer: `isOrganizationBlocked` is true exactly while a recorded
 *   block or one from before records is in force.
 * - audit-log: the log of an active organization does not end with a block, by
 *   which it would later count as blocked before records.
 * - customer-visible: visible reasons are the fixed customer texts; no
 *   internal comment or category in the customer audit log.
 * - route-out: the queue and the admin routes return everything to active,
 *   except members deactivated by hand.
 *
 * Operations include a customer deleting its organization, a member
 * deactivated by hand mid-sequence, also over a block that had deactivated
 * them, and concurrent operations: a reviewer's decision interleaved with an
 * admin operation (the decision holds the organization row while the admin
 * operation reads), two admin operations on organizations sharing a member,
 * and an unblock while the block of the same organization still cascades.
 *
 * BLOCK_MODEL_SEEDS (comma-separated) and BLOCK_MODEL_SEQUENCES (per seed)
 * override the defaults. BLOCK_MODEL_REPORT=<file.json> collects the first
 * violation of every sequence (<file>-<seed>.json) instead of failing at the
 * first, and how often each kind of step ran (<file>-steps.json):
 *   BLOCK_MODEL_SEEDS=7 BLOCK_MODEL_SEQUENCES=200 pnpm exec vitest run apps/api/src/routes/admin-org-block-model.spec.ts
 */
import { randomInt } from "node:crypto";
import { writeFileSync } from "node:fs";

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
	isOrganizationBlocked,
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

const SEEDS = (
	process.env.BLOCK_MODEL_SEEDS ??
	"20261221,424242,20261222,987654321,196608,5000000,1,7,31337000"
)
	.split(",")
	.map(Number);
const SEQUENCES = Number(process.env.BLOCK_MODEL_SEQUENCES ?? 40);
const REPORT = process.env.BLOCK_MODEL_REPORT;

const PASSWORD = "admin@example.com1A";
const MARKER = "INTERNAL-ONLY-model-5e1d";
const UNBLOCK_MARKER = "INTERNAL-ONLY-model-unblock-8a0c";
const DISPUTE = "A payment dispute on this account";
const REASONS: readonly string[] = ACCOUNT_BLOCK_REASONS;

type OrgKey = "A" | "B" | "S";
type UserKey = "O" | "M" | "Q" | "N";
const USER_KEYS: UserKey[] = ["O", "M", "Q", "N"];
const ORG_KEYS: OrgKey[] = ["A", "B", "S"];
// O owns A and S; M owns B and is a member of A; Q, deactivated by hand, is a
// member of A and B. Blocking A blocks S with it, and B too unless N, in half
// the sequences, is a member of B only.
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
	/**
	 * What blocks each organization: "own" or "cascade:<parent>" with a record,
	 * "old" or "old-cascade:<parent>" from before records, "disable",
	 * "customer".
	 */
	tokens: Record<OrgKey, Set<string>>;
	/**
	 * The latest block, unblock or re-enable in its audit log is a block from
	 * before records.
	 */
	auditSaysBlocked: Set<OrgKey>;
	/** Concurrent operations wrote its audit entries, in any order. */
	unordered: Set<OrgKey>;
	memberships: [UserKey, OrgKey, Role][];
	/** Deactivated by hand. */
	manual: Set<UserKey>;
	/** Of those, whose reason a block from before records overwrote. */
	overwritten: Set<UserKey>;
	/** Deactivated with no open record that lists them. */
	unaccounted: Set<UserKey>;
	/** Picked by the last successful unblock. */
	picked: Set<UserKey>;
	log: string[];
	last?: { org?: OrgKey; status: number; message: string };
	/** The last step unblocked this organization, on its own. */
	unblocked?: { org: OrgKey; silentlyHeld: string[] };
}

interface Violation {
	invariant: string;
	detail: string;
}

let cookie: string;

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
const membersOf = (ctx: Ctx, org: OrgKey) =>
	ctx.memberships.filter(([, o]) => o === org).map(([u]) => u);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A block of the organization has a record. */
const recorded = (ctx: Ctx, org: OrgKey) =>
	[...ctx.tokens[org]].some((t) => t === "own" || t.startsWith("cascade:"));
/** An admin block, not a disable or a deletion, holds the organization. */
const adminBlocked = (ctx: Ctx, org: OrgKey) =>
	recorded(ctx, org) ||
	[...ctx.tokens[org]].some((t) => t === "old" || t.startsWith("old-cascade:"));

async function isBlocked(ctx: Ctx, org: OrgKey): Promise<boolean> {
	const row = await db.query.organization.findFirst({
		where: { id: { eq: orgId(ctx, org) } },
		columns: { status: true },
	});
	return (row?.status ?? "active") !== "active";
}

/** Mostly an organization in the wanted state; any one otherwise. */
async function pickOrg(ctx: Ctx, blocked: boolean): Promise<OrgKey> {
	const wanted: OrgKey[] = [];
	for (const key of ORG_KEYS) {
		if ((await isBlocked(ctx, key)) === blocked) {
			wanted.push(key);
		}
	}
	return pick(ctx, wanted.length > 0 && ctx.rand() < 0.8 ? wanted : ORG_KEYS);
}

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
	body?: Record<string, unknown>,
): Promise<{ status: number; text: string }> {
	const res = await app.request(
		`/admin/organizations/${orgId(ctx, org)}${path}`,
		{
			method,
			headers: { Cookie: cookie, "Content-Type": "application/json" },
			...(body ? { body: JSON.stringify(body) } : {}),
		},
	);
	const text = await res.text();
	ctx.last = { org, status: res.status, message: text };
	return { status: res.status, text };
}

/** The model of a successful unblock or re-enable. */
function lift(ctx: Ctx, org: OrgKey) {
	ctx.tokens[org].clear();
	ctx.auditSaysBlocked.delete(org);
	ctx.unordered.delete(org);
	for (const key of ORG_KEYS) {
		if (ctx.tokens[key].delete(`cascade:${org}`)) {
			ctx.unordered.delete(key);
		}
		// A later block of its own replaced this one as the latest entry.
		if (
			ctx.tokens[key].delete(`old-cascade:${org}`) &&
			!recorded(ctx, key) &&
			!ctx.tokens[key].has("old")
		) {
			ctx.auditSaysBlocked.delete(key);
		}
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

async function requestBlock(ctx: Ctx, org: OrgKey, reason: string) {
	const { status } = await adminRequest(ctx, org, "/block", "POST", {
		category: "content_policy",
		internalComment: MARKER,
		reason,
	});
	return status;
}

async function block(ctx: Ctx, org: OrgKey) {
	const status = await requestBlock(ctx, org, pick(ctx, REASONS));
	if (status === 200) {
		ctx.tokens[org].add("own");
		ctx.auditSaysBlocked.delete(org);
		for (const child of await cascadedFrom(ctx, org)) {
			ctx.tokens[child].add(`cascade:${org}`);
			ctx.auditSaysBlocked.delete(child);
		}
	}
	return status;
}

async function disable(ctx: Ctx, org: OrgKey) {
	const { status } = await adminRequest(ctx, org, "/status", "PATCH", {
		status: "deleted",
		category: "other",
		internalComment: MARKER,
	});
	if (status === 200) {
		ctx.tokens[org].add("disable");
	}
	return status;
}

interface Preview {
	active: boolean;
	organizations: { id: string }[];
	unaccountedMembers: { id: string; heldBy: { id: string }[] }[];
}

/**
 * Members an admin could pick: staff know who was deactivated by hand, so
 * those are never picked.
 */
async function pickable(ctx: Ctx, org: OrgKey) {
	const { text } = await adminRequest(ctx, org, "/unblock-preview", "GET");
	const preview = JSON.parse(text) as Preview;
	return {
		preview,
		members: USER_KEYS.flatMap((key) => {
			const member = preview.unaccountedMembers.find(
				(m) => m.id === userId(ctx, key),
			);
			return member && !ctx.manual.has(key)
				? [{ key, held: member.heldBy.length > 0 }]
				: [];
		}),
	};
}

async function unblock(
	ctx: Ctx,
	org: OrgKey,
	keep: boolean,
	picks: UserKey[] = [],
) {
	const { status, text } = await adminRequest(ctx, org, "/unblock", "POST", {
		internalComment: UNBLOCK_MARKER,
		...(picks.length
			? { restoreUserIds: picks.map((key) => userId(ctx, key)) }
			: {}),
		...(keep ? { keepHeldMembers: true } : {}),
	});
	if (status === 200) {
		const { heldUserIds } = JSON.parse(text) as { heldUserIds: string[] };
		ctx.unblocked = { org, silentlyHeld: keep ? [] : heldUserIds };
		lift(ctx, org);
		for (const key of picks) {
			ctx.picked.add(key);
		}
	}
	return status;
}

async function reenable(ctx: Ctx, org: OrgKey, keep: boolean) {
	const before = await isBlocked(ctx, org);
	const { status } = await adminRequest(ctx, org, "/status", "PATCH", {
		status: "active",
		internalComment: UNBLOCK_MARKER,
		...(keep ? { keepHeldMembers: true } : {}),
	});
	// Re-enabling an active organization changes nothing.
	if (status === 200 && before) {
		ctx.unblocked = { org, silentlyHeld: [] };
		lift(ctx, org);
	}
	return status;
}

/** The organization's case in a state a reviewer can decide. */
async function decidableCase(
	ctx: Ctx,
	org: OrgKey,
	status: "open" | "suspended",
) {
	const c = tables.childSafetyReviewCase;
	const [row] = await db
		.select({ id: c.id })
		.from(c)
		.where(and(eq(c.organizationId, orgId(ctx, org)), eq(c.status, status)))
		.limit(1);
	return row?.id;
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

/** Organizations blocked along with another, with a record. */
const cascadeBlocked = (ctx: Ctx) =>
	ORG_KEYS.filter((key) =>
		[...ctx.tokens[key]].some((t) => t.startsWith("cascade:")),
	);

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

/** A block as made before records: every member's status and reason. */
async function blockBeforeRecords(ctx: Ctx, org: OrgKey) {
	const status = await requestBlock(ctx, org, REASONS[0]!);
	if (status !== 200) {
		return status;
	}
	const children = await cascadedFrom(ctx, org);
	await db.delete(tables.organizationBlock).where(
		inArray(
			tables.organizationBlock.organizationId,
			[org, ...children].map((key) => orgId(ctx, key)),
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
		(ctx.manual.has(member) ? ctx.overwritten : ctx.unaccounted).add(member);
	}
	ctx.tokens[org].add("old");
	ctx.auditSaysBlocked.add(org);
	for (const child of children) {
		ctx.tokens[child].add(`old-cascade:${org}`);
		ctx.auditSaysBlocked.add(child);
	}
	return status;
}

/** The old re-enable: the organization only; its audit entry may be lost. */
async function reenableBeforeRecords(
	ctx: Ctx,
	org: OrgKey,
	audited: boolean,
	membersByHand: boolean,
) {
	if (!(await isBlocked(ctx, org)) || (await holds(ctx, org))) {
		return "skipped";
	}
	await db
		.update(tables.organization)
		.set({ status: "active", blockReason: null })
		.where(eq(tables.organization.id, orgId(ctx, org)));
	ctx.tokens[org].clear();
	if (audited) {
		await db.insert(tables.auditLog).values({
			organizationId: orgId(ctx, org),
			userId: "test-user-id",
			action: "organization.update",
			resourceType: "organization",
			resourceId: orgId(ctx, org),
			metadata: { previousStatus: "deleted", newStatus: "active" },
		});
		ctx.auditSaysBlocked.delete(org);
	}
	// Staff reactivated its members by hand, those nothing else holds.
	if (membersByHand) {
		for (const member of membersOf(ctx, org)) {
			const free = ctx.memberships.every(
				([u, o]) => u !== member || !adminBlocked(ctx, o),
			);
			if (free && !ctx.manual.has(member)) {
				await db
					.update(tables.user)
					.set({ status: "active", blockReason: null })
					.where(eq(tables.user.id, userId(ctx, member)));
				ctx.unaccounted.delete(member);
			}
		}
	}
	return `${audited ? "audited" : "no audit entry"}${membersByHand ? ", members by hand" : ""}`;
}

async function changeReason(ctx: Ctx, org: OrgKey, reason: string) {
	const { status } = await adminRequest(ctx, org, "/block-reason", "PATCH", {
		reason,
	});
	return status;
}

/**
 * Staff deactivate a member by hand, for another reason: an active one, or one
 * a block had already deactivated. The block may then get the same reason. Not
 * one who already shows it: that would write nothing, so no trace is left.
 */
async function deactivateByHand(ctx: Ctx) {
	const users = await db.query.user.findMany({
		where: { id: { in: USER_KEYS.map((k) => userId(ctx, k)) } },
		columns: { id: true, status: true, blockReason: true },
	});
	const candidates = USER_KEYS.filter(
		(k) =>
			!ctx.manual.has(k) &&
			users.find((u) => u.id === userId(ctx, k))?.blockReason !== DISPUTE,
	);
	if (candidates.length === 0) {
		return "by hand: nobody left";
	}
	const isActive = (k: UserKey) =>
		users.find((u) => u.id === userId(ctx, k))?.status === "active";
	// Mostly one a block deactivated.
	const blocked = candidates.filter((k) => !isActive(k));
	const key = pick(
		ctx,
		blocked.length > 0 && ctx.rand() < 0.7 ? blocked : candidates,
	);
	const active = isActive(key);
	await db
		.update(tables.user)
		.set({ status: "deactivated", blockReason: DISPUTE })
		.where(eq(tables.user.id, userId(ctx, key)));
	ctx.manual.add(key);
	ctx.unaccounted.delete(key);
	if (active) {
		return `deactivate ${key} by hand`;
	}
	const log = `deactivate ${key} by hand over a block`;
	const blocks = ORG_KEYS.filter(
		(org) => membersOf(ctx, org).includes(key) && recorded(ctx, org),
	);
	if (blocks.length === 0 || ctx.rand() < 0.3) {
		return log;
	}
	const org = pick(ctx, blocks);
	return `${log}, then the reason of ${org}: ${await changeReason(ctx, org, DISPUTE)}`;
}

/** The owner deletes the organization through the customer route. */
async function customerDelete(ctx: Ctx, org: OrgKey) {
	const login = await app.request("/auth/sign-in/email", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			// Sign-ins are limited per address, in Redis, which outlives a run.
			"X-Forwarded-For": `198.18.${randomInt(256)}.${randomInt(256)}`,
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
	ctx.last = undefined;
	if (res.status === 200) {
		ctx.tokens[org].add("customer");
	}
	return `customer delete ${org}: ${res.status}`;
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

/** The latest block, unblock or re-enable in its audit log. */
async function lastBlockEntry(ctx: Ctx, org: OrgKey) {
	const entries = await db.query.auditLog.findMany({
		where: {
			organizationId: { eq: orgId(ctx, org) },
			action: {
				in: [
					"organization.block",
					"organization.unblock",
					"organization.update",
				],
			},
		},
		columns: { id: true, action: true, metadata: true },
		orderBy: { createdAt: "desc" },
	});
	return entries.find(
		(entry) =>
			entry.action !== "organization.update" ||
			JSON.stringify(entry.metadata).includes('"newStatus":"active"'),
	);
}

async function check(ctx: Ctx): Promise<Violation[]> {
	const violations: Violation[] = [];
	const add = (invariant: string, detail: string) =>
		violations.push({ invariant, detail });
	const orgs = await db.query.organization.findMany({
		where: { id: { in: ORG_KEYS.map((key) => orgId(ctx, key)) } },
		columns: { id: true, status: true, blockReason: true },
	});
	const users = await db.query.user.findMany({
		where: { id: { in: USER_KEYS.map((k) => userId(ctx, k)) } },
		columns: { id: true, status: true, blockReason: true },
	});
	const held: Record<OrgKey, boolean> = { A: false, B: false, S: false };
	const blocked: Record<OrgKey, boolean> = { A: false, B: false, S: false };
	for (const key of ORG_KEYS) {
		const org = orgs.find((o) => o.id === orgId(ctx, key))!;
		held[key] = await holds(ctx, key);
		blocked[key] = (org.status ?? "active") !== "active";
		const state = `${key} ${org.status}/${org.blockReason}, blocks [${[...ctx.tokens[key]].join(",")}], case holds ${held[key]}`;
		if (
			!held[key] &&
			org.status === "inactive" &&
			org.blockReason === CHILD_SAFETY_REVIEW_BLOCK_REASON
		) {
			add("orphan-suspension", state);
		} else if (blocked[key] !== (ctx.tokens[key].size > 0 || held[key])) {
			add("status", state);
		}
		const inForce =
			blocked[key] && (recorded(ctx, key) || ctx.auditSaysBlocked.has(key));
		if ((await isOrganizationBlocked(db, org.id)) !== inForce) {
			add("blocked-answer", `${state}, expected ${inForce}`);
		}
		if (
			!blocked[key] &&
			!ctx.auditSaysBlocked.has(key) &&
			!ctx.unordered.has(key) &&
			(await lastBlockEntry(ctx, key))?.action === "organization.block"
		) {
			add("audit-log", `${key} is active, its log ends with a block`);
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
		ctx.last?.org &&
		ctx.last.status === 409 &&
		ctx.last.message.includes("review queue") &&
		!held[ctx.last.org]
	) {
		add("refused-without-hold", `${ctx.last.org}: ${ctx.last.message}`);
	}
	if (ctx.unblocked) {
		const { org, silentlyHeld } = ctx.unblocked;
		if (silentlyHeld.length > 0) {
			add(
				"silent-hold",
				`${org}: ${silentlyHeld.join(", ")} left without asking`,
			);
		}
		if (held[org]) {
			add("hold-ignored", `${org} unblocked while a case holds it`);
		}
		ctx.unblocked = undefined;
	}
	for (const key of USER_KEYS) {
		const u = users.find((row) => row.id === userId(ctx, key))!;
		const state = `${key} ${u.status}/${u.blockReason}`;
		if (u.blockReason !== null && !REASONS.includes(u.blockReason)) {
			add("customer-visible", state);
		}
		if (ctx.manual.has(key)) {
			if (
				u.status !== "deactivated" ||
				(!ctx.overwritten.has(key) && u.blockReason !== DISPUTE)
			) {
				add("manual-member", state);
			}
			continue;
		}
		const own = ORG_KEYS.filter((o) => membersOf(ctx, o).includes(key));
		if (u.status === "active") {
			const holder = own.find((o) => adminBlocked(ctx, o));
			if (holder) {
				add("held-member", `${key} active while ${holder} is blocked`);
			}
			if (ctx.unaccounted.delete(key) && !ctx.picked.has(key)) {
				add("unpicked", `${key} came back without being picked`);
			}
			continue;
		}
		if (ctx.unaccounted.has(key) && !ctx.picked.has(key)) {
			continue;
		}
		// Deactivated by a recorded block, or picked: some block holds them. One
		// with a record accounts for them from now on. One without cannot; it can
		// also be an organization blocked otherwise now, whose old block was
		// lifted without an audit entry.
		if (own.some((o) => recorded(ctx, o))) {
			ctx.unaccounted.delete(key);
		} else if (own.some((o) => blocked[o] && ctx.auditSaysBlocked.has(o))) {
			ctx.unaccounted.add(key);
		} else {
			add("released", `${state} with no block in force`);
		}
	}
	ctx.picked.clear();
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

/**
 * Unblocks whatever the dialog shows, with the members that need a pick. A
 * member an unblock should have restored by itself is not picked, so one left
 * out shows.
 */
async function unblockAll(ctx: Ctx): Promise<Violation[]> {
	for (const key of ORG_KEYS) {
		const { preview, members } = await pickable(ctx, key);
		const picks = members
			.filter((m) => !m.held && ctx.unaccounted.has(m.key))
			.map((m) => m.key);
		if (
			!preview.active ||
			preview.organizations.length > 0 ||
			picks.length > 0
		) {
			await unblock(ctx, key, true, picks);
			const violations = await check(ctx);
			if (violations.length > 0) {
				return violations;
			}
		}
	}
	return [];
}

/**
 * The way out: the queue decides every case and the admin routes lift the
 * rest, in either order.
 */
async function drain(ctx: Ctx): Promise<Violation[]> {
	if (ctx.rand() < 0.5) {
		const early = await unblockAll(ctx);
		if (early.length > 0) {
			return early;
		}
	}
	for (const key of ORG_KEYS) {
		while (await decidableCase(ctx, key, "open")) {
			await decide(ctx, key, "dismiss");
		}
		while (await decidableCase(ctx, key, "suspended")) {
			await decide(ctx, key, "restore");
		}
	}
	const decided = await check(ctx);
	if (decided.length > 0) {
		return decided;
	}
	// What the dialog shows is enough to get everyone out.
	for (let round = 0; round < 3; round++) {
		const found = await unblockAll(ctx);
		if (found.length > 0) {
			return found;
		}
	}
	const violations: Violation[] = [];
	for (const key of ORG_KEYS) {
		if (await isBlocked(ctx, key)) {
			violations.push({
				invariant: "route-out",
				detail: `${key} stays blocked; last answer ${ctx.last?.status} ${ctx.last?.message}`,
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

/** Admin operations that run concurrently with another operation. */
const RACERS: [string, (ctx: Ctx, org: OrgKey) => Promise<number>][] = [
	["block", block],
	["unblock", async (ctx, org) => await unblock(ctx, org, false)],
	["unblock keep", async (ctx, org) => await unblock(ctx, org, true)],
	["disable", disable],
	["re-enable keep", async (ctx, org) => await reenable(ctx, org, true)],
];

async function lockWaiters(): Promise<number> {
	const result = await db.execute<{ count: number }>(
		sql`select count(*)::int as count from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
	);
	return result.rows[0]?.count ?? 0;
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
	const decision = pick(ctx, [
		"suspend",
		"suspend",
		"dismiss",
		"restore",
	] as const);
	const state = decision === "restore" ? "suspended" : "open";
	const cascaded = cascadeBlocked(ctx);
	let x = await orgWithCase(ctx, state);
	if (decision === "suspend" && cascaded.length > 0) {
		x = pick(ctx, cascaded);
		if (!(await decidableCase(ctx, x, "open"))) {
			await openCase(ctx, x, false);
		}
	}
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
	ctx.unblocked = undefined;
	return `race ${decision} ${x} (${d}) with ${name} ${y}: ${a}`;
}

/**
 * Two admin operations at once on organizations sharing a member, or an
 * unblock while the block of the same organization still cascades.
 */
async function raceAdmin(ctx: Ctx) {
	const [x, y] = pick(ctx, [
		["A", "A"],
		["A", "B"],
		["B", "A"],
		["A", "S"],
		["S", "A"],
	] as const);
	const [n1, r1] = pick(
		ctx,
		x === y ? RACERS.filter(([n]) => n === "block") : RACERS,
	);
	const [n2, r2] = pick(
		ctx,
		x === y ? RACERS.filter(([n]) => n === "unblock keep") : RACERS,
	);
	const delay = Math.floor(ctx.rand() * 10);
	let firstDone = false;
	const second = async () => {
		await sleep(delay);
		let status = await r2(ctx, y);
		// Too early is refused: again until it lands right after the block.
		while (x === y && status === 409 && !firstDone) {
			status = await r2(ctx, y);
		}
		return status;
	};
	const [s1, s2] = await Promise.all([
		r1(ctx, x).finally(() => {
			firstDone = true;
		}),
		second(),
	]);
	// Which came first is up to timing: read it back.
	if (x === y) {
		const open = await db.query.organizationBlock.findFirst({
			where: {
				organizationId: { eq: orgId(ctx, x) },
				source: { ne: "admin_disable" },
				parentBlockId: { isNull: true },
				unblockedAt: { isNull: true },
			},
			columns: { id: true },
		});
		if (open) {
			ctx.tokens[x].add("own");
		} else {
			ctx.tokens[x].delete("own");
		}
	}
	for (const child of ORG_KEYS) {
		for (const parent of ORG_KEYS) {
			ctx.tokens[child].delete(`cascade:${parent}`);
			if ((await cascadedFrom(ctx, parent)).includes(child)) {
				ctx.tokens[child].add(`cascade:${parent}`);
			}
		}
	}
	ctx.last = undefined;
	ctx.unblocked = undefined;
	for (const key of ORG_KEYS) {
		ctx.unordered.add(key);
	}
	const log = `concurrently ${n1} ${x}: ${s1} and ${n2} ${y}: ${s2}`;
	if (x !== y || s2 !== 200 || ctx.tokens[x].size > 0 || ctx.rand() < 0.5) {
		return log;
	}
	// Entries are written after the change: here the block's lands last. The
	// organization, disabled later, must not count as blocked for it.
	const entry = await db.query.auditLog.findFirst({
		where: {
			organizationId: { eq: orgId(ctx, x) },
			action: { eq: "organization.block" },
		},
		columns: { id: true },
		orderBy: { createdAt: "desc" },
	});
	await db
		.update(tables.auditLog)
		.set({ createdAt: new Date() })
		.where(eq(tables.auditLog.id, entry!.id));
	return `${log}, block logged last, disable: ${await disable(ctx, x)}`;
}

type Op = [weight: number, run: (ctx: Ctx) => Promise<string>];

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
			const picks: UserKey[] = [];
			if (ctx.rand() < 0.5) {
				for (const member of (await pickable(ctx, org)).members) {
					if (ctx.rand() < 0.7) {
						picks.push(member.key);
					}
				}
			}
			return `unblock ${org}${keep ? " keep" : ""} picking [${picks.join(",")}]: ${await unblock(ctx, org, keep, picks)}`;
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
		2,
		async (ctx) => {
			const org = pick(ctx, ORG_KEYS);
			return `reason ${org}: ${await changeReason(ctx, org, pick(ctx, REASONS))}`;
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
	[
		2,
		async (ctx) => {
			const org = pick(
				ctx,
				cascadeBlocked(ctx).length > 0 ? cascadeBlocked(ctx) : ORG_KEYS,
			);
			const under = ctx.tokens[org].size > 0;
			await openCase(ctx, org, false);
			return `confirm ${under ? "under a block" : "anew"} ${org}: ${await decide(ctx, org, "suspend")}`;
		},
	],
	[2, async (ctx) => await deactivateByHand(ctx)],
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
		auditSaysBlocked: new Set(),
		unordered: new Set(),
		memberships: [...MEMBERSHIPS],
		manual: new Set(["Q"]),
		overwritten: new Set(),
		unaccounted: new Set(),
		picked: new Set(),
		log: [],
	};
	if (ctx.rand() < 0.5) {
		ctx.memberships.push(N_IN_B);
	}
	await setUp(ctx);
	// History from before records: per organization, maybe blocked (and maybe
	// re-enabled, its audit entry maybe lost), maybe suspended.
	const plan: (() => Promise<string>)[] = [];
	for (const org of ORG_KEYS) {
		if (ctx.rand() < 0.4) {
			plan.push(
				async () => `old block ${org}: ${await blockBeforeRecords(ctx, org)}`,
			);
			if (ctx.rand() < 0.5) {
				const audited = ctx.rand() < 0.5;
				const membersByHand = ctx.rand() < 0.5;
				plan.push(
					async () =>
						`old re-enable ${org}: ${await reenableBeforeRecords(ctx, org, audited, membersByHand)}`,
				);
			} else if (ctx.rand() < 0.4) {
				plan.push(
					async () => `disable on top ${org}: ${await disable(ctx, org)}`,
				);
			}
		}
		if (ctx.rand() < 0.2) {
			plan.push(
				async () => `suspension ${org}: ${await openCase(ctx, org, true)}`,
			);
		}
	}
	const steps = 4 + Math.floor(ctx.rand() * 5);
	for (let step = 0; step < steps; step++) {
		plan.push(async () => await choose(ctx, OPS)(ctx));
	}
	for (const run of plan) {
		ctx.log.push(await run());
		const [violation] = await check(ctx);
		if (violation) {
			return { log: ctx.log, violation };
		}
	}
	ctx.log.push("drain");
	const [violation] = await drain(ctx);
	return { log: ctx.log, violation };
}

/** Steps the sequences must have taken, so that a pass means something. */
const COVERED: [string, RegExp][] = [
	["old block", /^old block \w: 200/],
	["old re-enable", /^old re-enable \w: (audited|no audit entry)/],
	["block", /^block \w: 200/],
	["unblock", /^unblock \w picking \[\]: 200/],
	["unblock refused", /^unblock \w picking .*: 409/],
	["unblock keeping held members", /^unblock \w keep .*: 200/],
	["unblock with picks", /^unblock .*picking \[\w.*: 200/],
	["disable", /^disable \w: 200/],
	["re-enable", /^re-enable .*: 200/],
	["reason change", /^reason \w: 200/],
	["automatic suspension", /^case \w auto: suspended/],
	["confirmation", /^confirm \w: decided/],
	["dismissal", /^dismiss \w: decided/],
	["restore", /^restore \w: decided/],
	["deactivation by hand", /^deactivate \w by hand$/],
	["deactivation by hand over a block", /^deactivate \w by hand over a block/],
	["block given the same reason", /over a block, then the reason of \w: 200/],
	["owner deletion", /^customer delete \w: 200/],
	["decision race", /^race \w+ \w \(decided\) with (un|re-en).*: 200/],
	["admin race", /^concurrently .*: 200 and .*: 200/],
	["unblock during a block", /^concurrently block A: 200 and unblock.* A: 200/],
	["block logged last", /block logged last, disable: 200/],
	["disable on top of an old block", /^disable on top \w: 200/],
	["confirmation under a block", /^confirm under a block \w: decided/],
];

describe("organization blocks, model-based", () => {
	const steps: string[] = [];

	beforeAll(async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "admin@example.com";
		cookie = await createTestUser();
		stripeMock.subscriptions.cancel.mockResolvedValue({ status: "canceled" });
	});

	afterAll(async () => {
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
			for (let index = 0; index < SEQUENCES; index++) {
				const { log, violation } = await runSequence(seed, index);
				steps.push(...log);
				if (violation) {
					found.push({ sequence: index, log, violation });
					if (!REPORT) {
						break;
					}
				}
			}
			if (REPORT) {
				writeFileSync(
					REPORT.replace(/(\.json)?$/, `-${seed}.json`),
					JSON.stringify({ seed, sequences: SEQUENCES, found }, null, 2),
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

	it.skipIf(SEEDS.length * SEQUENCES < 300)("took every kind of step", () => {
		const counts = COVERED.map(
			([name, step]) =>
				[name, steps.filter((s) => step.test(s)).length] as const,
		);
		if (REPORT) {
			writeFileSync(
				REPORT.replace(/(\.json)?$/, "-steps.json"),
				JSON.stringify(Object.fromEntries(counts), null, 2),
			);
		}
		expect(counts.filter(([, count]) => count === 0)).toEqual([]);
	});
});
