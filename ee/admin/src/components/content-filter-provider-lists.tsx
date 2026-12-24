"use client";

import { AlertTriangle } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
	allActiveSelected,
	formatRequestShare,
	offeredProviders,
	providerLists,
	providerMarker,
	providersNotListed,
	toggleAllProviders,
	withProviderSelection,
	type ContentFilterProvider,
	type ProviderEdits,
	type ProviderList,
} from "@/lib/content-filter-providers";

import { MultiProviderSelector } from "@llmgateway/shared/components";

import type { ReactNode } from "react";

interface ContentFilterProviderListsProps {
	providers: ContentFilterProvider[];
	edits: ProviderEdits;
	onEditsChange: (edits: ProviderEdits) => void;
	pending: boolean;
	readOnly: boolean;
}

export function ContentFilterProviderLists({
	providers,
	edits,
	onEditsChange,
	pending,
	readOnly,
}: ContentFilterProviderListsProps) {
	const lists = providerLists(providers, edits);
	const active = providers.filter((provider) => provider.status === "active");
	const selectedActive = active.filter(({ id }) =>
		lists.providerIds.includes(id),
	);
	const select = (list: ProviderList, next: string[]) => {
		// The selector has no disabled state, and a save in flight clears edits.
		if (!pending) {
			onEditsChange(withProviderSelection(providers, edits, list, next));
		}
	};
	const field = (list: ProviderList, placeholder: string) => (
		<ProviderListField
			providers={offeredProviders(providers, list)}
			selected={lists[list]}
			onChange={(next) => select(list, next)}
			placeholder={placeholder}
			readOnly={readOnly}
		/>
	);

	return (
		<>
			<ProvidersNotListed providers={providers} />

			<ProviderSection
				title="Providers"
				action={
					!readOnly && (
						<Button
							type="button"
							variant="outline"
							size="sm"
							disabled={pending || active.length === 0}
							onClick={() =>
								select(
									"providerIds",
									toggleAllProviders(providers, lists.providerIds),
								)
							}
						>
							{allActiveSelected(providers, lists.providerIds)
								? "Unselect all"
								: "Select all"}
						</Button>
					)
				}
				description={
					<>
						Only requests routed to an enabled provider are moderated.{" "}
						{selectedActive.length} of {active.length} active providers
						selected.
						{!readOnly &&
							" Select all covers active providers; an inactive provider or one that no longer exists stays until you remove it."}
					</>
				}
			>
				{field("providerIds", "Search and select providers...")}
			</ProviderSection>

			<ProviderSection
				title="Blocking providers"
				description="A share of requests routed to these providers, set by the blocking sample rate, is checked before the provider call and blocked on a violation, even while blocking is off for everyone else. The rest are monitored log-only at the sample rate above. These providers do not need to be in the provider list. The enterprise and log-only organization exemptions still apply."
			>
				{field("enforceProviderIds", "Search and select blocking providers...")}
			</ProviderSection>

			<ProviderSection
				title="DevPass blocking providers"
				description="Extra blocking providers for DevPass organizations only. They behave like the blocking providers above, at the same blocking sample rate."
			>
				{field(
					"devPassEnforceProviderIds",
					"Search and select DevPass blocking providers...",
				)}
			</ProviderSection>
		</>
	);
}

function ProviderSection({
	title,
	action,
	description,
	children,
}: {
	title: string;
	action?: ReactNode;
	description: ReactNode;
	children: ReactNode;
}) {
	return (
		<div className="space-y-2">
			<div className="flex items-center justify-between gap-3">
				<p className="text-sm font-medium">{title}</p>
				{action}
			</div>
			<p className="text-xs text-muted-foreground">{description}</p>
			{children}
		</div>
	);
}

function ProviderListField({
	providers,
	selected,
	onChange,
	placeholder,
	readOnly,
}: {
	providers: ContentFilterProvider[];
	selected: string[];
	onChange: (next: string[]) => void;
	placeholder: string;
	readOnly: boolean;
}) {
	if (readOnly) {
		return (
			<div className="flex flex-wrap gap-2">
				{providers
					.filter(({ id }) => selected.includes(id))
					.map((provider) => (
						<ProviderBadge key={provider.id} provider={provider} />
					))}
			</div>
		);
	}
	return (
		<MultiProviderSelector
			providers={providers.map((provider) => ({
				...provider,
				note: providerMarker(provider) ?? undefined,
			}))}
			selectedProviders={selected}
			onProvidersChange={onChange}
			placeholder={placeholder}
		/>
	);
}

function ProviderBadge({
	provider,
	detail,
}: {
	provider: ContentFilterProvider;
	detail?: string;
}) {
	const notes = [providerMarker(provider), detail].filter(Boolean);
	return (
		<Badge
			variant="secondary"
			className="flex-wrap justify-start whitespace-normal"
		>
			{provider.name}
			{notes.length > 0 && (
				<span className="font-normal text-muted-foreground">
					· {notes.join(" · ")}
				</span>
			)}
		</Badge>
	);
}

/** Active providers the stored lists do not cover, busiest first. */
function ProvidersNotListed({
	providers,
}: {
	providers: ContentFilterProvider[];
}) {
	const { total, missing, requestShare } = providersNotListed(
		providers,
		providerLists(providers, {}),
	);
	if (missing.length === 0) {
		return null;
	}
	return (
		<div className="space-y-3 rounded-lg border border-amber-500/50 bg-amber-500/10 p-4">
			<div className="flex items-start gap-2">
				<AlertTriangle
					aria-hidden
					className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400"
				/>
				<div className="min-w-0 space-y-1">
					<p role="status" className="text-sm font-medium">
						{missing.length} of {total} active providers{" "}
						{missing.length === 1 ? "is" : "are"} not on the list
					</p>
					<p className="text-xs text-muted-foreground">
						Requests routed to {missing.length === 1 ? "it" : "them"} are not
						sampled, unless marked DevPass only.
						{requestShare !== null && (
							<>
								{" "}
								{missing.length === 1 ? "It" : "They"} served{" "}
								{formatRequestShare(requestShare)} of the last hour&apos;s
								requests on platform keys, US and EU together.
							</>
						)}
					</p>
				</div>
			</div>
			<div className="flex max-h-60 flex-wrap gap-2 overflow-y-auto">
				{missing.map(({ provider, devPassOnly }) => (
					<ProviderBadge
						key={provider.id}
						provider={provider}
						detail={[
							devPassOnly ? "DevPass only" : null,
							provider.recentRequestShare
								? formatRequestShare(provider.recentRequestShare)
								: null,
						]
							.filter(Boolean)
							.join(" · ")}
					/>
				))}
			</div>
		</div>
	);
}
