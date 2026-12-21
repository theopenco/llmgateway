import Link from "next/link";

/** Members another blocked organization keeps deactivated (409 `held`). */
export interface HeldMember {
	userId: string;
	heldBy: { organizationId: string; organizationName: string }[];
}

/** The `held` list of an unblock or restore refused for held members. */
export function heldMembers(error: unknown): HeldMember[] | null {
	if (typeof error !== "object" || error === null || !("held" in error)) {
		return null;
	}
	const { held } = error as { held: unknown };
	return Array.isArray(held) && held.length > 0 ? (held as HeldMember[]) : null;
}

/** Names the organizations whose block still holds members. */
export function HeldMembersNotice({ held }: { held: HeldMember[] }) {
	const organizations: { id: string; name: string }[] = [];
	for (const member of held) {
		for (const holder of member.heldBy) {
			if (!organizations.some((o) => o.id === holder.organizationId)) {
				organizations.push({
					id: holder.organizationId,
					name: holder.organizationName,
				});
			}
		}
	}
	return (
		<div
			role="alert"
			className="space-y-1 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm dark:border-amber-700 dark:bg-amber-950/40"
		>
			<p>
				{held.length} member(s) would stay deactivated: the block of another
				organization still holds them.
			</p>
			<ul className="list-disc pl-5">
				{organizations.map(({ id, name }) => (
					<li key={id}>
						<Link className="underline" href={`/organizations/${id}?tab=notes`}>
							{name}
						</Link>
					</li>
				))}
			</ul>
			<p className="text-muted-foreground">
				Unblock that organization too, or continue and keep them deactivated.
			</p>
		</div>
	);
}
