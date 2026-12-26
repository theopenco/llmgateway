import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const mockGetSignedUrl = vi.fn();
const mockRequest = vi.fn();
const mockFile = vi.fn(() => ({
	getSignedUrl: mockGetSignedUrl,
}));
const mockBucket = vi.fn(() => ({
	file: mockFile,
}));
const storageConstructor = vi.fn(function MockStorage() {
	return {
		bucket: mockBucket,
		apiEndpoint: "https://storage.example",
		authClient: { request: mockRequest },
	};
});

vi.mock("@google-cloud/storage", () => ({
	Storage: storageConstructor,
}));

const originalGoogleCloudProject = process.env.GOOGLE_CLOUD_PROJECT;
const originalNodeEnv = process.env.NODE_ENV;

async function loadGcsModule() {
	vi.resetModules();
	return await import("./gcs.js");
}

beforeEach(() => {
	vi.clearAllMocks();
	mockGetSignedUrl.mockResolvedValue(["https://signed.example/video.mp4"]);
	process.env.NODE_ENV = "production";
	delete process.env.GOOGLE_CLOUD_PROJECT;
});

afterEach(() => {
	if (originalGoogleCloudProject === undefined) {
		delete process.env.GOOGLE_CLOUD_PROJECT;
	} else {
		process.env.GOOGLE_CLOUD_PROJECT = originalGoogleCloudProject;
	}

	if (originalNodeEnv === undefined) {
		delete process.env.NODE_ENV;
	} else {
		process.env.NODE_ENV = originalNodeEnv;
	}
});

describe("createSignedGcsReadUrl", () => {
	test("uses GOOGLE_CLOUD_PROJECT for the storage client", async () => {
		process.env.GOOGLE_CLOUD_PROJECT = "runtime-project";
		const { createSignedGcsReadUrl } = await loadGcsModule();

		const signedUrl = await createSignedGcsReadUrl(
			"gs://bucket/path/video.mp4",
		);

		expect(signedUrl).toBe("https://signed.example/video.mp4");
		expect(storageConstructor).toHaveBeenCalledWith({
			projectId: "runtime-project",
		});
	});

	test("does not override the storage project when GOOGLE_CLOUD_PROJECT is unset", async () => {
		const { createSignedGcsReadUrl } = await loadGcsModule();

		const signedUrl = await createSignedGcsReadUrl(
			"gs://bucket/path/video.mp4",
		);

		expect(signedUrl).toBe("https://signed.example/video.mp4");
		expect(storageConstructor).toHaveBeenCalledWith();
	});
});

describe("object requests", () => {
	const options = { timeoutMs: 1_000 };

	test("writes with the object name as a parameter", async () => {
		mockRequest.mockResolvedValue({ data: {} });
		const { writeGcsObject } = await loadGcsModule();
		const data = Buffer.from("content");
		await writeGcsObject("bucket", "a/b", data, options);
		expect(mockRequest).toHaveBeenCalledWith(
			expect.objectContaining({
				url: "https://storage.example/upload/storage/v1/b/bucket/o",
				method: "POST",
				params: { uploadType: "media", name: "a/b" },
				data,
			}),
		);
	});

	test("reads content, and null for a missing object", async () => {
		const { readGcsObject } = await loadGcsModule();
		mockRequest.mockResolvedValue({
			data: new Uint8Array([104, 105]).buffer,
		});
		const content = await readGcsObject("bucket", "a/b", options);
		expect(content?.toString()).toBe("hi");
		expect(mockRequest.mock.calls[0]![0].url).toBe(
			"https://storage.example/storage/v1/b/bucket/o/a%2Fb",
		);
		mockRequest.mockRejectedValue({ response: { status: 404 } });
		expect(await readGcsObject("bucket", "a/b", options)).toBeNull();
	});

	test("fails without the request in the error", async () => {
		const { writeGcsObject } = await loadGcsModule();
		mockRequest.mockRejectedValue(
			Object.assign(new Error("private content"), {
				config: { data: "private content" },
				response: { status: 503 },
			}),
		);
		const error: unknown = await writeGcsObject(
			"bucket",
			"a/b",
			Buffer.from("private content"),
			options,
		).catch((caught: unknown) => caught);
		expect(error).toMatchObject({
			message: "Cloud Storage request failed (503)",
			status: 503,
		});
		expect(JSON.stringify(error)).not.toContain("private");
	});

	test("aborts a request that stalls", async () => {
		const { writeGcsObject, readGcsObject } = await loadGcsModule();
		mockRequest.mockImplementation(() => new Promise(() => {}));
		await expect(
			writeGcsObject("bucket", "a/b", Buffer.from("x"), { timeoutMs: 20 }),
		).rejects.toThrow("timed out");
		await expect(
			readGcsObject("bucket", "a/b", { timeoutMs: 20 }),
		).rejects.toThrow("timed out");
		for (const [request] of mockRequest.mock.calls) {
			expect(request.signal.aborted).toBe(true);
		}
	});

	test("deletes a folder page by page, and nothing but a folder", async () => {
		const { deleteGcsPrefix } = await loadGcsModule();
		const deleted: string[] = [];
		mockRequest.mockImplementation(
			async (request: {
				method: string;
				url: string;
				params: Record<string, string>;
			}) => {
				if (request.method === "DELETE") {
					deleted.push(decodeURIComponent(request.url.split("/o/")[1]!));
					return { data: "" };
				}
				expect(request.params.prefix).toBe("responses/one/");
				return request.params.pageToken
					? { data: { items: [{ name: "responses/one/2" }] } }
					: {
							data: {
								items: [{ name: "responses/one/1" }],
								nextPageToken: "next",
							},
						};
			},
		);
		await deleteGcsPrefix("bucket", "responses/one/", options);
		expect(deleted).toEqual(["responses/one/1", "responses/one/2"]);
		deleted.length = 0;
		const shouldContinue = vi
			.fn()
			.mockResolvedValueOnce(true)
			.mockResolvedValue(false);
		expect(
			await deleteGcsPrefix("bucket", "responses/one/", {
				...options,
				shouldContinue,
			}),
		).toBe(false);
		expect(deleted).toEqual(["responses/one/1"]);
		mockRequest.mockClear();
		for (const prefix of ["", "/", "responses/one", "responses//"]) {
			await expect(
				deleteGcsPrefix("bucket", prefix, options),
			).rejects.toThrow();
		}
		expect(mockRequest).not.toHaveBeenCalled();
	});
});
