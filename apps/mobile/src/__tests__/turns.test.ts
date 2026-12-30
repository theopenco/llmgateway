import { ApiError } from "@/api/errors";
import { takeTurns } from "@/lib/turns";

jest.useFakeTimers();

const busy = new ApiError("Another picture is still being made.", 429);

/** Work the server only accepts while fewer than `limit` are running. */
function server(limit: number) {
	const accepted: { name: string; finish: () => void }[] = [];
	let running = 0;
	let asked = 0;
	return {
		accepted,
		asked: () => asked,
		draw: (name: string) => async () => {
			asked += 1;
			await Promise.resolve();
			if (running >= limit) {
				throw busy;
			}
			running += 1;
			await new Promise<void>((resolve) => {
				accepted.push({
					name,
					finish: () => {
						running -= 1;
						resolve();
					},
				});
			});
			return name;
		},
	};
}

test("work turned away starts once the work before it has finished", async () => {
	const { accepted, asked, draw } = server(1);
	const takeTurn = takeTurns();
	const waited = jest.fn();
	const results = Promise.all(
		["a", "b", "c"].map((name) => takeTurn(draw(name), () => waited(name))),
	);
	await jest.advanceTimersByTimeAsync(60_000);
	expect(accepted.map(({ name }) => name)).toEqual(["a"]);
	expect(asked()).toBe(3);
	expect(waited.mock.calls).toEqual([["b"], ["c"]]);

	accepted[0].finish();
	await jest.advanceTimersByTimeAsync(1000);
	expect(accepted.map(({ name }) => name)).toEqual(["a", "b"]);

	accepted[1].finish();
	await jest.advanceTimersByTimeAsync(1000);
	accepted[2].finish();
	await expect(results).resolves.toEqual(["a", "b", "c"]);
});

test("says so when what keeps the place busy was started elsewhere", async () => {
	const { asked, draw } = server(0);
	await expect(takeTurns()(draw("a"))).rejects.toBe(busy);
	expect(asked()).toBe(1);
});

test("a failure is not tried again", async () => {
	const failure = new Error("Model unavailable");
	const work = jest.fn(async () => await Promise.reject<string>(failure));
	const takeTurn = takeTurns();
	void takeTurn(server(1).draw("a"));
	await expect(takeTurn(work)).rejects.toBe(failure);
	expect(work).toHaveBeenCalledTimes(1);
});
