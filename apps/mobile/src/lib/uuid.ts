import { customAlphabet } from "nanoid/non-secure";

const hex = customAlphabet("0123456789abcdef", 12);

/** Identifies one save, so sending it again does not store it twice. */
export function createUuid() {
	return `${hex(8)}-${hex(4)}-4${hex(3)}-a${hex(3)}-${hex(12)}`;
}
