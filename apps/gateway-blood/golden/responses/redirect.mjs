// Loaded into the private TypeScript gateway: calls that would leave this machine go to the scripted
// provider instead, with the host they were meant for in front of the path.
const upstream = `http://127.0.0.1:${process.env.UPSTREAM_PORT}`;
const send = globalThis.fetch;

globalThis.fetch = async (input, init) => {
	const url = new URL(input instanceof Request ? input.url : input);
	if (url.hostname === "127.0.0.1") {
		return await send(input, init);
	}
	const { dispatcher: _, ...rest } = init ?? {};
	return await send(
		`${upstream}/${url.host}${url.pathname}${url.search}`,
		rest,
	);
};
