import {
	cleanAddressReference,
	cleanPageAddress,
} from "@llmgateway/shared/page-address";

declare global {
	interface Window {
		dataLayer?: unknown[];
		gtag?: (
			command: "config" | "event" | "js" | "set",
			...args: unknown[]
		) => void;
	}
}

let currentPage = "";

/**
 * Google's automatic events (history changes, outbound links, downloads, forms)
 * pass through the data layer as `gtm.*` entries whose addresses win over ours.
 * Google reads the same object after this, so change it in place: clean its
 * addresses, and take the event out of a history change, because
 * `updateGoogleTagPage` sends that page view. So it does not matter whether
 * history page views are switched on in Google Analytics.
 */
function cleanAutomaticEvent(entry: unknown) {
	if (typeof entry !== "object" || entry === null) {
		return;
	}
	const fields = entry as Record<string, unknown>;
	for (const [name, value] of Object.entries(fields)) {
		if (typeof value === "string" && /^gtm\..*url$/i.test(name)) {
			fields[name] = cleanAddressReference(value);
		}
	}
	if (fields.event === "gtm.historyChange-v2") {
		delete fields.event;
	}
}

/** Starts the tags with the page's path and campaign parameters only. */
export function startGoogleTag(tagIds: string[]): void {
	if (window.gtag) {
		return;
	}
	const dataLayer: unknown[] = (window.dataLayer ??= []);
	const push = dataLayer.push.bind(dataLayer);
	dataLayer.push = (...entries) => {
		entries.forEach(cleanAutomaticEvent);
		return push(...entries);
	};
	// The tag only accepts the function's own `arguments` object.
	window.gtag = function gtag() {
		// eslint-disable-next-line prefer-rest-params
		window.dataLayer?.push(arguments);
	};
	currentPage = cleanPageAddress(window.location.href);
	window.gtag("js", new Date());
	// Before `config`, which sends the first page view. `set` also reaches
	// destinations that are linked in Google and not configured here.
	window.gtag("set", {
		page_location: currentPage,
		page_referrer: cleanPageAddress(document.referrer),
	});
	for (const id of tagIds) {
		window.gtag("config", id);
	}
}

/** Moves later events to the page now shown; a new path is a page view. */
export function updateGoogleTagPage(): void {
	const page = cleanPageAddress(window.location.href);
	if (!window.gtag || page === currentPage) {
		return;
	}
	if (page.split("?")[0] === currentPage.split("?")[0]) {
		window.gtag("set", { page_location: page });
	} else {
		window.gtag("set", { page_location: page, page_referrer: currentPage });
		window.gtag("event", "page_view");
	}
	currentPage = page;
}

export interface SignupConversionOptions {
	email: string;
	method: string;
	sendTo?: string;
}

export function trackSignupConversion({
	email,
	method,
	sendTo,
}: SignupConversionOptions): void {
	if (typeof window === "undefined" || typeof window.gtag !== "function") {
		return;
	}
	window.gtag("set", "user_data", { email });
	window.gtag("event", "sign_up", { method });
	if (sendTo) {
		window.gtag("event", "conversion", { send_to: sendTo });
	}
}

export interface PurchaseConversionOptions {
	email: string;
	value?: number;
	currency?: string;
	transactionId?: string;
	sendTo?: string;
}

export function trackPurchaseConversion({
	email,
	value,
	currency = "USD",
	transactionId,
	sendTo,
}: PurchaseConversionOptions): void {
	if (typeof window === "undefined" || typeof window.gtag !== "function") {
		return;
	}
	window.gtag("set", "user_data", { email });
	window.gtag("event", "purchase", {
		value,
		currency,
		transaction_id: transactionId,
	});
	if (sendTo) {
		window.gtag("event", "conversion", {
			send_to: sendTo,
			value,
			currency,
			transaction_id: transactionId,
		});
	}
}
