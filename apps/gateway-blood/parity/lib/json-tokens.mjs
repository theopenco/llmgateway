// Walks JSON text without losing what JSON.parse throws away: key order, duplicate keys and the
// exact spelling of every number and string escape.

/** Returns [path, rawToken] pairs in document order, or undefined when the text is not JSON. */
export function jsonTokens(text) {
	let index = 0;
	const tokens = [];
	const space = () => {
		while (/\s/.test(text[index] ?? "")) {
			index++;
		}
	};
	const string = () => {
		const start = index++;
		while (text[index] !== '"') {
			if (index >= text.length) {
				throw new SyntaxError("unterminated string");
			}
			index += text[index] === "\\" ? 2 : 1;
		}
		return text.slice(start, ++index);
	};
	const value = (path) => {
		space();
		const char = text[index];
		if (char === "{") {
			index++;
			tokens.push([path, "{"]);
			space();
			while (text[index] !== "}") {
				space();
				const key = string();
				space();
				if (text[index++] !== ":") {
					throw new SyntaxError("expected a colon");
				}
				value(path ? `${path}.${key.slice(1, -1)}` : key.slice(1, -1));
				space();
				if (text[index] === ",") {
					index++;
				} else if (text[index] !== "}") {
					throw new SyntaxError("expected a comma");
				}
			}
			index++;
			return;
		}
		if (char === "[") {
			index++;
			tokens.push([path, "["]);
			space();
			for (let item = 0; text[index] !== "]"; item++) {
				value(`${path}[${item}]`);
				space();
				if (text[index] === ",") {
					index++;
				} else if (text[index] !== "]") {
					throw new SyntaxError("expected a comma");
				}
			}
			index++;
			return;
		}
		if (char === '"') {
			tokens.push([path, string()]);
			return;
		}
		// <…> is a normalised number.
		const scalar = /^(?:-?\d[\d.eE+-]*|true|false|null|<[^<>]+>)/.exec(
			text.slice(index, index + 64),
		)?.[0];
		if (!scalar) {
			throw new SyntaxError("unexpected token");
		}
		index += scalar.length;
		tokens.push([path, scalar]);
	};
	try {
		value("");
		space();
		return index === text.length ? tokens : undefined;
	} catch (error) {
		if (error instanceof SyntaxError) {
			return undefined;
		}
		throw error;
	}
}

/** Readable differences between two JSON texts: keys missing, added, moved, and values that differ. */
export function diffJson(a, b) {
	const left = jsonTokens(a);
	const right = jsonTokens(b);
	if (!left || !right) {
		return undefined;
	}
	const differences = [];
	const inRight = new Map(right);
	const inLeft = new Map(left);
	for (const [path, token] of left) {
		if (!inRight.has(path)) {
			differences.push({ path, a: token, b: undefined });
		} else if (inRight.get(path) !== token) {
			differences.push({ path, a: token, b: inRight.get(path) });
		}
	}
	for (const [path, token] of right) {
		if (!inLeft.has(path)) {
			differences.push({ path, a: undefined, b: token });
		}
	}
	const orderA = left.map(([path]) => path).filter((path) => inRight.has(path));
	const orderB = right.map(([path]) => path).filter((path) => inLeft.has(path));
	const moved = orderA.findIndex((path, i) => path !== orderB[i]);
	if (moved !== -1) {
		differences.push({
			path: "key order",
			a: orderA.slice(moved, moved + 4).join(", "),
			b: orderB.slice(moved, moved + 4).join(", "),
		});
	}
	return differences;
}
