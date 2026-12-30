import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { initPostHog } from "./posthog-lazy.js";
import { withCleanAddresses } from "./posthog-page-address.js";

import type { CaptureResult, PostHog } from "posthog-js";

const SHARE = "https://app.example/share";
const PAGE = `${SHARE}/[value]`;
const CLICK_IDS =
	"gclid=click&gclsrc=c1&dclid=c2&igshid=c3&mc_cid=c4&rdt_cid=c5&epik=c6&qclid=c7&sccid=c8&irclid=c9";
const DIRTY = `${SHARE}/MARKER?x=MARKER&utm_source=news&${CLICK_IDS}&_kx=MARKER#MARKER`;
const CLEAN = `${PAGE}?utm_source=news&${CLICK_IDS}`;
const REFERRER = "https://www.google.com/search?q=MARKER";
const STORE = "ph_phc_test_posthog";

const requests: { url: string; body: string }[] = [];
let cookie = "";

function storage() {
	const items = new Map<string, string>();
	return {
		getItem: (name: string) => items.get(name) ?? null,
		setItem: (name: string, value: string) => void items.set(name, value),
		removeItem: (name: string) => void items.delete(name),
		dump: () => decodeURIComponent(JSON.stringify([...items])),
	};
}

/** Just enough of a browser for posthog-js to start, capture and send. */
function stubBrowser() {
	const location = new URL(DIRTY);
	const listeners = {
		addEventListener: () => undefined,
		removeEventListener: () => undefined,
	};
	const browser: Record<string, unknown> = {
		...listeners,
		location,
		screen: { width: 1, height: 1 },
		history: { pushState: () => undefined, replaceState: () => undefined },
		localStorage: storage(),
		sessionStorage: storage(),
		navigator: {
			userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0 Safari/537.36",
			vendor: "",
			language: "en",
			onLine: true,
		},
		document: {
			...listeners,
			URL: location.href,
			location,
			referrer: REFERRER,
			title: "Page",
			body: {},
			documentElement: {},
			visibilityState: "visible",
			createElement: () => ({}),
			querySelectorAll: () => [],
			get cookie() {
				return cookie;
			},
			set cookie(value: string) {
				if (value.startsWith(STORE)) {
					cookie = value.split(";")[0];
				}
			},
		},
		fetch: async (url: string, init?: RequestInit) => {
			requests.push({ url, body: String(init?.body) });
			return new Response("{}");
		},
	};
	browser.window = browser;
	browser.self = browser;
	for (const [name, value] of Object.entries(browser)) {
		vi.stubGlobal(name, value);
	}
	return browser as {
		localStorage: ReturnType<typeof storage>;
		sessionStorage: ReturnType<typeof storage>;
	};
}

describe("PostHog page addresses", () => {
	let posthog: PostHog;
	let browser: ReturnType<typeof stubBrowser>;
	const ownBeforeSend = vi.fn((event: CaptureResult | null) => event);
	const ownLoaded = vi.fn();

	beforeAll(async () => {
		browser = stubBrowser();
		// Left by an earlier visit.
		browser.localStorage.setItem(
			STORE,
			JSON.stringify({
				distinct_id: "visitor",
				$initial_person_info: { r: `${SHARE}/MARKER`, u: DIRTY },
				$stored_person_properties: { first_page: DIRTY },
			}),
		);
		posthog = await initPostHog("phc_test", {
			api_host: "https://ingest.example",
			capture_pageview: false,
			disable_compression: true,
			request_batching: false,
			before_send: ownBeforeSend,
			loaded: ownLoaded,
		});
	});

	afterAll(() => {
		vi.unstubAllGlobals();
	});

	function capture(event: string, properties?: Record<string, unknown>) {
		const result = posthog.capture(event, properties);
		if (!result) {
			throw new Error(`${event} was not captured`);
		}
		expect(JSON.stringify(result)).not.toContain("MARKER");
		return result;
	}

	function stored() {
		return [
			decodeURIComponent(cookie),
			browser.localStorage.dump(),
			browser.sessionStorage.dump(),
		].join("\n");
	}

	it("cleans what an earlier visit stored before anything is sent", () => {
		expect(posthog.persistence?.props.$initial_person_info).toEqual({
			r: PAGE,
			u: CLEAN,
		});
		expect(browser.localStorage.dump()).not.toContain("MARKER");
		expect(decodeURIComponent(cookie)).not.toContain("MARKER");
	});

	it("sends a page view with the path and campaign", () => {
		const { properties } = capture("$pageview");
		expect(properties).toMatchObject({
			$current_url: CLEAN,
			$pathname: "/share/[value]",
			$host: "app.example",
			$referrer: "https://www.google.com/search",
			$search_engine: "google",
			$session_entry_url: CLEAN,
			$session_entry_utm_source: "news",
			$session_entry_gclid: "click",
			utm_source: "news",
			gclid: "click",
			dclid: "c2",
			$session_entry_dclid: "c2",
		});
		expect(properties).not.toHaveProperty("ph_keyword");
		expect(properties).not.toHaveProperty("_kx");
		expect(stored()).toContain(CLEAN);
		expect(stored()).not.toContain("MARKER");
	});

	it("cleans an autocaptured click", () => {
		const { properties } = capture("$autocapture", {
			$event_type: "click",
			$external_click_url: "https://other.example/b?x=one MARKER",
			$el_text: 'Open "it" at /b?x=MARKER',
			$elements: [
				{ tag_name: "a", attr__href: "?x=MARKER", nth_child: 1 },
				{ tag_name: "a", attr__href: "/share/MARKER" },
				{ tag_name: "form", attr__action: "/c?x=one MARKER&ref=friend" },
			],
			$elements_chain:
				'a.link:attr__class="link"attr__href="/b?x=\\"one\\" MARKER;y=MARKER"attr__title="Open \\"it\\""href="/b?x=\\"one\\" MARKER;y=MARKER"nth-child="1"nth-of-type="1"text="Open \\"it\\"";form:attr__action="/c?x=MARKER&ref=friend"nth-child="2"nth-of-type="1"',
		});
		expect(properties).toMatchObject({
			$external_click_url: "https://other.example/b",
			$elements: [
				{ tag_name: "a", attr__href: "", nth_child: 1 },
				{ tag_name: "a", attr__href: "/share/[value]" },
				{ tag_name: "form", attr__action: "/c?ref=friend" },
			],
			$elements_chain:
				'a.link:attr__class="link"attr__href="/b"attr__title="Open \\"it\\""href="/b"nth-child="1"nth-of-type="1"text="Open \\"it\\"";form:attr__action="/c?ref=friend"nth-child="2"nth-of-type="1"',
		});
	});

	it.each([
		["an escaped quote before ;", 'a:href="/b?x=\\";MARKER"', 'a:href="/b"'],
		["a cut-off value", 'a:attr__href="/b?x=MARKER', 'a:attr__href="/b'],
		[
			"a value that ends in a backslash",
			'a:attr__alt="c\\"attr__href="?x=MARKER"text="d"',
			'a:attr__alt="c\\"attr__href=""text="d"',
		],
		[
			"a path value",
			'a:attr__href="/share/MARKER"href="/share/MARKER"',
			'a:attr__href="/share/[value]"href="/share/[value]"',
		],
		[
			"another attribute",
			'a:attr__data-to="b?x=MARKER"',
			'a:attr__data-to="b"',
		],
	])("cleans an element chain with %s", (_name, chain, expected) => {
		expect(
			capture("$autocapture", { $elements_chain: chain }).properties
				.$elements_chain,
		).toBe(expected);
	});

	it.each(["attr__", 'href="x', 'text="/?', '\\"'])(
		"stays fast on an element chain of repeated %j",
		(part) => {
			const chain = part.repeat(65_535 / part.length);
			const start = performance.now();
			capture("$autocapture", { $elements_chain: chain });
			expect(performance.now() - start).toBeLessThan(150);
		},
	);

	it("leaves values alone whose name only ends like an address", () => {
		const properties = { transaction: "tx#99", interaction: "a?b" };
		expect(capture("custom", properties).properties).toMatchObject(properties);
	});

	it("cleans web vitals, exceptions, heatmaps and page leaves", () => {
		expect(
			capture("$web_vitals", {
				$web_vitals_LCP_value: 12,
				$web_vitals_LCP_event: {
					$current_url: DIRTY,
					value: 12,
					attribution: { url: DIRTY, target: "main>img" },
				},
			}).properties.$web_vitals_LCP_event,
		).toEqual({
			$current_url: CLEAN,
			value: 12,
			attribution: { url: CLEAN, target: "main>img" },
		});

		expect(
			capture("$exception", {
				$exception_list: [
					{
						value: `Failed to fetch ${DIRTY}`,
						stacktrace: {
							frames: [{ filename: "https://app.example/a.js?x=MARKER" }],
						},
					},
				],
			}).properties.$exception_list,
		).toEqual([
			{
				value: `Failed to fetch ${CLEAN}`,
				stacktrace: { frames: [{ filename: "https://app.example/a.js" }] },
			},
		]);

		expect(
			capture("$$heatmap", {
				$heatmap_data: {
					[DIRTY]: [{ x: 1 }],
					[DIRTY.replace("MARKER", "OTHER")]: [{ x: 2 }],
				},
			}).properties.$heatmap_data,
		).toEqual({ [CLEAN]: [{ x: 1 }, { x: 2 }] });

		capture("$pageleave");
	});

	it("cleans person properties in events, in /flags and in storage", async () => {
		const event = capture("$set", {
			$set: { last_page: DIRTY },
			$set_once: { first_page: DIRTY },
		});
		expect(event.properties.$set).toEqual({ last_page: CLEAN });
		expect(event.properties.$set_once).toEqual({ first_page: CLEAN });

		posthog.identify("user", { name: "Test" }, { landing_page: DIRTY });
		await vi.waitFor(() => {
			expect(requests.some(({ url }) => url.includes("/flags/"))).toBe(true);
		});
		const identify = requests.find(({ body }) => body.includes("$identify"));
		expect(JSON.parse(identify?.body ?? "{}").$set_once).toMatchObject({
			$initial_current_url: CLEAN,
			$initial_utm_source: "news",
			landing_page: CLEAN,
		});
		const flags = requests.find(({ url }) => url.includes("/flags/"));
		const sent = new URLSearchParams(flags?.body).get("data") ?? flags?.body;
		expect(JSON.parse(sent ?? "{}").person_properties).toMatchObject({
			$initial_current_url: CLEAN,
			$initial_utm_source: "news",
			$initial_irclid: "c9",
		});
	});

	it("cleans what a new session stores before its first event", () => {
		posthog.sessionManager?.resetSessionId();
		posthog.sessionManager?.checkAndGetSessionAndWindowId(false);
		expect(posthog.persistence?.props.$client_session_props).toMatchObject({
			props: { u: CLEAN },
		});
		expect(stored()).not.toContain("MARKER");
	});

	it("stays clean after a reset stores the page again", () => {
		posthog.reset();
		capture("$pageview");
		expect(stored()).toContain(CLEAN);
		expect(stored()).not.toContain("MARKER");
	});

	it("sends nothing unclean", () => {
		expect(requests.length).toBeGreaterThan(5);
		expect(JSON.stringify(requests)).not.toContain("MARKER");
	});

	it("keeps session recording off, whatever the project settings say", () => {
		expect(posthog.config.disable_session_recording).toBe(true);
	});

	it("keeps the app's own hooks", () => {
		expect(ownLoaded).toHaveBeenCalledOnce();
		expect(ownBeforeSend).toHaveBeenCalled();
	});
});

it("leaves dropped events dropped", () => {
	const hooks = [withCleanAddresses({}).before_send].flat();
	expect(hooks.map((hook) => hook?.(null))).toEqual([null]);
});
