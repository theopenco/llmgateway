import { afterEach, describe, expect, it, test, vi } from "vitest";

import {
	getExternalIdHashes,
	getMailboxHashes,
	getMailboxLookupHashes,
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
	it("finds a tagged address by the address itself, not the other way round", () => {
		const [hash] = getMailboxHashes("Jane@acme.test");
		const [tagged] = getMailboxHashes("Jane+News@acme.test");
		expect(hash).toMatch(/^[0-9a-f]{64}$/);
		expect(getMailboxLookupHashes("jane+news@acme.test")).toEqual([
			tagged,
			hash,
		]);
		expect(getMailboxLookupHashes("jane@acme.test")).toEqual([hash]);
		expect(getMailboxLookupHashes("j.ane+a@googlemail.com")).toContain(
			getMailboxHashes("ja.ne@gmail.com")[0],
		);
	});

	it("reads a very long run of plus signs quickly and without a tag", () => {
		const plus = "+".repeat(100_000);
		const start = performance.now();
		getMailboxLookupHashes(plus);
		expect(performance.now() - start).toBeLessThan(1000);
		expect(getMailboxLookupHashes(`jane${plus}@acme.test`)).toEqual(
			getMailboxHashes("jane@acme.test"),
		);
	});

	it("knows a tag in an address of the full length only", () => {
		const longest = `jane${"+".repeat(306)}@acme.test`;
		expect(longest).toHaveLength(320);
		expect(getMailboxLookupHashes(longest)).toHaveLength(2);
		expect(getMailboxLookupHashes(`+${longest}`)).toHaveLength(1);
		expect(getMailboxLookupHashes("jane@acme+x.test")).toHaveLength(1);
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
