// What the same cases do many times over: which differences come and go, and which gateway is not sure of its order.
import { renderDiff } from "./compare.mjs";

const add = (counts, key) => counts.set(key, (counts.get(key) ?? 0) + 1);

const byCount = (counts) => [...counts].sort(([, x], [, y]) => y - x);

export class Often {
	constructor() {
		this.cases = new Map();
	}

	add({ case: name, state, failures, sent }) {
		const key = `${name} (${state})`;
		const seen = this.cases.get(key) ?? {
			runs: 0,
			failed: 0,
			differences: new Map(),
			orders: [new Map(), new Map()],
		};
		this.cases.set(key, seen);
		seen.runs++;
		seen.failed += failures.length > 0 ? 1 : 0;
		for (const { area, path } of failures) {
			add(seen.differences, `[${area}] ${path}`);
		}
		seen.orders.forEach((orders, side) => add(orders, sent[side].join("\n")));
	}

	/** `runs` of each case, how often it failed, and of each side how many ways its commands to Redis came in. */
	print() {
		for (const [name, { runs, failed, differences, orders }] of this.cases) {
			const [a, b] = orders;
			const shared = [...a.keys()].filter((order) => b.has(order)).length;
			console.log(
				`${failed}/${runs} failed  ${name}  A does it ${a.size} ways, B ${b.size}, ${shared} in common`,
			);
			if (failed === 0 && shared === b.size) {
				continue;
			}
			for (const [difference, times] of byCount(differences).slice(0, 12)) {
				console.log(`    ${times}x ${difference}`);
			}
			const [[usual]] = byCount(a);
			for (const [side, counts] of [
				["A", a],
				["B", b],
			]) {
				for (const [order, times] of byCount(counts).slice(0, 6)) {
					const moved = renderDiff(usual.split("\n"), order.split("\n"));
					console.log(
						`    ${side} ${times}x${moved ? `\n${moved.replace(/^/gm, "        ")}` : " as A mostly does it"}`,
					);
				}
			}
		}
	}
}
