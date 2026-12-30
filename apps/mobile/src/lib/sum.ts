/** Adds up parts of an animation, on either thread. */
export function sum(...parts: number[]) {
	"worklet";
	return parts.reduce((total, part) => total + part, 0);
}
