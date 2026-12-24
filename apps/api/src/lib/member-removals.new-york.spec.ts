import { vi } from "vitest";

import "./member-removals.spec.js";

// The same tests on a database in America/New_York. Hoisted above the imports:
// new connections read this.
vi.hoisted(() => {
	process.env.PGOPTIONS = "-c timezone=America/New_York";
});
