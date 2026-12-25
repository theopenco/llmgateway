import { ShieldAlert } from "lucide-react";
import Link from "next/link";

import {
	BlockedAddressFlagToggle,
	ReviewSignInFlagButton,
	SignInRecordsToggle,
} from "@/components/sign-in-flag-controls";
import { SignInPrompt } from "@/components/sign-in-prompt";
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
import { canWrite } from "@/lib/admin-role";
import { getSessionAdminRole } from "@/lib/get-admin-role";
import { requireSession } from "@/lib/require-session";
import { createServerApiClient } from "@/lib/server-api";

interface SignInFlagsPageProps {
	searchParams: Promise<{ status?: string }>;
}

export default async function SignInFlagsPage({
	searchParams,
}: SignInFlagsPageProps) {
	await requireSession();
	const status = (await searchParams).status === "all" ? "all" : "open";
	const role = await getSessionAdminRole();
	if (!canWrite(role)) {
		return (
			<p className="p-8 text-sm text-muted-foreground">
				Sign-in flags are visible to full-access admins only.
			</p>
		);
	}
	const $api = await createServerApiClient();
	const [records, setting, flags] = await Promise.all([
		$api.GET("/admin/settings/sign-in-records"),
		$api.GET("/admin/settings/blocked-address-flag"),
		$api.GET("/admin/sign-in-flags", { params: { query: { status } } }),
	]);
	if (!records.data || !setting.data || !flags.data) {
		return <SignInPrompt />;
	}

	return (
		<div className="mx-auto flex w-full max-w-5xl flex-col gap-6 px-4 py-8 md:px-8">
			<header className="flex items-center gap-3">
				<div className="flex h-10 w-10 items-center justify-center rounded-lg bg-primary/10 text-primary">
					<ShieldAlert className="h-5 w-5" />
				</div>
				<div>
					<h1 className="text-2xl font-semibold tracking-tight">
						Sign-in flags
					</h1>
					<p className="text-sm text-muted-foreground">
						Sign-ups and sign-ins from an address a blocked account also used
					</p>
				</div>
			</header>

			<Card>
				<CardHeader>
					<CardTitle>Keep sign-in addresses</CardTitle>
					<CardDescription>
						When on, the address and browser of each sign-in are kept for 24
						months after they were last seen or, for a deactivated account,
						after the deactivation, whichever is later. A legal or child-safety
						hold keeps them longer. Linked Accounts then still shows them to
						full admins after a block. Off by default; sessions from before it
						was turned on are copied only when their account is blocked.
					</CardDescription>
				</CardHeader>
				<CardContent>
					<SignInRecordsToggle enabled={records.data.enabled} />
				</CardContent>
			</Card>

			<Card>
				<CardHeader>
					<CardTitle>Flag blocked addresses</CardTitle>
					<CardDescription>
						When on, a sign-up or sign-in from an address of a deactivated
						account is listed here for review, once per address and browser. It
						never blocks the account. Checked as people sign in; needs sign-in
						addresses to be kept. Off by default.
					</CardDescription>
				</CardHeader>
				<CardContent>
					<BlockedAddressFlagToggle enabled={setting.data.enabled} />
				</CardContent>
			</Card>

			<div className="flex gap-2 text-sm">
				<Link
					href="/sign-in-flags"
					className={
						status === "open" ? "font-medium" : "text-muted-foreground"
					}
				>
					Open
				</Link>
				<Link
					href="/sign-in-flags?status=all"
					className={status === "all" ? "font-medium" : "text-muted-foreground"}
				>
					All
				</Link>
			</div>

			<div className="overflow-x-auto rounded-lg border border-border/60 bg-card">
				<Table>
					<TableHeader>
						<TableRow>
							<TableHead>Flagged</TableHead>
							<TableHead>Account</TableHead>
							<TableHead>Address</TableHead>
							<TableHead>Matches blocked account</TableHead>
							<TableHead className="text-right">Review</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{flags.data.flags.length === 0 ? (
							<TableRow>
								<TableCell
									colSpan={5}
									className="py-8 text-center text-muted-foreground"
								>
									Nothing to review.
								</TableCell>
							</TableRow>
						) : (
							flags.data.flags.map((flag) => (
								<TableRow key={flag.id}>
									<TableCell className="whitespace-nowrap text-sm">
										{new Date(flag.flaggedAt).toLocaleString("en-US", {
											dateStyle: "medium",
											timeStyle: "short",
										})}
										<div>
											<Badge variant="outline">
												{flag.source === "signup" ? "Sign-up" : "Sign-in"}
											</Badge>
										</div>
									</TableCell>
									<TableCell className="text-sm">
										{flag.user?.email ?? "—"}
									</TableCell>
									<TableCell className="font-mono text-xs">
										{flag.ipAddress}
									</TableCell>
									<TableCell className="text-sm">
										{flag.matchedUser?.email ?? "—"}
									</TableCell>
									<TableCell className="text-right">
										{flag.reviewedAt ? (
											<Badge variant="secondary">Reviewed</Badge>
										) : (
											<ReviewSignInFlagButton id={flag.id} />
										)}
									</TableCell>
								</TableRow>
							))
						)}
					</TableBody>
				</Table>
			</div>
		</div>
	);
}
