export function decodeBase64(data: string | undefined): Buffer | undefined {
	if (!data) {
		return undefined;
	}
	const decoded = Buffer.from(data, "base64");
	const padded = data.endsWith("=")
		? data
		: data.padEnd(Math.ceil(data.length / 4) * 4, "=");
	return decoded.length > 0 && decoded.toString("base64") === padded
		? decoded
		: undefined;
}
