import { models, type ProviderModelMapping } from "@llmgateway/models";

/** Our name for the smallest Gemini image size, and Google's. */
const HALF_K = "0.5K";
const GOOGLE_HALF_K = "512";

/** The size name Google's API takes. */
export function toGoogleImageSize(size: string): string {
	return size === HALF_K ? GOOGLE_HALF_K : size;
}

/** Our name for a size a caller may send under Google's name. */
export function fromGoogleImageSize(size: string): string {
	return size === GOOGLE_HALF_K ? HALF_K : size;
}

/** Our name for a requested size on mappings that have it, else as sent. */
export function canonicalImageSize(
	size: string,
	provider: string,
	externalId: string | undefined,
): string {
	const name = fromGoogleImageSize(size);
	const isOffered = models.some((model) =>
		(model.providers as readonly ProviderModelMapping[]).some(
			(mapping) =>
				mapping.providerId === provider &&
				mapping.externalId === externalId &&
				mapping.supportedImageResolutions?.includes(name),
		),
	);
	return isOffered ? name : size;
}
