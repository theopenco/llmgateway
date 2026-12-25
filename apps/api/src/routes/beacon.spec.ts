import { beforeEach, describe, expect, it, vi } from "vitest";

import { app } from "@/index.js";
import { MAX_BEACON_BODY_BYTES } from "@/middleware/request-body-limit.js";
import { posthog } from "@/posthog.js";

// Mock PostHog
vi.mock("@/posthog", () => ({
	posthog: {
		capture: vi.fn(),
	},
}));

describe("beacon endpoint", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("should accept valid beacon data", async () => {
		const beaconData = {
			uuid: "123e4567-e89b-12d3-a456-426614174000",
			type: "self-host",
			timestamp: "2024-01-01T00:00:00.000Z",
			version: "v0.0.0-unknown",
		};

		const response = await app.request("/beacon", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
			},
			body: JSON.stringify(beaconData),
		});

		expect(response.status).toBe(200);
		const responseData = await response.json();
		expect(responseData).toEqual({
			success: true,
			message: "Beacon received successfully",
		});

		// Verify PostHog was called with correct data including new tracking fields
		expect(posthog.capture).toHaveBeenCalledWith({
			distinctId: beaconData.uuid,
			event: "self_hosted_installation_beacon",
			properties: {
				installation: beaconData.type,
				timestamp: beaconData.timestamp,
				source: "self_hosted_api",
				version: beaconData.version,
				client_ip: null, // No IP headers provided
				country: undefined,
				region: undefined,
				providers: [],
				providers_count: 0,
			},
		});
	});

	it("rejects and cancels a streamed body past the beacon limit", async () => {
		let canceled = false;
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.enqueue(new Uint8Array(16 * 1024));
			},
			cancel() {
				canceled = true;
			},
		});
		const response = await app.request("/beacon", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body,
			duplex: "half",
		} as RequestInit);

		expect(response.status).toBe(413);
		expect(canceled).toBe(true);
	});

	it("rejects an oversized declared beacon body without reading it", async () => {
		const request = new Request("http://localhost/beacon", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"Content-Length": String(MAX_BEACON_BODY_BYTES + 1),
			},
			body: "{}",
		});
		const response = await app.request(request);

		expect(response.status).toBe(413);
		expect(request.bodyUsed).toBe(false);
	});

	it("should extract the client IP and geo headers correctly", async () => {
		const beaconData = {
			uuid: "123e4567-e89b-12d3-a456-426614174000",
			type: "self-host",
			timestamp: "2024-01-01T00:00:00.000Z",
			version: "v0.0.0-unknown",
		};

		const response = await app.request("/beacon", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Forwarded-For": "203.0.113.42",
				"CF-IPCountry": "US",
				"CF-Region": "California",
				"CF-Ray": "8a1b2c3d4e5f6789-SJC",
			},
			body: JSON.stringify(beaconData),
		});

		expect(response.status).toBe(200);

		// Verify PostHog was called with the forwarded client data
		expect(posthog.capture).toHaveBeenCalledWith({
			distinctId: beaconData.uuid,
			event: "self_hosted_installation_beacon",
			properties: {
				installation: beaconData.type,
				timestamp: beaconData.timestamp,
				source: "self_hosted_api",
				version: beaconData.version,
				client_ip: "203.0.113.42",
				country: "US",
				region: "California",
				providers: [],
				providers_count: 0,
			},
		});
	});

	it("should extract GCP headers correctly", async () => {
		const beaconData = {
			uuid: "123e4567-e89b-12d3-a456-426614174000",
			type: "self-host",
			timestamp: "2024-01-01T00:00:00.000Z",
			version: "v0.0.0-unknown",
		};

		const response = await app.request("/beacon", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Forwarded-For": "198.51.100.25, 203.0.113.1",
				"X-Google-Cloud-Region": "us-central1",
				"X-Cloud-Trace-Context": "105445aa7843bc8bf206b120001000/1;o=1",
			},
			body: JSON.stringify(beaconData),
		});

		expect(response.status).toBe(200);

		// Verify PostHog was called with GCP data
		expect(posthog.capture).toHaveBeenCalledWith({
			distinctId: beaconData.uuid,
			event: "self_hosted_installation_beacon",
			properties: {
				installation: beaconData.type,
				timestamp: beaconData.timestamp,
				source: "self_hosted_api",
				version: beaconData.version,
				client_ip: "198.51.100.25", // First IP from X-Forwarded-For
				country: undefined, // GCP doesn't provide country in standard headers
				region: "us-central1",
				providers: [],
				providers_count: 0,
			},
		});
	});

	it("should extract the country from the GCP client region header", async () => {
		const beaconData = {
			uuid: "123e4567-e89b-12d3-a456-426614174000",
			type: "self-host",
			timestamp: "2024-01-01T00:00:00.000Z",
			version: "v0.0.0-unknown",
		};

		const response = await app.request("/beacon", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Forwarded-For": "198.51.100.25, 203.0.113.1",
				"X-Client-Region": "DE",
				"X-Client-City": "Stuttgart",
			},
			body: JSON.stringify(beaconData),
		});

		expect(response.status).toBe(200);

		expect(posthog.capture).toHaveBeenCalledWith({
			distinctId: beaconData.uuid,
			event: "self_hosted_installation_beacon",
			properties: {
				installation: beaconData.type,
				timestamp: beaconData.timestamp,
				source: "self_hosted_api",
				version: beaconData.version,
				client_ip: "198.51.100.25",
				country: "DE",
				region: undefined,
				providers: [],
				providers_count: 0,
			},
		});
	});

	it("should record no client IP when the header is absent", async () => {
		const beaconData = {
			uuid: "123e4567-e89b-12d3-a456-426614174000",
			type: "self-host",
			timestamp: "2024-01-01T00:00:00.000Z",
			version: "v0.0.0-unknown",
		};

		const response = await app.request("/beacon", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Real-IP": "192.0.2.123",
			},
			body: JSON.stringify(beaconData),
		});

		expect(response.status).toBe(200);

		// Only the configured header is read, so an X-Real-IP a caller happened
		// to send is ignored rather than trusted as the client address.
		expect(posthog.capture).toHaveBeenCalledWith({
			distinctId: beaconData.uuid,
			event: "self_hosted_installation_beacon",
			properties: {
				installation: beaconData.type,
				timestamp: beaconData.timestamp,
				source: "self_hosted_api",
				version: beaconData.version,
				client_ip: null,
				country: undefined,
				region: undefined,
				providers: [],
				providers_count: 0,
			},
		});
	});

	it("should track providers correctly", async () => {
		const beaconData = {
			uuid: "123e4567-e89b-12d3-a456-426614174000",
			type: "self-host",
			timestamp: "2024-01-01T00:00:00.000Z",
			version: "v0.0.0-unknown",
			providers: ["openai", "anthropic", "google-vertex"],
		};

		const response = await app.request("/beacon", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
			},
			body: JSON.stringify(beaconData),
		});

		expect(response.status).toBe(200);

		// Verify PostHog was called with providers data
		expect(posthog.capture).toHaveBeenCalledWith({
			distinctId: beaconData.uuid,
			event: "self_hosted_installation_beacon",
			properties: {
				installation: beaconData.type,
				timestamp: beaconData.timestamp,
				source: "self_hosted_api",
				version: beaconData.version,
				client_ip: null,
				country: undefined,
				region: undefined,
				providers: ["openai", "anthropic", "google-vertex"],
				providers_count: 3,
			},
		});
	});

	it("should reject invalid UUID", async () => {
		const beaconData = {
			uuid: "invalid-uuid",
			type: "self-host",
			timestamp: "2024-01-01T00:00:00.000Z",
			version: "v0.0.0-unknown",
		};

		const response = await app.request("/beacon", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
			},
			body: JSON.stringify(beaconData),
		});

		expect(response.status).toBe(400);
	});

	it("should reject invalid timestamp", async () => {
		const beaconData = {
			uuid: "123e4567-e89b-12d3-a456-426614174000",
			type: "self-host",
			timestamp: "invalid-timestamp",
		};

		const response = await app.request("/beacon", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
			},
			body: JSON.stringify(beaconData),
		});

		expect(response.status).toBe(400);
	});

	it("should reject missing fields", async () => {
		const beaconData = {
			uuid: "123e4567-e89b-12d3-a456-426614174000",
			// missing type and timestamp
		};

		const response = await app.request("/beacon", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
			},
			body: JSON.stringify(beaconData),
		});

		expect(response.status).toBe(400);
	});
});
