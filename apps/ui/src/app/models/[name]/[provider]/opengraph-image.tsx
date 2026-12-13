import {
	applyDiscount,
	getEffectiveProviderDiscount,
	perMillion,
} from "@/lib/discount";
import { getCheapestOgMapping, getModelOgData } from "@/lib/model-og";
import { getOgModelFamilyIcon } from "@/lib/og-icons";
import { safeDecodeURIComponent } from "@/lib/route-params";
import { formatContextSize } from "@/lib/utils";

import { providers, type ProviderModelMapping } from "@llmgateway/models";
import { ogIconSize } from "@llmgateway/shared/components";
import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "Model pricing on LLM Gateway";
export const revalidate = 60;

const dollars = new Intl.NumberFormat("en-US", {
	style: "currency",
	currency: "USD",
	minimumFractionDigits: 0,
	maximumSignificantDigits: 5,
});

function pricing(mapping: ProviderModelMapping, discount?: string) {
	const rate = (amount: number) =>
		dollars.format(applyDiscount(amount, discount));
	if (mapping.ocr && Number(mapping.ocrPagePrice) > 0) {
		return `${rate(Number(mapping.ocrPagePrice) * 1000)} / 1K pages`;
	}
	if (Number(mapping.inputCharacterPrice) > 0) {
		return `${rate(Number(mapping.inputCharacterPrice) * 1000)} / 1K chars`;
	}
	if (
		Number(mapping.inputAudioHourPrice) > 0 &&
		!Number(mapping.inputPrice) &&
		!Number(mapping.outputPrice)
	) {
		return `${rate(Number(mapping.inputAudioHourPrice))} / hour`;
	}
	const prices: string[] = [];
	const perSecond = mapping.videoGenerations && mapping.perSecondPrice;
	const perImage = mapping.imageGenerations && mapping.perImagePrice;
	const amounts = Object.values(perSecond || perImage || {})
		.map(Number)
		.filter(Number.isFinite);
	if (amounts.length) {
		prices.push(
			`${amounts.length > 1 ? "From " : ""}${rate(Math.min(...amounts))} / ${perSecond ? "second" : "image"}`,
		);
	}
	if (Number(mapping.requestPrice) > 0) {
		prices.push(`${rate(Number(mapping.requestPrice))} / request`);
	}
	const tokenRates =
		mapping.imageOutputPrice !== undefined && mapping.imageOutputPrice !== null
			? {
					"Text input": mapping.inputPrice,
					"Text output":
						Number(mapping.outputPrice) > 0 ? mapping.outputPrice : undefined,
					"Image input": mapping.imageInputPrice,
					"Image output": mapping.imageOutputPrice,
				}
			: { Input: mapping.inputPrice, Output: mapping.outputPrice };
	const tokens = Object.entries(tokenRates).flatMap(([label, amount]) => {
		const value = perMillion(amount);
		return value === null ? [] : [`${label} ${rate(value)}`];
	});
	if (
		tokens.length &&
		!mapping.ocr &&
		(!prices.length ||
			Object.values(tokenRates).some((value) => Number(value) > 0))
	) {
		const tiered = (mapping.pricingTiers?.length ?? 0) > 1;
		prices.push(`${tiered ? "From " : ""}${tokens.join(" · ")} / 1M tokens`);
	}
	return prices.join(" · ");
}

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
		const detail = pricing(mapping, discount);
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
						textWrap: "balance",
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
