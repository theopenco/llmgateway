// Loaded into the private TypeScript gateway of capture-ends.mjs: sends every call that would leave
// this machine to the scripted provider, whatever its host.
const send = globalThis.fetch;

globalThis.fetch = async (input, init) => {
	const url = new URL(input instanceof Request ? input.url : input);
	if (url.hostname === "127.0.0.1") {
		return await send(input, init);
	}
	const { dispatcher: _, ...rest } = init ?? {};
	return await send(
		`http://127.0.0.1:${process.env.UPSTREAM_PORT}${url.pathname}${url.search}`,
		rest,
	);
};
