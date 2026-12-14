import Link from "next/link";

import { Badge } from "@/components/ui/badge";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/ui/card";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/ui/table";

import type { paths } from "@/lib/api/v1";

type LinkedAccountsResponse =
	paths["/admin/organizations/{orgId}/linked-accounts"]["get"]["responses"]["200"]["content"]["application/json"];
type LinkedOrganization =
	LinkedAccountsResponse["members"][number]["otherOrganizations"][number];

function formatDateTime(dateString: string) {
	return new Date(dateString).toLocaleString("en-US", {
		year: "numeric",
		month: "short",
		day: "numeric",
		hour: "2-digit",
		minute: "2-digit",
	});
}

function OrganizationLinks({
	organizations,
}: {
	organizations: LinkedOrganization[];
}) {
	if (!organizations.length) {
		return <span className="text-muted-foreground">None</span>;
	}
	return (
		<div className="flex flex-col gap-1">
			{organizations.map((org) => (
				<div key={org.id} className="flex flex-wrap items-center gap-1.5">
					<Link
						href={`/organizations/${encodeURIComponent(org.id)}`}
						className="font-medium hover:underline"
					>
						{org.name}
					</Link>
					{org.kind && org.kind !== "default" ? (
						<Badge variant="outline">{org.kind}</Badge>
					) : null}
					{org.status && org.status !== "active" ? (
						<Badge variant="destructive">{org.status}</Badge>
					) : null}
					{org.riskFlagged ? (
						<Badge variant="destructive">risk flagged</Badge>
					) : null}
					<span className="text-xs text-muted-foreground">
						{org.role} · ${Number(org.credits).toFixed(2)} credits · created{" "}
						{formatDateTime(org.createdAt)}
					</span>
				</div>
			))}
		</div>
	);
}

export function LinkedAccountsTab({ data }: { data: LinkedAccountsResponse }) {
	return (
		<div className="space-y-4">
			<Card>
				<CardHeader>
					<CardTitle>Accounts sharing a sign-in IP</CardTitle>
					<CardDescription>
						Other users who signed in from any of the members&apos; IP addresses
						({data.ipAddresses.length} IPs). Shared offices and mobile networks
						also match, so treat this as a lead, not proof.
					</CardDescription>
				</CardHeader>
				<CardContent>
					{data.sharedIpAccounts.length ? (
						<Table>
							<TableHeader>
								<TableRow>
									<TableHead>User</TableHead>
									<TableHead>Shared IPs</TableHead>
									<TableHead>Seen</TableHead>
									<TableHead>Organizations</TableHead>
								</TableRow>
							</TableHeader>
							<TableBody>
								{data.sharedIpAccounts.map((account) => (
									<TableRow key={account.id}>
										<TableCell className="align-top">
											<div className="font-medium">{account.email}</div>
											<div className="text-xs text-muted-foreground">
												joined {formatDateTime(account.createdAt)}
												{account.status !== "active"
													? ` · ${account.status}`
													: ""}
												{account.riskStatus !== "none"
													? ` · risk ${account.riskStatus}`
													: ""}
											</div>
										</TableCell>
										<TableCell className="align-top font-mono text-xs">
											{account.sharedIps.join(", ")}
										</TableCell>
										<TableCell className="align-top text-xs">
											{formatDateTime(account.firstSeen)} –{" "}
											{formatDateTime(account.lastSeen)}
										</TableCell>
										<TableCell className="align-top">
											<OrganizationLinks
												organizations={account.organizations}
											/>
										</TableCell>
									</TableRow>
								))}
							</TableBody>
						</Table>
					) : (
						<p className="text-sm text-muted-foreground">
							No other accounts signed in from these IPs.
						</p>
					)}
				</CardContent>
			</Card>

			{data.members.map((member) => (
				<Card key={member.id}>
					<CardHeader>
						<CardTitle className="text-base">{member.email}</CardTitle>
						<CardDescription>
							Joined {formatDateTime(member.createdAt)}
							{member.riskStatus !== "none"
								? ` · risk ${member.riskStatus}`
								: ""}
						</CardDescription>
					</CardHeader>
					<CardContent className="space-y-4">
						<div>
							<div className="mb-1 text-sm font-medium">
								Other organizations
							</div>
							<OrganizationLinks organizations={member.otherOrganizations} />
						</div>
						<div>
							<div className="mb-1 text-sm font-medium">
								Recent sessions ({member.sessions.length})
							</div>
							{member.sessions.length ? (
								<Table>
									<TableHeader>
										<TableRow>
											<TableHead>Signed in</TableHead>
											<TableHead>Last active</TableHead>
											<TableHead>IP</TableHead>
											<TableHead>User agent</TableHead>
										</TableRow>
									</TableHeader>
									<TableBody>
										{member.sessions.map((session) => (
											<TableRow key={session.createdAt + session.ipAddress}>
												<TableCell className="text-xs">
													{formatDateTime(session.createdAt)}
												</TableCell>
												<TableCell className="text-xs">
													{formatDateTime(session.lastActiveAt)}
												</TableCell>
												<TableCell className="font-mono text-xs">
													{session.ipAddress ?? "—"}
												</TableCell>
												<TableCell className="max-w-md truncate text-xs text-muted-foreground">
													{session.userAgent ?? "—"}
												</TableCell>
											</TableRow>
										))}
									</TableBody>
								</Table>
							) : (
								<p className="text-sm text-muted-foreground">No sessions.</p>
							)}
						</div>
					</CardContent>
				</Card>
			))}
		</div>
	);
}
