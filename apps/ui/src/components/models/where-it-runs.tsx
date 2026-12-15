import Link from "next/link";

import { EuEndpointCallout } from "@/components/eu/eu-endpoint-callout";
import { isEuEndpointEnabled } from "@/lib/eu-endpoint";

import {
	InferenceLocationBadge,
	mappingInferenceLocation,
	mappingRegionLabel,
} from "@llmgateway/shared/inference-location";

import type { InferenceLocation } from "@llmgateway/models";

export interface WhereItRunsMapping {
	providerId: string;
	providerName: string;
	region?: string | null;
}

interface ProviderLocations {
	providerId: string;
	providerName: string;
	deployments: Array<{
		region: string;
		label: string;
		location: InferenceLocation;
	}>;
}

/**
 * Inference locations per provider, for the routable mappings passed in.
 * Every declared region is listed, "global" ones with an explicit Global tag,
 * so the list matches the region count in the providers table. Region-less
 * deployments are listed only when their provider has a fixed location
 * (`PROVIDER_INFERENCE_LOCATIONS`); a model with none renders nothing.
 */
export function WhereItRuns({
	modelId,
	mappings,
	showProviderLinks = true,
}: {
	modelId: string;
	mappings: WhereItRunsMapping[];
	showProviderLinks?: boolean;
}) {
	const byProvider = new Map<string, ProviderLocations>();
	for (const mapping of mappings) {
		const location = mappingInferenceLocation(mapping);
		if (!mapping.region && location === "global") {
			continue;
		}
		let entry = byProvider.get(mapping.providerId);
		if (!entry) {
			entry = {
				providerId: mapping.providerId,
				providerName: mapping.providerName,
				deployments: [],
			};
			byProvider.set(mapping.providerId, entry);
		}
		entry.deployments.push(
			mapping.region
				? {
						region: mapping.region,
						label: mappingRegionLabel(mapping) ?? mapping.region,
						location,
					}
				: { region: "all", label: "All requests", location },
		);
	}
	const providers = Array.from(byProvider.values());
	if (providers.length === 0) {
		return null;
	}
	const hasEu = providers.some((provider) =>
		provider.deployments.some(({ location }) => location === "eu"),
	);

	return (
		<section aria-labelledby="where-it-runs" className="mt-8">
			<h2 id="where-it-runs" className="text-xl font-semibold md:text-2xl">
				Where it runs
			</h2>
			<p className="mb-4 mt-1 max-w-3xl text-sm text-muted-foreground">
				Inference regions per provider, from each provider&apos;s region
				configuration. Global means the provider may run the request in any of
				its regions; deployments without a declared region are listed only when
				the provider runs every request in one place. To keep a request in one
				region, call{" "}
				<code className="rounded bg-muted px-1 py-0.5 text-xs">
					provider/{modelId}:region
				</code>{" "}
				with{" "}
				<code className="rounded bg-muted px-1 py-0.5 text-xs">
					X-No-Fallback: true
				</code>
				.
			</p>
			<dl className="divide-y rounded-lg border">
				{providers.map((provider) => (
					<div
						key={provider.providerId}
						className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-start sm:gap-4"
					>
						<dt className="w-40 shrink-0 text-sm font-medium">
							{showProviderLinks ? (
								<Link
									href={`/models/${encodeURIComponent(modelId)}/${encodeURIComponent(provider.providerId)}`}
									className="hover:underline"
								>
									{provider.providerName}
								</Link>
							) : (
								provider.providerName
							)}
						</dt>
						<dd className="flex min-w-0 flex-wrap gap-1.5">
							{provider.deployments.map((deployment) => (
								<span
									key={deployment.region}
									title={deployment.region}
									className="inline-flex items-center gap-1.5 rounded-md border bg-card px-2 py-1 text-xs"
								>
									{deployment.label}
									<InferenceLocationBadge
										location={deployment.location}
										showGlobal
									/>
								</span>
							))}
						</dd>
					</div>
				))}
			</dl>
			{hasEu && isEuEndpointEnabled() && (
				<div className="mt-4 max-w-3xl">
					<EuEndpointCallout modelId={modelId} />
				</div>
			)}
		</section>
	);
}
