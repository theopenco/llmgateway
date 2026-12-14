import { describe, expect, it } from "vitest";

import { toHttpsDashScopeResultUrl } from "./dashscope-result-url.js";

describe("toHttpsDashScopeResultUrl", () => {
	it("upgrades http OSS result URLs to https and keeps the signature", () => {
		expect(
			toHttpsDashScopeResultUrl(
				"http://dashscope-result-sgp.oss-ap-southeast-1.aliyuncs.com/a/b.wav?Expires=1&Signature=x%2By",
			),
		).toBe(
			"https://dashscope-result-sgp.oss-ap-southeast-1.aliyuncs.com/a/b.wav?Expires=1&Signature=x%2By",
		);
	});

	it.each([
		"https://dashscope-result-sgp.oss-ap-southeast-1.aliyuncs.com/a.wav",
		"http://example.com/aliyuncs.com/a.wav",
		"http://evil-aliyuncs.com/a.wav",
		"http://127.0.0.1:1234/mock-dashscope-audio.wav",
		"not a url",
	])("leaves %s unchanged", (url) => {
		expect(toHttpsDashScopeResultUrl(url)).toBe(url);
	});
});
