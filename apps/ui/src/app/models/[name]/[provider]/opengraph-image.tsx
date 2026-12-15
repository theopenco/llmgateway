import { getEffectiveProviderDiscount } from "@/lib/discount";
import {
	formatModelOgPricing,
	getCheapestOgMapping,
	getModelOgData,
} from "@/lib/model-og";
import { getOgModelFamilyIcon } from "@/lib/og-icons";
import { safeDecodeURIComponent } from "@/lib/route-params";
import { formatContextSize } from "@/lib/utils";

import { providers } from "@llmgateway/models";
import { ogIconSize } from "@llmgateway/shared/components";
import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogContentType as contentType,
	ogSize as size,
} from "@llmgateway/shared/social-card";
export const alt = "Model pricing on LLM Gateway";
export const revalidate = 60;

export default async function ModelProviderOgImage({
	params,
}: {
	params: Promise<{ name: string; provider: string }>;
}) {
	try {
		const { name, provider } = await params;
		const modelId = safeDecodeURIComponent(name) ?? name;
		const providerId = safeDecodeURIComponent(provider) ?? provider;
		const {
			model,
			providers: apiProviders,
			discounts,
		} = await getModelOgData(modelId, providerId);
		const mapping = model && getCheapestOgMapping(model, discounts, providerId);
		if (!model || !mapping) {
			return await socialCard({
				eyebrow: "Model directory",
				title: model ? "Provider not found" : "Model not found",
			});
		}
		const providerName =
			providers.find((p) => p.id === mapping.providerId)?.name ??
			apiProviders.find((p) => p.id === mapping.providerId)?.name ??
			mapping.providerId;
		const context = mapping.contextSize
			? ` / ${formatContextSize(mapping.contextSize)} context`
			: "";
		const FamilyIcon = getOgModelFamilyIcon(model.family);
		const discount = getEffectiveProviderDiscount(
			discounts,
			mapping.providerId,
			modelId,
		);
		const detail = formatModelOgPricing(
			mapping,
			model.output,
			discount,
			model.imageInputRequired,
		);
		return await socialCard({
			title: model.name ?? model.id,
			eyebrow: providerName + context,
			art: "chip",
			mark: <FamilyIcon {...ogIconSize(FamilyIcon, 114)} />,
			detail: detail ? (
				<div
					style={{
						fontSize: detail.length > 65 ? 26 : 31,
						lineHeight: 1.28,
						...(detail.includes("\n")
							? { whiteSpace: "pre-wrap" as const }
							: { textWrap: "balance" as const }),
					}}
				>
					{detail}
				</div>
			) : undefined,
		});
	} catch (error) {
		console.error("Error generating OpenGraph image:", error);
		return await socialCard({
			eyebrow: "LLM Gateway",
			title: "Model directory",
		});
	}
}
