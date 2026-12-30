/** Roughly what is written in one step, with so much for each value. */
const MAX_STEP_CHARS = 16 * 1024;
const VALUE_CHARS = 16;
const PIECE_CHARS = 8 * 1024;

type Container = unknown[] | Record<string, unknown>;

const isContainer = (value: unknown): value is Container =>
	typeof value === "object" && value !== null;

/**
 * The JSON of a value in pieces, without the fields that `keep` gives nothing
 * for. A string of more than `maxChars` goes to `onLong` and leaves
 * `{"length":…}`, whatever its field.
 *
 * The text is that of `JSON.stringify` with a replacer. Only what changes, or
 * does not fit into one step, is opened; the rest needs no replacer.
 */
export function* jsonOutline(
	root: object,
	keep: (key: string, value: unknown) => unknown,
	maxChars: number,
	onLong: (value: string) => void,
): Generator<string> {
	const isLong = (value: unknown): value is string =>
		typeof value === "string" && value.length > maxChars;
	let json = "";
	let room = 0;
	/** The keys of values that have to be opened, so that they are read once. */
	const toOpen = new Map<Container, string[]>();
	const open: {
		value: Container;
		keys: string[];
		next: number;
		isEmpty: boolean;
	}[] = [];

	/** Whether a value stays as it is and fits into the step. */
	const isPlain = (value: unknown): boolean => {
		room -= VALUE_CHARS + (typeof value === "string" ? value.length : 0);
		if (room < 0) {
			return false;
		}
		if (!isContainer(value)) {
			return !isLong(value);
		}
		if (toOpen.has(value)) {
			return false;
		}
		const keys = Array.isArray(value) ? [] : Object.keys(value);
		let plain =
			(Array.isArray(value) ? value : keys).length * VALUE_CHARS <= room;
		if (Array.isArray(value)) {
			for (let at = 0; plain && at < value.length; at++) {
				plain = isPlain(value[at]);
			}
		} else {
			for (let at = 0; plain && at < keys.length; at++) {
				room -= keys[at].length;
				const item = keep(keys[at], value[keys[at]]);
				plain = item !== undefined && isPlain(item);
			}
		}
		if (!plain) {
			toOpen.set(value, keys);
		}
		return plain;
	};

	const write = (value: unknown) => {
		room = MAX_STEP_CHARS;
		if (isLong(value)) {
			onLong(value);
			json += `{"length":${value.length}}`;
		} else if (!isContainer(value) || isPlain(value)) {
			json += JSON.stringify(value);
		} else {
			json += Array.isArray(value) ? "[" : "{";
			open.push({ value, keys: toOpen.get(value)!, next: 0, isEmpty: true });
			toOpen.delete(value);
		}
	};

	write(root);
	for (let part = open.at(-1); part; part = open.at(-1)) {
		if (json.length > PIECE_CHARS) {
			yield json;
			json = "";
		}
		const { value, keys, next } = part;
		if (Array.isArray(value)) {
			if (next === value.length) {
				json += "]";
				open.pop();
				continue;
			}
			json += next > 0 ? "," : "";
			let end = next;
			room = MAX_STEP_CHARS;
			while (end < value.length && isPlain(value[end])) {
				end++;
			}
			if (end > next) {
				json += JSON.stringify(value.slice(next, end)).slice(1, -1);
				part.next = end;
			} else {
				part.next++;
				write(value[next]);
			}
			continue;
		}
		if (next === keys.length) {
			json += "}";
			open.pop();
			continue;
		}
		part.next++;
		const key = keys[next];
		const item = isLong(value[key]) ? value[key] : keep(key, value[key]);
		if (item !== undefined) {
			json += `${part.isEmpty ? "" : ","}${JSON.stringify(key)}:`;
			part.isEmpty = false;
			write(item);
		}
	}
	yield json;
}
