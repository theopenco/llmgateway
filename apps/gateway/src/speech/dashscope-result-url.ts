/**
 * DashScope returns synthesized-audio URLs on its Alibaba Cloud OSS buckets
 * with an `http://` scheme. The same signed URL is served over https, which the
 * provider-URL guard requires, so upgrade the scheme for OSS hosts only.
 */
export function toHttpsDashScopeResultUrl(url: string): string {
	if (!URL.canParse(url)) {
		return url;
	}
	const parsed = new URL(url);
	if (
		parsed.protocol === "http:" &&
		parsed.hostname.endsWith(".aliyuncs.com")
	) {
		parsed.protocol = "https:";
		return parsed.toString();
	}
	return url;
}
