/**
 * Creates the reusable "LLM Gateway Enterprise" Stripe product that enterprise
 * license fee invoices bill (see lib/enterprise-license-fee.ts). It has no
 * fixed price: each invoice adds it with a custom one-time amount. Idempotent:
 * an existing product tagged with the detection metadata is reported, not
 * duplicated. Pass `--dry-run` to only look it up.
 *
 *   STRIPE_SECRET_KEY=sk_... pnpm --filter api stripe:create-enterprise-product [--dry-run]
 */
import Stripe from "stripe";

import {
	ENTERPRISE_LICENSE_FEE_PRODUCT_METADATA_KEY,
	ENTERPRISE_LICENSE_FEE_PRODUCT_NAME,
	ENTERPRISE_LICENSE_FEE_TYPE,
} from "@/lib/enterprise-license-fee.js";

import { logger } from "@llmgateway/logger";

const dryRun = process.argv.includes("--dry-run");

async function main() {
	const secret = process.env.STRIPE_SECRET_KEY;
	if (!secret) {
		throw new Error("STRIPE_SECRET_KEY is required");
	}
	const stripe = new Stripe(secret, { apiVersion: "2025-04-30.basil" });

	const existing = await stripe.products.search({
		query: `metadata['${ENTERPRISE_LICENSE_FEE_PRODUCT_METADATA_KEY}']:'${ENTERPRISE_LICENSE_FEE_TYPE}'`,
	});
	if (existing.data.length > 0) {
		for (const product of existing.data) {
			logger.info(
				`Existing product ${product.id} "${product.name}" (active=${product.active})`,
			);
		}
		return;
	}

	if (dryRun) {
		logger.info("No enterprise license product found (dry run, not creating)");
		return;
	}

	const product = await stripe.products.create({
		name: ENTERPRISE_LICENSE_FEE_PRODUCT_NAME,
		description:
			"LLM Gateway Enterprise license fee. Add to an invoice with a custom one-time amount.",
		metadata: {
			[ENTERPRISE_LICENSE_FEE_PRODUCT_METADATA_KEY]:
				ENTERPRISE_LICENSE_FEE_TYPE,
		},
	});
	logger.info(`Created product ${product.id} "${product.name}"`);
}

void main()
	.then(() => process.exit(0))
	.catch((err) => {
		logger.error(
			"Creating the enterprise license product failed",
			err instanceof Error ? err : new Error(String(err)),
		);
		process.exit(1);
	});
