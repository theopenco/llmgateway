import { DEV_PLAN_PRICES } from "@llmgateway/shared";
import { MARKETING_STATS } from "@llmgateway/shared/marketing";

/**
 * Product + AggregateOffer JSON-LD for the three DevPass plans, shared by the
 * landing and pricing pages so plan data stays in one place. `offerUrl` should
 * point at the page (or anchor) where the plans are visible.
 */
export function buildDevPassProductSchema(offerUrl: string) {
	return {
		"@context": "https://schema.org",
		"@type": "Product",
		name: "DevPass by LLM Gateway",
		description: `Monthly AI coding plans with ${MARKETING_STATS.codingModels} coding models. Use one key with compatible OpenAI and Anthropic clients.`,
		brand: {
			"@type": "Brand",
			name: "LLM Gateway",
		},
		offers: {
			"@type": "AggregateOffer",
			priceCurrency: "USD",
			lowPrice: DEV_PLAN_PRICES.lite,
			highPrice: DEV_PLAN_PRICES.max,
			offerCount: 3,
			offers: [
				{
					"@type": "Offer",
					name: "DevPass Lite",
					price: DEV_PLAN_PRICES.lite,
					priceCurrency: "USD",
					url: offerUrl,
					availability: "https://schema.org/InStock",
					priceSpecification: {
						"@type": "UnitPriceSpecification",
						price: DEV_PLAN_PRICES.lite,
						priceCurrency: "USD",
						unitCode: "MON",
						referenceQuantity: {
							"@type": "QuantitativeValue",
							value: 1,
							unitCode: "MON",
						},
					},
				},
				{
					"@type": "Offer",
					name: "DevPass Pro",
					price: DEV_PLAN_PRICES.pro,
					priceCurrency: "USD",
					url: offerUrl,
					availability: "https://schema.org/InStock",
					priceSpecification: {
						"@type": "UnitPriceSpecification",
						price: DEV_PLAN_PRICES.pro,
						priceCurrency: "USD",
						unitCode: "MON",
						referenceQuantity: {
							"@type": "QuantitativeValue",
							value: 1,
							unitCode: "MON",
						},
					},
				},
				{
					"@type": "Offer",
					name: "DevPass Max",
					price: DEV_PLAN_PRICES.max,
					priceCurrency: "USD",
					url: offerUrl,
					availability: "https://schema.org/InStock",
					priceSpecification: {
						"@type": "UnitPriceSpecification",
						price: DEV_PLAN_PRICES.max,
						priceCurrency: "USD",
						unitCode: "MON",
						referenceQuantity: {
							"@type": "QuantitativeValue",
							value: 1,
							unitCode: "MON",
						},
					},
				},
			],
		},
	};
}
