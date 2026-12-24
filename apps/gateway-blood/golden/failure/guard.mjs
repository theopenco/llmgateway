// Loaded into the private TypeScript gateway: some providers ignore their base URL variable, and no
// call of a test may leave this machine.
const send = globalThis.fetch;
const allowed = new Set(process.env.GUARD_HOSTS.split(","));

globalThis.fetch = async (input, init) => {
	const { hostname } = new URL(input instanceof Request ? input.url : input);
	if (!allowed.has(hostname)) {
		throw new Error(`the test tried to call ${hostname}`);
	}
	return await send(input, init);
};
