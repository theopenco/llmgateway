import Link from "next/link";

import { Button } from "@/components/ui/button";

const titles: Record<number, string> = {
	401: "Sign in required",
	403: "Full admin access required",
	404: "Abuse report not found",
};

/** Shown when an abuse report request returns no data. */
export function AbuseReportAccessDenied({ status }: { status: number }) {
	return (
		<div className="mx-auto flex w-full max-w-3xl flex-col gap-3 px-4 py-16 text-center">
			<h1 className="text-2xl font-semibold tracking-tight">
				{titles[status] ?? "Failed to load abuse reports"}
			</h1>
			{status === 403 ? (
				<p className="text-sm text-muted-foreground">
					Abuse reports are only available to full-access admins.
				</p>
			) : status in titles ? null : (
				<p className="text-sm text-muted-foreground">
					The API returned status {status}. Reload the page to try again.
				</p>
			)}
			{status === 401 ? (
				<Button asChild className="mx-auto w-fit">
					<Link href="/login">Sign In</Link>
				</Button>
			) : null}
		</div>
	);
}
