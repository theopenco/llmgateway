"use client";

import {
	Download,
	KeyRound,
	Loader2,
	Palette,
	Pause,
	Pencil,
	Play,
	Plus,
	RotateCcw,
	ShieldCheck,
	Stamp,
	TriangleAlert,
	Trash2,
	X,
	Fingerprint,
	ChevronDown,
} from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { toast } from "sonner";

import { brandHref } from "@/components/dashboard/CarrierProfileReminder";
import { useCompany } from "@/components/dashboard/company-context";
import {
	EditModelDialog,
	FileFareDialog,
	RegisterModelDialog,
	VerifyModelDialog,
} from "@/components/dashboard/ModelDialogs";
import { RelativeDate } from "@/components/RelativeDate";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useApi } from "@/lib/fetch-client";
import { formatPerMillion } from "@/lib/format";
import { toastApiError } from "@/lib/toast-api-error";
import { useInvalidateFleet } from "@/lib/use-invalidate-fleet";
import { cn } from "@/lib/utils";

import { formatNumber } from "@llmgateway/shared/number-format";

import type { paths } from "@/lib/api/v1";

type ModelsResponse =
	paths["/airside/models"]["get"]["responses"]["200"]["content"]["application/json"];

export type AirsideModel = ModelsResponse["models"][number];

const STATUS_META: Record<
	AirsideModel["status"],
	{
		label: string;
		variant: "success" | "pending" | "destructive" | "secondary";
	}
> = {
	active: { label: "In service", variant: "success" },
	draft: { label: "Filed", variant: "pending" },
	rejected: { label: "Rejected", variant: "destructive" },
	delisted: { label: "Delisted", variant: "secondary" },
};

const DELIST_REASON_LABEL: Record<
	NonNullable<AirsideModel["delistReason"]>,
	string
> = {
	removed: "Delisted by your crew",
	claim_revoked: "Delisted · claim revoked",
	admin: "Delisted by LLM Gateway",
};

type RegionPrice = NonNullable<
	NonNullable<AirsideModel["currentPricing"]>["regionPrices"]
>[number];

function RegionFareChip({
	model,
	entry,
}: {
	model: AirsideModel;
	entry: RegionPrice;
}) {
	const api = useApi();
	const invalidate = useInvalidateFleet(model.providerCompanyId);
	const [confirming, setConfirming] = useState(false);

	const removeRegion = api.useMutation(
		"delete",
		"/airside/models/{id}/regions/{region}",
		{
			onSuccess: async () => {
				await invalidate.models();
				// Removal lands as an auto-approved filing in the filings history.
				await invalidate.filings();
				toast.success(`Region '${entry.region}' removed.`);
			},
			onError: (error) => {
				toastApiError(error, "Failed to remove the region");
			},
		},
	);

	const removable = model.status === "active" && !model.pendingFiling;

	return (
		<span
			className="border-border inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-xs"
			title={`${formatPerMillion(entry.inputPrice)} in · ${formatPerMillion(entry.outputPrice)} out`}
		>
			{entry.region}
			{removable ? (
				confirming ? (
					<button
						type="button"
						className="text-destructive font-semibold"
						disabled={removeRegion.isPending}
						data-testid={`confirm-remove-region-${model.modelName}-${entry.region}`}
						onBlur={() => setConfirming(false)}
						onClick={() =>
							removeRegion.mutate({
								params: { path: { id: model.id, region: entry.region } },
							})
						}
					>
						remove?
					</button>
				) : (
					<button
						type="button"
						aria-label={`Remove region ${entry.region}`}
						className="text-muted-foreground hover:text-destructive"
						data-testid={`remove-region-${model.modelName}-${entry.region}`}
						onClick={() => setConfirming(true)}
					>
						<X className="size-3" />
					</button>
				)
			) : null}
		</span>
	);
}

function PauseModelButton({ model }: { model: AirsideModel }) {
	const api = useApi();
	const invalidate = useInvalidateFleet(model.providerCompanyId);
	const paused = !!model.pausedAt;

	const options = {
		onSuccess: async () => {
			await invalidate.models();
			toast.success(
				paused
					? `${model.modelName} is back in service.`
					: `${model.modelName} paused — it receives no traffic until resumed.`,
			);
		},
		onError: (error: unknown) => {
			toastApiError(
				error,
				paused ? "Failed to resume model" : "Failed to pause model",
			);
		},
	};
	const pause = api.useMutation("post", "/airside/models/{id}/pause", options);
	const resume = api.useMutation(
		"post",
		"/airside/models/{id}/resume",
		options,
	);

	if (model.status !== "active") {
		return null;
	}

	const mutation = paused ? resume : pause;

	return (
		<Button
			size="sm"
			variant="outline"
			disabled={mutation.isPending}
			data-testid={`${paused ? "resume" : "pause"}-${model.modelName}`}
			onClick={() => mutation.mutate({ params: { path: { id: model.id } } })}
		>
			{paused ? (
				<>
					<Play className="size-3.5" /> Resume
				</>
			) : (
				<>
					<Pause className="size-3.5" /> Pause
				</>
			)}
		</Button>
	);
}

function DeleteModelButton({ model }: { model: AirsideModel }) {
	const api = useApi();
	const invalidate = useInvalidateFleet(model.providerCompanyId);
	const [confirming, setConfirming] = useState(false);

	const deleteModel = api.useMutation("delete", "/airside/models/{id}", {
		onSuccess: async (data) => {
			await invalidate.models();
			// Deleting a draft also removes its pending filing server-side.
			await invalidate.filings();
			toast.success(
				data.status === "deleted"
					? "Draft removed from the register."
					: "Model delisted — it stays in your history.",
			);
		},
		onError: (error) => {
			toastApiError(error, "Failed to remove model");
		},
	});

	const isDraft = model.status === "draft" || model.status === "rejected";

	if (model.status === "delisted") {
		return null;
	}

	return confirming ? (
		<Button
			size="sm"
			variant="destructive"
			disabled={deleteModel.isPending}
			data-testid={`confirm-delete-${model.modelName}`}
			onBlur={() => setConfirming(false)}
			onClick={() => deleteModel.mutate({ params: { path: { id: model.id } } })}
		>
			{isDraft ? "Confirm delete" : "Confirm delist"}
		</Button>
	) : (
		<Button
			size="sm"
			variant="ghost"
			aria-label={isDraft ? "Delete draft" : "Delist model"}
			data-testid={`delete-${model.modelName}`}
			onClick={() => setConfirming(true)}
		>
			<Trash2 className="size-3.5" />
		</Button>
	);
}

function RelistModelButton({ model }: { model: AirsideModel }) {
	const api = useApi();
	const invalidate = useInvalidateFleet(model.providerCompanyId);

	const relist = api.useMutation("post", "/airside/models/{id}/relist", {
		onSuccess: async () => {
			await invalidate.models();
			toast.success(
				`Relist request sent. ${model.modelName} returns to service at its last approved fare once LLM Gateway approves it.`,
			);
		},
		onError: (error) => {
			toastApiError(error, "Failed to request a relist");
		},
	});
	const withdraw = api.useMutation("delete", "/airside/models/{id}/relist", {
		onSuccess: async () => {
			await invalidate.models();
			toast.success("Relist request withdrawn.");
		},
		onError: (error) => {
			toastApiError(error, "Failed to withdraw the relist request");
		},
	});

	if (model.relistRequestedAt) {
		return (
			<Button
				size="sm"
				variant="outline"
				disabled={withdraw.isPending}
				data-testid={`withdraw-relist-${model.modelName}`}
				onClick={() => withdraw.mutate({ params: { path: { id: model.id } } })}
			>
				<X className="size-3.5" /> Withdraw request
			</Button>
		);
	}

	return (
		<Button
			size="sm"
			variant="outline"
			disabled={relist.isPending}
			data-testid={`relist-${model.modelName}`}
			onClick={() => relist.mutate({ params: { path: { id: model.id } } })}
		>
			<RotateCcw className="size-3.5" /> Request relist
		</Button>
	);
}

function InferenceProof({
	proof,
}: {
	proof: NonNullable<AirsideModel["inferenceProof"]>;
}) {
	const label = {
		passed: "Consistent",
		pending: "Checking",
		not_passed: "Outside limits",
		rejected: "Proof rejected",
		alarm: "High divergence",
		inconclusive: "Inconclusive",
		expired: "Timed out",
		unavailable: "Unavailable",
	}[proof.status];
	return (
		<details className="group mt-3 border-t pt-2 text-sm">
			<summary className="focus-visible:ring-ring flex min-h-10 cursor-pointer list-none flex-wrap items-center gap-x-2 gap-y-1 rounded-sm focus-visible:ring-2">
				<Fingerprint
					className="text-muted-foreground size-4"
					aria-hidden="true"
				/>
				<span className="font-medium">Inference proof</span>
				<Badge
					variant={
						proof.status === "passed"
							? "success"
							: proof.status === "alarm" || proof.status === "rejected"
								? "destructive"
								: "pending"
					}
				>
					{label}
				</Badge>
				<ChevronDown
					className="text-muted-foreground ml-auto size-4 group-open:rotate-180"
					aria-hidden="true"
				/>
			</summary>
			<div className="bg-muted/50 mt-1 rounded-md p-3">
				<dl className="grid gap-3 sm:grid-cols-[minmax(0,2fr)_1fr_1fr]">
					<div>
						<dt className="text-muted-foreground text-xs">
							Reference checkpoint
						</dt>
						<dd className="mt-1 font-mono text-xs break-all">
							{proof.checkpoint}
						</dd>
					</div>
					<div>
						<dt className="text-muted-foreground text-xs">
							Latest group · <RelativeDate date={proof.createdAt} />
						</dt>
						<dd className="mt-1 text-xs">
							{formatNumber(proof.probeCount)} probes
							{proof.proofLatencyMs !== null
								? " · " +
									formatNumber(Math.ceil(proof.proofLatencyMs / 1000)) +
									" s to proof"
								: null}
						</dd>
					</div>
					<div>
						<dt className="text-muted-foreground text-xs">Past 24 hours</dt>
						<dd className="mt-1 text-xs">
							{proof.total
								? formatNumber(proof.passed) +
									" of " +
									formatNumber(proof.total) +
									" groups passed"
								: "No completed groups"}
						</dd>
					</div>
				</dl>
				<p className="text-muted-foreground mt-3 text-xs break-all">
					Commitment: <code>{proof.commitment}</code>
				</p>
				<p className="text-muted-foreground mt-2 text-xs leading-relaxed">
					FlashProve checks synthetic replies against this checkpoint. It cannot
					identify the exact model or precision used for customer traffic.
				</p>
			</div>
		</details>
	);
}
export default function FleetPage() {
	const api = useApi();
	const { company, isLoading: companyLoading } = useCompany();
	const invalidate = useInvalidateFleet(company?.id ?? "");

	const modelsQuery = api.useQuery(
		"get",
		"/airside/models",
		{
			params: { query: { providerCompanyId: company?.id ?? "" } },
		},
		{
			enabled: !!company,
			refetchInterval: (query) =>
				query.state.data?.models.some(
					(model) =>
						model.latestVerification?.status === "queued" ||
						model.latestVerification?.status === "running" ||
						model.imageLimit.test?.status === "pending",
				)
					? 1_000
					: query.state.data?.models.some(
								(model) => model.status === "active" && !model.pausedAt,
						  )
						? 60_000
						: false,
		},
	);

	const importModels = api.useMutation("post", "/airside/models/import", {
		onSuccess: async (data) => {
			await Promise.all([modelsQuery.refetch(), invalidate.filings()]);
			toast.success(
				data.imported.length > 0
					? `Imported ${data.imported.length} catalogue model${data.imported.length === 1 ? "" : "s"}.`
					: "Nothing new to import — your catalogue models are already managed here.",
			);
		},
		onError: (error) => {
			toastApiError(error, "Failed to import catalogue models");
		},
	});

	if (companyLoading || (company && modelsQuery.isLoading)) {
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

	const models = modelsQuery.data?.models ?? [];
	const liveListings = new Set(
		models
			.filter((model) => model.status !== "delisted")
			.map((model) => `${model.providerId}/${model.modelName}`),
	);
	const providerIds = company.claims
		.filter((claim) => claim.status === "active")
		.map((claim) => claim.providerId);
	// Catalogue carriers can pull their static-catalogue models into Airside
	// management — the first step of moving a provider's models to the DB.
	const catalogueProviderIds = company.claims
		.filter((claim) => claim.status === "active" && claim.kind === "catalogue")
		.map((claim) => claim.providerId);
	const hasPendingClaim = company.claims.some(
		(claim) => claim.status === "pending",
	);
	// A catalogue carrier's existing models are not listed here until it
	// imports them — the register only ever shows Airside-managed listings.
	const pendingCatalogueClaims = company.claims.filter(
		(claim) => claim.status === "pending" && claim.kind === "catalogue",
	);
	// An approved carrier we hold no key for cannot serve a request, however
	// healthy its listings look.
	const brandClaim = company.claims.find(
		(claim) => claim.status === "active" || claim.status === "pending",
	);
	const uncredentialedCarriers = company.claims.filter(
		(claim) => claim.status === "active" && !claim.hasManagedCredential,
	);

	return (
		<div className="space-y-6" data-testid="fleet-page">
			<div className="flex flex-wrap items-end justify-between gap-3">
				<div>
					<p className="text-primary font-mono text-[0.65rem] tracking-[0.3em] uppercase">
						Fleet register
					</p>
					<h1 className="font-display text-3xl font-black tracking-tight">
						Your aircraft
					</h1>
				</div>
				<div className="flex flex-wrap items-center gap-2">
					{brandClaim ? (
						<Button asChild variant="outline" className="font-semibold">
							<Link
								href={brandHref(brandClaim.providerId)}
								data-testid="fleet-edit-branding"
							>
								<Palette className="size-4" aria-hidden />
								Edit branding
							</Link>
						</Button>
					) : null}
					{catalogueProviderIds.length > 0 ? (
						<Button
							variant="outline"
							className="font-semibold"
							disabled={importModels.isPending}
							data-testid="import-catalogue-models"
							onClick={() => {
								for (const id of catalogueProviderIds) {
									importModels.mutate({
										body: { providerCompanyId: company.id, providerId: id },
									});
								}
							}}
						>
							<Download className="size-4" />
							{importModels.isPending
								? "Importing…"
								: "Import catalogue models"}
						</Button>
					) : null}
					<RegisterModelDialog
						providerCompanyId={company.id}
						providerIds={providerIds}
					>
						<Button
							className="font-semibold"
							disabled={providerIds.length === 0}
							data-testid="register-model-button"
						>
							<Plus className="size-4" /> Register aircraft
						</Button>
					</RegisterModelDialog>
				</div>
			</div>

			{uncredentialedCarriers.length > 0 ? (
				<div
					className="border-primary/40 bg-primary/5 flex items-start gap-3 rounded-lg border p-4"
					data-testid="missing-credential-warning"
				>
					<KeyRound className="text-primary mt-0.5 size-4 shrink-0" />
					<p className="text-sm">
						We do not hold an API key for{" "}
						<span className="font-mono">
							{uncredentialedCarriers.map((c) => c.providerId).join(", ")}
						</span>{" "}
						yet, so approved listings will not receive traffic. New carriers
						file their provider key with their first model; for an existing
						carrier, contact the crew to configure its provider key.
					</p>
				</div>
			) : null}

			{pendingCatalogueClaims.length > 0 ? (
				<div
					className="border-border text-muted-foreground flex items-start gap-3 rounded-lg border border-dashed p-4 text-sm"
					data-testid="catalogue-models-notice"
				>
					<TriangleAlert className="mt-0.5 size-4 shrink-0" />
					<p>
						Models we already list for{" "}
						<span className="font-mono">
							{pendingCatalogueClaims.map((c) => c.providerId).join(", ")}
						</span>{" "}
						are not shown here — they run off our built-in catalogue. Once the
						claim is approved you can import them and manage their prices and
						limits from this register.
					</p>
				</div>
			) : null}

			{providerIds.length === 0 ? (
				<p className="text-muted-foreground text-sm">
					{hasPendingClaim ? (
						"Your carrier claim is under review — you can register models as soon as it is approved."
					) : (
						<>
							Claim a carrier before registering models —{" "}
							<Link href="/onboarding" className="text-primary hover:underline">
								claim yours
							</Link>
							.
						</>
					)}
				</p>
			) : null}

			{models.length === 0 ? (
				<div className="border-border rounded-xl border border-dashed p-12 text-center">
					<p className="font-display text-lg font-bold">The hangar is empty</p>
					<p className="text-muted-foreground mx-auto mt-1 max-w-xl text-sm">
						{catalogueProviderIds.length > 0 ? (
							<>
								Models we already list for{" "}
								<span className="font-mono">
									{catalogueProviderIds.join(", ")}
								</span>{" "}
								still run off our built-in catalogue and are not shown here.
								Import them to manage their prices and limits yourself — an
								imported listing then serves that model in place of the
								catalogue entry.
							</>
						) : (
							"Register your first model — it goes live as soon as we approve its initial fare."
						)}
					</p>
				</div>
			) : (
				<ul className="space-y-3">
					{models.map((model) => {
						const paused = model.status === "active" && !!model.pausedAt;
						const delisted = model.status === "delisted";
						// Relisting needs an active claim on the provider and a free
						// model id; otherwise the row stays as history.
						const relistable =
							delisted &&
							providerIds.includes(model.providerId) &&
							!liveListings.has(`${model.providerId}/${model.modelName}`);
						const status = paused
							? { label: "Paused", variant: "secondary" as const }
							: STATUS_META[model.status];
						// A live listing whose last preflight failed still serves
						// traffic, so the badge says so rather than claiming a clean
						// bill of health it no longer has.
						const unverified =
							model.status === "active" &&
							!paused &&
							model.latestVerification?.status === "failed";
						return (
							<li
								key={model.id}
								data-testid={`model-strip-${model.modelName}`}
								className={cn(
									"border-border bg-card rounded-lg border border-l-4 p-4",
									model.status === "active" &&
										(paused
											? "border-l-muted-foreground"
											: unverified
												? "border-l-primary"
												: "border-l-signal"),
									model.status === "draft" && "border-l-primary",
									model.status === "rejected" && "border-l-destructive",
									delisted && "border-l-muted",
								)}
							>
								<div className="flex flex-wrap items-center justify-between gap-3">
									<div className={cn("min-w-0", delisted && "opacity-60")}>
										<div className="flex flex-wrap items-center gap-2">
											<span className="font-mono font-bold tracking-wide">
												{model.modelName}
											</span>
											<Badge
												variant={unverified ? "pending" : status.variant}
												data-testid={`status-${model.modelName}`}
												title={
													unverified
														? (model.latestVerification?.summary ??
															"The last preflight failed.")
														: paused
															? "This listing receives no traffic until you resume it. Imported catalogue models fall back to the built-in catalogue entry meanwhile."
															: delisted
																? relistable
																	? model.relistRequestedAt
																		? "Relist requested. LLM Gateway is reviewing it; once approved it routes traffic again at its last approved fare."
																		: "Out of service. Verify it, then request a relist. Once LLM Gateway approves it, it routes traffic again at its last approved fare."
																	: providerIds.includes(model.providerId)
																		? "Out of service. Another listing now uses this model id."
																		: "Out of service. It can be relisted once your claim on this provider is active again."
																: undefined
												}
											>
												{unverified
													? `${status.label} · unverified`
													: delisted && model.delistReason
														? DELIST_REASON_LABEL[model.delistReason]
														: status.label}
												{delisted && model.delistedAt ? (
													<>
														{" "}
														·{" "}
														<RelativeDate
															date={model.delistedAt}
															className="font-normal"
														/>
													</>
												) : null}
											</Badge>
											{model.pendingFiling ? (
												<Badge variant="pending">
													<Stamp className="size-3" />
													{model.pendingFiling.kind === "initial"
														? "Awaiting clearance"
														: model.pendingFiling.kind === "metadata"
															? "Change filed"
															: "Fare filed"}{" "}
													·{" "}
													<RelativeDate
														date={model.pendingFiling.createdAt}
														className="font-normal"
													/>
												</Badge>
											) : null}
											{delisted && model.relistRequestedAt ? (
												<Badge
													variant="pending"
													data-testid={`relist-requested-${model.modelName}`}
												>
													<RotateCcw className="size-3" />
													Relist requested ·{" "}
													<RelativeDate
														date={model.relistRequestedAt}
														className="font-normal"
													/>
												</Badge>
											) : delisted && model.relistReviewedAt ? (
												<Badge
													variant="destructive"
													title={model.relistReviewNote ?? undefined}
													data-testid={`relist-rejected-${model.modelName}`}
												>
													Relist declined
													{model.relistReviewNote
														? ` · ${model.relistReviewNote}`
														: ""}
												</Badge>
											) : null}
											{model.latestVerification && !delisted ? (
												<Badge
													variant={
														model.latestVerification.status === "passed"
															? "success"
															: model.latestVerification.status === "failed"
																? "destructive"
																: "pending"
													}
													title={model.latestVerification.summary ?? undefined}
												>
													<ShieldCheck className="size-3" />
													Verification {model.latestVerification.status} ·{" "}
													<RelativeDate
														date={model.latestVerification.createdAt}
														className="font-normal"
													/>
												</Badge>
											) : null}
										</div>
										<div className="text-muted-foreground mt-1 flex flex-wrap gap-x-4 gap-y-0.5 text-xs">
											{model.displayName ? (
												<span>{model.displayName}</span>
											) : null}
											<span className="font-mono">{model.providerId}</span>
											{model.externalId !== model.modelName ? (
												<span
													className="font-mono"
													title="Upstream model ID sent to your API"
												>
													↗ {model.externalId}
												</span>
											) : null}
											<span className="font-mono">
												{model.decisions
													? "Decisions API"
													: model.apiFormat === "openai-chat-completions"
														? "Chat Completions"
														: model.apiFormat === "openai-responses"
															? "Responses API"
															: model.apiFormat === "google-vertex"
																? "Vertex API"
																: "Carrier default"}
											</span>
											{model.quantization ? (
												<span className="font-mono">
													Quant: {model.quantization.toUpperCase()}
												</span>
											) : null}
											{model.contextSize ? (
												<span className="font-mono">
													{Math.round(model.contextSize / 1000)}k ctx
												</span>
											) : null}
											<span>
												Registered <RelativeDate date={model.createdAt} />
											</span>
											{model.status === "active" ? (
												<Link
													href={`/dashboard/incidents?model=${encodeURIComponent(`${model.providerId}/${model.modelName}`)}`}
													className="text-primary hover:underline"
												>
													Incidents →
												</Link>
											) : null}
										</div>
									</div>

									<div className="flex w-full flex-wrap items-center justify-between gap-x-4 gap-y-2 sm:w-auto">
										<div
											className={cn(
												"text-right font-mono text-sm whitespace-nowrap",
												delisted && "opacity-60",
											)}
										>
											<div>
												{formatPerMillion(model.currentPricing?.inputPrice)}{" "}
												<span className="text-muted-foreground text-xs">
													in
												</span>
											</div>
											<div>
												{formatPerMillion(model.currentPricing?.outputPrice)}{" "}
												<span className="text-muted-foreground text-xs">
													out
												</span>
											</div>
											{model.currentPricing?.regionPrices?.length ? (
												<div className="mt-1 flex flex-wrap justify-end gap-1">
													{model.currentPricing.regionPrices.map((entry) => (
														<RegionFareChip
															key={entry.region}
															model={model}
															entry={entry}
														/>
													))}
												</div>
											) : null}
										</div>
										<div className="flex flex-wrap items-center gap-1">
											{delisted && model.relistRequestedAt ? (
												<RelistModelButton model={model} />
											) : relistable ? (
												<>
													<VerifyModelDialog model={model}>
														<Button
															size="sm"
															variant="outline"
															data-testid={`verify-${model.modelName}`}
														>
															<ShieldCheck className="size-3.5" /> Verify
														</Button>
													</VerifyModelDialog>
													<RelistModelButton model={model} />
												</>
											) : null}
											{!delisted ? (
												<>
													<VerifyModelDialog model={model}>
														<Button
															size="sm"
															variant="outline"
															data-testid={`verify-${model.modelName}`}
														>
															<ShieldCheck className="size-3.5" /> Verify
														</Button>
													</VerifyModelDialog>
													<PauseModelButton model={model} />
													<FileFareDialog model={model}>
														<Button
															size="sm"
															variant="outline"
															disabled={!!model.pendingFiling}
															data-testid={`file-fare-${model.modelName}`}
														>
															<Stamp className="size-3.5" /> File fare
														</Button>
													</FileFareDialog>
													<EditModelDialog model={model}>
														<Button
															size="sm"
															variant="ghost"
															aria-label="Edit model"
															data-testid={`edit-${model.modelName}`}
														>
															<Pencil className="size-3.5" />
														</Button>
													</EditModelDialog>
												</>
											) : null}
											<DeleteModelButton model={model} />
										</div>
									</div>
								</div>
								{model.inferenceProof && !delisted && !paused ? (
									<InferenceProof proof={model.inferenceProof} />
								) : null}
							</li>
						);
					})}
				</ul>
			)}
		</div>
	);
}
