import { expect, test } from "vitest";

import { mappingIncidentsHref } from "./mapping-incidents-href";

const model = { providerId: "openai", usedModel: "openai/gpt-4o:eu" };
const base = "/providers/openai/incidents?mapping=openai%2Fgpt-4o%3Aeu";

test("omits the incidents page's defaults", () => {
	expect(
		mappingIncidentsHref(model, {
			includeByok: false,
			errorScope: "non_client",
		}),
	).toBe(base);
});

test("keeps customer-key traffic and the error classes", () => {
	expect(
		mappingIncidentsHref(model, { includeByok: true, errorScope: "client" }),
	).toBe(`${base}&includeByok=true&errorScope=client`);
});
