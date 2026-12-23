import { afterEach, describe, expect, it, test, vi } from "vitest";

import {
	getExternalIdHashes,
	getMailboxHashes,
	normalizeEmailForComparison,
} from "./email-comparison.js";

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("normalizeEmailForComparison", () => {
	test("collapses gmail dots, plus tags and googlemail", () => {
		expect(normalizeEmailForComparison("Jo.Hn+abuse@GoogleMail.com")).toBe(
			"john@gmail.com",
		);
	});

	test("keeps dots for other domains but drops plus tags", () => {
		expect(normalizeEmailForComparison("jo.hn+x@acme.test")).toBe(
			"jo.hn@acme.test",
		);
	});
});

describe("getMailboxHashes", () => {
	it("is the same for aliases of one mailbox and does not hold the address", () => {
		const [hash] = getMailboxHashes("Jane+news@acme.test");
		expect(getMailboxHashes("jane@acme.test")[0]).toBe(hash);
		expect(getMailboxHashes("john@acme.test")[0]).not.toBe(hash);
		expect(hash).toMatch(/^[0-9a-f]{64}$/);
	});

	it("still finds a hash made with a previous secret", () => {
		vi.stubEnv("GATEWAY_API_KEY_HASH_SECRET", "old");
		const [stored] = getMailboxHashes("jane@acme.test");
		vi.stubEnv("GATEWAY_API_KEY_HASH_SECRET", "new,old");
		expect(getMailboxHashes("jane@acme.test")[1]).toBe(stored);
	});
});

describe("getExternalIdHashes", () => {
	it("is a keyed hash of its own for the exact id", () => {
		vi.stubEnv("GATEWAY_API_KEY_HASH_SECRET", "old");
		const [stored] = getExternalIdHashes("jane@acme.test");
		expect(stored).toMatch(/^[0-9a-f]{64}$/);
		expect(stored).not.toBe(getMailboxHashes("jane@acme.test")[0]);
		expect(stored).not.toBe(getExternalIdHashes("Jane@acme.test")[0]);
		vi.stubEnv("GATEWAY_API_KEY_HASH_SECRET", "new,old");
		expect(getExternalIdHashes("jane@acme.test")[1]).toBe(stored);
	});
});
