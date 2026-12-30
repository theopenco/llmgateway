import { steadyFetch } from "@/api/steady-fetch";

const restarting = () =>
	new Response("upstream connect error", {
		status: 503,
		headers: { "Content-Type": "text/plain" },
	});
const post = (signal?: AbortSignal) =>
	new Request("https://example.test/chats", {
		method: "POST",
		body: '{"title":"Hello"}',
		signal,
	});

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

test("sends the same body again while the servers restart", async () => {
	const bodies: string[] = [];
	const answers = [restarting(), restarting(), new Response("{}")];
	const result = steadyFetch(async (request) => {
		bodies.push(await request.text());
		return answers[bodies.length - 1];
	})(post());
	await jest.advanceTimersByTimeAsync(2_000);
	expect((await result).status).toBe(200);
	expect(bodies).toEqual(Array(3).fill('{"title":"Hello"}'));
});

test("gives up after four tries and hands back the 503", async () => {
	const send = jest.fn(async () => restarting());
	const result = steadyFetch(send)(post());
	await jest.advanceTimersByTimeAsync(10_000);
	expect((await result).status).toBe(503);
	expect(send).toHaveBeenCalledTimes(4);
});

test("does not repeat a refusal our own server wrote", async () => {
	const refusal = new Response('{"message":"Not set up yet"}', {
		status: 503,
		headers: { "Content-Type": "application/json" },
	});
	const send = jest.fn(async () => refusal);
	expect(await steadyFetch(send)(post())).toBe(refusal);
	expect(send).toHaveBeenCalledTimes(1);
});

test("stops trying once the person stops the request", async () => {
	const controller = new AbortController();
	const send = jest.fn(async () => restarting());
	const result = steadyFetch(send)(post(controller.signal));
	const rejected = expect(result).rejects.toThrow();
	await jest.advanceTimersByTimeAsync(100);
	controller.abort();
	await jest.advanceTimersByTimeAsync(5_000);
	await rejected;
	expect(send).toHaveBeenCalledTimes(1);
});
