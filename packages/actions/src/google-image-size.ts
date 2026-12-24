/** Our name for the smallest Gemini image size, and Google's. */
const HALF_K = "0.5K";
const GOOGLE_HALF_K = "512";

const GOOGLE_IMAGE_PROVIDERS: ReadonlySet<string> = new Set([
	"google-ai-studio",
	"google-vertex",
	"quartz",
]);

/** The size name Google's API takes. */
export function toGoogleImageSize(size: string): string {
	return size === HALF_K ? GOOGLE_HALF_K : size;
}

/** Our name for a size a caller may send under Google's name. */
export function fromGoogleImageSize(size: string): string {
	return size === GOOGLE_HALF_K ? HALF_K : size;
}

/** Our name for a requested size; other providers' sizes stay as sent. */
export function canonicalImageSize(size: string, provider: string): string {
	return GOOGLE_IMAGE_PROVIDERS.has(provider)
		? fromGoogleImageSize(size)
		: size;
}
