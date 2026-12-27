// carriers-rules/*: listings of carriers beside rules, caps, wallets, searches and the gateway of the EU.
import { casesWith } from "../lib/cases.mjs";
import { fail, speak } from "../lib/formats.mjs";
import { imported, withRows } from "../lib/listings.mjs";
import { FOUR, FOUR_PROVIDERS, models } from "../lib/providers.mjs";

const { both, chat } = casesWith({
	env: "all",
	model: FOUR.id,
	tenant: "t02",
	upstream: speak(),
});
const LOW = { input_price: "0.00000001", output_price: "0.00000002" };
const HIGH = { input_price: "0.001", output_price: "0.002" };
const FREE = { input_price: "0", output_price: "0" };
const [FIRST, SECOND, , LAST] = FOUR_PROVIDERS;
const four = (provider, columns) => imported(FOUR, provider, columns);

const OFFERS = {
	cheap: [four(LAST, LOW)],
	dear: [four(FIRST, HIGH)],
	free: [four(LAST, FREE)],
	"all-free": FOUR_PROVIDERS.map((id) => four(id, FREE)),
	"all-dear": FOUR_PROVIDERS.map((id) => four(id, HIGH)),
};

// Rules that go by the price, by the provider or by the model.
for (const tenant of [
	"iam_key_allow_pricing_passes",
	"iam_key_allow_pricing_stops",
	"iam_key_deny_pricing_passes",
	"iam_key_deny_pricing_stops",
	"iam_member_deny_pricing_stops",
	"iam_key_allow_providers_passes",
	"iam_key_deny_providers_stops",
	"iam_key_allow_models_passes",
	"odd_price",
]) {
	for (const [name, rows] of Object.entries(OFFERS)) {
		chat(`carriers-rules/${tenant}/${name}`, {}, { tenant, ...withRows(rows) });
	}
	chat(
		`carriers-rules/${tenant}/pinned`,
		{ model: `${LAST}/${FOUR.id}` },
		{ tenant, ...withRows(OFFERS.cheap) },
	);
}

for (const tenant of ["limit_first", "limit_two", "limit_all", "limit_soft"]) {
	for (const name of ["cheap", "dear"]) {
		both(
			`carriers-rules/${tenant}/${name}`,
			{},
			{ tenant, ...withRows(OFFERS[name]) },
		);
	}
}

for (const tenant of [
	// The cost of what was logged stays held until the worker bills it.
	"guest_paying",
	"guest_poor",
	"guest_test",
	"guest_hybrid",
	"nocredits",
	"orgrpm",
]) {
	const leavesHeld = tenant.startsWith("guest_");
	for (const [name, rows] of Object.entries(OFFERS)) {
		chat(
			`carriers-rules/${tenant}/${name}`,
			{},
			{ tenant, leavesHeld, ...withRows(rows) },
		);
	}
	chat(
		`carriers-rules/${tenant}/fails`,
		{},
		{
			tenant,
			leavesHeld,
			upstream: [fail(500), speak()],
			poisons: true,
			...withRows(OFFERS.cheap),
		},
	);
}
chat(
	"carriers-rules/free-only",
	{ free_models_only: true },
	withRows(OFFERS["all-free"]),
);
for (const routing of ["price", "throughput", "latency"]) {
	chat(
		`carriers-rules/routing/${routing}`,
		{ routing },
		withRows([four(LAST, LOW), four(SECOND, HIGH)]),
	);
}

// The gateway of the EU ---------------------------------------------------------------------------

const SONNET = models.find(({ id }) => id === "claude-sonnet-4-6");
const [HOME, CLOUD, THIRD] = SONNET.providers.map(
	({ providerId }) => providerId,
);
const hers = (provider, columns) => imported(SONNET, provider, columns);
const EUROPE = {
	home: [hers(HOME, LOW)],
	cloud: [hers(CLOUD, LOW)],
	third: [hers(THIRD, LOW)],
	regions: [
		hers(CLOUD, LOW),
		hers(CLOUD, { ...LOW, region: "eu" }),
		hers(CLOUD, { ...HIGH, region: "us" }),
	],
	withdrawn: [hers(CLOUD, { status: "inactive" })],
	four: OFFERS.cheap,
};
for (const [name, rows] of Object.entries(EUROPE)) {
	for (const model of [
		SONNET.id,
		"auto",
		`${HOME}/${SONNET.id}`,
		`${CLOUD}/${SONNET.id}`,
		`${CLOUD}/${SONNET.id}:eu`,
		`${CLOUD}/${SONNET.id}:us`,
		`${HOME}/${SONNET.id}:nowhere`,
		FOUR.id,
	]) {
		chat(
			`carriers-rules/europe/${name}/${model}`,
			{ model },
			{ env: "europe", ...withRows(rows) },
		);
	}
}
