/**
 * What a mapping offers beyond a plain answer, for `src/options.blood`: several answers at once, processing tiers, and
 * the highest rates a price limit is held against. Whatever is left out has Blood's default.
 */
import { createRequire } from "node:module";

import { bindsTiers } from "./endpoints.mjs";
import { send } from "./openai.mjs";
import { send as sendResponses } from "./responses.mjs";

const importPackage = async (path) =>
	await import(new URL(`../../../../packages/${path}`, import.meta.url).href);

const { getSupportedServiceTiers } = await importPackage(
	"models/dist/index.js",
);
const { applyGoogleServiceTier, assumeServedServiceTier } = await importPackage(
	"actions/dist/apply-service-tier.js",
);
const { getProviderHeaders } = await importPackage(
	"actions/dist/get-provider-headers.js",
);
const maxPrice = new URL(
	"../../../gateway/dist/chat/tools/max-price.js",
	import.meta.url,
);
const { priceWithinCeiling } = await import(maxPrice.href);
const Decimal = createRequire(maxPrice)("decimal.js");

/** Where the provider is told the tier. */
async function tierSlot(model, mapping, wire, tier) {
	const headers = getProviderHeaders(mapping.providerId, "t", {
		serviceTier: tier,
	});
	if (Object.values(headers).includes(tier)) {
		return "headers";
	}
	const body = {};
	applyGoogleServiceTier(body, mapping.providerId, tier);
	if (body.service_tier === tier) {
		return "end";
	}
	if (wire === "responses") {
		const { service_tier: sent } = await sendResponses(model, mapping, {
			service_tier: tier,
		});
		return sent === undefined ? "nowhere" : undefined;
	}
	if (wire !== "openai") {
		return undefined;
	}
	const names = Object.keys(
		await send(model, mapping, {
			messages: [{ role: "user", content: "u" }],
			response_format: { type: "json_object" },
			service_tier: tier,
		}),
	);
	if (!names.includes("service_tier")) {
		// Asked over the API of another provider, whose tiers count then.
		if (mapping.apiFormat && mapping.providerId !== "aws-bedrock") {
			return "nowhere";
		}
		throw new Error(`${mapping.providerId}/${model.id} is not told the tier`);
	}
	return names.indexOf("service_tier") > names.indexOf("response_format")
		? "late"
		: undefined;
}

const INPUT_RATES = [
	...["inputPrice", "cachedInputPrice", "cacheReadInputPrice"],
	...["cacheWriteInputPrice", "cacheWriteInputPrice1h", "inputAudioPrice"],
	...["cachedInputAudioPrice", "imageInputPrice", "cachedImageInputPrice"],
];
const OUTPUT_RATES = ["outputPrice", "imageOutputPrice", "outputAudioPrice"];

/** The least limits a mapping stays within, or `undefined` when no limit lets it through. */
function ceiling(model, mapping, tier) {
	const within = (limits) =>
		priceWithinCeiling(mapping, model.id, limits, tier ?? null);
	if (!within({})) {
		return undefined;
	}
	const multiplier = tier
		? getSupportedServiceTiers(
				model.id,
				mapping.providerId,
				mapping.region,
			).find(({ id }) => id === tier).multiplier
		: 1;
	const highest = (names) => {
		const rate = Decimal.max(0, ...names.map((name) => mapping[name] ?? 0));
		const limit = multiplier > 1 ? rate.times(multiplier) : rate;
		if (!limit.eq(limit.toNumber())) {
			throw new Error(`${limit} is no JavaScript number`);
		}
		return limit.toNumber();
	};
	const [input, output] = [highest(INPUT_RATES), highest(OUTPUT_RATES)];
	const below = (rate) => rate * (1 - 1e-9);
	if (
		!within({ input, output }) ||
		(input > 0 && within({ input: below(input) })) ||
		(output > 0 && within({ output: below(output) }))
	) {
		throw new Error(`${mapping.providerId}/${model.id} has other rates`);
	}
	return { input, output };
}

export async function describe(model, mapping, wire) {
	const tiersIn = (region) =>
		getSupportedServiceTiers(model.id, mapping.providerId, region).map(
			({ id }) => id,
		);
	const isBound = bindsTiers(mapping.providerId);
	const tiers = tiersIn(
		isBound ? (mapping.region ?? "global") : mapping.region,
	);
	const elsewhere = isBound ? tiersIn("elsewhere") : [];
	return {
		choices: mapping.supportsN === true || undefined,
		mostChoices: mapping.maxN,
		streamsChoices: mapping.supportsNStreaming === false ? false : undefined,
		...(tiers.length > 0 && {
			tiers,
			tierSlot: wire
				? await tierSlot(model, mapping, wire, tiers[0])
				: undefined,
			hidesTier:
				assumeServedServiceTier(mapping.providerId, tiers[0], true) !== null ||
				undefined,
		}),
		tiersElsewhere: elsewhere.length > 0 ? elsewhere : undefined,
		ceilings: Object.fromEntries(
			["", ...tiers].map((tier) => [
				tier,
				ceiling(model, mapping, tier || undefined),
			]),
		),
	};
}
