// licensed/*: organizations with the enterprise plan and its features. A licence is signed by the vendor, so these
// gateways run outside of production, where everything a licence can grant is there for whoever was given it.
import { casesWith } from "../lib/cases.mjs";
import { speak } from "../lib/formats.mjs";
import { FOUR, FOUR_PROVIDERS, textModels } from "../lib/providers.mjs";
import { LICENSED_TENANTS } from "../lib/seed.mjs";

const { chat, both } = casesWith({
	env: "licensed",
	model: FOUR.id,
	upstream: speak(),
});
const RESERVED = textModels.filter(({ enterpriseOnly }) => enterpriseOnly);

for (const tenant of Object.keys(LICENSED_TENANTS)) {
	both(`licensed/${tenant}/standard`, {}, { tenant });
	chat(
		`licensed/${tenant}/named-and-routed`,
		{ model: `${FOUR_PROVIDERS[0]}/${FOUR.id}`, routing: "latency" },
		{ tenant, coldOnly: true, expect: 400 },
	);
	chat(
		`licensed/${tenant}/auto`,
		{ model: "auto" },
		{ tenant, coldOnly: true },
	);
	for (const { id } of RESERVED) {
		chat(`licensed/${tenant}/${id}`, { model: id }, { tenant, coldOnly: true });
	}
}
