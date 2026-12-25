import { Droplet, Search } from "lucide-react";
import Link from "next/link";

import {
	BloodGatewayMasterSwitch,
	BloodGatewayOptIn,
	BloodGatewayTurnOffButton,
} from "@/components/blood-gateway-controls";
import { SearchForm } from "@/components/search-form";
import { SignInPrompt } from "@/components/sign-in-prompt";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { requireSession } from "@/lib/require-session";
import { createServerApiClient } from "@/lib/server-api";

import type { paths } from "@/lib/api/v1";
import type { ReactNode } from "react";

type SearchResult =
	paths["/admin/blood-gateway/search"]["get"]["responses"][200]["content"]["application/json"];
type Organization = SearchResult["organizations"][number];

const MIN_SEARCH_LENGTH = 2;

function planLabel({ kind, plan, devPlan }: Organization): string {
	if (kind === "devpass") {
		return devPlan === "none" ? "DevPass" : `DevPass ${devPlan}`;
	}
	return kind === "chat" ? "Chat" : plan;
}

function OrganizationRow({
	organization,
	detail,
	badge,
	children,
}: {
	organization: Organization;
	detail?: string | null;
	badge?: string;
	children: ReactNode;
}) {
	return (
		<li className="flex items-center justify-between gap-4 py-3">
			<div className="min-w-0">
				<div className="flex flex-wrap items-center gap-2">
					<Link
						href={`/organizations/${organization.id}`}
						className="min-w-0 truncate font-medium hover:underline"
					>
						{organization.name}
					</Link>
					<Badge variant="outline">{planLabel(organization)}</Badge>
					{badge && <Badge variant="secondary">{badge}</Badge>}
				</div>
				<p className="truncate text-sm text-muted-foreground">
					{organization.ownerEmail ?? "No owner"}
				</p>
				{detail && <p className="text-xs text-muted-foreground">{detail}</p>}
			</div>
			<div className="flex shrink-0 items-center">{children}</div>
		</li>
	);
}

function SearchRow({
	organization,
	role,
}: {
	organization: Organization;
	role?: string;
}) {
	return (
		<OrganizationRow organization={organization} badge={role}>
			<BloodGatewayOptIn
				orgId={organization.id}
				orgName={organization.name}
				enabled={organization.bloodGatewayEnabled}
			/>
		</OrganizationRow>
	);
}

function SearchResults({ result }: { result: SearchResult }) {
	if (result.users.length === 0 && result.organizations.length === 0) {
		return (
			<p className="text-sm text-muted-foreground">
				No user or organization found.
			</p>
		);
	}
	return (
		<div className="flex flex-col gap-6">
			{result.users.map((user) => (
				<section key={user.id}>
					<h3 className="truncate text-sm font-medium">
						{user.name ? `${user.name} · ${user.email}` : user.email}
					</h3>
					{user.organizations.length === 0 ? (
						<p className="py-3 text-sm text-muted-foreground">
							No organizations.
						</p>
					) : (
						<ul className="divide-y divide-border/60">
							{user.organizations.map((organization) => (
								<SearchRow
									key={organization.id}
									organization={organization}
									role={organization.role}
								/>
							))}
						</ul>
					)}
				</section>
			))}
			{result.organizations.length > 0 && (
				<section>
					<h3 className="text-sm font-medium">Organizations</h3>
					<ul className="divide-y divide-border/60">
						{result.organizations.map((organization) => (
							<SearchRow key={organization.id} organization={organization} />
						))}
					</ul>
				</section>
			)}
		</div>
	);
}

function enabledDetail(at: string | null, by: string | null): string | null {
	if (!at) {
		return null;
	}
	const date = new Date(at).toLocaleString("en-US", {
		dateStyle: "medium",
		timeStyle: "short",
		timeZone: "UTC",
	});
	return `On since ${date} UTC${by ? `, by ${by}` : ""}`;
}

export default async function BloodGatewayPage({
	searchParams,
}: {
	searchParams: Promise<{ q?: string }>;
}) {
	await requireSession();
	const query = (await searchParams).q?.trim() ?? "";

	const $api = await createServerApiClient();
	const [settings, list, search] = await Promise.all([
		$api.GET("/admin/settings/blood-gateway"),
		$api.GET("/admin/blood-gateway/organizations"),
		query.length >= MIN_SEARCH_LENGTH
			? $api.GET("/admin/blood-gateway/search", {
					params: { query: { q: query } },
				})
			: null,
	]);
	if (!settings.data || !list.data) {
		return <SignInPrompt />;
	}
	const { organizations } = list.data;

	return (
		<div className="mx-auto flex w-full max-w-3xl flex-col gap-6 px-4 py-8 md:px-8">
			<header className="flex items-center gap-3">
				<div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
					<Droplet className="h-5 w-5" />
				</div>
				<div>
					<h1 className="text-2xl font-semibold tracking-tight">
						Blood gateway
					</h1>
					<p className="text-sm text-muted-foreground">
						Organizations whose requests the Blood gateway serves
					</p>
				</div>
			</header>

			<Card>
				<CardHeader>
					<CardTitle>Master switch</CardTitle>
					<CardDescription>
						Off sends everyone back to the TypeScript gateway within seconds and
						keeps the list below.
					</CardDescription>
				</CardHeader>
				<CardContent>
					<BloodGatewayMasterSwitch enabled={settings.data.enabled} />
				</CardContent>
			</Card>

			<Card>
				<CardHeader>
					<CardTitle>Add organizations</CardTitle>
					<CardDescription>
						Find a person by email or name, or an organization by name or id.
					</CardDescription>
				</CardHeader>
				<CardContent className="flex flex-col gap-6">
					<SearchForm
						pathname="/blood-gateway"
						params={[{ name: "q" }]}
						className="flex gap-2"
					>
						<Input
							key={query}
							name="q"
							type="search"
							aria-label="User or organization"
							placeholder="User or organization"
							defaultValue={query}
							minLength={MIN_SEARCH_LENGTH}
						/>
						<Button type="submit" variant="outline">
							<Search className="h-4 w-4" />
							Search
						</Button>
					</SearchForm>
					{search &&
						(search.data ? (
							<SearchResults result={search.data} />
						) : (
							<p className="text-sm text-destructive">
								The search failed. Try again.
							</p>
						))}
				</CardContent>
			</Card>

			<Card>
				<CardHeader>
					<CardTitle>On the Blood gateway ({organizations.length})</CardTitle>
					{!settings.data.enabled && organizations.length > 0 && (
						<CardDescription>
							Not forwarded while the master switch is off.
						</CardDescription>
					)}
				</CardHeader>
				<CardContent>
					{organizations.length === 0 ? (
						<p className="text-sm text-muted-foreground">
							No organization is on.
						</p>
					) : (
						<ul className="divide-y divide-border/60">
							{organizations.map((organization) => (
								<OrganizationRow
									key={organization.id}
									organization={organization}
									detail={enabledDetail(
										organization.enabledAt,
										organization.enabledBy,
									)}
								>
									<BloodGatewayTurnOffButton
										orgId={organization.id}
										orgName={organization.name}
									/>
								</OrganizationRow>
							))}
						</ul>
					)}
				</CardContent>
			</Card>
		</div>
	);
}
