// Loaded into the TypeScript gateway: what it wants from the outside goes through the relay of the test's process.
const relay = process.env.CONFORMANCE_RELAY;
const outside = globalThis.fetch;
globalThis.fetch = async (input, init) => {
	const url = input instanceof Request ? input.url : String(input);
	const { dispatcher: _dispatcher, ...rest } = init ?? {};
	const through = `${relay}/${encodeURIComponent(url)}`;
	return await outside(
		input instanceof Request ? new Request(through, input) : through,
		rest,
	);
};
