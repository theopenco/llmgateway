import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { db, inArray, saveMemberHistory, tables } from "@llmgateway/db";
import { getMailboxHashes } from "@llmgateway/shared/email-comparison";

import { backfillMemberRemovals } from "./backfill-member-removals-lib.js";

const hash = (name: string) => getMailboxHashes(`${name}@acme.test`)[0];
const at = (day: number) => new Date(Date.UTC(2026, 0, day));
const ORG_IDS = ["backfill-a", "backfill-b", "backfill-closed"];
const USER_IDS = ["admin", "changed", "back"].map((id) => `backfill-${id}`);

type Action = (typeof tables.auditLog.$inferInsert)["action"];

async function audit(
	day: number,
	action: Action,
	name: string,
	{ organizationId = "backfill-a", actor = "backfill-admin", id = name } = {},
) {
	await db.insert(tables.auditLog).values({
		organizationId,
		userId: actor,
		action,
		resourceType: "team_member",
		createdAt: at(day),
		metadata: {
			targetUserId: `backfill-${id}`,
			targetUserEmail: `${name}@acme.test`,
		},
	});
}

async function stored() {
	const rows = await db.query.organizationMemberHistory.findMany({
		where: { organizationId: { in: ORG_IDS } },
	});
	return rows
		.map(
			(row) =>
				`${row.organizationId} ${row.userId} ${row.source} ${row.removedAt?.getUTCDate()} ${row.mailboxHashes.sort().join()}`,
		)
		.sort();
}

describe("backfillMemberRemovals", () => {
	beforeEach(async () => {
		await db.insert(tables.organization).values(
			ORG_IDS.map((id) => ({
				id,
				name: id,
				billingEmail: "billing@acme.test",
				status:
					id === "backfill-closed" ? ("deleted" as const) : ("active" as const),
			})),
		);
		await db.insert(tables.user).values([
			{ id: "backfill-admin", email: "admin@acme.test" },
			{ id: "backfill-changed", email: "changed.new@acme.test" },
			{ id: "backfill-back", email: "back@acme.test" },
		]);
		await db.insert(tables.userOrganization).values({
			userId: "backfill-back",
			organizationId: "backfill-a",
			role: "developer",
		});
	});

	afterEach(async () => {
		await db
			.delete(tables.organization)
			.where(inArray(tables.organization.id, ORG_IDS));
		await db.delete(tables.user).where(inArray(tables.user.id, USER_IDS));
	});

	it("copies the last open removal of each person", async () => {
		await audit(1, "scim.user.deactivate", "gone");
		await audit(2, "team_member.remove", "gone");
		await audit(2, "team_member.remove", "changed");
		await audit(3, "scim.user.deprovision", "gone", {
			organizationId: "backfill-b",
		});
		// Another account came back with that address: it does not count any more.
		await audit(2, "team_member.remove", "reused");
		await audit(3, "scim.user.provision", "reused", { id: "colleague" });
		// A current member has the address that this person had.
		await audit(2, "team_member.remove", "back", { id: "former" });
		// Not removed any more, not removed by someone else, or closed.
		await audit(2, "team_member.remove", "returned");
		await audit(3, "team_member.invite_accept", "returned");
		await audit(2, "team_member.remove", "back");
		await audit(1, "scim.user.deactivate", "admin");
		await audit(2, "team_member.remove", "admin"); // by themselves
		await audit(2, "team_member.remove", "gone", {
			organizationId: "backfill-closed",
		});

		expect(await backfillMemberRemovals({ commit: false })).toMatchObject({
			removals: 3,
		});
		expect(await stored()).toEqual([]);

		expect(
			await backfillMemberRemovals({ commit: true, batchSize: 1 }),
		).toMatchObject({ removals: 3 });
		const expected = [
			`backfill-a backfill-gone team 2 ${hash("gone")}`,
			`backfill-a backfill-changed team 2 ${["changed", "changed.new"].map(hash).sort().join()}`,
			`backfill-b backfill-gone directory 3 ${hash("gone")}`,
		].sort();
		expect(await stored()).toEqual(expected);

		await backfillMemberRemovals({ commit: true });
		expect(await stored()).toEqual(expected);
	});

	it("keeps newer rows", async () => {
		await audit(2, "team_member.remove", "gone");
		await saveMemberHistory(db, {
			organizationId: "backfill-a",
			userId: "backfill-gone",
			mailboxHashes: [hash("gone")],
			source: "directory",
			removedAt: at(5),
		});
		await backfillMemberRemovals({ commit: true });
		expect(await stored()).toEqual([
			`backfill-a backfill-gone directory 5 ${hash("gone")}`,
		]);
	});
});
