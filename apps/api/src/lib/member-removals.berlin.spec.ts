import { vi } from "vitest";

import "./member-removals.spec.js";

// The same tests on a database in Europe/Berlin. Hoisted above the imports:
// new connections read this.
vi.hoisted(() => {
	process.env.PGOPTIONS = "-c timezone=Europe/Berlin";
});
