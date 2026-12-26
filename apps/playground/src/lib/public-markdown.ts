import { defaultRehypePlugins } from "streamdown";

import type { Element, ElementContent, Root } from "hast";

const OWN_SITE = "https://own.invalid";

/** The address of an image that would load from another site. */
function getRemoteUrl(src: unknown): URL | null {
	try {
		const url = new URL(String(src), OWN_SITE);
		return url.origin === OWN_SITE ? null : url;
	} catch {
		return null;
	}
}

function toLink(url: URL, label: string): ElementContent {
	return {
		type: "element",
		tagName: "a",
		properties: { href: url.href },
		children: [{ type: "text", value: `${label} (${url.host})` }],
	};
}

function replaceImages(parent: Root | Element, inLink = false) {
	parent.children.forEach((node, index) => {
		if (node.type !== "element") {
			return;
		}
		const { src, alt } = node.properties;
		// `<source>` names more addresses for the image beside it.
		delete node.properties.srcSet;
		const url = node.tagName === "img" && src ? getRemoteUrl(src) : null;
		if (!url) {
			replaceImages(node, inLink || node.tagName === "a");
			return;
		}
		const label = alt ? `Image: ${String(alt)}` : "Image";
		parent.children[index] = inLink
			? { type: "text", value: label }
			: toLink(url, label);
	});
}

/**
 * For Markdown that anyone may have published. They pick the addresses of its
 * images, and loading one tells its server who is reading, so images from other
 * sites become links.
 */
export const publicRehypePlugins = [
	...Object.values(defaultRehypePlugins),
	() => (tree: Root) => replaceImages(tree),
];
