// Loaded into the private TypeScript gateway: sends calls for the providers under test to the fake
// upstream, because most of them have no base URL variable. The real origin travels in a header.
const origins = new Set(process.env.PROBE_ORIGINS.split(","));
const upstream = `http://127.0.0.1:${process.env.UPSTREAM_PORT}`;
const send = globalThis.fetch;

globalThis.fetch = async (input, init) => {
	const url = new URL(input instanceof Request ? input.url : input);
	if (!origins.has(url.origin)) {
		return await send(input, init);
	}
	const headers = new Headers(init?.headers);
	headers.set("x-probe-origin", url.origin);
	return await send(`${upstream}${url.pathname}${url.search}`, {
		...init,
		headers,
	});
};
