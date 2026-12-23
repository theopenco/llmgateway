import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";

import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import {
	hashVideo,
	MAX_CONCURRENT_VIDEO_DOWNLOADS,
	VideoTooLargeError,
	withDownloadSlot,
} from "./video-hash.js";

import type { AddressInfo } from "node:net";

// Random bytes stand in for videos.
const FILE = randomBytes(3_000_007);
const digest = (name: string) => createHash(name).update(FILE).digest("hex");
const EXPECTED = {
	sha256: digest("sha256"),
	sha1: digest("sha1"),
	md5: digest("md5"),
	bytes: FILE.length,
	mimeType: "video/mp4",
};
const soon = () => AbortSignal.timeout(10_000);

let server: Server;
let origin: string;
let open = 0;
let maxOpen = 0;

beforeAll(async () => {
	server = createServer((req, res) => {
		if (req.url === "/stall.mp4") {
			res.writeHead(200, { "content-type": "video/mp4" });
			res.write(FILE.subarray(0, 1000));
			return;
		}
		if (req.url === "/redirect.mp4") {
			res.writeHead(302, { location: "/video.mp4" }).end();
			return;
		}
		if (req.url === "/missing.mp4") {
			res.writeHead(404).end();
			return;
		}
		open++;
		maxOpen = Math.max(maxOpen, open);
		// Without a length, only the bytes read count.
		res.writeHead(200, {
			"content-type": "video/mp4; codecs=avc1",
			...(req.url === "/chunked.mp4" ? {} : { "content-length": FILE.length }),
		});
		setTimeout(() => {
			open--;
			res.end(FILE);
		}, 30);
	});
	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", resolve);
	});
	origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
	server.closeAllConnections();
	server.close();
});

afterEach(() => vi.unstubAllEnvs());

describe("hashVideo", () => {
	test("hashes a base64 video in slices like the whole file", async () => {
		const base64 = FILE.toString("base64");
		const url = `data:video/mp4;base64,${base64}`;
		expect(await hashVideo({ index: 0, url }, soon())).toEqual(EXPECTED);
		// Line breaks shift the 4-character groups across slices.
		const wrapped = `data:video/mp4;base64,${base64.replace(/(.{76})/g, "$1\n")}`;
		expect(await hashVideo({ index: 0, url: wrapped }, soon())).toEqual(
			EXPECTED,
		);
	});

	test("hashes a linked video as it streams, paused or not", async () => {
		vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "true");
		for (const path of ["/video.mp4", "/chunked.mp4"]) {
			for (const background of [false, true]) {
				expect(
					await hashVideo({ index: 0, url: `${origin}${path}` }, soon(), {
						background,
					}),
				).toEqual(EXPECTED);
			}
		}
	});

	test("stops at the size limit, declared or not", async () => {
		vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "true");
		const urls = [
			`${origin}/video.mp4`,
			`${origin}/chunked.mp4`,
			`data:video/mp4;base64,${FILE.toString("base64")}`,
		];
		for (const url of urls) {
			await expect(
				hashVideo({ index: 0, url }, soon(), { maxBytes: FILE.length - 1 }),
			).rejects.toBeInstanceOf(VideoTooLargeError);
		}
	});

	test("a stalled body ends at the deadline; errors and redirects fail", async () => {
		vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "true");
		await expect(
			hashVideo(
				{ index: 0, url: `${origin}/stall.mp4` },
				AbortSignal.timeout(100),
			),
		).rejects.toThrow();
		for (const path of ["/missing.mp4", "/redirect.mp4"]) {
			await expect(
				hashVideo({ index: 0, url: `${origin}${path}` }, soon()),
			).rejects.toThrow();
		}
	});

	test("the deadline ends the wait for an opener and drops a late response", async () => {
		const cancel = vi.fn();
		let respond = (_response: Response) => {};
		const opening = new Promise<Response>((resolve) => {
			respond = resolve;
		});
		await expect(
			hashVideo(
				{ index: 0, open: async () => await opening },
				AbortSignal.timeout(50),
			),
		).rejects.toThrow();
		respond(new Response(new ReadableStream({ cancel })));
		await vi.waitFor(() => expect(cancel).toHaveBeenCalled());
	});

	test("never fetches an internal address", async () => {
		vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "false");
		await expect(
			hashVideo({ index: 0, url: `${origin}/video.mp4` }, soon()),
		).rejects.toThrow();
		expect(open).toBe(0);
	});

	test("hashes a body that arrives in one piece a slice at a time", async () => {
		const megabytes = 16;
		const body = Buffer.alloc(megabytes * 1024 * 1024, 7);
		for (const background of [false, true]) {
			let turns = 0;
			let running = true;
			const count = () => {
				turns++;
				if (running) {
					setImmediate(count);
				}
			};
			setImmediate(count);
			const { md5 } = await hashVideo(
				{
					index: 0,
					open: async () => await Promise.resolve(new Response(body)),
				},
				soon(),
				{ background },
			);
			running = false;
			expect(md5).toBe(createHash("md5").update(body).digest("hex"));
			// The event loop turned between slices.
			expect(turns).toBeGreaterThanOrEqual(megabytes - 1);
		}
	});

	test("bounds concurrent downloads in the shared slots", async () => {
		vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "true");
		maxOpen = 0;
		const all = await Promise.all(
			Array.from(
				{ length: MAX_CONCURRENT_VIDEO_DOWNLOADS * 3 },
				async () =>
					await withDownloadSlot(
						soon(),
						async () =>
							await hashVideo({ index: 0, url: `${origin}/video.mp4` }, soon()),
					),
			),
		);
		expect(all.every(({ md5 }) => md5 === EXPECTED.md5)).toBe(true);
		expect(maxOpen).toBeLessThanOrEqual(MAX_CONCURRENT_VIDEO_DOWNLOADS);
	});
});
