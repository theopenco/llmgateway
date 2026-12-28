const NEEDED = [
	"schemaCacheVersion",
	"agents",
	"providers",
	"aliases",
	"models",
];

/** A catalogue with no more than what writers and readers of bodies look at: tests keep theirs in the repo. */
export const bare = (catalogue) =>
	Object.fromEntries(
		Object.entries(catalogue).filter(([key]) => NEEDED.includes(key)),
	);
