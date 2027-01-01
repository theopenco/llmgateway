"use client";

import {
	CheckCheck,
	CheckCircle2,
	ChevronDown,
	ClipboardPaste,
	Clock3,
	Layers,
	Loader2,
	MinusCircle,
	Pencil,
	Plus,
	Trash2,
	XCircle,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
	Fragment,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { toast } from "sonner";

import { CopyableId } from "@/components/copyable-id";
import {
	DedicatedOrganizationsField,
	type DedicatedOrganization,
} from "@/components/dedicated-organizations-field";
import { ProviderCredentialsSpendOverview } from "@/components/provider-credentials-spend-overview";
import { ProviderKeyErrorRateCell } from "@/components/provider-key-error-rate-cell";
import { ProviderKeyInsightsLink } from "@/components/provider-key-insights-link";
import { ProviderKeyModelSyncDialog } from "@/components/provider-key-model-sync-dialog";
import { ProviderKeySpendCell } from "@/components/provider-key-spend-cell";
import { ProviderKeyStatusBadge } from "@/components/provider-key-status-badge";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@/components/ui/dialog";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuShortcut,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { canReadFinancials, canWrite } from "@/lib/admin-role";
import { useAdminRole } from "@/lib/admin-role-context";
import {
	apiErrorMessage,
	browserRequestErrorMessage,
	thrownErrorMessage,
} from "@/lib/api-error";
import { useAppConfig } from "@/lib/config";
import { useApi, useFetchClient } from "@/lib/fetch-client";
import {
	DEFAULT_ERROR_WINDOW,
	errorWindowOption,
} from "@/lib/provider-key-error-window";
import {
	mergeVisibleOrder,
	oldKindRuleProviders,
	providerKeySelectionPositions,
	providerKeySelectionOrder,
	reorderVisibleKeys,
} from "@/lib/provider-key-selection";
import { formatUsd, isInRotation } from "@/lib/provider-key-spend";
import {
	resolveCredentialPeriod,
	USAGE_WINDOW_OPTIONS,
	usageWindowLabel,
} from "@/lib/provider-key-usage-window";
import { parseProviderModelList } from "@/lib/provider-model-list";
import { cn } from "@/lib/utils";

import { getEffectiveCredentialRegion } from "@llmgateway/models";
import {
	getProviderIcon,
	MODEL_SYNC_PROVIDERS,
	PROVIDER_MODEL_KINDS,
} from "@llmgateway/shared";
import {
	formatProviderKeyModelRateLimits,
	formatProviderKeyRateLimits,
	MultiModelIdSelector,
	parseProviderKeyRateLimitInputs,
	ProviderKeyRateLimitFields,
	ReorderableItem,
	ReorderableList,
	SearchableSelect,
	toProviderKeyRateLimitInputs,
	type ProviderKeyRateLimits,
} from "@llmgateway/shared/components";

import type {
	CredentialTestInput,
	ProviderCredential,
	ProviderCredentialCatalogEntry,
	ProviderCredentialModelVerification,
	ProviderCredentialSelfTestResult,
} from "@/lib/admin-provider-credentials";
import type { ErrorWindow } from "@/lib/provider-key-error-window";
import type { UsageWindow } from "@/lib/provider-key-usage-window";
import type { ProviderModelKind } from "@llmgateway/shared";

type Variant = "default" | "enterprise" | "plans";

/** Env vars only: the base variable also serves the kinds without an override. */
const ENV_VARIANT_LABELS: Record<Variant, string> = {
	default: "All organizations",
	enterprise: "Enterprise plans",
	plans: "DevPass / Chat plans",
};

/**
 * Env var each audience corresponds to, so an admin migrating a deployment can
 * match a credential to the variable it replaces.
 */
const VARIANT_ENV_SUFFIXES: Record<Variant, string | null> = {
	default: null,
	enterprise: "__ENTERPRISE",
	plans: "__PLANS",
};

const VARIANT_ORDER: Variant[] = ["default", "enterprise", "plans"];

const KIND_LABELS: Record<Variant, string> = {
	default: "Pay as you go",
	enterprise: "Enterprise plans",
	plans: "DevPass / Chat plans",
};

/**
 * A shared credential from before the list of kinds whose provider also has one
 * for a single kind. It keeps its old fallback until a list is saved.
 */
function hasOldKindRule(credential: ProviderCredential): boolean {
	return (
		credential.audience === null &&
		credential.dedicatedOrganizations.length === 0 &&
		credential.trafficScope !== "internal"
	);
}

/** The kinds the form starts from: everyone the credential can reach. */
function reachableKinds(credential: ProviderCredential | undefined): Variant[] {
	if (credential?.audience) {
		return credential.audience;
	}
	const variant = credential?.variant ?? "default";
	return variant === "default" ? VARIANT_ORDER : [variant];
}

function kindList(kinds: Variant[]): string {
	return excludedKinds(kinds).length === 0
		? "All kinds"
		: kinds.map((kind) => KIND_LABELS[kind]).join(", ");
}

function excludedKinds(audience: Variant[]): Variant[] {
	return VARIANT_ORDER.filter((kind) => !audience.includes(kind));
}

/** What limiting a credential to these kinds means for them and the others. */
function audienceHint(audience: Variant[]): string {
	if (audience.length === 0) {
		return "Select at least one.";
	}
	const excluded = excludedKinds(audience);
	return excluded.length > 0
		? `Never used for ${kindList(excluded)}, not even as a fallback. Without another credential they cannot use this provider.`
		: "Serves every kind of organization.";
}

/** Shown while a credential still follows the rule from before the list. */
const OLD_KIND_RULE_HINT: Record<Variant, string> = {
	default:
		"Old rule: also serves enterprise, DevPass and Chat plans, but only where the provider has no other credential for them that allows the model. Convert it to use the list instead.",
	enterprise:
		"Old rule: where this credential is switched off or does not allow the model, the provider's other ones serve enterprise plans, but not while it is at a rate limit. Convert it to use the list instead.",
	plans:
		"Old rule: where this credential is switched off or does not allow the model, the provider's other ones serve DevPass and Chat plans, but not while it is at a rate limit. Convert it to use the list instead.",
};

const TAKES_FROM_OLD_RULE_HINT =
	'Enterprise, DevPass and Chat plans ticked here no longer fall back to this provider\'s "All kinds" credentials marked Not converted.';

/**
 * Sentinel for "no region pinned". Radix Select cannot hold an empty string as
 * an item value, and the API models an unpinned credential as a null region.
 */
const ANY_REGION = "__any__";

/**
 * Sentinel for "no provider filter". Radix and the query string both need a
 * concrete value, and an absent `provider` param is what means unfiltered.
 */
const ALL_PROVIDERS = "__all__";

/** Credentials covering each kind, and how many there are: one can cover several. */
type VariantCounts = Record<Variant | "total", number>;

const NO_CREDENTIALS: VariantCounts = {
	total: 0,
	default: 0,
	enterprise: 0,
	plans: 0,
};

const NO_MODELS: string[] = [];

const NO_MODELS_BY_KIND: Record<ProviderModelKind, string[]> = {
	text: [],
	image: [],
	ocr: [],
	embedding: [],
	video: [],
	decision: [],
	rerank: [],
};

const MODEL_KIND_LABELS: Record<ProviderModelKind, string> = {
	text: "Text models",
	image: "Image models",
	ocr: "OCR models",
	embedding: "Embedding models",
	video: "Video models",
	decision: "Decision models",
	rerank: "Rerank models",
};

interface ProviderCredentialsManagerProps {
	credentials: ProviderCredential[];
	catalog: ProviderCredentialCatalogEntry[];
	/**
	 * Which process the listed `LLM_*` keys were read from. The gateway publishes
	 * its own set (the keys that actually serve traffic); `api` means no snapshot
	 * was available and the backend fell back to its own environment, which in a
	 * split deployment normally holds no provider keys at all.
	 */
	envSource: "gateway" | "api";
	/** ISO timestamp of the gateway's snapshot; null when envSource is `api`. */
	envPublishedAt: string | null;
}

function ProviderIcon({ provider }: { provider: string }) {
	const Icon = getProviderIcon(provider);
	return Icon ? <Icon className="h-4 w-4 shrink-0" /> : null;
}

function ProviderCell({ provider }: { provider: string }) {
	return (
		<div className="flex items-center gap-2">
			<ProviderIcon provider={provider} />
			<span className="font-medium">{provider}</span>
		</div>
	);
}

type EnvCredential = ProviderCredentialCatalogEntry["envCredentials"][number];

/**
 * An API key configured through the deployment's environment, shown alongside
 * the managed credentials so an operator sees every key that can serve a
 * provider in one table. Read-only by nature: it can only be changed by
 * redeploying, so there is no edit/delete and it takes no part in reordering.
 * `superseded` marks it visibly unused once the provider has any shared managed
 * credential for customers — the gateway then ignores every variable of that provider,
 * whatever audience or region the credential is scoped to.
 */
function EnvCredentialRow({
	provider,
	entry,
	superseded,
}: {
	provider: string;
	entry: EnvCredential;
	superseded: boolean;
}) {
	return (
		<TableRow className="border-b bg-muted/40 transition-colors hover:bg-muted/60">
			<TableCell className="w-10">
				<span className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
					env
				</span>
			</TableCell>
			<TableCell>
				<div className={superseded ? "opacity-60" : undefined}>
					<ProviderCell provider={provider} />
				</div>
			</TableCell>
			<TableCell className="font-mono text-xs">
				<div className={superseded ? "text-muted-foreground" : undefined}>
					{entry.maskedToken}
				</div>
				<div
					className="text-[11px] text-muted-foreground"
					title={`Matches usedApiKeyHash on logs served by this key: ${entry.tokenHash}`}
				>
					{entry.tokenHash.slice(0, 12)}
				</div>
			</TableCell>
			<TableCell className="max-w-[260px]">
				<code className="text-xs text-muted-foreground">
					{entry.envVar}
					{entry.index > 0 ? `[${entry.index}]` : ""}
				</code>
			</TableCell>
			<TableCell className="text-sm">
				{ENV_VARIANT_LABELS[entry.variant as Variant] ?? entry.variant}
			</TableCell>
			<TableCell className="text-sm">
				{getEffectiveCredentialRegion(provider, entry.region) ?? "Any"}
			</TableCell>
			<TableCell>
				<span
					className="text-sm text-muted-foreground"
					title="Env keys always serve the provider's full catalogue; model restrictions apply to managed credentials only."
				>
					All
				</span>
			</TableCell>
			<TableCell>
				<span className="text-sm text-muted-foreground">—</span>
			</TableCell>
			<TableCell>
				<span
					className="text-sm text-muted-foreground"
					title="Spend tracking and limits apply to managed credentials only; env keys are not attributed individually."
				>
					—
				</span>
			</TableCell>
			<TableCell>
				<span
					className="text-xs text-muted-foreground"
					title="Requests are only attributed per credential for managed credentials, so env keys have no error rate."
				>
					—
				</span>
			</TableCell>
			<TableCell>
				{superseded ? (
					<Badge
						variant="secondary"
						className="text-muted-foreground"
						title="This provider has a managed credential, so the gateway no longer reads any of its LLM_* variables. Safe to remove on the next deploy."
					>
						unused
					</Badge>
				) : (
					<Badge title="This provider has no managed credential yet, so this variable still serves its traffic.">
						in use
					</Badge>
				)}
			</TableCell>
			<TableCell className="text-right">
				<span
					className="text-xs text-muted-foreground"
					title="Environment keys can only be changed by redeploying."
				>
					read-only
				</span>
			</TableCell>
		</TableRow>
	);
}

/**
 * Renders the snapshot time in UTC rather than the viewer's locale.
 *
 * This component is server-rendered before it hydrates, and `toLocaleString()`
 * resolves against the runtime's locale and time zone — a server in UTC and a
 * browser anywhere else produce different text for the same instant, which is a
 * hydration mismatch. A fixed UTC rendering is also the more useful one here:
 * every operator reading it sees the same timestamp as the gateway's logs.
 */
function formatPublishedAt(publishedAt: string): string {
	const published = new Date(publishedAt);
	if (Number.isNaN(published.getTime())) {
		return "an unknown time";
	}
	const [date, time] = published.toISOString().split("T");
	return `${date} ${time.slice(0, 5)} UTC`;
}

/**
 * Says where the `env` rows came from.
 *
 * The gateway and the API are separate deployments and only the gateway is
 * given `LLM_*` variables, so it publishes what it holds (masked, never the
 * tokens) for this page to read. Without that snapshot the backend can only
 * report its own environment — which normally holds nothing — and an operator
 * would otherwise read an empty table as "no keys configured" rather than "not
 * visible from here".
 */
function EnvSourceNote({
	source,
	publishedAt,
	envKeyCount,
}: {
	source: "gateway" | "api";
	publishedAt: string | null;
	envKeyCount: number;
}) {
	if (source === "gateway") {
		return (
			<p className="text-xs text-muted-foreground">
				{envKeyCount} environment {envKeyCount === 1 ? "key is" : "keys are"}{" "}
				configured on the gateway, reported{" "}
				{publishedAt ? formatPublishedAt(publishedAt) : "recently"}.
			</p>
		);
	}

	return (
		<p className="text-xs text-muted-foreground">
			No gateway has published its <code>LLM_*</code> keys, so any listed below
			are the ones this backend can see itself. A gateway publishes on startup
			and refreshes every 5 minutes; if this persists, check that it runs a
			build with the publisher and shares this Redis.
		</p>
	);
}

type CredentialSort = "order" | "usage" | "spend7d" | "requests24h";

const SORT_OPTIONS: { value: CredentialSort; label: string }[] = [
	{ value: "order", label: "Rotation order" },
	{ value: "usage", label: "Spend (selected window)" },
	{ value: "spend7d", label: "Spend (7d)" },
	{ value: "requests24h", label: "Requests (24h)" },
];

function parseSort(value: string | null): CredentialSort {
	return SORT_OPTIONS.some((option) => option.value === value)
		? (value as CredentialSort)
		: "order";
}

/** The number a usage sort ranks a credential by, highest first. */
function usageMetric(
	credential: ProviderCredential,
	sort: Exclude<CredentialSort, "order">,
): number {
	switch (sort) {
		case "usage":
			return Number(credential.windowUsage);
		case "spend7d":
			return credential.last7dDaily.reduce((total, day) => total + day.cost, 0);
		case "requests24h":
			return credential.last24h.requestCount;
	}
}

function isDedicatedCredential(credential: ProviderCredential): boolean {
	return credential.dedicatedOrganizations.length > 0;
}

function isDeletedCredential(credential: ProviderCredential): boolean {
	return (
		credential.status === "deleted" || credential.status === "pending_deletion"
	);
}

/** Why a deleted credential is still listed, including its grace period. */
function deletedCredentialDescription(credential: ProviderCredential): string {
	return credential.status === "pending_deletion"
		? "Pending deletion: only serves conversations whose replayed reasoning it produced, until its teardown grace period ends."
		: "Deleted: kept for its spend and request history only.";
}

type TrafficScope = ProviderCredential["trafficScope"];

const TRAFFIC_SCOPES: Record<
	TrafficScope,
	{ label: string; description: string }
> = {
	all: {
		label: "Everything",
		description: "Serves customer requests and our own internal checks.",
	},
	customer: {
		label: "Customer traffic only",
		description:
			"Never used for internal checks, not even as a fallback. Without another credential for those, the content filter lets requests through unchecked.",
	},
	internal: {
		label: "Internal checks only",
		description:
			"Serves only our content filter, request classifier and gateway web search, never customers. While it is down or rate limited, checks fall back to credentials set to Everything.",
	},
};

/**
 * Whether the API refused a change because it leaves the content filter without
 * a credential. Repeating it with `allowUncheckedRequests` goes ahead.
 */
function isUncheckedRequestsRefusal(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		error.code === "unchecked_requests"
	);
}

/** Rotation position, or a dash for a credential the gateway skips. */
function RotationPosition({
	credential,
	position,
}: {
	credential: ProviderCredential;
	position: number | string | null;
}) {
	if (position !== null) {
		return (
			<span
				className="text-xs tabular-nums text-muted-foreground"
				title={`Step ${position} among this provider's keys for the same region and ${
					isDedicatedCredential(credential)
						? "dedicated organizations"
						: "kinds of organizations"
				}. Round-robin members share one pool; ordered keys keep individual positions before or after it.`}
			>
				{position}
				{credential.selectionStrategy === "round_robin" ? " · Pool" : ""}
			</span>
		);
	}
	return (
		<span
			className="text-xs text-muted-foreground"
			title={
				isDeletedCredential(credential)
					? deletedCredentialDescription(credential)
					: "Not in rotation: the gateway only selects active credentials, so this one is skipped entirely."
			}
		>
			—
		</span>
	);
}

/** Every cell of a managed credential row after the leading position cell. */
function ManagedCredentialCells({
	credential,
	followsOldRule,
	errorWindow,
	usageWindow,
	isAdmin,
	onEdit,
	onDelete,
}: {
	credential: ProviderCredential;
	/** False where other credentials list what an unconverted one had. */
	followsOldRule: boolean;
	errorWindow: ErrorWindow;
	usageWindow: UsageWindow;
	isAdmin: boolean;
	onEdit: (credential: ProviderCredential) => void;
	onDelete: (credential: ProviderCredential) => void;
}) {
	const isDeleted = isDeletedCredential(credential);
	const configEntries = Object.entries(credential.config ?? {});
	return (
		<>
			<TableCell>
				<ProviderCell provider={credential.provider} />
			</TableCell>
			<TableCell className="font-mono text-xs">
				<div>{credential.maskedToken}</div>
				<div className="flex items-center gap-1 text-[11px] text-muted-foreground">
					<span className="font-sans">ID</span>
					<CopyableId
						id={credential.id}
						className="text-[11px] [&>span]:max-w-none"
					/>
				</div>
				{credential.tokenHash ? (
					<div
						className="text-[11px] text-muted-foreground"
						title={`Matches usedApiKeyHash on logs served by this credential: ${credential.tokenHash}`}
					>
						{credential.tokenHash.slice(0, 12)}
					</div>
				) : null}
				<div className="mt-1 flex max-w-44 flex-wrap gap-1">
					<Badge variant="outline" className="font-sans text-[11px]">
						{credential.selectionStrategy === "round_robin"
							? "Round robin"
							: "Ordered"}
					</Badge>
					{credential.trafficScope === "all" ? null : (
						<Badge
							variant="secondary"
							className="font-sans text-[11px]"
							title={TRAFFIC_SCOPES[credential.trafficScope].description}
						>
							{TRAFFIC_SCOPES[credential.trafficScope].label}
						</Badge>
					)}
					{credential.carrierKey ? (
						<Badge
							variant="secondary"
							className="font-sans text-[11px]"
							title="The provider key this Airside carrier is served with."
						>
							Carrier key
						</Badge>
					) : null}
					{credential.forwardSafetyIdentifier ? null : (
						<Badge
							variant="outline"
							className="font-sans text-[11px]"
							title="Requests served by this credential send no safety identifier upstream."
						>
							No safety ID
						</Badge>
					)}
					{credential.excludeFromErrorAlerts ? (
						<Badge
							variant="outline"
							className="font-sans text-[11px]"
							title="Left out of the failing-credential warning and of error-rate alerts."
						>
							No error alerts
						</Badge>
					) : null}
				</div>
			</TableCell>
			<TableCell className="max-w-[260px] text-sm text-muted-foreground">
				{credential.comment || "—"}
				{formatProviderKeyRateLimits(credential) ? (
					<div
						className="text-xs tabular-nums"
						title="Rate limits. While at any cap the credential is skipped."
					>
						{formatProviderKeyRateLimits(credential)}
					</div>
				) : null}
				{formatProviderKeyModelRateLimits(credential.modelRateLimits)
					?.split("; ")
					.map((line) => (
						<div
							key={line}
							className="whitespace-normal text-xs tabular-nums"
							title="Per-model rate limit. While at a model's cap the credential is skipped for that model."
						>
							{line}
						</div>
					))}
			</TableCell>
			<TableCell className="text-sm">
				{isDedicatedCredential(credential) ? (
					<>
						<Badge
							variant="outline"
							className="max-w-full text-[11px]"
							title={`Dedicated to: ${credential.dedicatedOrganizations
								.map((org) => org.name ?? org.id)
								.join(", ")}`}
						>
							<span className="truncate">
								{credential.dedicatedOrganizations.length === 1
									? (credential.dedicatedOrganizations[0].name ??
										credential.dedicatedOrganizations[0].id)
									: `${credential.dedicatedOrganizations.length} organizations`}
							</span>
						</Badge>
						<div className="mt-1 text-[11px] text-muted-foreground">
							{credential.dedicatedFallback
								? "Falls back to shared"
								: "Locked to dedicated"}
						</div>
					</>
				) : credential.audience ? (
					<div
						className="flex flex-col items-start gap-1"
						title="Serves exactly these organizations, never the others, not even as a fallback."
					>
						{kindList(credential.audience)}
						{excludedKinds(credential.audience).map((kind) => (
							<Badge key={kind} variant="outline" className="text-[11px]">
								Not {KIND_LABELS[kind]}
							</Badge>
						))}
					</div>
				) : credential.trafficScope === "internal" ? (
					"All kinds"
				) : (
					<div
						className="flex flex-col items-start gap-1"
						title={OLD_KIND_RULE_HINT[credential.variant]}
					>
						{credential.variant === "default" && !followsOldRule && !isDeleted
							? KIND_LABELS.default
							: kindList(reachableKinds(credential))}
						<Badge variant="outline" className="text-[11px]">
							Not converted
						</Badge>
					</div>
				)}
			</TableCell>
			<TableCell className="text-sm">
				{getEffectiveCredentialRegion(credential.provider, credential.region) ??
					"Any"}
			</TableCell>
			<TableCell>
				{credential.allowedModels && credential.allowedModels.length > 0 ? (
					<Badge
						variant="secondary"
						className="text-[11px]"
						title={`Only serves: ${credential.allowedModels.join(", ")}`}
					>
						{credential.allowedModels.length} model
						{credential.allowedModels.length === 1 ? "" : "s"}
					</Badge>
				) : (
					<span
						className="text-sm text-muted-foreground"
						title="Serves every model of the provider."
					>
						All
					</span>
				)}
			</TableCell>
			<TableCell>
				{configEntries.length === 0 ? (
					<span className="text-sm text-muted-foreground">—</span>
				) : (
					<div className="flex flex-wrap gap-1">
						{configEntries.map(([key, value]) => (
							<Badge
								key={key}
								variant="secondary"
								className="font-mono text-[11px]"
								title={`${key}: ${value}`}
							>
								{key}
							</Badge>
						))}
					</div>
				)}
			</TableCell>
			<TableCell className="text-sm">
				<ProviderKeySpendCell
					keyRow={credential}
					daily={credential.last7dDaily}
					periodUsage={
						usageWindow === "all"
							? undefined
							: {
									usage: credential.windowUsage,
									label: usageWindowLabel(usageWindow),
								}
					}
				/>
			</TableCell>
			<TableCell>
				<ProviderKeyErrorRateCell
					providerKeyId={credential.id}
					window={errorWindow}
					series={credential.errorSeries}
				/>
			</TableCell>
			<TableCell>
				<ProviderKeyStatusBadge keyRow={credential} />
			</TableCell>
			<TableCell className="text-right">
				<div className="flex justify-end gap-1">
					<ProviderKeyInsightsLink
						providerKeyId={credential.id}
						label={`${credential.provider} ${credential.maskedToken}`}
					/>
					{MODEL_SYNC_PROVIDERS.includes(credential.provider) && (
						<ProviderKeyModelSyncDialog
							providerKeyId={credential.id}
							label={`${credential.provider} ${credential.maskedToken}`}
						/>
					)}
					{/* Global Stats is admin-only. */}
					{isAdmin && (
						<Button
							asChild
							variant="ghost"
							size="sm"
							title="Model breakdown in Global Stats"
						>
							<Link
								href={`/global-stats?providerKeyId=${encodeURIComponent(credential.id)}`}
								aria-label={`View model breakdown for ${credential.provider} credential ${credential.maskedToken}`}
							>
								<Layers className="h-4 w-4" />
							</Link>
						</Button>
					)}
					{isAdmin ? (
						<Button
							variant="ghost"
							size="sm"
							aria-label={`Edit ${credential.provider} credential ${credential.maskedToken}`}
							onClick={() => onEdit(credential)}
						>
							<Pencil className="h-4 w-4" />
						</Button>
					) : null}
					{/* Delete rejects an already-deleted credential. */}
					{isDeleted || !isAdmin ? null : (
						<Button
							variant="ghost"
							size="sm"
							aria-label={`Remove ${credential.provider} credential ${credential.maskedToken}`}
							onClick={() => onDelete(credential)}
						>
							<Trash2 className="h-4 w-4" />
						</Button>
					)}
				</div>
			</TableCell>
		</>
	);
}

export function ProviderCredentialsManager({
	credentials,
	catalog,
	envSource,
	envPublishedAt,
}: ProviderCredentialsManagerProps) {
	const router = useRouter();
	const $api = useApi();
	const pathname = usePathname();
	const searchParams = useSearchParams();
	const providerFilter = searchParams.get("provider") ?? ALL_PROVIDERS;
	const role = useAdminRole();
	const isAdmin = canWrite(role);
	const showSpend = canReadFinancials(role);
	const view =
		showSpend && searchParams.get("view") === "spend" ? "spend" : "credentials";
	// The page reads `deleted` server-side to decide whether the API returns
	// soft-deleted credentials at all.
	const showDeleted = searchParams.get("deleted") === "1";
	const showDedicated = searchParams.get("dedicated") === "1";
	const sort = parseSort(searchParams.get("sort"));
	// Read server-side too: the page asks the API for this window's series.
	const usageWindow = resolveCredentialPeriod({
		period: searchParams.get("period"),
		usage: searchParams.get("usage"),
		errors: searchParams.get("errors"),
	});
	const errorWindow = usageWindow;
	const errorWindowLabel = errorWindowOption(errorWindow);
	const usageLabel = usageWindowLabel(usageWindow);

	// View state lives in the URL so a filtered or sorted view can be reloaded,
	// shared and navigated back to, matching the other admin tables.
	const setParam = useCallback(
		(key: string, value: string | null) => {
			const params = new URLSearchParams(searchParams.toString());
			if (key === "period") {
				params.delete("usage");
				params.delete("errors");
			}
			if (value === null) {
				params.delete(key);
			} else {
				params.set(key, value);
			}
			const query = params.toString();
			router.replace(query ? `${pathname}?${query}` : pathname, {
				scroll: false,
			});
		},
		[searchParams, router, pathname],
	);

	// The credentials table is the default tab: with dozens of providers the
	// chart grid would otherwise push it off screen.
	const setView = useCallback(
		(next: string) => setParam("view", next === "spend" ? "spend" : null),
		[setParam],
	);

	const setProviderFilter = useCallback(
		(next: string) =>
			setParam("provider", next === ALL_PROVIDERS ? null : next),
		[setParam],
	);

	const [editing, setEditing] = useState<ProviderCredential | null>(null);
	const [creating, setCreating] = useState(false);
	const [deleting, setDeleting] = useState<ProviderCredential | null>(null);

	// Create, edit and delete report failures inside their dialog, so they opt
	// out of the global error toast.
	const createMutation = $api.useMutation(
		"post",
		"/admin/provider-credentials",
		{
			meta: { inlineError: true },
			onSuccess: () => {
				setCreating(false);
				router.refresh();
			},
		},
	);
	const updateMutation = $api.useMutation(
		"patch",
		"/admin/provider-credentials/{id}",
		{
			meta: { inlineError: true },
			onSuccess: () => {
				setEditing(null);
				router.refresh();
			},
		},
	);
	const deleteMutation = $api.useMutation(
		"delete",
		"/admin/provider-credentials/{id}",
		{
			meta: { inlineError: true },
			onSuccess: () => {
				setDeleting(null);
				router.refresh();
			},
		},
	);
	const reorderMutation = $api.useMutation(
		"put",
		"/admin/provider-credentials/order",
		{ meta: { errorMessage: "Failed to save credential order" } },
	);

	// Deleted credentials are listed for their history only: they take no part
	// in rotation, reordering, env supersession or the create dialog's counts.
	const liveCredentials = useMemo(
		() => credentials.filter((credential) => !isDeletedCredential(credential)),
		[credentials],
	);

	const deletedByProvider = useMemo(() => {
		const groups = new Map<string, ProviderCredential[]>();
		for (const credential of credentials) {
			if (isDeletedCredential(credential)) {
				groups.set(credential.provider, [
					...(groups.get(credential.provider) ?? []),
					credential,
				]);
			}
		}
		return groups;
	}, [credentials]);

	const isVisible = useCallback(
		(credential: ProviderCredential) =>
			showDedicated || !isDedicatedCredential(credential),
		[showDedicated],
	);

	// Visible credentials of every provider that has any, in the API's provider
	// order. A provider whose credentials are all hidden stays, with a count of 0.
	const providerCounts = useMemo(() => {
		const counts = new Map<string, number>();
		for (const credential of credentials) {
			counts.set(
				credential.provider,
				(counts.get(credential.provider) ?? 0) +
					(isVisible(credential) ? 1 : 0),
			);
		}
		return counts;
	}, [credentials, isVisible]);

	const catalogById = useMemo(
		() => new Map(catalog.map((entry) => [entry.id, entry])),
		[catalog],
	);

	const providerNames = useMemo(
		() => Object.fromEntries(catalog.map((entry) => [entry.id, entry.name])),
		[catalog],
	);

	// Shown against each provider in the picker so an admin adding a key can see
	// at a glance which providers are already covered and which are still bare,
	// broken down by audience to pair with each one's env-var count.
	const credentialCounts = useMemo(() => {
		const counts = new Map<string, VariantCounts>();
		for (const credential of liveCredentials) {
			// Dedicated credentials serve only their organizations, not an audience.
			if (
				isDedicatedCredential(credential) ||
				credential.trafficScope === "internal"
			) {
				continue;
			}
			const next = {
				...(counts.get(credential.provider) ?? NO_CREDENTIALS),
			};
			next.total += 1;
			for (const kind of credential.audience ?? [credential.variant]) {
				next[kind] += 1;
			}
			counts.set(credential.provider, next);
		}
		return counts;
	}, [liveCredentials]);

	const oldRuleProviders = useMemo(
		() => oldKindRuleProviders(liveCredentials),
		[liveCredentials],
	);
	const oldRuleProvidersOnReplace = useMemo(
		() => oldKindRuleProviders(liveCredentials, true),
		[liveCredentials],
	);

	const regionsInUse = useMemo(
		() =>
			liveCredentials.map((credential) => ({
				provider: credential.provider,
				region: getEffectiveCredentialRegion(
					credential.provider,
					credential.region,
				),
			})),
		[liveCredentials],
	);

	// Keep each pool together at its first member in the provider's reorderable list.
	const serverOrder = useMemo(() => {
		const groups = new Map<string, ProviderCredential[]>();
		for (const credential of liveCredentials) {
			groups.set(credential.provider, [
				...(groups.get(credential.provider) ?? []),
				credential,
			]);
		}
		return new Map(
			Array.from(groups, ([provider, keys]) => [
				provider,
				providerKeySelectionOrder(keys, isInRotation).map(({ id }) => id),
			]),
		);
	}, [liveCredentials]);

	const credentialById = useMemo(
		() => new Map(credentials.map((credential) => [credential.id, credential])),
		[credentials],
	);

	// There is no query cache here — mutations are server actions followed by
	// router.refresh() — so the dragged order lives in local state until the
	// refreshed props arrive, which is what keeps the rows from snapping back.
	const [order, setOrder] = useState(serverOrder);
	const [savingProvider, setSavingProvider] = useState<string | null>(null);
	const preDragOrder = useRef<Map<string, string[]> | null>(null);

	useEffect(() => {
		if (savingProvider || preDragOrder.current) {
			return;
		}
		setOrder(serverOrder);
	}, [serverOrder, savingProvider]);

	// Only providers that actually have credentials — filtering to an empty
	// provider is a dead end, and the create dialog is where you go to add one.
	const filterOptions = useMemo(() => {
		const idsByProvider = new Map<string, string[]>();
		for (const { provider, id } of credentials) {
			idsByProvider.set(provider, [...(idsByProvider.get(provider) ?? []), id]);
		}
		const options = Array.from(providerCounts.entries()).map(
			([provider, count]) => ({
				value: provider,
				label: catalogById.get(provider)?.name ?? provider,
				keywords: provider,
				ids: idsByProvider.get(provider),
				icon: <ProviderIcon provider={provider} />,
				annotation: (
					<Badge variant="secondary" className="text-[11px]">
						{count}
					</Badge>
				),
			}),
		);
		return [
			{
				value: ALL_PROVIDERS,
				label: "All providers",
				annotation: (
					<Badge variant="secondary" className="text-[11px]">
						{credentials.filter(isVisible).length}
					</Badge>
				),
			},
			...options,
		];
	}, [providerCounts, catalogById, credentials, isVisible]);

	const matchesProviderFilter = useCallback(
		(provider: string) =>
			providerFilter === ALL_PROVIDERS || provider === providerFilter,
		[providerFilter],
	);

	// Display-only: `order` keeps every credential, dedicated ones included,
	// because the reorder endpoint requires a provider's complete list.
	const visibleProviders = useMemo(
		() => Array.from(providerCounts.keys()).filter(matchesProviderFilter),
		[providerCounts, matchesProviderFilter],
	);

	// A usage sort ranks across providers, so it is a flat list with no drag
	// handles; rotation order is only editable in the grouped view.
	const sortedCredentials = useMemo(() => {
		if (sort === "order") {
			return [];
		}
		return credentials
			.filter(
				(credential) =>
					matchesProviderFilter(credential.provider) && isVisible(credential),
			)
			.map((credential) => ({
				credential,
				metric: usageMetric(credential, sort),
			}))
			.sort((a, b) => b.metric - a.metric)
			.map(({ credential }) => credential);
	}, [credentials, sort, matchesProviderFilter, isVisible]);

	/**
	 * Rotation position per credential id, counting only the credentials the
	 * gateway will actually consider. Ids absent from the map are out of
	 * rotation.
	 */
	const rotationPositions = useMemo(() => {
		const eligible = Array.from(order.values()).flatMap((ids) =>
			ids.flatMap((id) => {
				const credential = credentialById.get(id);
				return credential && isInRotation(credential) ? [credential] : [];
			}),
		);
		return providerKeySelectionPositions(eligible);
	}, [order, credentialById]);

	const envByProvider = useMemo(() => {
		const map = new Map<string, EnvCredential[]>();
		for (const entry of catalog) {
			if (entry.envCredentials.length > 0) {
				map.set(entry.id, entry.envCredentials);
			}
		}
		return map;
	}, [catalog]);

	const envKeyCount = useMemo(
		() =>
			catalog.reduce((total, entry) => total + entry.envCredentials.length, 0),
		[catalog],
	);

	// Providers with an ACTIVE shared credential for customers. The gateway stops
	// reading a provider's environment the moment it has one — whatever that
	// credential's audience or region — so every env key of such a provider is
	// unused. Dedicated credentials leave it in use for other organizations.
	const managedProviders = useMemo(() => {
		const set = new Set<string>();
		for (const credential of liveCredentials) {
			if (
				credential.status === "active" &&
				credential.trafficScope !== "internal" &&
				!isDedicatedCredential(credential)
			) {
				set.add(credential.provider);
			}
		}
		return set;
	}, [liveCredentials]);

	const isEnvSuperseded = useCallback(
		(provider: string) => managedProviders.has(provider),
		[managedProviders],
	);

	// Providers whose only keys live in the environment get their own read-only
	// group below the managed ones.
	const envOnlyProviders = useMemo(
		() =>
			Array.from(envByProvider.keys())
				.filter((provider) => !providerCounts.has(provider))
				.filter(matchesProviderFilter)
				.sort(),
		[envByProvider, providerCounts, matchesProviderFilter],
	);

	const dedicatedCount = useMemo(
		() =>
			credentials.filter(
				(credential) =>
					isDedicatedCredential(credential) &&
					matchesProviderFilter(credential.provider),
			).length,
		[credentials, matchesProviderFilter],
	);

	const onlyHiddenCredentials =
		dedicatedCount > 0 &&
		visibleProviders.every((provider) => providerCounts.get(provider) === 0) &&
		!Array.from(envByProvider.keys()).some(matchesProviderFilter);

	const resetUpdate = updateMutation.reset;
	const resetDelete = deleteMutation.reset;
	const editCredential = useCallback(
		(credential: ProviderCredential) => {
			resetUpdate();
			setEditing(credential);
		},
		[resetUpdate],
	);
	const requestDelete = useCallback(
		(credential: ProviderCredential) => {
			resetDelete();
			setDeleting(credential);
		},
		[resetDelete],
	);

	function renderEnvRows(provider: string) {
		return (envByProvider.get(provider) ?? []).map((entry) => (
			<EnvCredentialRow
				key={`${entry.envVar}:${entry.index}`}
				provider={provider}
				entry={entry}
				superseded={isEnvSuperseded(provider)}
			/>
		));
	}

	/** A row outside the drag lists: deleted, or in a usage-sorted view. */
	function renderStaticRow(credential: ProviderCredential) {
		return (
			<TableRow
				key={credential.id}
				className={cn(
					"border-b bg-card transition-colors hover:bg-muted/50",
					!rotationPositions.has(credential.id) && "bg-muted/30",
					isDeletedCredential(credential) && "opacity-60",
				)}
			>
				<TableCell className="w-10">
					<RotationPosition
						credential={credential}
						position={rotationPositions.get(credential.id) ?? null}
					/>
				</TableCell>
				<ManagedCredentialCells
					credential={credential}
					followsOldRule={oldRuleProviders.has(credential.provider)}
					errorWindow={errorWindow}
					usageWindow={usageWindow}
					isAdmin={isAdmin}
					onEdit={editCredential}
					onDelete={requestDelete}
				/>
			</TableRow>
		);
	}

	function applyReorder(provider: string, visibleIds: string[]) {
		if (!preDragOrder.current) {
			preDragOrder.current = new Map(order);
		}
		setOrder((current) =>
			new Map(current).set(
				provider,
				mergeVisibleOrder(current.get(provider) ?? [], visibleIds),
			),
		);
	}

	function commitReorder(provider: string, visibleIds: string[]) {
		const snapshot = preDragOrder.current;
		preDragOrder.current = null;
		if (!snapshot) {
			return;
		}

		const visibleKeys = visibleIds.flatMap((id) => {
			const credential = credentialById.get(id);
			return credential ? [credential] : [];
		});
		// Merge into the stored order, not the regrouped one on screen, so saving
		// never moves a hidden credential.
		const groupedIds = reorderVisibleKeys(
			liveCredentials
				.filter((credential) => credential.provider === provider)
				.map(({ id }) => id),
			visibleKeys,
			isInRotation,
		);
		setOrder((current) => new Map(current).set(provider, groupedIds));
		setSavingProvider(provider);
		reorderMutation.mutate(
			{ body: { provider, credentialIds: groupedIds } },
			{
				onSuccess: () => router.refresh(),
				onError: () => setOrder(snapshot),
				onSettled: () => setSavingProvider(null),
			},
		);
	}

	function confirmDelete() {
		if (!deleting) {
			return;
		}
		deleteMutation.mutate({
			params: {
				path: { id: deleting.id },
				query: isUncheckedRequestsRefusal(deleteMutation.error)
					? { allowUncheckedRequests: "true" }
					: undefined,
			},
		});
	}

	return (
		<Tabs value={view} onValueChange={setView} className="flex flex-col gap-4">
			<div className="flex flex-wrap items-center justify-between gap-3">
				<TabsList>
					<TabsTrigger value="credentials">Credentials</TabsTrigger>
					{showSpend && <TabsTrigger value="spend">Spend</TabsTrigger>}
				</TabsList>
				<div className="flex flex-1 flex-wrap items-center justify-end gap-3">
					<div className="w-full sm:w-72">
						<SearchableSelect
							value={providerFilter}
							onValueChange={setProviderFilter}
							options={filterOptions}
							placeholder="All providers"
							searchPlaceholder="Provider or key ID..."
							emptyMessage="No providers found."
							aria-label="Filter by provider"
						/>
					</div>
					{isAdmin && (
						<Button
							onClick={() => {
								createMutation.reset();
								setCreating(true);
							}}
						>
							<Plus className="mr-1 h-4 w-4" />
							Add credential
						</Button>
					)}
				</div>
			</div>

			{/* Inactive tab content is unmounted, so the charts and their query
			    only exist once the Spend tab is opened — with dozens of providers
			    the table view stays free of them entirely. */}
			{showSpend && (
				<TabsContent value="spend">
					<ProviderCredentialsSpendOverview
						providerFilter={
							providerFilter === ALL_PROVIDERS ? null : providerFilter
						}
						providerNames={providerNames}
					/>
				</TabsContent>
			)}

			<TabsContent value="credentials" className="flex flex-col gap-2">
				<p className="text-xs text-muted-foreground">
					Positions are per provider, region and kind of organization, or per
					organization for dedicated credentials; “1–2” means they differ
					between the kinds or organizations a key serves. Eligible round-robin
					keys share one pool at their earliest member’s position. Ordered keys
					keep individual positions before or after the pool. Model access,
					health and limits can change eligibility.
				</p>
				<div className="flex flex-wrap items-center justify-between gap-3">
					<EnvSourceNote
						source={envSource}
						publishedAt={envPublishedAt}
						envKeyCount={envKeyCount}
					/>
					<div className="ml-auto flex flex-wrap items-center gap-4">
						<div
							className="flex items-center gap-2"
							title="Credentials pinned to specific organizations"
						>
							<Switch
								id="show-dedicated-credentials"
								checked={showDedicated}
								onCheckedChange={(checked) =>
									setParam("dedicated", checked ? "1" : null)
								}
							/>
							<Label htmlFor="show-dedicated-credentials" className="text-sm">
								Show dedicated ({dedicatedCount})
							</Label>
						</div>
						<div className="flex items-center gap-2">
							<Switch
								id="show-deleted-credentials"
								checked={showDeleted}
								onCheckedChange={(checked) =>
									setParam("deleted", checked ? "1" : null)
								}
							/>
							<Label htmlFor="show-deleted-credentials" className="text-sm">
								Show deleted
							</Label>
						</div>
						<Select
							value={usageWindow}
							onValueChange={(next) =>
								setParam("period", next === DEFAULT_ERROR_WINDOW ? null : next)
							}
						>
							<SelectTrigger
								className="w-48"
								aria-label="Usage and errors period"
							>
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{USAGE_WINDOW_OPTIONS.map((option) => (
									<SelectItem key={option.value} value={option.value}>
										Period: {option.label}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
						<Select
							value={sort}
							onValueChange={(next) =>
								setParam("sort", next === "order" ? null : next)
							}
						>
							<SelectTrigger className="w-44" aria-label="Sort credentials">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{SORT_OPTIONS.map((option) => (
									<SelectItem key={option.value} value={option.value}>
										{option.label}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</div>
				</div>
				<div className="min-w-0 overflow-x-auto rounded-lg border border-border/60 bg-card">
					<Table>
						<TableHeader>
							<TableRow>
								<TableHead className="w-10">
									<span className="sr-only">Order</span>
								</TableHead>
								<TableHead>Provider</TableHead>
								<TableHead>Key</TableHead>
								<TableHead>Note</TableHead>
								<TableHead>Applies to</TableHead>
								<TableHead>Region</TableHead>
								<TableHead>Models</TableHead>
								<TableHead>Settings</TableHead>
								<TableHead>
									<span title="Attributed spend in the selected usage period. Limits and their progress always use all-time spend. Bars show the last 7 UTC days, independently of the usage period.">
										Spend ({usageLabel})
									</span>
								</TableHead>
								<TableHead className="whitespace-nowrap">
									<span
										title={`Share of requests attributed to this credential that failed in the ${errorWindowLabel.label}. Hover a rate for the per-model split, or the line below it for the rate per ${errorWindowLabel.bucket}.`}
									>
										Errors ({errorWindowLabel.short})
									</span>
								</TableHead>
								<TableHead>Status</TableHead>
								<TableHead className="text-right">Actions</TableHead>
							</TableRow>
						</TableHeader>
						{/* Unfiltered only: with a provider filter applied, an empty
						    result says nothing about the other providers, so it belongs
						    in the "no credentials for this provider" branch below rather
						    than in a claim about the whole deployment. */}
						{providerFilter === ALL_PROVIDERS &&
						credentials.length === 0 &&
						envOnlyProviders.length === 0 ? (
							<TableBody>
								<TableRow>
									<TableCell
										colSpan={12}
										className="py-10 text-center text-muted-foreground"
									>
										{envSource === "gateway" ? (
											<>
												No managed credentials yet, and the gateway reports no{" "}
												<code>LLM_*</code> keys either — nothing can serve
												credits-mode traffic.
											</>
										) : (
											<>
												No managed credentials yet. Providers keep reading the
												gateway&apos;s <code>LLM_*</code> variables, which
												cannot be listed here until it publishes them.
											</>
										)}
									</TableCell>
								</TableRow>
							</TableBody>
						) : visibleProviders.length === 0 &&
						  envOnlyProviders.length === 0 ? (
							// Reachable by hand-editing the query string, or by following a
							// link to a provider whose last credential has since been removed.
							<TableBody>
								<TableRow>
									<TableCell
										colSpan={12}
										className="py-10 text-center text-muted-foreground"
									>
										No credentials for this provider.{" "}
										<button
											type="button"
											className="underline underline-offset-2"
											onClick={() => setProviderFilter(ALL_PROVIDERS)}
										>
											Show all providers
										</button>
									</TableCell>
								</TableRow>
							</TableBody>
						) : onlyHiddenCredentials ? (
							<TableBody>
								<TableRow>
									<TableCell
										colSpan={12}
										className="py-10 text-center text-muted-foreground"
									>
										Every credential here is dedicated to specific
										organizations.{" "}
										<button
											type="button"
											className="underline underline-offset-2"
											onClick={() => setParam("dedicated", "1")}
										>
											Show dedicated
										</button>
									</TableCell>
								</TableRow>
							</TableBody>
						) : (
							// One tbody per provider: several are valid inside a table and
							// stack seamlessly, and it makes dragging a row into another
							// provider's group structurally impossible.
							<>
								{sort === "order" ? (
									visibleProviders.map((provider) => {
										const ids = (order.get(provider) ?? []).filter((id) => {
											const credential = credentialById.get(id);
											return credential && isVisible(credential);
										});
										const deleted = (
											deletedByProvider.get(provider) ?? []
										).filter(isVisible);
										return (
											<Fragment key={provider}>
												{ids.length > 0 && !isAdmin ? (
													<TableBody>
														{ids.flatMap((id: string) => {
															const credential = credentialById.get(id);
															return credential
																? [renderStaticRow(credential)]
																: [];
														})}
													</TableBody>
												) : ids.length > 0 ? (
													<ReorderableList
														as="tbody"
														ids={ids}
														disabled={savingProvider === provider}
														onReorder={(next) => applyReorder(provider, next)}
														onCommit={(next) => commitReorder(provider, next)}
													>
														{ids.map((id: string) => {
															const credential = credentialById.get(id);
															if (!credential) {
																return null;
															}
															// Position the gateway would actually try this
															// credential at. Selection skips anything not active,
															// so numbering every row by its list index would show
															// a shut-off key as "#1" while the gateway silently
															// serves from the one below it.
															const rotationPosition =
																rotationPositions.get(id) ?? null;
															return (
																<ReorderableItem
																	key={credential.id}
																	id={credential.id}
																	as="tr"
																	itemLabel={`${credential.provider} credential ${credential.maskedToken}`}
																	className={cn(
																		"border-b bg-card transition-colors hover:bg-muted/50",
																		rotationPosition === null && "bg-muted/30",
																	)}
																>
																	{(handle) => (
																		<>
																			<TableCell className="w-10">
																				<div className="flex items-center gap-1">
																					{handle}
																					<RotationPosition
																						credential={credential}
																						position={rotationPosition}
																					/>
																				</div>
																			</TableCell>
																			<ManagedCredentialCells
																				credential={credential}
																				followsOldRule={oldRuleProviders.has(
																					credential.provider,
																				)}
																				errorWindow={errorWindow}
																				usageWindow={usageWindow}
																				isAdmin={isAdmin}
																				onEdit={editCredential}
																				onDelete={requestDelete}
																			/>
																		</>
																	)}
																</ReorderableItem>
															);
														})}
													</ReorderableList>
												) : null}
												<TableBody>
													{deleted.map(renderStaticRow)}
													{renderEnvRows(provider)}
												</TableBody>
											</Fragment>
										);
									})
								) : (
									<TableBody>
										{sortedCredentials.map(renderStaticRow)}
									</TableBody>
								)}
								{/* Env keys carry no attributed usage, so a usage sort
								    lists them last, grouped by provider. */}
								{(sort === "order"
									? envOnlyProviders
									: Array.from(envByProvider.keys())
											.filter(matchesProviderFilter)
											.sort()
								).map((provider) => (
									<TableBody key={`env-${provider}`}>
										{renderEnvRows(provider)}
									</TableBody>
								))}
							</>
						)}
					</Table>
				</div>
			</TabsContent>

			{creating ? (
				<CredentialDialog
					catalog={catalog}
					credentialCounts={credentialCounts}
					oldRuleProviders={oldRuleProviders}
					oldRuleProvidersOnReplace={oldRuleProvidersOnReplace}
					regionsInUse={regionsInUse}
					onClose={() => setCreating(false)}
					saving={createMutation.isPending}
					saveError={
						createMutation.isError
							? apiErrorMessage(
									createMutation.error,
									"Failed to create credential",
								)
							: null
					}
					confirmUnchecked={isUncheckedRequestsRefusal(createMutation.error)}
					onSubmit={(values) =>
						createMutation.mutate({
							body: {
								provider: values.provider,
								token: values.token,
								comment: values.comment || undefined,
								audience: values.audience,
								selectionStrategy: values.selectionStrategy,
								region: values.region || undefined,
								config: values.config,
								usageLimit: values.usageLimit || undefined,
								allowedModels:
									values.allowedModels.length > 0 ? values.allowedModels : null,
								modelSyncEnabled: values.modelSyncEnabled,
								forwardSafetyIdentifier: values.forwardSafetyIdentifier,
								excludeFromErrorAlerts: values.excludeFromErrorAlerts,
								...values.rateLimits,
								skipValidation: values.skipValidation,
								carrierKey: values.carrierKey,
								dedicatedOrganizationIds: values.dedicatedOrganizations.map(
									(org) => org.id,
								),
								dedicatedFallback: values.dedicatedFallback,
								trafficScope: values.trafficScope,
								allowUncheckedRequests: values.allowUncheckedRequests,
							},
						})
					}
				/>
			) : null}

			{editing ? (
				<CredentialDialog
					catalog={catalog}
					credential={editing}
					catalogEntry={catalogById.get(editing.provider)}
					credentialCounts={credentialCounts}
					oldRuleProviders={oldRuleProviders}
					regionsInUse={regionsInUse}
					onClose={() => setEditing(null)}
					saving={updateMutation.isPending}
					saveError={
						updateMutation.isError
							? apiErrorMessage(
									updateMutation.error,
									"Failed to update credential",
								)
							: null
					}
					confirmUnchecked={isUncheckedRequestsRefusal(updateMutation.error)}
					onSubmit={(values) =>
						updateMutation.mutate({
							params: { path: { id: editing.id } },
							body: {
								...(values.token ? { token: values.token } : {}),
								comment: values.comment || null,
								audience: values.audience,
								selectionStrategy: values.selectionStrategy,
								region: values.region || null,
								// A deleted credential keeps its status; the API rejects any.
								...(isDeletedCredential(editing)
									? {}
									: { status: values.status }),
								config: values.config,
								usageLimit: values.usageLimit || null,
								allowedModels:
									values.allowedModels.length > 0 ? values.allowedModels : null,
								allowedModelsBase: editing.allowedModels,
								modelSyncEnabled: values.modelSyncEnabled,
								forwardSafetyIdentifier: values.forwardSafetyIdentifier,
								excludeFromErrorAlerts: values.excludeFromErrorAlerts,
								...values.rateLimits,
								skipValidation: values.skipValidation,
								dedicatedOrganizationIds: values.dedicatedOrganizations.map(
									(org) => org.id,
								),
								dedicatedFallback: values.dedicatedFallback,
								trafficScope: values.trafficScope,
								allowUncheckedRequests: values.allowUncheckedRequests,
							},
						})
					}
				/>
			) : null}

			<Dialog
				open={deleting !== null}
				onOpenChange={(open) => {
					if (!open) {
						setDeleting(null);
					}
				}}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Remove credential</DialogTitle>
						<DialogDescription>
							{deleting?.trafficScope === "internal"
								? `Customer requests are not affected. Internal checks move to the ${deleting.provider} credentials left for them, if any.`
								: deleting
									? `Requests routed to ${deleting.provider} will use the remaining managed credentials, or its LLM_* environment variables if this was the last one.`
									: null}
						</DialogDescription>
					</DialogHeader>
					{deleteMutation.isError ? (
						<p className="text-sm text-destructive">
							{apiErrorMessage(
								deleteMutation.error,
								"Failed to delete credential",
							)}
						</p>
					) : null}
					<DialogFooter>
						<Button variant="outline" onClick={() => setDeleting(null)}>
							Cancel
						</Button>
						<Button
							variant="destructive"
							onClick={confirmDelete}
							disabled={deleteMutation.isPending}
						>
							{deleteMutation.isPending ? (
								<Loader2 className="mr-1 h-4 w-4 animate-spin" />
							) : null}
							{isUncheckedRequestsRefusal(deleteMutation.error)
								? "Remove anyway"
								: "Remove"}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</Tabs>
	);
}

interface CredentialFormValues {
	provider: string;
	token: string;
	comment: string;
	/**
	 * Exactly the organization kinds served. Left out when they do not matter
	 * (dedicated, internal checks only) or keep the rule from before the list.
	 */
	audience?: Variant[];
	selectionStrategy: "ordered" | "round_robin";
	region: string;
	status: "active" | "inactive";
	config: Record<string, string>;
	/** USD spend cap as entered; empty string means no limit. */
	usageLimit: string;
	/** Canonical model ids the credential may serve; empty means unrestricted. */
	allowedModels: string[];
	/** Let the daily model sync append models the account starts serving. */
	modelSyncEnabled: boolean;
	/** Send the org's safety identifier upstream on requests this key serves. */
	forwardSafetyIdentifier: boolean;
	/** Leave its requests out of failing-key notices and error-rate alerts. */
	excludeFromErrorAlerts: boolean;
	rateLimits: ProviderKeyRateLimits;
	skipValidation: boolean;
	/** Custom carriers, on create: serve the carrier with this key. */
	carrierKey: boolean;
	/** Organizations the credential is dedicated to; empty means shared. */
	dedicatedOrganizations: DedicatedOrganization[];
	/** Dedicated only: fall back to the shared fleet instead of locking to it. */
	dedicatedFallback: boolean;
	trafficScope: TrafficScope;
	/** The admin confirmed leaving the content filter without a credential. */
	allowUncheckedRequests: boolean;
}

const nonNegativeDecimalPattern = /^\d+(?:\.\d+)?$/;

type ModelVerificationEntry =
	ProviderCredentialModelVerification["results"][number];

/** One row of the live verify-models report, from queued to probed. */
interface ModelProbeRow {
	model: string;
	status: "pending" | "running" | "done";
	entry?: ModelVerificationEntry;
}

/**
 * Probes in flight at once. Enough that a long list keeps moving, low enough
 * that the probe traffic does not trip the upstream's rate limits and read
 * back as model failures.
 */
const MODEL_PROBE_CONCURRENCY = 3;

interface SelfTestOutcome {
	result?: ProviderCredentialSelfTestResult;
	error?: string;
}

function PasteAllowedModelsDialog({
	availableIds,
	providerName,
	value,
	onChange,
}: {
	availableIds: readonly string[];
	providerName: string;
	value: string[];
	onChange: (ids: string[]) => void;
}) {
	const [open, setOpen] = useState(false);
	const [text, setText] = useState("");
	const parsed = useMemo(
		() => parseProviderModelList(text, availableIds),
		[text, availableIds],
	);
	const newModelIds = useMemo(() => {
		const selected = new Set(value);
		return parsed.modelIds.filter((modelId) => !selected.has(modelId));
	}, [parsed.modelIds, value]);

	const handleOpenChange = (next: boolean) => {
		setOpen(next);
		if (next) {
			setText("");
		}
	};

	const handleAdd = (event: React.FormEvent) => {
		event.preventDefault();
		if (parsed.unknownIds.length > 0 || newModelIds.length === 0) {
			return;
		}

		onChange([...value, ...newModelIds]);
		setOpen(false);
		setText("");
	};

	return (
		<Dialog open={open} onOpenChange={handleOpenChange}>
			<DialogTrigger asChild>
				<Button type="button" variant="outline" size="sm">
					<ClipboardPaste />
					Paste model IDs
				</Button>
			</DialogTrigger>
			<DialogContent className="sm:max-w-lg">
				<form className="flex flex-col gap-4" onSubmit={handleAdd}>
					<DialogHeader>
						<DialogTitle>Paste model IDs</DialogTitle>
						<DialogDescription>
							Add a complete list at once. Existing selections stay selected,
							and duplicate IDs are ignored.
						</DialogDescription>
					</DialogHeader>

					<div className="flex flex-col gap-2">
						<Label htmlFor="allowed-model-list">Model IDs</Label>
						<Textarea
							id="allowed-model-list"
							value={text}
							onChange={(event) => setText(event.target.value)}
							placeholder={"model-id-one\nmodel-id-two\nmodel-id-three"}
							rows={9}
							className="min-h-48 resize-y font-mono text-xs"
							aria-describedby="allowed-model-list-hint"
							aria-invalid={parsed.unknownIds.length > 0}
							autoFocus
						/>
						<p
							id="allowed-model-list-hint"
							className="text-xs text-muted-foreground"
						>
							Separate IDs with new lines, commas, spaces, or semicolons.
							Provider-prefixed IDs are accepted too.
						</p>
					</div>

					{parsed.unknownIds.length > 0 ? (
						<div
							className="flex flex-col gap-2 rounded-md bg-destructive/10 p-3 text-sm text-destructive"
							role="alert"
						>
							<p>
								{parsed.unknownIds.length === 1
									? `This model ID is not available for ${providerName}:`
									: `These ${parsed.unknownIds.length} model IDs are not available for ${providerName}:`}
							</p>
							<ul className="max-h-28 space-y-1 overflow-y-auto">
								{parsed.unknownIds.map((modelId) => (
									<li key={modelId} className="break-all font-mono text-xs">
										{modelId}
									</li>
								))}
							</ul>
							<p className="text-xs">Remove or correct them to continue.</p>
						</div>
					) : parsed.modelIds.length > 0 ? (
						<p className="text-sm text-muted-foreground" aria-live="polite">
							{newModelIds.length > 0
								? `${newModelIds.length} new model${newModelIds.length === 1 ? "" : "s"} ready to add.`
								: "Every model in this list is already selected."}
						</p>
					) : null}

					<DialogFooter>
						<Button
							type="button"
							variant="outline"
							onClick={() => setOpen(false)}
						>
							Cancel
						</Button>
						<Button
							type="submit"
							disabled={
								parsed.unknownIds.length > 0 || newModelIds.length === 0
							}
						>
							{newModelIds.length === 0
								? "Add models"
								: `Add ${newModelIds.length} model${newModelIds.length === 1 ? "" : "s"}`}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

/**
 * Why the self-test failed, in the order the reason is most specific: the
 * gateway could not run the probe at all, the provider explained itself, or it
 * only answered with a status. The generic sentence is the last resort — it is
 * all the admin gets, so nothing more specific may be dropped on the way here.
 */
function selfTestFailureReason(outcome: SelfTestOutcome): string {
	const statusCode = outcome.result?.statusCode;
	const suffix = statusCode ? ` (HTTP ${statusCode})` : "";
	const reason = outcome.error ?? outcome.result?.error;
	return reason
		? `${reason}${suffix}`
		: `the provider rejected the request${suffix}`;
}

function CredentialDialog({
	catalog,
	credential,
	catalogEntry,
	credentialCounts,
	oldRuleProviders,
	oldRuleProvidersOnReplace = oldRuleProviders,
	regionsInUse,
	onClose,
	onSubmit,
	saving,
	saveError,
	confirmUnchecked,
}: {
	catalog: ProviderCredentialCatalogEntry[];
	credential?: ProviderCredential;
	catalogEntry?: ProviderCredentialCatalogEntry;
	/** Credentials already stored per provider and audience, keyed by provider id. */
	credentialCounts: Map<string, VariantCounts>;
	/** Providers where a credential without a list follows the old kind rule. */
	oldRuleProviders: ReadonlySet<string>;
	/** The same once a new credential has replaced the carrier's. */
	oldRuleProvidersOnReplace?: ReadonlySet<string>;
	/** Provider/region pairs already claimed, for annotating the region options. */
	regionsInUse: { provider: string; region: string | null }[];
	onClose: () => void;
	onSubmit: (values: CredentialFormValues) => void;
	saving: boolean;
	/** Why the last save failed, cleared when the dialog opens. */
	saveError: string | null;
	/** The last save was refused for leaving the content filter uncovered. */
	confirmUnchecked: boolean;
}) {
	const isEdit = credential !== undefined;
	const [provider, setProvider] = useState(
		credential?.provider ?? catalog[0]?.id ?? "",
	);
	const [token, setToken] = useState("");
	const [comment, setComment] = useState(credential?.comment ?? "");
	const [kinds, setKinds] = useState<Variant[]>(reachableKinds(credential));
	const [kindsChanged, setKindsChanged] = useState(false);
	const [carrierKey, setCarrierKey] = useState(true);
	// A credential without a list joins the rule of its provider.
	const providerHasOldRule = (
		carrierKey ? oldRuleProvidersOnReplace : oldRuleProviders
	).has(provider);
	const canKeepOldKindRule =
		(!credential?.audience || credential.kindsUnsettled) &&
		(providerHasOldRule ||
			(credential !== undefined && hasOldKindRule(credential)));
	const keepsOldKindRule = canKeepOldKindRule && !kindsChanged;
	const [selectionStrategy, setSelectionStrategy] = useState<
		"ordered" | "round_robin"
	>(credential?.selectionStrategy ?? "ordered");
	const [region, setRegion] = useState(credential?.region ?? "");
	const selectedEntry =
		catalogEntry ?? catalog.find((entry) => entry.id === provider);
	// A provider with no global region (Alibaba) has no "any region" credential:
	// an unpinned one would only ever run in the default region, so the form
	// pins that region until another is picked.
	const regionRequired = selectedEntry?.regionRequired ?? false;
	const effectiveRegion =
		region || (regionRequired ? (selectedEntry?.defaultRegion ?? "") : "");
	const [status, setStatus] = useState<"active" | "inactive">(
		credential?.status === "inactive" ? "inactive" : "active",
	);
	const [config, setConfig] = useState<Record<string, string>>(
		credential?.config ?? {},
	);
	const [usageLimit, setUsageLimit] = useState(credential?.usageLimit ?? "");
	const [allowedModels, setAllowedModels] = useState<string[]>(
		credential?.allowedModels ?? [],
	);
	const [modelSyncEnabled, setModelSyncEnabled] = useState(
		credential?.modelSyncEnabled ?? true,
	);
	const [forwardSafetyIdentifier, setForwardSafetyIdentifier] = useState(
		credential?.forwardSafetyIdentifier ?? true,
	);
	const [excludeFromErrorAlerts, setExcludeFromErrorAlerts] = useState(
		credential?.excludeFromErrorAlerts ?? false,
	);
	const [rateLimits, setRateLimits] = useState(() =>
		toProviderKeyRateLimitInputs(credential),
	);
	// An edit defaults to skipping the live check: the credential already passed
	// one when it was stored, so re-probing on every metadata tweak spends an
	// upstream request to re-learn what we know. Unchecking forces the check —
	// worth it when the token, config or region changes.
	const [skipValidation, setSkipValidation] = useState(isEdit);
	const [dedicatedOrganizations, setDedicatedOrganizations] = useState<
		DedicatedOrganization[]
	>(credential?.dedicatedOrganizations ?? []);
	const isDedicated = dedicatedOrganizations.length > 0;
	const [dedicatedFallback, setDedicatedFallback] = useState(
		credential?.dedicatedFallback ?? false,
	);
	const [trafficScope, setTrafficScope] = useState<TrafficScope>(
		credential?.trafficScope ?? "all",
	);
	const isInternalOnly = trafficScope === "internal";
	const [error, setError] = useState<string | null>(null);

	// Self-test / verify-models probes run against the CURRENT form values (not
	// what is stored), so an admin can check edits before saving. Results are
	// cleared whenever an input that changes what the probe would send changes.
	// Both go straight to the API from the browser rather than through a server
	// action: a probe can take minutes, and the admin app's own request budget
	// is far shorter than the API's, so the round trip through it would be cut
	// short with an opaque "upstream request timeout".
	const $fetch = useFetchClient();
	const { apiUrl } = useAppConfig();
	const [selfTestLoading, setSelfTestLoading] = useState(false);
	const [selfTestOutcome, setSelfTestOutcome] = useState<
		SelfTestOutcome | undefined
	>();
	const [verifyLoading, setVerifyLoading] = useState(false);
	const [verifyRows, setVerifyRows] = useState<ModelProbeRow[] | undefined>();
	const [verifyError, setVerifyError] = useState<string | undefined>();
	const selfTestRequestId = useRef(0);
	const verifyRequestId = useRef(0);

	const clearVerifyResults = useCallback(() => {
		verifyRequestId.current += 1;
		setVerifyLoading(false);
		setVerifyRows(undefined);
		setVerifyError(undefined);
	}, []);

	useEffect(
		() => () => {
			verifyRequestId.current += 1;
			selfTestRequestId.current += 1;
		},
		[],
	);

	const clearProbeResults = useCallback(() => {
		selfTestRequestId.current += 1;
		setSelfTestLoading(false);
		setSelfTestOutcome(undefined);
		clearVerifyResults();
	}, [clearVerifyResults]);

	/**
	 * The credential the test endpoints should probe: the stored one (its token
	 * is read server-side) with any dialog edits layered on top.
	 */
	const credentialUnderTest = useCallback(
		(): CredentialTestInput => ({
			...(credential ? { credentialId: credential.id } : {}),
			provider,
			...(token ? { token } : {}),
			config,
			region: effectiveRegion || null,
		}),
		[credential, provider, token, config, effectiveRegion],
	);

	async function handleSelfTest() {
		const requestId = selfTestRequestId.current + 1;
		selfTestRequestId.current = requestId;
		setSelfTestLoading(true);
		setSelfTestOutcome(undefined);
		const startedAt = Date.now();
		try {
			const { data, error, response } = await $fetch.POST(
				"/admin/provider-credentials/self-test",
				{ body: credentialUnderTest() },
			);
			if (selfTestRequestId.current !== requestId) {
				return;
			}
			setSelfTestOutcome(
				data
					? { result: data }
					: {
							error: apiErrorMessage(
								error,
								"Failed to test credential",
								response,
							),
						},
			);
		} catch (cause) {
			if (selfTestRequestId.current !== requestId) {
				return;
			}
			const message = await browserRequestErrorMessage(
				cause,
				{ url: `${apiUrl}/admin/provider-credentials/self-test`, startedAt },
				"Failed to test credential",
			);
			if (selfTestRequestId.current !== requestId) {
				return;
			}
			setSelfTestOutcome({ error: message });
		} finally {
			if (selfTestRequestId.current === requestId) {
				setSelfTestLoading(false);
			}
		}
	}

	/** Probes exactly one model; never throws, so a worker can keep going. */
	const probeModel = useCallback(
		async (
			body: CredentialTestInput,
			model: string,
		): Promise<ModelVerificationEntry> => {
			const startedAt = Date.now();
			try {
				const { data, error, response } = await $fetch.POST(
					"/admin/provider-credentials/verify-models",
					{ body: { ...body, models: [model] } },
				);
				const entry = data?.results[0];
				if (entry) {
					return entry;
				}
				return {
					model,
					inCatalog: true,
					valid: false,
					statusCode: response.status,
					error: apiErrorMessage(error, "Failed to verify model", response),
				};
			} catch (cause) {
				return {
					model,
					inCatalog: true,
					valid: false,
					error: await browserRequestErrorMessage(
						cause,
						{
							url: `${apiUrl}/admin/provider-credentials/verify-models`,
							startedAt,
						},
						"Failed to verify model",
					),
				};
			}
		},
		[$fetch, apiUrl],
	);

	/**
	 * One request per model, a few in flight at a time, each row updated as it
	 * lands. A model that times out or errors therefore costs only its own row
	 * instead of taking down the whole report.
	 */
	async function handleVerifyModels() {
		const requestId = verifyRequestId.current + 1;
		verifyRequestId.current = requestId;
		const models = [...allowedModels];
		setVerifyLoading(true);
		setVerifyError(undefined);
		setVerifyRows(models.map((model) => ({ model, status: "pending" })));

		const body = credentialUnderTest();
		const isCurrent = () => verifyRequestId.current === requestId;
		const patchRow = (index: number, row: ModelProbeRow) =>
			setVerifyRows((rows) =>
				rows?.map((existing, at) => (at === index ? row : existing)),
			);

		let nextIndex = 0;
		const worker = async () => {
			while (isCurrent()) {
				const index = nextIndex++;
				if (index >= models.length) {
					return;
				}
				const model = models[index];
				patchRow(index, { model, status: "running" });
				const entry = await probeModel(body, model);
				if (!isCurrent()) {
					return;
				}
				patchRow(index, { model, status: "done", entry });
			}
		};

		try {
			await Promise.all(
				Array.from(
					{ length: Math.min(MODEL_PROBE_CONCURRENCY, models.length) },
					worker,
				),
			);
		} catch (cause) {
			if (isCurrent()) {
				setVerifyError(thrownErrorMessage(cause, "Failed to verify models"));
			}
		} finally {
			if (isCurrent()) {
				setVerifyLoading(false);
			}
		}
	}

	const isRegionScoped = (selectedEntry?.regions.length ?? 0) > 0;
	const availableModels = selectedEntry?.models ?? NO_MODELS;
	// An API deployed before this page lacks the newest kinds.
	const modelsByKind = { ...NO_MODELS_BY_KIND, ...selectedEntry?.modelsByKind };
	const allAvailableModelsSelected = useMemo(() => {
		if (availableModels.length === 0) {
			return false;
		}
		const selected = new Set(allowedModels);
		return availableModels.every((modelId) => selected.has(modelId));
	}, [allowedModels, availableModels]);
	const rateLimitModelOptions = useMemo(
		() =>
			availableModels.map((modelId) => ({ value: modelId, label: modelId })),
		[availableModels],
	);
	const exactAvailableModelSelection =
		allAvailableModelsSelected &&
		allowedModels.length === availableModels.length;

	// Settings where exactly one member may be filled (e.g. Azure's resource vs
	// base URL). Filling one disables its siblings, so the invalid combination
	// cannot be entered rather than only being rejected on save.
	const exclusiveGroups = useMemo(
		() => selectedEntry?.exclusiveConfigGroups ?? [],
		[selectedEntry],
	);
	const filledExclusiveKeys = useCallback(
		(keys: string[]) => keys.filter((key) => config[key]?.trim()),
		[config],
	);
	const exclusiveGroupOf = useCallback(
		(key: string) => exclusiveGroups.find((group) => group.keys.includes(key)),
		[exclusiveGroups],
	);
	const isSupersededExclusiveKey = useCallback(
		(key: string) => {
			const group = exclusiveGroupOf(key);
			if (!group) {
				return false;
			}
			const filled = filledExclusiveKeys(group.keys);
			return filled.length > 0 && !filled.includes(key);
		},
		[exclusiveGroupOf, filledExclusiveKeys],
	);
	const hasUnsatisfiedExclusiveGroup = exclusiveGroups.some(
		(group) => filledExclusiveKeys(group.keys).length !== 1,
	);

	const providerOptions = useMemo(
		() =>
			catalog.map((entry) => {
				const count = credentialCounts.get(entry.id)?.total ?? 0;
				return {
					value: entry.id,
					label: entry.name,
					// Searchable by provider id too, so "vertex" finds it whichever
					// name the admin remembers.
					keywords: entry.id,
					icon: <ProviderIcon provider={entry.id} />,
					annotation:
						count > 0 ? (
							<Badge
								variant="secondary"
								className="text-[11px]"
								title={`${count} credential${count === 1 ? "" : "s"} already configured`}
							>
								{count}
							</Badge>
						) : null,
				};
			}),
		[catalog, credentialCounts],
	);

	// Regions already claimed for this provider, so an admin can see which are
	// covered before pinning another credential to one.
	const regionUsage = useMemo(() => {
		const usage = new Map<string, number>();
		for (const entry of regionsInUse) {
			if (entry.provider === provider && entry.region) {
				usage.set(entry.region, (usage.get(entry.region) ?? 0) + 1);
			}
		}
		return usage;
	}, [regionsInUse, provider]);

	function handleSubmit() {
		const trimmedLimit = usageLimit.trim();
		if (trimmedLimit && !nonNegativeDecimalPattern.test(trimmedLimit)) {
			setError("Max spend must be a non-negative number.");
			return;
		}
		const takesKinds = !isDedicated && !isInternalOnly;
		if (takesKinds && kinds.length === 0) {
			setError("Select at least one kind of organization.");
			document.getElementById(`audience-${VARIANT_ORDER[0]}`)?.focus();
			return;
		}
		const parsedRateLimits = parseProviderKeyRateLimitInputs(rateLimits);
		if ("error" in parsedRateLimits) {
			setError(parsedRateLimits.error);
			return;
		}
		setError(null);
		onSubmit({
			provider,
			token,
			comment,
			// Kinds nobody picked are worked out by the API as it saves.
			audience:
				takesKinds && !keepsOldKindRule && (isEdit || kindsChanged)
					? kinds
					: undefined,
			selectionStrategy,
			region: effectiveRegion,
			status,
			config,
			usageLimit: trimmedLimit,
			allowedModels,
			modelSyncEnabled,
			forwardSafetyIdentifier,
			excludeFromErrorAlerts,
			rateLimits: parsedRateLimits.limits,
			skipValidation,
			carrierKey,
			dedicatedOrganizations,
			dedicatedFallback,
			trafficScope,
			allowUncheckedRequests: confirmUnchecked,
		});
	}

	const shownError = error ?? saveError;

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) {
					onClose();
				}
			}}
		>
			<DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
				<DialogHeader>
					<DialogTitle>
						{isEdit ? "Edit credential" : "Add credential"}
					</DialogTitle>
					<DialogDescription>
						Managed credentials serve credits-mode traffic and replace the
						provider&apos;s <code>LLM_*</code> environment variables. Add as
						many per provider as you need.
					</DialogDescription>
				</DialogHeader>

				<div className="flex flex-col gap-4">
					<div className="flex flex-col gap-2">
						<Label htmlFor="provider">Provider</Label>
						<SearchableSelect
							id="provider"
							value={provider}
							disabled={isEdit}
							placeholder="Select a provider"
							searchPlaceholder="Search providers..."
							emptyMessage="No providers found."
							aria-label="Provider"
							onValueChange={(next) => {
								setProvider(next);
								setConfig({});
								// Regions and models are per-provider; carrying either over
								// would be rejected by the server.
								setRegion("");
								setAllowedModels([]);
								setRateLimits((current) => ({
									...current,
									modelRateLimits: [],
								}));
								clearProbeResults();
							}}
							options={providerOptions}
						/>
						{selectedEntry ? (
							<div className="flex flex-col gap-2 rounded-md border border-border/60 p-3">
								<p className="text-xs font-medium">
									{selectedEntry.name} coverage today
								</p>
								<dl className="flex flex-col gap-1 text-xs text-muted-foreground">
									{VARIANT_ORDER.map((audience) => {
										const stored =
											credentialCounts.get(selectedEntry.id) ?? NO_CREDENTIALS;
										const envCount = selectedEntry.apiKeyEnvCounts[audience];
										return (
											<div
												key={audience}
												className="flex items-baseline justify-between gap-3"
											>
												<dt className="truncate">
													{KIND_LABELS[audience]}
													{VARIANT_ENV_SUFFIXES[audience] ? (
														<code className="ml-1 text-[11px]">
															{VARIANT_ENV_SUFFIXES[audience]}
														</code>
													) : null}
												</dt>
												<dd className="shrink-0 tabular-nums">
													{stored[audience]} credential
													{stored[audience] === 1 ? "" : "s"} ·{" "}
													{envCount === 0
														? "no env keys"
														: `${envCount} env key${envCount === 1 ? "" : "s"}`}
												</dd>
											</div>
										);
									})}
								</dl>
								{selectedEntry.apiKeyEnvVar ? (
									<p className="text-xs text-muted-foreground">
										Env keys come from <code>{selectedEntry.apiKeyEnvVar}</code>{" "}
										(comma-separated) and its overrides per kind; a kind without
										one uses the base variable. All of them are ignored once a
										credential for customers exists here.
									</p>
								) : null}
							</div>
						) : null}
					</div>

					<div className="flex flex-col gap-2">
						<Label htmlFor="token">API key</Label>
						<Textarea
							id="token"
							value={token}
							rows={3}
							// API keys and service-account JSON have no spaces to wrap at,
							// and the base Textarea uses `field-sizing: content`, which
							// sizes the box to the longest unbroken line — a long key
							// stretches it past the dialog and scrolls the whole thing
							// sideways. Breaking anywhere keeps it inside its column.
							className="break-all"
							onChange={(event) => {
								setToken(event.target.value);
								clearProbeResults();
							}}
							placeholder={
								isEdit
									? `Leave blank to keep ${credential?.maskedToken}`
									: "Provider API key or service-account JSON"
							}
						/>
					</div>

					<div className="flex flex-col gap-2">
						<Label htmlFor="comment">Note</Label>
						<Input
							id="comment"
							value={comment}
							onChange={(event) => setComment(event.target.value)}
							placeholder="e.g. billing account #2, high-quota key"
						/>
						<p className="text-xs text-muted-foreground">
							Shown in this table so several keys for the same provider stay
							tellable apart.
						</p>
					</div>

					{selectedEntry && selectedEntry.configKeys.length > 0 ? (
						<div className="flex flex-col gap-3 rounded-md border border-border/60 p-3">
							<p className="text-sm font-medium">
								{selectedEntry.name} settings
							</p>
							{exclusiveGroups.map((group) => {
								const filled = filledExclusiveKeys(group.keys);
								const alternatives = group.keys.filter(
									(key) => key !== filled[0],
								);
								return (
									<p
										key={group.keys.join("|")}
										className={
											filled.length > 1
												? "text-xs text-destructive"
												: "text-xs text-muted-foreground"
										}
									>
										{filled.length === 0 ? (
											<>
												Set exactly one of{" "}
												<span className="font-medium">
													{group.keys.join(" or ")}
												</span>
												. {group.description}
											</>
										) : filled.length === 1 ? (
											<>
												Using <span className="font-medium">{filled[0]}</span>.
												Clear it to use {alternatives.join(" or ")} instead.
											</>
										) : (
											<>
												Only one of {group.keys.join(" or ")} may be set — clear
												all but one to save.
											</>
										)}
									</p>
								);
							})}
							{selectedEntry.configKeys.map((entry) => {
								const superseded = isSupersededExclusiveKey(entry.key);
								const group = exclusiveGroupOf(entry.key);
								return (
									<div key={entry.key} className="flex flex-col gap-1">
										<Label htmlFor={`config-${entry.key}`}>
											{entry.key}
											{entry.required ? (
												<span className="ml-1 text-destructive">*</span>
											) : null}
											{group && !entry.required ? (
												<span className="ml-1 text-xs font-normal text-muted-foreground">
													(or{" "}
													{group.keys.filter((k) => k !== entry.key).join(", ")}
													)
												</span>
											) : null}
										</Label>
										<Input
											id={`config-${entry.key}`}
											value={config[entry.key] ?? ""}
											disabled={superseded}
											onChange={(event) => {
												setConfig((current) => ({
													...current,
													[entry.key]: event.target.value,
												}));
												clearProbeResults();
											}}
											placeholder={entry.envVar || "Provider default"}
										/>
									</div>
								);
							})}
						</div>
					) : null}

					<div className="flex flex-col gap-2">
						<Label htmlFor="traffic-scope">Used for</Label>
						<Select
							value={trafficScope}
							onValueChange={(value) => {
								setTrafficScope(value as TrafficScope);
								// The API only accepts internal-only credentials unscoped.
								if (value === "internal") {
									setDedicatedOrganizations([]);
								}
							}}
						>
							<SelectTrigger id="traffic-scope">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{(Object.keys(TRAFFIC_SCOPES) as TrafficScope[]).map(
									(value) => (
										<SelectItem key={value} value={value}>
											{TRAFFIC_SCOPES[value].label}
										</SelectItem>
									),
								)}
							</SelectContent>
						</Select>
						<p className="text-xs text-muted-foreground">
							{TRAFFIC_SCOPES[trafficScope].description}
						</p>
					</div>

					<div className="grid grid-cols-2 gap-3">
						<div className="flex flex-col gap-2">
							<Label htmlFor="selection-strategy">Selection strategy</Label>
							<Select
								value={selectionStrategy}
								onValueChange={(value) =>
									setSelectionStrategy(value as "ordered" | "round_robin")
								}
							>
								<SelectTrigger id="selection-strategy">
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									<SelectItem value="ordered">Ordered</SelectItem>
									<SelectItem value="round_robin">Round robin</SelectItem>
								</SelectContent>
							</Select>
							<fieldset className="flex flex-col gap-2">
								<legend className="mb-2 text-sm font-medium leading-none">
									Applies to
								</legend>
								{isDedicated || isInternalOnly
									? null
									: VARIANT_ORDER.map((kind) => (
											<div key={kind} className="flex items-center gap-2">
												<Checkbox
													id={`audience-${kind}`}
													checked={kinds.includes(kind)}
													aria-invalid={kinds.length === 0}
													aria-describedby="audience-hint"
													onCheckedChange={(checked) => {
														setKindsChanged(true);
														setKinds(
															VARIANT_ORDER.filter((entry) =>
																entry === kind
																	? checked === true
																	: kinds.includes(entry),
															),
														);
													}}
												/>
												<Label
													htmlFor={`audience-${kind}`}
													className="font-normal"
												>
													{KIND_LABELS[kind]}
												</Label>
											</div>
										))}
								{canKeepOldKindRule && !isDedicated && !isInternalOnly ? (
									<div className="flex items-center gap-2">
										<Checkbox
											id="convert-kinds"
											checked={kindsChanged}
											aria-describedby="audience-hint"
											onCheckedChange={(checked) => {
												setKindsChanged(checked === true);
												if (checked !== true) {
													setKinds(reachableKinds(credential));
												}
											}}
										/>
										<Label htmlFor="convert-kinds">
											Convert to exactly these kinds
										</Label>
									</div>
								) : null}
								<p id="audience-hint" className="text-xs text-muted-foreground">
									{isInternalOnly
										? "Internal checks belong to no plan, so this credential takes no kinds."
										: isDedicated
											? "Serves only the dedicated organizations below, whatever their plan."
											: keepsOldKindRule
												? OLD_KIND_RULE_HINT[credential?.variant ?? "default"]
												: providerHasOldRule
													? `${audienceHint(kinds)} ${TAKES_FROM_OLD_RULE_HINT}`
													: audienceHint(kinds)}
								</p>
							</fieldset>
						</div>
						<div className="flex flex-col gap-2">
							<Label htmlFor="region">Region</Label>
							<Select
								value={effectiveRegion || ANY_REGION}
								onValueChange={(value) => {
									setRegion(value === ANY_REGION ? "" : value);
									clearProbeResults();
								}}
								disabled={!isRegionScoped}
							>
								<SelectTrigger id="region">
									{/* A controlled Select always resolves to an item's text,
									    so the not-scoped case is rendered directly instead of
									    via the placeholder, which would never show. */}
									{isRegionScoped ? (
										<SelectValue placeholder="Any region" />
									) : (
										<span className="text-muted-foreground">
											Not region-scoped
										</span>
									)}
								</SelectTrigger>
								<SelectContent>
									{regionRequired ? null : (
										<SelectItem value={ANY_REGION}>Any region</SelectItem>
									)}
									{selectedEntry?.regions.map((entry) => {
										const used = regionUsage.get(entry.id) ?? 0;
										return (
											<SelectItem key={entry.id} value={entry.id}>
												{/* The catalogue's own label already marks the
												    default region, so it is not repeated here. */}
												{entry.label}
												{used > 0 ? ` · ${used} configured` : ""}
											</SelectItem>
										);
									})}
								</SelectContent>
							</Select>
							<p className="text-xs text-muted-foreground">
								{!isRegionScoped
									? `${selectedEntry?.name ?? "This provider"} serves one endpoint for every request, so its credentials are not region-scoped.`
									: regionRequired
										? `${selectedEntry?.name ?? "This provider"} has no global region: its keys belong to one region, and only requests routed there use this credential.`
										: effectiveRegion
											? "Only requests routed to this region use this credential."
											: "Serves every region the provider covers."}
							</p>
						</div>
					</div>

					{isInternalOnly ? null : (
						<DedicatedOrganizationsField
							value={dedicatedOrganizations}
							onChange={(next) => {
								setDedicatedOrganizations(next);
							}}
						/>
					)}
					{isDedicated ? (
						<div className="flex items-start gap-2">
							<Switch
								id="dedicated-fallback"
								checked={dedicatedFallback}
								onCheckedChange={setDedicatedFallback}
							/>
							<div className="flex flex-col gap-1">
								<Label htmlFor="dedicated-fallback" className="font-normal">
									Fall back to shared credentials
								</Label>
								<p className="text-xs text-muted-foreground">
									{dedicatedFallback
										? "The organizations try their dedicated credentials first, then the shared credentials (or env vars) when none can serve a request: down, at a cap, or a model they do not cover."
										: "The organizations use only their dedicated credentials for this provider, never the shared ones. A request they cannot serve fails."}{" "}
									Any dedicated credential that is locked locks the provider for
									its organizations.
								</p>
							</div>
						</div>
					) : null}

					<div className="flex flex-col gap-3 rounded-md border border-border/60 p-3">
						<div className="flex flex-wrap items-center justify-between gap-2">
							<p className="text-sm font-medium">Allowed models</p>
							<div className="flex flex-wrap gap-2">
								<Button
									type="button"
									variant="outline"
									size="sm"
									onClick={() => {
										setAllowedModels((current) =>
											Array.from(new Set([...current, ...availableModels])),
										);
										clearVerifyResults();
									}}
									disabled={
										availableModels.length === 0 || allAvailableModelsSelected
									}
									title="Explicitly selects every catalogue model so they can all be tested."
								>
									<CheckCheck />
									{availableModels.length === 0
										? "No models available"
										: allAvailableModelsSelected
											? `All ${availableModels.length} selected`
											: `Select all ${availableModels.length}`}
								</Button>
								<DropdownMenu>
									<DropdownMenuTrigger asChild>
										<Button
											type="button"
											variant="outline"
											size="sm"
											disabled={availableModels.length === 0}
											title="Replace the restriction with one model type."
										>
											Select by kind
											<ChevronDown />
										</Button>
									</DropdownMenuTrigger>
									<DropdownMenuContent align="end" className="z-[60] min-w-52">
										{PROVIDER_MODEL_KINDS.map((kind) => (
											<DropdownMenuItem
												key={kind}
												disabled={modelsByKind[kind].length === 0}
												onSelect={() => {
													setAllowedModels([...modelsByKind[kind]]);
													clearVerifyResults();
												}}
											>
												Only {MODEL_KIND_LABELS[kind].toLowerCase()}
												<DropdownMenuShortcut>
													{modelsByKind[kind].length}
												</DropdownMenuShortcut>
											</DropdownMenuItem>
										))}
									</DropdownMenuContent>
								</DropdownMenu>
								<PasteAllowedModelsDialog
									availableIds={availableModels}
									providerName={selectedEntry?.name ?? "this provider"}
									value={allowedModels}
									onChange={(next) => {
										setAllowedModels(next);
										clearVerifyResults();
									}}
								/>
							</div>
						</div>
						<MultiModelIdSelector
							availableIds={availableModels}
							value={allowedModels}
							onChange={(next) => {
								setAllowedModels(next);
								// A changed list invalidates the last verification report.
								clearVerifyResults();
							}}
							placeholder="All models (no restriction)"
						/>
						<p className="text-xs text-muted-foreground">
							{allowedModels.length === 0
								? "Empty means the key serves every model of the provider. Restrict it when the upstream account only has some models enabled, so routing never picks this key for a model it cannot serve."
								: `Routing will only use this credential for the ${allowedModels.length === 1 ? "listed model" : `${allowedModels.length} listed models`}.`}
						</p>
						{MODEL_SYNC_PROVIDERS.includes(provider) ? (
							<div className="flex items-start gap-2">
								<Switch
									id="model-sync-enabled"
									checked={modelSyncEnabled}
									onCheckedChange={setModelSyncEnabled}
								/>
								<div className="flex flex-col gap-1">
									<Label htmlFor="model-sync-enabled" className="font-normal">
										Auto-add new models
									</Label>
									<p className="text-xs text-muted-foreground">
										Once a day, models the account starts serving are tested and
										added to the restriction, except rerank models. Turn off to
										only change the list by hand.
									</p>
								</div>
							</div>
						) : null}
						<div className="flex flex-wrap gap-2">
							<Button
								type="button"
								variant="outline"
								size="sm"
								onClick={handleSelfTest}
								disabled={
									selfTestLoading ||
									verifyLoading ||
									!provider ||
									(!isEdit && !token)
								}
								title="Sends one minimal request through the key using the provider's default validation model, without saving anything."
								aria-busy={selfTestLoading}
							>
								{selfTestLoading ? (
									<Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
								) : null}
								Self-test key
							</Button>
							<Button
								type="button"
								variant="outline"
								size="sm"
								onClick={handleVerifyModels}
								disabled={
									selfTestLoading ||
									verifyLoading ||
									allowedModels.length === 0 ||
									!provider ||
									(!isEdit && !token)
								}
								title="Probes supported model types through the key and reports which ones the account can actually serve. Video generation is skipped."
								aria-busy={verifyLoading}
							>
								{verifyLoading ? (
									<Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
								) : null}
								{allowedModels.length === 0
									? "No models selected"
									: exactAvailableModelSelection
										? `Test all ${allowedModels.length} models`
										: `Test ${allowedModels.length} selected model${allowedModels.length === 1 ? "" : "s"}`}
							</Button>
						</div>
						{/* Live region so the async probe results are announced to
						    assistive technology when they arrive. empty:hidden keeps the
						    parent's gap from rendering around it before any result. */}
						<div
							aria-live="polite"
							className="flex flex-col gap-3 empty:hidden"
						>
							{selfTestOutcome ? (
								selfTestOutcome.error || !selfTestOutcome.result?.valid ? (
									<p className="text-sm text-destructive">
										Self-test failed
										{selfTestOutcome.result?.model
											? ` (probed ${selfTestOutcome.result.model})`
											: ""}
										: {selfTestFailureReason(selfTestOutcome)}
									</p>
								) : (
									<p className="flex items-center gap-1 text-sm text-green-600">
										<CheckCircle2 className="h-4 w-4" />
										Key works
										{selfTestOutcome.result?.model
											? ` — probed ${selfTestOutcome.result.model}`
											: ""}
										.
									</p>
								)
							) : null}
							{verifyError ? (
								<p className="text-sm text-destructive">{verifyError}</p>
							) : null}
							{verifyRows ? (
								<ModelVerificationReport
									rows={verifyRows}
									running={verifyLoading}
									onUseSuccessfulModels={(models) => {
										setAllowedModels(models);
										clearVerifyResults();
										toast.success(
											`${models.length} successful model${models.length === 1 ? "" : "s"} selected`,
										);
									}}
								/>
							) : null}
						</div>
					</div>

					<div className="flex flex-col gap-2">
						<Label htmlFor="usage-limit">Max spend (USD)</Label>
						<div className="relative">
							<span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sm text-muted-foreground">
								$
							</span>
							<Input
								id="usage-limit"
								className="pl-6"
								value={usageLimit}
								onChange={(event) => setUsageLimit(event.target.value)}
								type="number"
								min={0}
								step="0.01"
								placeholder="No limit"
							/>
						</div>
						<p className="text-xs text-muted-foreground">
							Security fuse: once the spend attributed to this credential
							reaches this amount, it is automatically deactivated (with a few
							seconds of lag). Leave empty for no limit.
							{isEdit && credential
								? ` Spent so far: ${formatUsd(credential.usage)}.`
								: ""}
						</p>
					</div>

					<ProviderKeyRateLimitFields
						idPrefix="credential-rate-limits"
						values={rateLimits}
						onChange={setRateLimits}
						models={rateLimitModelOptions}
					/>

					<div className="flex items-start gap-2">
						<Switch
							id="forward-safety-identifier"
							checked={forwardSafetyIdentifier}
							onCheckedChange={setForwardSafetyIdentifier}
						/>
						<div className="flex flex-col gap-1">
							<Label
								htmlFor="forward-safety-identifier"
								className="font-normal"
							>
								Forward safety identifier
							</Label>
							<p className="text-xs text-muted-foreground">
								Sends the calling organization's stable safety identifier
								upstream (e.g. OpenAI <code>safety_identifier</code>, Anthropic{" "}
								<code>metadata.user_id</code>) on requests this credential
								serves. Turn off to send none.
							</p>
						</div>
					</div>

					<div className="flex items-start gap-2">
						<Switch
							id="exclude-from-error-alerts"
							checked={excludeFromErrorAlerts}
							onCheckedChange={setExcludeFromErrorAlerts}
						/>
						<div className="flex flex-col gap-1">
							<Label
								htmlFor="exclude-from-error-alerts"
								className="font-normal"
							>
								Exclude from error alerts
							</Label>
							<p className="text-xs text-muted-foreground">
								Leaves this credential out of the failing-credential warning and
								its Discord alert, and its requests and errors out of model
								error-rate alerts. Applies at once to everything still in an
								alert&apos;s window: turned off again, recent failures count and
								can alert right away. Logs that name no credential, like
								rejected video submissions, always count. Metrics, routing and
								billing do not change.
							</p>
						</div>
					</div>

					{credential && isDeletedCredential(credential) ? (
						<div className="flex flex-col gap-2">
							<Label>Status</Label>
							<p className="text-sm text-muted-foreground">
								{deletedCredentialDescription(credential)}
							</p>
						</div>
					) : isEdit ? (
						<div className="flex flex-col gap-2">
							<Label htmlFor="status">Status</Label>
							<Select
								value={status}
								onValueChange={(value) =>
									setStatus(value as "active" | "inactive")
								}
							>
								<SelectTrigger id="status">
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									<SelectItem value="active">Active</SelectItem>
									<SelectItem value="inactive">Inactive</SelectItem>
								</SelectContent>
							</Select>
						</div>
					) : null}

					{!isEdit && selectedEntry?.carrier ? (
						<div className="flex items-start gap-2">
							<Checkbox
								id="carrier-key"
								checked={carrierKey}
								onCheckedChange={(checked) => setCarrierKey(checked === true)}
							/>
							<div className="flex flex-col gap-1">
								<Label htmlFor="carrier-key" className="font-normal">
									Use as the carrier&apos;s provider key
								</Label>
								<p className="text-xs text-muted-foreground">
									Replaces the provider key the carrier filed in Airside, which
									is retired, and shows this one in the carrier&apos;s settings.
									Leave unchecked to add an extra key alongside it. A carrier
									without a provider key always gets this one.
								</p>
							</div>
						</div>
					) : null}

					<div className="flex items-start gap-2">
						<Checkbox
							id="skip-validation"
							checked={skipValidation}
							onCheckedChange={(checked) => setSkipValidation(checked === true)}
						/>
						<div className="flex flex-col gap-1">
							<Label htmlFor="skip-validation" className="font-normal">
								Skip validation
							</Label>
							<p className="text-xs text-muted-foreground">
								Saving sends one minimal request through this credential to
								confirm it works — against the first allowed model when a
								restriction is set, the provider&apos;s default validation model
								otherwise. Skip it for providers with no chat model to test
								against, or when the upstream is temporarily down.
								{isEdit
									? " Skipped by default on edits, since this credential already passed a check; uncheck it after changing the token, config or region."
									: ""}
							</p>
						</div>
					</div>

					{shownError ? (
						<p role="alert" className="text-sm text-destructive">
							{shownError}
						</p>
					) : null}
				</div>

				<DialogFooter>
					<Button variant="outline" onClick={onClose}>
						Cancel
					</Button>
					<Button
						variant={confirmUnchecked ? "destructive" : "default"}
						onClick={handleSubmit}
						disabled={
							saving ||
							(!isEdit && (!provider || !token)) ||
							hasUnsatisfiedExclusiveGroup
						}
					>
						{saving ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : null}
						{isEdit ? "Save" : "Create"}
						{confirmUnchecked ? " anyway" : ""}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

/**
 * Status icon for one row of the verify-models report: spinner = in flight,
 * clock = queued, green = probed and served, red = probed and rejected, gray =
 * listed but not probeable (unknown models, models whose request surface is
 * not enabled for verification).
 */
function ModelVerificationIcon({ row }: { row: ModelProbeRow }) {
	if (row.status === "running") {
		return (
			<Loader2 className="mt-px h-3.5 w-3.5 shrink-0 animate-spin text-primary" />
		);
	}
	if (row.status === "pending") {
		return (
			<Clock3 className="mt-px h-3.5 w-3.5 shrink-0 text-muted-foreground" />
		);
	}
	if (row.entry?.valid === true) {
		return (
			<CheckCircle2 className="mt-px h-3.5 w-3.5 shrink-0 text-green-600" />
		);
	}
	if (row.entry?.valid === false) {
		return <XCircle className="mt-px h-3.5 w-3.5 shrink-0 text-destructive" />;
	}
	return (
		<MinusCircle className="mt-px h-3.5 w-3.5 shrink-0 text-muted-foreground" />
	);
}

function ModelVerificationReport({
	rows,
	running,
	onUseSuccessfulModels,
}: {
	rows: ModelProbeRow[];
	running: boolean;
	onUseSuccessfulModels: (models: string[]) => void;
}) {
	const probed = rows.filter((row) => row.status === "done");
	const successfulModels = probed
		.filter((row) => row.entry?.valid === true)
		.map((row) => row.model);
	const failedCount = probed.filter((row) => row.entry?.valid === false).length;
	const untestedCount = probed.length - successfulModels.length - failedCount;
	const remainingCount = rows.length - probed.length;
	const hasModelsToRemove = failedCount > 0 || untestedCount > 0;

	return (
		<div className="flex flex-col gap-2 rounded-md bg-muted/40 p-2">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<p
					className={cn(
						"text-xs font-medium",
						remainingCount > 0
							? "text-muted-foreground"
							: failedCount > 0
								? "text-destructive"
								: untestedCount > 0
									? "text-muted-foreground"
									: "text-green-600",
					)}
				>
					{successfulModels.length} succeeded · {failedCount} failed ·{" "}
					{untestedCount} not testable
					{remainingCount > 0 ? ` · ${remainingCount} pending` : ""}
				</p>
				{!running && hasModelsToRemove && successfulModels.length > 0 ? (
					<Button
						type="button"
						variant="outline"
						size="sm"
						onClick={() => onUseSuccessfulModels(successfulModels)}
						title="Replaces the restriction list with only the models that returned a successful live response."
					>
						<CheckCheck />
						Use {successfulModels.length} successful
					</Button>
				) : null}
			</div>
			<ul className="flex max-h-64 flex-col gap-1 overflow-y-auto pr-1">
				{rows.map((row) => (
					<li key={row.model} className="flex items-start gap-1.5 text-xs">
						<ModelVerificationIcon row={row} />
						<span className="font-mono">{row.model}</span>
						{row.entry?.error ? (
							<span className="text-muted-foreground">— {row.entry.error}</span>
						) : null}
					</li>
				))}
			</ul>
		</div>
	);
}
