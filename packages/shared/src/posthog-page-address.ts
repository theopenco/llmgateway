import {
	cleanAddressesInText,
	cleanAddressReference,
	cleanParameterValue,
	isAllowedAddressParameter,
} from "./page-address.js";

import type {
	BeforeSendFn,
	CaptureResult,
	PostHog,
	PostHogConfig,
} from "posthog-js";

// Properties posthog-js fills from parameters that are not on the allowlist.
const PARAMETER_PROPERTIES = new Set(["ph_keyword", "_kx"]);

// Names whose whole value is an address, spaces included. Any other text is
// searched for addresses instead.
const ADDRESS_NAME =
	/(?:^|[^A-Za-z])(?:ur[li]|href|action|formaction|referrer|src)$|U(?:r[li]|R[LI])$/;

// What posthog-js keeps between page loads. The first is also a cookie.
const STORED_PROPERTIES = new Set([
	"$initial_person_info",
	"$client_session_props",
	"$stored_person_properties",
	"$initial_referrer_info",
	"$initial_campaign_params",
	"$referrer",
]);

function parameterName(name: string): string {
	return name.replace(/^\$(?:initial|session_entry)_/, "");
}

/**
 * `$elements_chain` writes a clicked element's attributes as `name="value"`. It
 * escapes quotes but not backslashes, so a `\"` that another attribute follows
 * ends the value. A long chain is cut off, so the last quote can be missing.
 */
function cleanElementsChain(chain: string): string {
	return chain.replace(
		/([\w-]{0,40})="((?:\\"(?!(?:attr__[\w:.@-]{1,100}|attr_id|href|nth-child|nth-of-type|text)=")|[^"])*)("|$)/g,
		(_match, name: string, value: string, end: string) =>
			`${name}="${cleanString(name, value.replaceAll('\\"', '"')).replaceAll('"', '\\"')}${end}`,
	);
}

function cleanString(name: string, value: string): string {
	if (name === "$elements_chain") {
		return cleanElementsChain(value);
	}
	if (isAllowedAddressParameter(parameterName(name))) {
		return cleanParameterValue(value);
	}
	return ADDRESS_NAME.test(name)
		? cleanAddressReference(value)
		: cleanAddressesInText(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null) {
		return false;
	}
	const prototype: unknown = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

function cleanValue(name: string, value: unknown): unknown {
	if (typeof value === "string") {
		return cleanString(name, value);
	}
	if (Array.isArray(value)) {
		return value.map((item) => cleanValue(name, item));
	}
	return isPlainObject(value) ? cleanProperties(value) : value;
}

/** Cleans every address in the properties, nested values and names included. */
export function cleanProperties(
	properties: Record<string, unknown>,
): Record<string, unknown> {
	const cleaned: Record<string, unknown> = {};
	for (const [name, value] of Object.entries(properties)) {
		if (PARAMETER_PROPERTIES.has(parameterName(name))) {
			continue;
		}
		// $heatmap_data is keyed by page address: two may now be the same page.
		const key = cleanAddressesInText(name);
		const next = cleanValue(name, value);
		const earlier = cleaned[key];
		cleaned[key] =
			Array.isArray(earlier) && Array.isArray(next)
				? [...earlier, ...next]
				: next;
	}
	return cleaned;
}

export const cleanEvent = (event: CaptureResult): CaptureResult => ({
	...event,
	properties: cleanProperties(event.properties),
	...(event.$set && { $set: cleanProperties(event.$set) }),
	...(event.$set_once && { $set_once: cleanProperties(event.$set_once) }),
});

/** The /flags request sends the initial properties without before_send. */
function cleanInitialProperties(posthog: PostHog) {
	const store = posthog.persistence;
	if (store) {
		const read = store.get_initial_props.bind(store);
		store.get_initial_props = () => cleanProperties(read());
	}
}

function cleanStoredProperties(posthog: PostHog) {
	for (const store of [posthog.persistence, posthog.sessionPersistence]) {
		for (const [name, value] of Object.entries<unknown>(store?.props ?? {})) {
			if (PARAMETER_PROPERTIES.has(name)) {
				store?.unregister(name);
			} else if (
				STORED_PROPERTIES.has(name) ||
				isAllowedAddressParameter(name)
			) {
				const cleaned = cleanValue(name, value);
				if (JSON.stringify(cleaned) !== JSON.stringify(value)) {
					store?.register({ [name]: cleaned });
				}
			}
		}
	}
}

/**
 * Limits every address PostHog receives to its path and campaign parameters.
 * All apps start PostHog with this.
 */
export function withCleanAddresses(
	config: Partial<PostHogConfig>,
): Partial<PostHogConfig> {
	let client: PostHog | undefined;
	const clean: BeforeSendFn = (event) => {
		// Capturing an event stores the page's address before this runs.
		if (client) {
			cleanStoredProperties(client);
		}
		return event && cleanEvent(event);
	};
	return {
		// Neither is in use. Both send the full address outside before_send, or
		// compressed where it cannot be cleaned.
		disable_session_recording: true,
		disable_conversations: true,
		...config,
		before_send: [config.before_send ?? [], clean].flat(),
		loaded: (posthog) => {
			// The published callback type omits the stores.
			const started = posthog as PostHog;
			client = started;
			cleanInitialProperties(started);
			cleanStoredProperties(started);
			// A new session stores the page's address, also without an event.
			started.onSessionId(() => cleanStoredProperties(started));
			config.loaded?.(posthog);
		},
	};
}
