"use client";

import { useQueryClient } from "@tanstack/react-query";
import Decimal from "decimal.js";
import {
	AlertTriangle,
	Check,
	ChevronLeft,
	ChevronRight,
	Loader2,
	ShieldCheck,
	X,
} from "lucide-react";
import { Fragment, useState } from "react";
import { toast } from "sonner";

import { AuditReportEntry } from "@/components/airside-audit-reports";
import { AirsideListingsTable } from "@/components/airside-listings-table";
import {
	ModelVerificationDialog,
	VerificationStatusBadge,
} from "@/components/model-verification-dialog";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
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
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/ui/table";
import { canWrite, canReadFinancials } from "@/lib/admin-role";
import { useAdminRole } from "@/lib/admin-role-context";
import { apiErrorMessage } from "@/lib/api-error";
import { useApi } from "@/lib/fetch-client";

import { CONTEXT_TIER_TOLERANCE } from "@llmgateway/models";
import { formatPerMillion } from "@llmgateway/shared/airside-billing";
import { formatNumber } from "@llmgateway/shared/number-format";

import type { ModelVerification } from "@/components/model-verification-dialog";

function FilingQueryError({
	message,
	onRetry,
}: {
	message: string;
	onRetry: () => void;
}) {
	return (
		<div
			role="alert"
			className="flex items-center justify-between gap-3 py-4 text-sm"
		>
			<p>{message}</p>
			<Button variant="outline" size="sm" onClick={onRetry}>
				Retry
			</Button>
		</div>
	);
}

type FilingStatus = "pending" | "approved" | "rejected";

const PAGE_SIZE = 50;

function Pager({
	page,
	total,
	onPageChange,
	testId,
}: {
	page: number;
	total: number;
	onPageChange: (page: number) => void;
	testId: string;
}) {
	const totalPages = Math.ceil(total / PAGE_SIZE);
	// Still render past the last page (e.g. after approving its only row)
	// so the reviewer can step back.
	if (totalPages <= 1 && page <= 1) {
		return null;
	}
	const offset = (page - 1) * PAGE_SIZE;
	return (
		<div
			className="flex items-center justify-between pt-4"
			data-testid={testId}
		>
			<p className="text-muted-foreground text-sm">
				{offset < total
					? `Showing ${offset + 1} to ${Math.min(offset + PAGE_SIZE, total)} of ${total}`
					: null}
			</p>
			<div className="flex items-center gap-2">
				<Button
					variant="outline"
					size="sm"
					disabled={page <= 1}
					onClick={() => onPageChange(page - 1)}
				>
					<ChevronLeft className="h-4 w-4" />
					Previous
				</Button>
				<span className="text-sm">
					Page {page} of {totalPages}
				</span>
				<Button
					variant="outline"
					size="sm"
					disabled={page >= totalPages}
					onClick={() => onPageChange(page + 1)}
				>
					Next
					<ChevronRight className="h-4 w-4" />
				</Button>
			</div>
		</div>
	);
}

function formatMetadataValue(value: unknown): string {
	if (value === null || value === undefined) {
		return "—";
	}
	return Array.isArray(value) ? value.join(", ") : String(value);
}

const STATUS_BADGE: Record<
	FilingStatus,
	"default" | "secondary" | "destructive" | "outline"
> = {
	pending: "outline",
	approved: "secondary",
	rejected: "destructive",
};

export function AirsideFilingsClient() {
	const $api = useApi();
	const queryClient = useQueryClient();
	const role = useAdminRole();
	const isAdmin = canWrite(role);
	const showFinancials = canReadFinancials(role);
	const [status, setStatus] = useState<FilingStatus | "all">("pending");
	const [filingsPage, setFilingsPage] = useState(1);
	const [routingPage, setRoutingPage] = useState(1);
	const [claimsPage, setClaimsPage] = useState(1);
	const [activeClaimsPage, setActiveClaimsPage] = useState(1);
	const [brandingPage, setBrandingPage] = useState(1);
	const [providerKeyPage, setProviderKeyPage] = useState(1);
	const [codesPage, setCodesPage] = useState(1);
	const pageQuery = (page: number) => ({
		limit: PAGE_SIZE,
		offset: (page - 1) * PAGE_SIZE,
	});
	const [rejecting, setRejecting] = useState<{
		kind: "filing" | "claim" | "revoke" | "routing";
		id: string;
	} | null>(null);
	const [rejectNote, setRejectNote] = useState("");
	const [codeNote, setCodeNote] = useState("");
	const [codeMaxUses, setCodeMaxUses] = useState("1");

	const query = $api.useQuery("get", "/admin/airside/filings", {
		params: {
			query: {
				...(status === "all" ? {} : { status }),
				...pageQuery(filingsPage),
				routingOffset: (routingPage - 1) * PAGE_SIZE,
			},
		},
	});
	const claimsQuery = $api.useQuery("get", "/admin/airside/claims", {
		params: { query: { status: "pending", ...pageQuery(claimsPage) } },
	});
	const activeClaimsQuery = $api.useQuery(
		"get",
		"/admin/airside/claims",
		{ params: { query: { status: "active", ...pageQuery(activeClaimsPage) } } },
		{ enabled: status === "approved" },
	);

	const invalidate = () => {
		void queryClient.invalidateQueries({
			predicate: (q) =>
				Array.isArray(q.queryKey) &&
				JSON.stringify(q.queryKey).includes("/admin/airside/"),
		});
	};

	const approveMutation = $api.useMutation(
		"post",
		"/admin/airside/filings/{id}/approve",
		{
			onSuccess: () => {
				toast.success("Filing approved.");
				invalidate();
			},
			onError: (error) => {
				toast.error(apiErrorMessage(error, "The review action failed"));
			},
		},
	);

	const rejectMutation = $api.useMutation(
		"post",
		"/admin/airside/filings/{id}/reject",
		{
			onSuccess: () => {
				toast.success("Filing rejected.");
				setRejecting(null);
				setRejectNote("");
				invalidate();
			},
			onError: (error) => {
				toast.error(apiErrorMessage(error, "The review action failed"));
			},
		},
	);

	const approveClaimMutation = $api.useMutation(
		"post",
		"/admin/airside/claims/{id}/approve",
		{
			onSuccess: () => {
				toast.success("Carrier claim approved.");
				invalidate();
			},
			onError: (error) => {
				toast.error(apiErrorMessage(error, "The review action failed"));
			},
		},
	);

	const brandingQuery = $api.useQuery("get", "/admin/airside/claims", {
		params: {
			query: { pendingBranding: "true", ...pageQuery(brandingPage) },
		},
	});
	const approveBrandingMutation = $api.useMutation(
		"post",
		"/admin/airside/claims/{id}/branding/approve",
		{
			onSuccess: () => {
				toast.success("Branding change approved.");
				invalidate();
			},
			onError: (error) => {
				toast.error(apiErrorMessage(error, "The review action failed"));
			},
		},
	);
	const rejectBrandingMutation = $api.useMutation(
		"post",
		"/admin/airside/claims/{id}/branding/reject",
		{
			onSuccess: () => {
				toast.success("Branding change rejected.");
				invalidate();
			},
			onError: (error) => {
				toast.error(apiErrorMessage(error, "The review action failed"));
			},
		},
	);

	const providerKeyQuery = $api.useQuery("get", "/admin/airside/claims", {
		params: {
			query: { pendingProviderKey: "true", ...pageQuery(providerKeyPage) },
		},
	});
	const approveProviderKeyMutation = $api.useMutation(
		"post",
		"/admin/airside/claims/{id}/provider-key/approve",
		{
			onSuccess: () => {
				toast.success("Provider key approved — it now serves traffic.");
				invalidate();
			},
			onError: (error) => {
				toast.error(apiErrorMessage(error, "The review action failed"));
			},
		},
	);
	const rejectProviderKeyMutation = $api.useMutation(
		"post",
		"/admin/airside/claims/{id}/provider-key/reject",
		{
			onSuccess: () => {
				toast.success("Provider key rejected.");
				invalidate();
			},
			onError: (error) => {
				toast.error(apiErrorMessage(error, "The review action failed"));
			},
		},
	);

	const rejectClaimMutation = $api.useMutation(
		"post",
		"/admin/airside/claims/{id}/reject",
		{
			onSuccess: () => {
				toast.success("Carrier claim rejected.");
				setRejecting(null);
				setRejectNote("");
				invalidate();
			},
			onError: (error) => {
				toast.error(apiErrorMessage(error, "The review action failed"));
			},
		},
	);

	const revokeClaimMutation = $api.useMutation(
		"post",
		"/admin/airside/claims/{id}/revoke",
		{
			onSuccess: () => {
				toast.success("Carrier claim revoked.");
				setRejecting(null);
				setRejectNote("");
				invalidate();
			},
			onError: (error) => {
				toast.error(apiErrorMessage(error, "The review action failed"));
			},
		},
	);

	const approveRoutingMutation = $api.useMutation(
		"post",
		"/admin/airside/routing-filings/{id}/approve",
		{
			onSuccess: () => {
				toast.success("Fare change approved — routing settings updated.");
				invalidate();
			},
			onError: (error) => {
				toast.error(apiErrorMessage(error, "The review action failed"));
			},
		},
	);

	const rejectRoutingMutation = $api.useMutation(
		"post",
		"/admin/airside/routing-filings/{id}/reject",
		{
			onSuccess: () => {
				toast.success("Fare change rejected.");
				setRejecting(null);
				setRejectNote("");
				invalidate();
			},
			onError: (error) => {
				toast.error(apiErrorMessage(error, "The review action failed"));
			},
		},
	);

	const codesQuery = $api.useQuery("get", "/admin/airside/invite-codes", {
		params: { query: pageQuery(codesPage) },
	});

	const mintCodeMutation = $api.useMutation(
		"post",
		"/admin/airside/invite-codes",
		{
			onSuccess: (data) => {
				toast.success(`Minted ${data.code.code}`);
				setCodeNote("");
				setCodeMaxUses("1");
				invalidate();
			},
			onError: (error) => {
				toast.error(apiErrorMessage(error, "Failed to mint the code"));
			},
		},
	);

	const revokeCodeMutation = $api.useMutation(
		"post",
		"/admin/airside/invite-codes/{id}/revoke",
		{
			onSuccess: () => {
				toast.success("Invite code revoked.");
				invalidate();
			},
			onError: (error) => {
				toast.error(apiErrorMessage(error, "Failed to revoke the code"));
			},
		},
	);

	const filings = query.data?.filings ?? [];
	const filingModelIds = filings.map((filing) => filing.model.id);
	const verificationsQuery = $api.useQuery(
		"get",
		"/admin/model-verifications",
		{ params: { query: { draftModelIds: filingModelIds.join(",") } } },
		{
			enabled: filingModelIds.length > 0,
			refetchInterval: (q) =>
				q.state.data?.entries.some(
					(entry) =>
						entry.verification.status === "queued" ||
						entry.verification.status === "running",
				)
					? 2_000
					: false,
		},
	);
	const verificationByModel = new Map(
		(verificationsQuery.data?.entries ?? [])
			.filter((entry) => entry.draftModelId)
			.map((entry) => [
				entry.draftModelId as string,
				entry.verification as ModelVerification,
			]),
	);
	const routingFilings = query.data?.routingFilings ?? [];
	const pendingClaims = claimsQuery.data?.claims ?? [];
	const activeClaims =
		status === "approved" ? (activeClaimsQuery.data?.claims ?? []) : [];
	const inviteCodes = codesQuery.data?.codes ?? [];

	return (
		<div className="space-y-6 p-6">
			<div className="flex flex-wrap items-center justify-between gap-3">
				<div>
					<h1 className="text-2xl font-bold">Airside review</h1>
					<p className="text-muted-foreground text-sm">
						Carrier claims, model listings and price changes awaiting review.
						{query.data ? ` ${query.data.pendingCount} filings pending.` : ""}
						{claimsQuery.data
							? ` ${claimsQuery.data.pendingCount} claims pending.`
							: ""}
					</p>
				</div>
				<div className="flex gap-1">
					{(["pending", "approved", "rejected", "all"] as const).map((s) => (
						<Button
							key={s}
							size="sm"
							variant={status === s ? "default" : "outline"}
							onClick={() => {
								setStatus(s);
								setFilingsPage(1);
								setRoutingPage(1);
								setActiveClaimsPage(1);
							}}
						>
							{s}
						</Button>
					))}
				</div>
			</div>

			<Card>
				<CardHeader>
					<CardTitle>Carrier claims</CardTitle>
					<CardDescription>
						New carriers only go live once their claim is approved. Their email
						domain already matched the provider's endpoint domain.
					</CardDescription>
				</CardHeader>
				<CardContent>
					{claimsQuery.isError && !claimsQuery.data ? (
						<FilingQueryError
							message="Could not load carrier claims."
							onRetry={() => void claimsQuery.refetch()}
						/>
					) : pendingClaims.length === 0 ? (
						<p className="text-muted-foreground py-4 text-center text-sm">
							No carriers awaiting review.
						</p>
					) : (
						<Table>
							<TableHeader>
								<TableRow>
									<TableHead>Company</TableHead>
									<TableHead>Provider</TableHead>
									<TableHead>Matched domain</TableHead>
									<TableHead>Requested by</TableHead>
									<TableHead>Filed</TableHead>
									{isAdmin && (
										<TableHead className="text-right">Actions</TableHead>
									)}
								</TableRow>
							</TableHeader>
							<TableBody>
								{pendingClaims.map((claim) => (
									<TableRow key={claim.id} data-testid={`claim-${claim.id}`}>
										<TableCell>
											<div className="font-medium">{claim.company.name}</div>
											{claim.company.website ? (
												<div className="text-muted-foreground text-xs">
													{claim.company.website}
												</div>
											) : null}
										</TableCell>
										<TableCell className="font-mono text-sm">
											{claim.providerId}
											{claim.kind === "custom" ? (
												<>
													<Badge variant="outline" className="ml-2">
														new carrier
													</Badge>
													<div className="text-muted-foreground mt-0.5 text-xs">
														{claim.customName} · {claim.customBaseUrl}
													</div>
													{claim.pendingProviderKey ? (
														<div className="text-muted-foreground text-xs">
															provider key {claim.pendingProviderKey.masked}
														</div>
													) : null}
												</>
											) : claim.customName ? (
												<div className="text-muted-foreground mt-0.5 text-xs">
													{claim.customName}
												</div>
											) : null}
											<div className="mt-2 space-y-1.5 font-sans empty:hidden">
												{claim.auditReports.map((report) => (
													<AuditReportEntry key={report.id} report={report} />
												))}
											</div>
										</TableCell>
										<TableCell className="font-mono text-xs">
											{claim.matchedDomain}
											<div className="text-muted-foreground font-sans">
												{claim.company.verifiedDomains
													.filter((d) => d.domain === claim.matchedDomain)
													.map((d) => (d.method === "dns" ? "DNS" : "email"))
													.join(" + ") || "unrecorded"}
											</div>
										</TableCell>
										<TableCell className="text-muted-foreground text-xs">
											{claim.claimedByEmail ?? "—"}
										</TableCell>
										<TableCell className="text-muted-foreground text-xs">
											{new Date(claim.createdAt).toLocaleDateString()}
										</TableCell>
										{isAdmin && (
											<TableCell className="text-right">
												<div className="flex justify-end gap-1">
													<Button
														size="sm"
														disabled={approveClaimMutation.isPending}
														data-testid={`approve-claim-${claim.providerId}`}
														onClick={() =>
															approveClaimMutation.mutate({
																params: { path: { id: claim.id } },
															})
														}
													>
														<Check className="size-3.5" /> Approve
													</Button>
													<Button
														size="sm"
														variant="destructive"
														disabled={rejectClaimMutation.isPending}
														data-testid={`reject-claim-${claim.providerId}`}
														onClick={() =>
															setRejecting({ kind: "claim", id: claim.id })
														}
													>
														<X className="size-3.5" /> Reject
													</Button>
												</div>
											</TableCell>
										)}
									</TableRow>
								))}
							</TableBody>
						</Table>
					)}
					<Pager
						page={claimsPage}
						total={claimsQuery.data?.total ?? 0}
						onPageChange={setClaimsPage}
						testId="claims-pager"
					/>
					{status === "approved" && (activeClaimsQuery.data?.total ?? 0) > 0 ? (
						<div className="mt-6">
							<p className="text-muted-foreground mb-2 text-xs font-medium tracking-wide uppercase">
								Approved carriers
							</p>
							<Table>
								<TableHeader>
									<TableRow>
										<TableHead>Company</TableHead>
										<TableHead>Provider</TableHead>
										<TableHead>Approved</TableHead>
										{isAdmin && (
											<TableHead className="text-right">Actions</TableHead>
										)}
									</TableRow>
								</TableHeader>
								<TableBody>
									{activeClaims.map((claim) => (
										<TableRow key={claim.id}>
											<TableCell className="font-medium">
												{claim.company.name}
											</TableCell>
											<TableCell className="font-mono text-sm">
												{claim.providerId}
											</TableCell>
											<TableCell className="text-muted-foreground text-xs">
												{claim.reviewedAt
													? new Date(claim.reviewedAt).toLocaleDateString()
													: "—"}
											</TableCell>
											{isAdmin && (
												<TableCell className="text-right">
													<Button
														size="sm"
														variant="destructive"
														disabled={revokeClaimMutation.isPending}
														data-testid={`revoke-claim-${claim.providerId}`}
														onClick={() =>
															setRejecting({ kind: "revoke", id: claim.id })
														}
													>
														<X className="size-3.5" /> Revoke
													</Button>
												</TableCell>
											)}
										</TableRow>
									))}
								</TableBody>
							</Table>
							<Pager
								page={activeClaimsPage}
								total={activeClaimsQuery.data?.total ?? 0}
								onPageChange={setActiveClaimsPage}
								testId="active-claims-pager"
							/>
						</div>
					) : null}
				</CardContent>
			</Card>

			{brandingQuery.isError && !brandingQuery.data ? (
				<Card>
					<CardHeader>
						<CardTitle>Branding changes</CardTitle>
					</CardHeader>
					<CardContent>
						<FilingQueryError
							message="Could not load branding changes."
							onRetry={() => void brandingQuery.refetch()}
						/>
					</CardContent>
				</Card>
			) : null}

			{(brandingQuery.data?.total ?? 0) > 0 ? (
				<Card>
					<CardHeader>
						<CardTitle>Branding changes</CardTitle>
						<CardDescription>
							Name, logo or icon edits on live carriers. Approving publishes
							them on the providers and models pages.
						</CardDescription>
					</CardHeader>
					<CardContent>
						<Table>
							<TableHeader>
								<TableRow>
									<TableHead>Company</TableHead>
									<TableHead>Provider</TableHead>
									<TableHead>Name</TableHead>
									<TableHead>Logo</TableHead>
									<TableHead>Icon</TableHead>
									{isAdmin && (
										<TableHead className="text-right">Actions</TableHead>
									)}
								</TableRow>
							</TableHeader>
							<TableBody>
								{(brandingQuery.data?.claims ?? []).map((claim) => (
									<TableRow key={claim.id} data-testid={`branding-${claim.id}`}>
										<TableCell className="font-medium">
											{claim.company.name}
										</TableCell>
										<TableCell className="font-mono text-sm">
											{claim.providerId}
										</TableCell>
										<TableCell>
											{claim.pendingBranding?.name !== undefined ? (
												<div className="flex flex-col gap-1 text-sm">
													<span className="text-muted-foreground">
														Current: {claim.providerName}
													</span>
													<span>Proposed: {claim.pendingBranding.name}</span>
												</div>
											) : (
												<span className="text-muted-foreground text-xs">
													unchanged
												</span>
											)}
										</TableCell>
										{(["logoUrl", "iconUrl"] as const).map((field) => (
											<TableCell key={field}>
												{claim.pendingBranding?.[field] === undefined ? (
													<span className="text-muted-foreground text-xs">
														unchanged
													</span>
												) : (
													<div className="flex items-center gap-2">
														{claim[field] ? (
															<img
																src={claim[field] ?? undefined}
																alt=""
																className="size-8 rounded bg-white object-contain"
															/>
														) : (
															<span className="text-muted-foreground text-xs">
																none
															</span>
														)}
														<span>→</span>
														{claim.pendingBranding?.[field] ? (
															<img
																src={claim.pendingBranding[field] ?? undefined}
																alt=""
																className="size-8 rounded bg-white object-contain"
															/>
														) : (
															<span className="text-muted-foreground text-xs">
																cleared
															</span>
														)}
													</div>
												)}
											</TableCell>
										))}
										{isAdmin && (
											<TableCell className="text-right">
												<div className="flex justify-end gap-1">
													<Button
														size="sm"
														disabled={approveBrandingMutation.isPending}
														data-testid={`approve-branding-${claim.providerId}`}
														onClick={() =>
															approveBrandingMutation.mutate({
																params: { path: { id: claim.id } },
															})
														}
													>
														<Check className="size-3.5" /> Approve
													</Button>
													<Button
														size="sm"
														variant="destructive"
														disabled={rejectBrandingMutation.isPending}
														data-testid={`reject-branding-${claim.providerId}`}
														onClick={() =>
															rejectBrandingMutation.mutate({
																params: { path: { id: claim.id } },
															})
														}
													>
														<X className="size-3.5" /> Reject
													</Button>
												</div>
											</TableCell>
										)}
									</TableRow>
								))}
							</TableBody>
						</Table>
						<Pager
							page={brandingPage}
							total={brandingQuery.data?.total ?? 0}
							onPageChange={setBrandingPage}
							testId="branding-pager"
						/>
					</CardContent>
				</Card>
			) : null}

			{providerKeyQuery.isError && !providerKeyQuery.data ? (
				<Card>
					<CardHeader>
						<CardTitle>Provider key changes</CardTitle>
					</CardHeader>
					<CardContent>
						<FilingQueryError
							message="Could not load provider key changes."
							onRetry={() => void providerKeyQuery.refetch()}
						/>
					</CardContent>
				</Card>
			) : null}

			{(providerKeyQuery.data?.total ?? 0) > 0 ? (
				<Card>
					<CardHeader>
						<CardTitle>Provider key changes</CardTitle>
						<CardDescription>
							Custom carriers&apos; provider keys, smoke-tested against one of
							their listings when submitted. Approving swaps the key in and
							retires the old one. A carrier&apos;s first key also goes live
							when the model it was filed with is approved.
						</CardDescription>
					</CardHeader>
					<CardContent>
						<Table>
							<TableHeader>
								<TableRow>
									<TableHead>Company</TableHead>
									<TableHead>Provider</TableHead>
									<TableHead>Current key</TableHead>
									<TableHead>Proposed key</TableHead>
									{isAdmin && (
										<TableHead className="text-right">Actions</TableHead>
									)}
								</TableRow>
							</TableHeader>
							<TableBody>
								{(providerKeyQuery.data?.claims ?? []).map((claim) => (
									<TableRow
										key={claim.id}
										data-testid={`provider-key-${claim.id}`}
									>
										<TableCell className="font-medium">
											{claim.company.name}
										</TableCell>
										<TableCell className="font-mono text-sm">
											{claim.providerId}
										</TableCell>
										<TableCell className="font-mono text-sm">
											{claim.providerKey?.masked ?? (
												<span className="text-muted-foreground text-xs">
													none
												</span>
											)}
										</TableCell>
										<TableCell className="font-mono text-sm">
											{claim.pendingProviderKey?.masked}
										</TableCell>
										{isAdmin && (
											<TableCell className="text-right">
												<div className="flex justify-end gap-1">
													<Button
														size="sm"
														disabled={approveProviderKeyMutation.isPending}
														data-testid={`approve-provider-key-${claim.providerId}`}
														onClick={() =>
															approveProviderKeyMutation.mutate({
																params: { path: { id: claim.id } },
															})
														}
													>
														<Check className="size-3.5" /> Approve
													</Button>
													{claim.providerKey ? (
														<Button
															size="sm"
															variant="destructive"
															disabled={rejectProviderKeyMutation.isPending}
															data-testid={`reject-provider-key-${claim.providerId}`}
															onClick={() =>
																rejectProviderKeyMutation.mutate({
																	params: { path: { id: claim.id } },
																})
															}
														>
															<X className="size-3.5" /> Reject
														</Button>
													) : (
														<span
															className="text-muted-foreground self-center text-xs"
															title="A carrier's first key is reviewed with its first model."
														>
															with first model
														</span>
													)}
												</div>
											</TableCell>
										)}
									</TableRow>
								))}
							</TableBody>
						</Table>
						<Pager
							page={providerKeyPage}
							total={providerKeyQuery.data?.total ?? 0}
							onPageChange={setProviderKeyPage}
							testId="provider-key-pager"
						/>
					</CardContent>
				</Card>
			) : null}

			<Card>
				<CardHeader>
					<CardTitle>Relist requests</CardTitle>
					<CardDescription>
						Carriers asking to put a delisted model back in service. Approving
						relists it at its last approved fares; check its context window
						first.
					</CardDescription>
				</CardHeader>
				<CardContent>
					<AirsideListingsTable relistRequested />
				</CardContent>
			</Card>

			<Card>
				<CardHeader>
					<CardTitle>Filings</CardTitle>
					<CardDescription>
						Approving an initial filing activates the model; approving an update
						changes its effective pricing.
					</CardDescription>
				</CardHeader>
				<CardContent>
					{query.isLoading ? (
						<div className="flex h-32 items-center justify-center">
							<Loader2 className="text-muted-foreground size-5 animate-spin" />
						</div>
					) : query.isError && !query.data ? (
						<FilingQueryError
							message="Could not load filings."
							onRetry={() => void query.refetch()}
						/>
					) : filings.length === 0 ? (
						<p className="text-muted-foreground py-8 text-center text-sm">
							No {status === "all" ? "" : status} filings.
						</p>
					) : (
						<Table>
							<TableHeader>
								<TableRow>
									<TableHead>Filed</TableHead>
									<TableHead>Company</TableHead>
									<TableHead>Model</TableHead>
									<TableHead>Kind</TableHead>
									<TableHead>Current → filed</TableHead>
									<TableHead>Note</TableHead>
									<TableHead>Verification</TableHead>
									<TableHead>Status</TableHead>
									<TableHead className="text-right">Actions</TableHead>
								</TableRow>
							</TableHeader>
							<TableBody>
								{filings.map((filing) => (
									<Fragment key={filing.id}>
										<TableRow
											className={
												filing.contextSizeWarning ||
												filing.cachedPriceWarnings.length > 0
													? "border-b-0"
													: undefined
											}
											data-testid={`filing-${filing.model.providerId}-${filing.model.modelName}`}
										>
											<TableCell className="text-muted-foreground text-xs whitespace-nowrap">
												{new Date(filing.createdAt).toLocaleString()}
											</TableCell>
											<TableCell>
												<div className="font-medium">{filing.company.name}</div>
												<div className="text-muted-foreground text-xs">
													{filing.model.providerId}
												</div>
											</TableCell>
											<TableCell className="font-mono text-sm">
												{filing.model.modelName}
												{filing.model.externalId !== filing.model.modelName ? (
													<div
														className="text-muted-foreground text-xs"
														title="Upstream model ID the gateway sends to the provider"
													>
														↗ {filing.model.externalId}
													</div>
												) : null}
												<div className="text-muted-foreground text-xs">
													{filing.model.decisions
														? "decisions (/v1/decisions)"
														: filing.model.apiFormat}
												</div>
												{filing.kind === "initial" ? (
													filing.model.sharesCatalogueModelName ? (
														<Badge
															variant="secondary"
															className="ml-2 align-middle font-sans"
															title="This name matches an existing catalogue model — approving attaches the carrier to that model's public entry."
														>
															existing model name
														</Badge>
													) : (
														<Badge
															variant="secondary"
															className="ml-2 align-middle font-sans"
															title="No catalogue model claims this name — once approved, requests for the bare id (without a provider prefix) resolve to this carrier."
														>
															claims bare id
														</Badge>
													)
												) : null}
											</TableCell>
											<TableCell>
												<Badge variant="outline">
													{filing.kind === "initial"
														? "New listing"
														: filing.kind === "metadata"
															? "Metadata change"
															: "Price change"}
												</Badge>
											</TableCell>
											<TableCell className="font-mono text-xs">
												{filing.kind === "metadata" && filing.metadata ? (
													Object.entries(filing.metadata).map(([key, next]) => (
														<div key={key}>
															{key}:{" "}
															{formatMetadataValue(
																filing.currentMetadata?.[
																	key as keyof typeof filing.currentMetadata
																],
															)}{" "}
															→ {formatMetadataValue(next)}
														</div>
													))
												) : (
													<>
														<div>
															in:{" "}
															{filing.currentPricing &&
															hasPriceChanged(
																filing.currentPricing.inputPrice,
																filing.inputPrice,
															)
																? `${formatPerMillion(filing.currentPricing.inputPrice)} → `
																: ""}
															{formatPerMillion(filing.inputPrice)}
														</div>
														<div>
															out:{" "}
															{filing.currentPricing &&
															hasPriceChanged(
																filing.currentPricing.outputPrice,
																filing.outputPrice,
															)
																? `${formatPerMillion(filing.currentPricing.outputPrice)} → `
																: ""}
															{formatPerMillion(filing.outputPrice)}
														</div>
														{filing.cachedInputPrice ||
														filing.currentPricing?.cachedInputPrice ? (
															<div>
																cached:{" "}
																{filing.currentPricing &&
																hasPriceChanged(
																	filing.currentPricing.cachedInputPrice,
																	filing.cachedInputPrice,
																)
																	? `${filing.currentPricing.cachedInputPrice ? formatPerMillion(filing.currentPricing.cachedInputPrice) : "none"} → `
																	: ""}
																{filing.cachedInputPrice
																	? formatPerMillion(filing.cachedInputPrice)
																	: "none"}
															</div>
														) : null}
														{(() => {
															const current = new Map(
																(filing.currentPricing?.regionPrices ?? []).map(
																	(entry) => [entry.region, entry],
																),
															);
															const filed = new Map(
																(filing.regionPrices ?? []).map((entry) => [
																	entry.region,
																	entry,
																]),
															);
															const fares = (
																entry:
																	| { inputPrice: string; outputPrice: string }
																	| undefined,
															) =>
																entry
																	? `${formatPerMillion(entry.inputPrice)} in · ${formatPerMillion(entry.outputPrice)} out`
																	: null;
															// Approving replaces the whole regional set, so a
															// region absent from the filing is removed — show it.
															return Array.from(
																new Set([
																	...Array.from(current.keys()),
																	...Array.from(filed.keys()),
																]),
															).map((region) => {
																const before = fares(current.get(region));
																const after = fares(filed.get(region));
																return (
																	<div key={region}>
																		{region}:{" "}
																		{before && before !== after
																			? `${before} → `
																			: ""}
																		{after ?? "removed"}
																	</div>
																);
															});
														})()}
													</>
												)}
											</TableCell>
											<TableCell className="text-muted-foreground max-w-48 truncate text-xs">
												{filing.note ?? "—"}
											</TableCell>
											<TableCell>
												<div className="flex items-center gap-2">
													<VerificationStatusBadge
														verification={verificationByModel.get(
															filing.model.id,
														)}
													/>
													<ModelVerificationDialog
														title={`${filing.model.providerId}/${filing.model.modelName}`}
														draftModelId={filing.model.id}
														latest={verificationByModel.get(filing.model.id)}
														onSettled={() => void verificationsQuery.refetch()}
													>
														<Button
															size="sm"
															variant="outline"
															data-testid={`verify-filing-${filing.id}`}
														>
															<ShieldCheck className="size-3.5" /> Verify
														</Button>
													</ModelVerificationDialog>
												</div>
											</TableCell>
											<TableCell>
												<div className="flex items-center gap-1">
													<Badge variant={STATUS_BADGE[filing.status]}>
														{filing.status}
													</Badge>
													{filing.autoApproved ? (
														<Badge variant="outline">auto</Badge>
													) : null}
												</div>
											</TableCell>
											<TableCell className="text-right">
												{filing.status === "pending" ? (
													isAdmin && (
														<div className="flex justify-end gap-1">
															<Button
																size="sm"
																disabled={approveMutation.isPending}
																data-testid={`approve-${filing.id}`}
																onClick={() =>
																	approveMutation.mutate({
																		params: { path: { id: filing.id } },
																	})
																}
															>
																<Check className="size-3.5" /> Approve
															</Button>
															<Button
																size="sm"
																variant="destructive"
																disabled={rejectMutation.isPending}
																data-testid={`reject-${filing.id}`}
																onClick={() =>
																	setRejecting({
																		kind: "filing",
																		id: filing.id,
																	})
																}
															>
																<X className="size-3.5" /> Reject
															</Button>
														</div>
													)
												) : (
													<span className="text-muted-foreground text-xs">
														{filing.reviewedAt
															? new Date(filing.reviewedAt).toLocaleDateString()
															: ""}
													</span>
												)}
											</TableCell>
										</TableRow>
										{filing.contextSizeWarning ? (
											<TableRow className="hover:bg-transparent">
												<TableCell colSpan={9} className="pt-0">
													<Alert
														variant={
															filing.contextSizeWarning.deviation === "below"
																? "destructive"
																: "default"
														}
														className={
															filing.contextSizeWarning.deviation === "below"
																? "border-destructive bg-destructive/10 border-2"
																: "border-2 border-amber-500 bg-amber-500/10"
														}
														data-testid={`context-size-warning-${filing.id}`}
													>
														<AlertTriangle />
														<AlertTitle>
															{filing.contextSizeWarning.deviation === "below"
																? "Context size far below the model's window"
																: "Context size above every other deployment"}
														</AlertTitle>
														<AlertDescription>
															{filing.contextSizeWarning.deviation === "below"
																? `Filed with ${formatNumber(filing.contextSizeWarning.contextSize)} tokens, while ${filing.model.modelName} is served with up to ${formatNumber(filing.contextSizeWarning.referenceContextSize)}. Deployments more than ${CONTEXT_TIER_TOLERANCE * 100}% below that only serve requests for ${filing.model.providerId}/${filing.model.modelName}, not the bare model id. Confirm the carrier's real window before approving.`
																: `Filed with ${formatNumber(filing.contextSizeWarning.contextSize)} tokens, more than ${CONTEXT_TIER_TOLERANCE * 100}% above the ${formatNumber(filing.contextSizeWarning.referenceContextSize)} tokens of any other deployment of ${filing.model.modelName}. Long prompts will be routed to it, so verify the claim before approving.`}
														</AlertDescription>
													</Alert>
												</TableCell>
											</TableRow>
										) : null}
										{filing.cachedPriceWarnings.length > 0 ? (
											<TableRow className="hover:bg-transparent">
												<TableCell colSpan={9} className="pt-0">
													<Alert
														className="border-2 border-amber-500 bg-amber-500/10"
														data-testid={`cached-price-warning-${filing.id}`}
													>
														<AlertTriangle />
														<AlertTitle>Unusual cached input price</AlertTitle>
														<AlertDescription>
															{filing.cachedPriceWarnings.map((warning) => (
																<div key={warning}>{warning}</div>
															))}
														</AlertDescription>
													</Alert>
												</TableCell>
											</TableRow>
										) : null}
									</Fragment>
								))}
							</TableBody>
						</Table>
					)}
					<Pager
						page={filingsPage}
						total={query.data?.total ?? 0}
						onPageChange={setFilingsPage}
						testId="filings-pager"
					/>
				</CardContent>
			</Card>

			<Card>
				<CardHeader>
					<CardTitle>Fare changes</CardTitle>
					<CardDescription>
						{showFinancials
							? "Carrier requests to move their routing discount or accepted gateway margin. Approving writes the values into the live routing settings."
							: "Carrier requests to move their routing discount. Approving writes the values into the live routing settings."}
						{query.data ? ` ${query.data.routingPendingCount} pending.` : ""}
					</CardDescription>
				</CardHeader>
				<CardContent>
					{query.isLoading ? (
						<Loader2 className="mx-auto size-5 animate-spin" />
					) : query.isError && !query.data ? (
						<FilingQueryError
							message="Could not load fare changes."
							onRetry={() => void query.refetch()}
						/>
					) : routingFilings.length === 0 ? (
						<p className="text-muted-foreground py-8 text-center text-sm">
							No {status === "all" ? "" : status} fare changes.
						</p>
					) : (
						<Table data-testid="routing-filings-table">
							<TableHeader>
								<TableRow>
									<TableHead>Filed</TableHead>
									<TableHead>Company</TableHead>
									<TableHead>Provider</TableHead>
									<TableHead>Scope</TableHead>
									<TableHead>Discount</TableHead>
									{showFinancials && <TableHead>Margin</TableHead>}
									{showFinancials && <TableHead>Adjustment</TableHead>}
									<TableHead>Status</TableHead>
									<TableHead className="text-right">Actions</TableHead>
								</TableRow>
							</TableHeader>
							<TableBody>
								{routingFilings.map((filing) => (
									<TableRow
										key={filing.id}
										data-testid={`routing-filing-${filing.providerId}-${filing.modelId ?? "all"}`}
									>
										<TableCell className="text-muted-foreground text-xs whitespace-nowrap">
											{new Date(filing.createdAt).toLocaleString()}
										</TableCell>
										<TableCell className="font-medium">
											{filing.company.name}
										</TableCell>
										<TableCell className="font-mono text-sm">
											{filing.providerId}
										</TableCell>
										<TableCell className="font-mono text-xs">
											{filing.modelId ?? "All models"}
											{filing.clearsOverride ? (
												<span className="text-muted-foreground block font-sans">
													override removed
												</span>
											) : null}
										</TableCell>
										<TableCell className="font-mono text-xs">
											{Math.round(filing.currentDiscountPercent * 100)}% →{" "}
											{Math.round(filing.discountPercent * 100)}%
										</TableCell>
										{showFinancials && (
											<TableCell className="font-mono text-xs">
												{Math.round(filing.currentMarginPercent * 100)}% →{" "}
												{Math.round(filing.marginPercent * 100)}%
											</TableCell>
										)}
										{showFinancials && (
											<TableCell className="font-mono text-xs">
												{filing.routingAdjustment > 0 ? "+" : ""}
												{Math.round(filing.routingAdjustment * 100)}%
											</TableCell>
										)}
										<TableCell>
											<div className="flex items-center gap-1">
												<Badge variant={STATUS_BADGE[filing.status]}>
													{filing.status}
												</Badge>
												{filing.initiatedBy === "admin" ? (
													<Badge variant="outline">by admin</Badge>
												) : null}
												{filing.autoApproved ? (
													<Badge variant="outline">auto</Badge>
												) : null}
											</div>
										</TableCell>
										<TableCell className="text-right">
											{filing.status === "pending" ? (
												isAdmin && (
													<div className="flex justify-end gap-1">
														<Button
															size="sm"
															disabled={approveRoutingMutation.isPending}
															data-testid={`approve-routing-${filing.id}`}
															onClick={() =>
																approveRoutingMutation.mutate({
																	params: { path: { id: filing.id } },
																})
															}
														>
															<Check className="size-3.5" /> Approve
														</Button>
														<Button
															size="sm"
															variant="destructive"
															disabled={rejectRoutingMutation.isPending}
															data-testid={`reject-routing-${filing.id}`}
															onClick={() =>
																setRejecting({ kind: "routing", id: filing.id })
															}
														>
															<X className="size-3.5" /> Reject
														</Button>
													</div>
												)
											) : (
												<span className="text-muted-foreground text-xs">
													{filing.reviewedAt
														? new Date(filing.reviewedAt).toLocaleDateString()
														: ""}
												</span>
											)}
										</TableCell>
									</TableRow>
								))}
							</TableBody>
						</Table>
					)}
					<Pager
						page={routingPage}
						total={query.data?.routingTotal ?? 0}
						onPageChange={setRoutingPage}
						testId="routing-filings-pager"
					/>
				</CardContent>
			</Card>

			<Card>
				<CardHeader>
					<CardTitle>Listing invite codes</CardTitle>
					<CardDescription>
						{isAdmin ? "Mint a code for" : "Codes for"} providers we already
						work with — redeeming one in carrier onboarding waives the listing
						fee.
					</CardDescription>
				</CardHeader>
				<CardContent className="space-y-4">
					{isAdmin && (
						<form
							className="flex flex-wrap items-center gap-2"
							onSubmit={(event) => {
								event.preventDefault();
								mintCodeMutation.mutate({
									body: {
										...(codeNote.trim() ? { note: codeNote.trim() } : {}),
										maxUses: Math.max(1, Number(codeMaxUses) || 1),
									},
								});
							}}
						>
							<Input
								value={codeNote}
								onChange={(e) => setCodeNote(e.target.value)}
								placeholder="Who is this for? (optional)"
								className="max-w-64"
								data-testid="invite-code-note"
							/>
							<Input
								value={codeMaxUses}
								onChange={(e) => setCodeMaxUses(e.target.value)}
								type="number"
								min={1}
								max={100}
								className="w-24"
								aria-label="Max uses"
								data-testid="invite-code-max-uses"
							/>
							<Button
								type="submit"
								disabled={mintCodeMutation.isPending}
								data-testid="mint-invite-code"
							>
								{mintCodeMutation.isPending ? "Minting…" : "Mint code"}
							</Button>
						</form>
					)}
					{codesQuery.isError && !codesQuery.data ? (
						<FilingQueryError
							message="Could not load invite codes."
							onRetry={() => void codesQuery.refetch()}
						/>
					) : inviteCodes.length === 0 ? (
						<p className="text-muted-foreground py-4 text-center text-sm">
							No invite codes minted yet.
						</p>
					) : (
						<Table data-testid="invite-codes-table">
							<TableHeader>
								<TableRow>
									<TableHead>Code</TableHead>
									<TableHead>Note</TableHead>
									<TableHead>Uses</TableHead>
									<TableHead>Redeemed by</TableHead>
									<TableHead>Status</TableHead>
									{isAdmin && (
										<TableHead className="text-right">Actions</TableHead>
									)}
								</TableRow>
							</TableHeader>
							<TableBody>
								{inviteCodes.map((code) => {
									const exhausted = code.usedCount >= code.maxUses;
									return (
										<TableRow key={code.id}>
											<TableCell>
												<button
													type="button"
													className="cursor-pointer font-mono text-sm"
													title="Copy code"
													onClick={() => {
														void navigator.clipboard.writeText(code.code);
														toast.success("Code copied.");
													}}
												>
													{code.code}
												</button>
											</TableCell>
											<TableCell className="text-muted-foreground max-w-48 truncate text-xs">
												{code.note ?? "—"}
											</TableCell>
											<TableCell className="font-mono text-xs">
												{code.usedCount} / {code.maxUses}
											</TableCell>
											<TableCell className="text-muted-foreground max-w-48 truncate text-xs">
												{code.redeemedBy.length
													? code.redeemedBy.map((c) => c.name).join(", ")
													: "—"}
											</TableCell>
											<TableCell>
												<Badge
													variant={
														code.revokedAt
															? "destructive"
															: exhausted
																? "secondary"
																: "outline"
													}
												>
													{code.revokedAt
														? "revoked"
														: exhausted
															? "used"
															: "active"}
												</Badge>
											</TableCell>
											{isAdmin && (
												<TableCell className="text-right">
													{!code.revokedAt && !exhausted ? (
														<Button
															size="sm"
															variant="destructive"
															disabled={revokeCodeMutation.isPending}
															data-testid={`revoke-code-${code.code}`}
															onClick={() =>
																revokeCodeMutation.mutate({
																	params: { path: { id: code.id } },
																})
															}
														>
															<X className="size-3.5" /> Revoke
														</Button>
													) : null}
												</TableCell>
											)}
										</TableRow>
									);
								})}
							</TableBody>
						</Table>
					)}
					<Pager
						page={codesPage}
						total={codesQuery.data?.total ?? 0}
						onPageChange={setCodesPage}
						testId="invite-codes-pager"
					/>
				</CardContent>
			</Card>

			<Dialog
				open={!!rejecting}
				onOpenChange={(open) => {
					if (!open) {
						setRejecting(null);
						setRejectNote("");
					}
				}}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>
							{rejecting?.kind === "claim"
								? "Reject claim"
								: rejecting?.kind === "revoke"
									? "Revoke carrier"
									: rejecting?.kind === "routing"
										? "Reject fare change"
										: "Reject filing"}
						</DialogTitle>
						<DialogDescription>
							{rejecting?.kind === "claim"
								? "The provider becomes claimable again; the note is shown to the company."
								: rejecting?.kind === "revoke"
									? "The company loses portal control of this provider: its listings are delisted and its routing boost is removed."
									: rejecting?.kind === "routing"
										? "The carrier's live routing settings stay as they are; the note is shown in their filing history."
										: "The note is shown to the provider in their filing history."}
						</DialogDescription>
					</DialogHeader>
					<Input
						value={rejectNote}
						onChange={(e) => setRejectNote(e.target.value)}
						placeholder="Reason (optional)"
					/>
					<DialogFooter>
						<Button
							variant="destructive"
							disabled={
								rejectMutation.isPending ||
								rejectClaimMutation.isPending ||
								revokeClaimMutation.isPending ||
								rejectRoutingMutation.isPending
							}
							onClick={() => {
								if (!rejecting) {
									return;
								}
								const args = {
									params: { path: { id: rejecting.id } },
									body: rejectNote ? { reviewNote: rejectNote } : {},
								};
								if (rejecting.kind === "claim") {
									rejectClaimMutation.mutate(args);
								} else if (rejecting.kind === "revoke") {
									revokeClaimMutation.mutate(args);
								} else if (rejecting.kind === "routing") {
									rejectRoutingMutation.mutate(args);
								} else {
									rejectMutation.mutate(args);
								}
							}}
						>
							{rejectMutation.isPending ||
							rejectClaimMutation.isPending ||
							revokeClaimMutation.isPending ||
							rejectRoutingMutation.isPending
								? "Working…"
								: rejecting?.kind === "claim"
									? "Reject claim"
									: rejecting?.kind === "revoke"
										? "Revoke carrier"
										: rejecting?.kind === "routing"
											? "Reject fare change"
											: "Reject filing"}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</div>
	);
}
function hasPriceChanged(
	current: string | null,
	filed: string | null,
): boolean {
	if (current === null || filed === null) {
		return current !== filed;
	}
	return !new Decimal(current).equals(filed);
}
