import { afterEach, describe, expect, it } from "vitest";

import {
	assertSafeUserUrl,
	isPrivateOrReservedIp,
	isProviderUrlGuardEnabled,
	isRefusedUrlError,
	REFUSED_URL_MESSAGE,
} from "./url-safety.js";

describe("isPrivateOrReservedIp", () => {
	it("flags loopback, private, link-local and reserved IPv4", () => {
		for (const ip of [
			"127.0.0.1",
			"10.1.2.3",
			"172.16.0.1",
			"192.168.1.1",
			"169.254.169.254",
			"100.64.0.1",
			"0.0.0.0",
			"224.0.0.1",
		]) {
			expect(isPrivateOrReservedIp(ip)).toBe(true);
		}
	});

	it("flags loopback, ULA and link-local IPv6", () => {
		for (const ip of ["::1", "::", "fe80::1", "fd00::1", "::ffff:127.0.0.1"]) {
			expect(isPrivateOrReservedIp(ip)).toBe(true);
		}
	});

	it("flags IPv4-mapped IPv6 in hex form (DNS rebinding shape)", () => {
		expect(isPrivateOrReservedIp("::ffff:7f00:1")).toBe(true); // 127.0.0.1
		expect(isPrivateOrReservedIp("::ffff:a9fe:a9fe")).toBe(true); // 169.254.169.254
		expect(isPrivateOrReservedIp("::ffff:0a00:0001")).toBe(true); // 10.0.0.1
		expect(isPrivateOrReservedIp("::ffff:0808:0808")).toBe(false); // 8.8.8.8
	});

	it("flags IPv6 transition addresses embedding internal IPv4 targets", () => {
		expect(isPrivateOrReservedIp("64:ff9b::a9fe:a9fe")).toBe(true); // NAT64 → 169.254.169.254
		expect(isPrivateOrReservedIp("64:ff9b::169.254.169.254")).toBe(true); // NAT64 dotted form
		expect(isPrivateOrReservedIp("64:ff9b::7f00:1")).toBe(true); // NAT64 → 127.0.0.1
		expect(isPrivateOrReservedIp("64:ff9b::808:808")).toBe(false); // NAT64 → 8.8.8.8 (public)
		expect(isPrivateOrReservedIp("64:ff9b:1::1")).toBe(true); // NAT64 local-use /48
		expect(isPrivateOrReservedIp("2002:a9fe:a9fe::1")).toBe(true); // 6to4 → 169.254.169.254
		expect(isPrivateOrReservedIp("2002:7f00:1::1")).toBe(true); // 6to4 → 127.0.0.1
		expect(isPrivateOrReservedIp("2001::1")).toBe(true); // Teredo 2001::/32
		expect(isPrivateOrReservedIp("2001:0:5ef5:79fb::1")).toBe(true); // Teredo
	});

	it("flags multicast, discard, documentation and non-canonical IPv6 forms", () => {
		expect(isPrivateOrReservedIp("ff02::1")).toBe(true); // multicast
		expect(isPrivateOrReservedIp("100::1")).toBe(true); // discard-only 100::/64
		expect(isPrivateOrReservedIp("2001:db8::1")).toBe(true); // documentation
		expect(isPrivateOrReservedIp("3fff::1")).toBe(true); // documentation 3fff::/20
		expect(isPrivateOrReservedIp("0:0:0:0:0:0:0:1")).toBe(true); // uncompressed ::1
		expect(isPrivateOrReservedIp("::7f00:1")).toBe(true); // IPv4-compatible → 127.0.0.1
		expect(isPrivateOrReservedIp("fe80::1%eth0")).toBe(true); // zone index
		expect(isPrivateOrReservedIp("beef::cafe::1")).toBe(true); // malformed → fail closed
	});

	it("allows public IPv6", () => {
		expect(isPrivateOrReservedIp("2606:4700::6810:84e5")).toBe(false);
		expect(isPrivateOrReservedIp("2a00:1450:4001:829::200e")).toBe(false);
		expect(isPrivateOrReservedIp("2600:1f18:222:e900::1")).toBe(false);
	});

	it("flags IANA special-use IPv4 ranges", () => {
		for (const ip of [
			"192.0.0.1", // 192.0.0.0/24
			"192.0.2.5", // TEST-NET-1
			"192.88.99.1", // 6to4 relay anycast
			"198.18.0.1", // benchmarking 198.18.0.0/15
			"198.19.255.1", // benchmarking
			"198.51.100.7", // TEST-NET-2
			"203.0.113.7", // TEST-NET-3
			"240.0.0.1", // reserved/future
		]) {
			expect(isPrivateOrReservedIp(ip)).toBe(true);
		}
	});

	it("allows public IPs", () => {
		expect(isPrivateOrReservedIp("8.8.8.8")).toBe(false);
		expect(isPrivateOrReservedIp("1.1.1.1")).toBe(false);
		expect(isPrivateOrReservedIp("198.16.0.1")).toBe(false); // just below 198.18/15
		expect(isPrivateOrReservedIp("198.20.0.1")).toBe(false); // just above 198.18/15
	});
});

describe("assertSafeUserUrl", () => {
	it.each([
		"https://api.openai.com",
		"https://api.example.com:8080/v1",
		"https://cdn.example.com/image.png",
	])("accepts the public https target %s", (url) => {
		expect(assertSafeUserUrl(url)).toEqual(new URL(url));
	});

	it.each([
		["not a url", "invalid URL"],
		["http://api.example.com:8080/v1", "not https"],
		["http://127.0.0.1/x.png", "not https"],
		["file:///etc/passwd", "not https"],
		["gopher://127.0.0.1", "not https"],
		["https://localhost:7777", "internal host name"],
		["https://metadata.google.internal/x", "internal host name"],
		["https://foo.internal/x.png", "internal host name"],
		["https://service.local/x.png", "internal host name"],
		["https://localhost.:7777", "internal host name"],
		["https://metadata./x", "internal host name"],
		["https://metadata.google.internal./x", "internal host name"],
		["https://FOO.internal./x.png", "internal host name"],
		["https://service.local./x.png", "internal host name"],
		["https://service.localhost./x.png", "internal host name"],
		["https://127.0.0.1:7777", "disallowed address"],
		["https://169.254.169.254/latest/meta-data", "disallowed address"],
		["https://10.0.0.5/a.jpg", "disallowed address"],
		["https://192.168.1.1/a.jpg", "disallowed address"],
		["https://[::1]:443", "disallowed address"],
	])("refuses %s and keeps the reason: %s", (url, reason) => {
		let error: unknown;
		try {
			assertSafeUserUrl(url);
		} catch (thrown) {
			error = thrown;
		}
		if (!isRefusedUrlError(error)) {
			throw new Error("Expected a refusal");
		}
		expect(error.message).toBe(REFUSED_URL_MESSAGE);
		expect(error.refusal).toMatchObject({ reason });
	});
});

it("keeps a dot at the end of a public host", () => {
	const url = "https://api.example.com./v1";
	expect(assertSafeUserUrl(url).href).toBe(url);
});

describe("isProviderUrlGuardEnabled", () => {
	const originalFlag = process.env.ALLOW_INSECURE_PROVIDER_URLS;

	afterEach(() => {
		if (originalFlag === undefined) {
			delete process.env.ALLOW_INSECURE_PROVIDER_URLS;
		} else {
			process.env.ALLOW_INSECURE_PROVIDER_URLS = originalFlag;
		}
	});

	it("is enabled by default and when the flag is not exactly 'true'", () => {
		delete process.env.ALLOW_INSECURE_PROVIDER_URLS;
		expect(isProviderUrlGuardEnabled()).toBe(true);
		process.env.ALLOW_INSECURE_PROVIDER_URLS = "false";
		expect(isProviderUrlGuardEnabled()).toBe(true);
	});

	it("is disabled only when explicitly opted out", () => {
		process.env.ALLOW_INSECURE_PROVIDER_URLS = "true";
		expect(isProviderUrlGuardEnabled()).toBe(false);
	});
});
