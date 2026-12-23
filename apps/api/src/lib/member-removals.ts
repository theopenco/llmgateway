import { db, tables } from "@llmgateway/db";

type Database = Pick<typeof db, "insert">;
type RemovalSource =
	(typeof tables.organizationMemberRemoval.$inferSelect)["source"];

interface Person {
	id: string;
	email: string;
}

const REMOVAL_ACTIONS = [
	"team_member.remove",
	"scim.user.deactivate",
	"scim.user.deprovision",
] as const;

/** Call in the transaction that deletes the membership. */
export async function recordMemberRemoval(
	tx: Database,
	organizationId: string,
	user: Person,
	source: RemovalSource,
): Promise<void> {
	const removal = { userId: user.id, source, updatedAt: new Date() };
	await tx
		.insert(tables.organizationMemberRemoval)
		.values({
			organizationId,
			email: user.email.trim().toLowerCase(),
			...removal,
		})
		.onConflictDoUpdate({
			target: [
				tables.organizationMemberRemoval.organizationId,
				tables.organizationMemberRemoval.email,
			],
			set: removal,
		});
}

/**
 * How a person who is not a member was last removed, or null when they never
 * were or a pending invite lets them return. Read the membership first: a
 * removal commits both changes together.
 */
export async function findMemberRemoval(
	organizationId: string,
	person: Person,
): Promise<RemovalSource | null> {
	const email = person.email.trim().toLowerCase();
	const removal = await db.query.organizationMemberRemoval.findFirst({
		where: {
			organizationId: { eq: organizationId },
			OR: [{ email: { eq: email } }, { userId: { eq: person.id } }],
		},
		orderBy: { updatedAt: "desc" },
		columns: { source: true },
	});
	const source =
		removal?.source ??
		(await findAuditedRemoval(organizationId, person.id, email));
	if (!source) {
		return null;
	}
	const invite = await db.query.organizationInvite.findFirst({
		where: {
			organizationId: { eq: organizationId },
			email: { eq: email },
			status: { eq: "pending" },
			expiresAt: { gt: new Date() },
		},
		columns: { id: true },
	});
	return invite ? null : source;
}

/** Removals from before `organization_member_removal` are only in the audit log. */
async function findAuditedRemoval(
	organizationId: string,
	userId: string,
	email: string,
): Promise<RemovalSource | null> {
	const entry = await db.query.auditLog.findFirst({
		where: {
			organizationId: { eq: organizationId },
			action: { in: [...REMOVAL_ACTIONS] },
			RAW: ({ metadata }, { sql }) =>
				sql`(${metadata}->>'targetUserId' = ${userId} OR lower(${metadata}->>'targetUserEmail') = ${email})`,
		},
		orderBy: { createdAt: "desc" },
		columns: { action: true },
	});
	if (!entry) {
		return null;
	}
	return entry.action === "team_member.remove" ? "team" : "directory";
}
