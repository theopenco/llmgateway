// What the compiled `videos.ts` says to a payer who cannot pay for a video, and how amounts are written.

import { writeFileSync } from "node:fs";

import { privates } from "../../scripts/export/videos.mjs";

const amounts = [
	0, 0.001, 0.004, 0.005, 0.125, 0.375, 0.5, 0.994, 0.995, 1, 1.005, 1.115,
	2.675, 10.625, 99.995, 1234.5, 1e6, 123456789.125,
];
const cases = [];
for (const credits of [0, -3, 0.5, 1, 1.25, 10.625, 500]) {
	for (const estimate of [0, 0.4, 1, 1.125, 9.375, 700]) {
		for (const pending of [0, 0.125, 5, 499.5]) {
			const organization = {
				credits: String(credits),
				kind: "default",
				chatPlan: "none",
				devPlan: "none",
			};
			const missing = privates.getVideoCreditShortfall(
				organization,
				estimate,
				pending,
			);
			cases.push({
				credits,
				estimate,
				pending,
				texts:
					missing &&
					["organization", "wallet"].map(
						(payer) =>
							privates.getInsufficientVideoGenerationBalanceError(
								missing,
								payer,
							).message,
					),
			});
		}
	}
}
writeFileSync(
	`${process.env.TESTDATA}/videos-spend.json`,
	`${JSON.stringify({ amounts: amounts.map((x) => [x, x.toFixed(2)]), cases })}\n`,
);
process.stdout.write(
	`videos-spend: ${cases.length} payers, ${cases.filter(({ texts }) => texts).length} refused\n`,
);
process.exit(0);
