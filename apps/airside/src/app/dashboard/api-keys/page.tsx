"use client";

import { useQueryClient } from "@tanstack/react-query";
import { BookOpen, KeyRound, Loader2, Plus, Trash2 } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { toast } from "sonner";

import { AirsideMcpConnect } from "@/components/dashboard/AirsideMcpConnect";
import { useCompany } from "@/components/dashboard/company-context";
import { CreateApiKeyDialog } from "@/components/dashboard/CreateApiKeyDialog";
import { QueryError } from "@/components/dashboard/IncidentsTable";
import { RelativeDate } from "@/components/RelativeDate";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/ui/card";
import {
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@/components/ui/dialog";
import { useAppConfig } from "@/lib/config";
import { useApi } from "@/lib/fetch-client";
import { toastApiError } from "@/lib/toast-api-error";

import type { paths } from "@/lib/api/v1";

type ApiKey =
	paths["/airside/companies/{id}/api-keys"]["get"]["responses"]["200"]["content"]["application/json"]["apiKeys"][number];

const KEYS_QUERY = ["get", "/airside/companies/{id}/api-keys"];

function Message({
	title,
	children,
	action,
}: {
	title: string;
	children: React.ReactNode;
	action?: React.ReactNode;
}) {
	return (
		<Card>
			<CardContent className="flex flex-col items-center gap-3 py-12 text-center">
				<span className="bg-primary/12 text-primary flex size-11 items-center justify-center rounded-full">
					<KeyRound className="size-5" />
				</span>
				<h2 className="font-display text-lg font-bold">{title}</h2>
				<p className="text-muted-foreground max-w-md text-sm">{children}</p>
				{action}
			</CardContent>
		</Card>
	);
}

function RevokeButton({
	apiKey,
	companyId,
}: {
	apiKey: ApiKey;
	companyId: string;
}) {
	const api = useApi();
	const queryClient = useQueryClient();
	const [open, setOpen] = useState(false);
	const revoke = api.useMutation(
		"delete",
		"/airside/companies/{id}/api-keys/{keyId}",
		{
			onSuccess: async () => {
				await queryClient.invalidateQueries({ queryKey: KEYS_QUERY });
				setOpen(false);
				toast.success(`${apiKey.name} no longer works.`);
			},
			onError: (error) => {
				toastApiError(error, "Failed to revoke the key");
			},
		},
	);
	return (
		<Dialog open={open} onOpenChange={setOpen}>
			<DialogTrigger asChild>
				<Button
					size="sm"
					variant="outline"
					data-testid={`api-key-revoke-${apiKey.id}`}
				>
					<Trash2 className="size-3.5" /> Revoke
				</Button>
			</DialogTrigger>
			<DialogContent>
				<DialogHeader>
					<DialogTitle className="font-display">
						Revoke {apiKey.name}?
					</DialogTitle>
					<DialogDescription>
						Everything that uses this key stops working at once. You cannot undo
						this. Changes it already filed stay as they are.
					</DialogDescription>
				</DialogHeader>
				<DialogFooter>
					<DialogClose asChild>
						<Button variant="outline">Keep it</Button>
					</DialogClose>
					<Button
						variant="destructive"
						disabled={revoke.isPending}
						data-testid="api-key-revoke-confirm"
						onClick={() =>
							revoke.mutate({
								params: { path: { id: companyId, keyId: apiKey.id } },
							})
						}
					>
						{revoke.isPending ? "Revoking…" : "Revoke key"}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

function KeyRow({ apiKey, companyId }: { apiKey: ApiKey; companyId: string }) {
	return (
		<li
			className="flex flex-col gap-3 py-4 first:pt-0 last:pb-0 sm:flex-row sm:items-center"
			data-testid={`api-key-${apiKey.id}`}
		>
			<div className="min-w-0 flex-1 space-y-1.5">
				<div className="flex flex-wrap items-center gap-2">
					<span className="min-w-0 truncate font-semibold">{apiKey.name}</span>
					<Badge
						variant={apiKey.access === "read_write" ? "default" : "secondary"}
					>
						{apiKey.access === "read_write" ? "read + write" : "read"}
					</Badge>
					{apiKey.status === "expired" ? (
						<Badge variant="pending">expired</Badge>
					) : null}
					{apiKey.status === "blocked" ? (
						<Badge variant="destructive">blocked</Badge>
					) : null}
					{apiKey.status === "revoked" ? (
						<Badge variant="secondary">revoked</Badge>
					) : null}
				</div>
				<div className="text-muted-foreground flex flex-wrap gap-x-4 gap-y-1 text-xs">
					<span className="font-mono">{apiKey.maskedToken}</span>
					<span>
						{apiKey.lastUsedAt ? (
							<>
								Used <RelativeDate date={apiKey.lastUsedAt} />
							</>
						) : (
							"Never used"
						)}
					</span>
					<span>
						{apiKey.revokedAt ? (
							<>
								Revoked <RelativeDate date={apiKey.revokedAt} />
							</>
						) : apiKey.expiresAt ? (
							<>
								{apiKey.status === "expired" ? "Expired" : "Expires"}{" "}
								<RelativeDate date={apiKey.expiresAt} />
							</>
						) : (
							"No expiry"
						)}
					</span>
					<span className="min-w-0 break-words">
						Created <RelativeDate date={apiKey.createdAt} />
						{apiKey.createdByEmail ? ` by ${apiKey.createdByEmail}` : null}
					</span>
				</div>
				{apiKey.status === "blocked" ? (
					<p className="text-muted-foreground text-xs">
						Its creator no longer owns the company, so the API refuses it.
						Create a new key and revoke this one.
					</p>
				) : null}
			</div>
			{apiKey.status === "revoked" ? null : (
				<RevokeButton apiKey={apiKey} companyId={companyId} />
			)}
		</li>
	);
}

function KeyList({
	apiKeys,
	companyId,
}: {
	apiKeys: ApiKey[];
	companyId: string;
}) {
	return (
		<ul className="divide-border divide-y">
			{apiKeys.map((apiKey) => (
				<KeyRow key={apiKey.id} apiKey={apiKey} companyId={companyId} />
			))}
		</ul>
	);
}

export default function ApiKeysPage() {
	const api = useApi();
	const { docsUrl } = useAppConfig();
	const { company, isLoading: companyLoading } = useCompany();
	const [creating, setCreating] = useState(false);
	const isOwner = company?.role === "owner";
	const hasProvider = Boolean(
		company?.claims.some((claim) => claim.status === "active"),
	);

	const keysQuery = api.useQuery(
		"get",
		"/airside/companies/{id}/api-keys",
		{ params: { path: { id: company?.id ?? "" } } },
		{ enabled: isOwner },
	);

	if (companyLoading || (isOwner && keysQuery.isLoading)) {
		return (
			<div className="flex h-64 items-center justify-center">
				<Loader2 className="text-muted-foreground size-5 animate-spin" />
			</div>
		);
	}

	if (!company) {
		return (
			<p className="text-muted-foreground py-20 text-center text-sm">
				Register your company first —{" "}
				<Link href="/onboarding" className="text-primary hover:underline">
					start onboarding
				</Link>
				.
			</p>
		);
	}

	const apiKeys = keysQuery.data?.apiKeys ?? [];
	const current = apiKeys.filter((key) => key.status !== "revoked");
	const revoked = apiKeys.filter((key) => key.status === "revoked");
	const activeCount = current.filter((key) => key.status !== "expired").length;
	const limit = keysQuery.data?.limit ?? 10;
	const canCreate = isOwner && hasProvider && !keysQuery.isLoadingError;

	return (
		<div className="space-y-6" data-testid="api-keys-page">
			<div className="flex flex-wrap items-end justify-between gap-4">
				<div>
					<p className="text-primary font-mono text-[0.65rem] tracking-[0.3em] uppercase">
						Airside API
					</p>
					<h1 className="font-display text-3xl font-black tracking-tight">
						API keys
					</h1>
				</div>
				<div className="flex flex-wrap gap-2">
					<Button variant="outline" asChild>
						<a
							href={`${docsUrl}/features/airside-api`}
							target="_blank"
							rel="noopener noreferrer"
						>
							<BookOpen className="size-4" /> API docs
						</a>
					</Button>
					{canCreate && current.length > 0 ? (
						<Button
							className="font-semibold"
							disabled={activeCount >= limit}
							onClick={() => setCreating(true)}
							data-testid="api-key-create"
						>
							<Plus className="size-4" /> New key
						</Button>
					) : null}
				</div>
			</div>

			{!isOwner ? (
				<Message title="Ask an owner for a key">
					Only owners of {company.name} can create, see and revoke API keys. An
					owner can create one here and share it with you safely.
				</Message>
			) : keysQuery.isLoadingError ? (
				<QueryError
					message="Couldn't load your API keys."
					onRetry={() => void keysQuery.refetch()}
					retrying={keysQuery.isFetching}
				/>
			) : current.length === 0 ? (
				hasProvider ? (
					<Message
						title="Run Airside from your own systems"
						action={
							<Button
								className="mt-2 font-semibold"
								onClick={() => setCreating(true)}
								data-testid="api-key-create"
							>
								<Plus className="size-4" /> Create your first key
							</Button>
						}
					>
						A key lets your code add models, file prices, and read traffic,
						incidents and payouts. Prices and fees filed with it wait for our
						approval unless we agreed otherwise with you.
					</Message>
				) : (
					<Message title="Your provider comes first">
						API keys work once we have approved a provider for {company.name}.
					</Message>
				)
			) : (
				<Card>
					<CardHeader>
						<CardTitle className="font-display">
							Keys of {company.name}
						</CardTitle>
						<CardDescription>
							{activeCount} of {limit} in use. A key acts for the owner who
							created it and stops if they are no longer an owner.
						</CardDescription>
					</CardHeader>
					<CardContent>
						<KeyList apiKeys={current} companyId={company.id} />
					</CardContent>
				</Card>
			)}
			{hasProvider ? <AirsideMcpConnect /> : null}
			{revoked.length > 0 ? (
				<Card data-testid="api-keys-revoked">
					<CardHeader>
						<CardTitle className="font-display">Revoked keys</CardTitle>
						<CardDescription>
							They no longer work. The history keeps naming them.
						</CardDescription>
					</CardHeader>
					<CardContent>
						<KeyList apiKeys={revoked} companyId={company.id} />
					</CardContent>
				</Card>
			) : null}
			{canCreate ? (
				<CreateApiKeyDialog
					companyId={company.id}
					open={creating}
					onOpenChange={setCreating}
				/>
			) : null}
		</div>
	);
}
