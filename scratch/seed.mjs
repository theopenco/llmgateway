import {
	db,
	decideChildSafetyReviewCase,
	eq,
	openChildSafetyReviewCase,
	tables,
} from "@llmgateway/db";

const org = (id, name, values = {}) =>
	db
		.insert(tables.organization)
		.values({
			id,
			name,
			billingEmail: `billing@${id}.example`,
			credits: "0",
			...values,
		});
const user = async (id, organizationIds, values = {}) => {
	await db
		.insert(tables.user)
		.values({
			id,
			name: id,
			email: `${id}@northwind.example`,
			emailVerified: true,
			...values,
		});
	await db
		.insert(tables.userOrganization)
		.values(
			organizationIds.map((organizationId) => ({
				userId: id,
				organizationId,
				role: "owner",
			})),
		);
};
await org("shot-northwind", "Northwind Labs");
await org("shot-workspace", "Ada's Workspace");
await org("shot-harbor", "Harbor Studio");
await org("shot-active", "Lakeside Tools");
await org("shot-review", "Pinewood Media");
await user("ada", ["shot-northwind", "shot-workspace"]);
await user("ben", ["shot-northwind"]);
await user("cleo", ["shot-northwind", "shot-harbor"]);
await user("eve", ["shot-harbor"]);
await user("dan", ["shot-northwind"], {
	status: "deactivated",
	blockReason: "A payment dispute on this account",
});
await user("finn", ["shot-northwind"], {
	status: "deactivated",
	blockReason: "flagged by abuse script, second warning",
});
await user("gina", ["shot-active"], {
	status: "deactivated",
	blockReason: "Content that violates our Terms of Use",
});
await user("hugo", ["shot-active"]);
await user("iris", ["shot-review"]);

const signIn = await fetch("http://localhost:4002/auth/sign-in/email", {
	method: "POST",
	headers: {
		"Content-Type": "application/json",
		Origin: "http://localhost:3006",
	},
	body: JSON.stringify({
		email: "admin@example.com",
		password: "admin@example.com",
	}),
});
const cookie = signIn.headers
	.getSetCookie()
	.map((c) => c.split(";")[0])
	.join("; ");
for (const [id, internalComment] of [
	["shot-northwind", "Repeated content-filter hits on the image model."],
	["shot-harbor", "Same content as Northwind Labs, sent an hour later."],
]) {
	const res = await fetch(
		`http://localhost:4002/admin/organizations/${id}/block`,
		{
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Origin: "http://localhost:3006",
				Cookie: cookie,
			},
			body: JSON.stringify({
				category: "content_policy",
				internalComment,
				reason: "Content that violates our Terms of Use",
			}),
		},
	);
	console.log("block", id, res.status, await res.text());
	if (res.status !== 200) {
		process.exit(1);
	}
}
const { caseId } = await openChildSafetyReviewCase({
	organizationId: "shot-review",
	source: "content_filter",
	trigger: "minors_and_csam",
	requestId: "req-shot",
	score: 0.99,
});
const admin = await db.query.user.findFirst({
	where: { email: { eq: "admin@example.com" } },
});
await decideChildSafetyReviewCase(
	caseId,
	"suspend",
	{ userId: admin.id, email: admin.email },
	null,
);
console.log(
	await db
		.select({ id: tables.user.id, status: tables.user.status })
		.from(tables.user)
		.where(eq(tables.user.id, "cleo")),
);
process.exit(0);
