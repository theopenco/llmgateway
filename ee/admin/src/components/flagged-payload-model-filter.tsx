"use client";

import { X } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { useMemo } from "react";

import { useFilterNavigation } from "@/components/filter-navigation";
import { Button } from "@/components/ui/button";
import { useApi } from "@/lib/fetch-client";

import { providers } from "@llmgateway/models";
import { ModelMappingSelector } from "@llmgateway/shared/components";

/**
 * Canonical model or exact mapping filter for flagged payloads, backed by the
 * `model` and `provider` URL params: a model matches every provider, a
 * mapping also sets the provider.
 */
export function FlaggedPayloadModelFilter() {
	const { isPending, navigate } = useFilterNavigation();
	const $api = useApi();
	const { data } = $api.useQuery("get", "/internal/models");
	const models = useMemo(
		() =>
			(data?.models ?? []).map((model) => ({
				...model,
				mappings: model.mappings.filter((mapping) => !mapping.region),
			})),
		[data],
	);
	const searchParams = useSearchParams();
	const model = searchParams.get("model");
	const provider = searchParams.get("provider");
	const value = model ? (provider ? `${provider}/${model}` : model) : null;

	const apply = (next: string | null) =>
		navigate(
			"model",
			(params) => {
				params.delete("page");
				params.delete("model");
				params.delete("provider");
				if (!next) {
					return;
				}
				const slash = next.indexOf("/");
				if (slash === -1) {
					params.set("model", next);
				} else {
					params.set("provider", next.slice(0, slash));
					params.set("model", next.slice(slash + 1));
				}
			},
			{ replace: true },
		);

	return (
		<div className="flex items-center gap-1">
			<ModelMappingSelector
				models={models}
				providers={providers}
				value={value}
				onValueChange={apply}
				includeCanonicalModels
				includeDeactivated
				placeholder="All models and mappings"
				className="h-8 w-[300px] text-xs"
				disabled={isPending}
			/>
			{value ? (
				<Button
					type="button"
					variant="ghost"
					size="sm"
					aria-label="Clear model filter"
					disabled={isPending}
					className="h-8 px-2"
					onClick={() => apply(null)}
				>
					<X className="h-4 w-4" />
				</Button>
			) : null}
		</div>
	);
}
