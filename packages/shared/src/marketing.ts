import { Decimal } from "decimal.js";

import {
	INTERNATIONAL_CARD_FEE_PERCENTAGE,
	PLATFORM_FEE_PERCENTAGE,
} from "./fees.js";

export const MARKETING_STATS = {
	providers: "40+",
	models: "300+",
	codingModels: "140+",
	codingProviders: "25+",
	chatModels: "180+",
	tokensRouted: "1T+",
	requestsRouted: "80M+",
	uptimeSla: "99.9%",

	platformFee: `${new Decimal(PLATFORM_FEE_PERCENTAGE).times(100).toString()}%`,
	internationalCardFee: `${new Decimal(INTERNATIONAL_CARD_FEE_PERCENTAGE).times(100).toString()}%`,
	enterpriseSmallTeamPrice: "$3,000",
	enterpriseTeamPrice: "$10,000",
	dataStoragePrice: "$0.01 per 1M tokens",
	githubStars: "1.7K+",
} as const;

// Public Calendly page for enterprise calls, embedded on /enterprise and
// handed out from the admin CRM.
export const ENTERPRISE_BOOKING_URL =
	"https://calendly.com/llmgateway/llmgateway-enterprise";
