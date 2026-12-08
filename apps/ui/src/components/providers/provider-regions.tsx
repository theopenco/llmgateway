import { getProviderDefinition } from "@llmgateway/models";
import {
	InferenceLocationBadge,
	mappingInferenceLocation,
} from "@llmgateway/shared/inference-location";

/** Selectable regions of a provider with a `regionConfig`; nothing otherwise. */
export function ProviderRegions({ providerId }: { providerId: string }) {
	const definition = getProviderDefinition(providerId);
	const regionConfig = definition?.regionConfig;
	if (!definition || !regionConfig) {
		return null;
	}

	return (
		<section className="bg-background pt-12" aria-labelledby="provider-regions">
			<div className="container mx-auto px-4">
				<h2 id="provider-regions" className="mb-2 text-3xl font-bold">
					Regions
				</h2>
				<p className="mb-6 max-w-3xl text-muted-foreground">
					Where {definition.name} runs inference for each selectable region.
					Global means {definition.name} may run the request in any of its
					regions. This is independent of where the company is headquartered.
					Pin a region with{" "}
					<code className="rounded bg-muted px-1 py-0.5 text-sm">
						{providerId}/model:region
					</code>
					.
				</p>
				<ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
					{regionConfig.regions.map((region) => (
						<li
							key={region.id}
							className="flex items-center justify-between gap-3 rounded-lg border bg-card px-4 py-3"
						>
							<span className="min-w-0">
								<span className="block truncate text-sm font-medium">
									{region.label}
								</span>
								<code className="text-xs text-muted-foreground">
									{region.id}
								</code>
							</span>
							<InferenceLocationBadge
								location={mappingInferenceLocation({
									providerId,
									region: region.id,
								})}
								showGlobal
							/>
						</li>
					))}
				</ul>
			</div>
		</section>
	);
}
