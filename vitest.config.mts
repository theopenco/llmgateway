import { fileURLToPath } from "node:url";

import tsconfigPaths from "vite-tsconfig-paths";
import { defineConfig } from "vitest/config";

import { TEST_WORKER_COUNT } from "./vitest/test-workers.js";

// Absolute paths so specs also run when vitest is started from an app directory.
const fromRoot = (path: string) =>
	fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
	plugins: [tsconfigPaths()],
	// Specs that import .tsx (e.g. Next.js pages) need the React 17+ JSX
	// runtime; Next's tsconfig sets "jsx": "preserve", which leaves no import.
	esbuild: { jsx: "automatic" },
	test: {
		include: ["**/*.spec.ts"],
		exclude: [
			"**/node_modules/**",
			"**/dist/**",
			"**/*.e2e.ts",
			".conductor/**",
			".claude/**",
		],
		environment: "node",
		testTimeout: 30000, // Increased timeout for tests
		hookTimeout: 20000, // Timeout for hooks
		// Each worker owns a clone of the test database and a Redis logical
		// database, so the files can run in parallel; see vitest/test-workers.ts.
		globalSetup: [fromRoot("./vitest/global-setup.ts")],
		maxWorkers: TEST_WORKER_COUNT,
		minWorkers: 1,
		setupFiles: [
			fromRoot("./vitest/test-database-setup.ts"),
			fromRoot("./vitest/unit-worker-setup.ts"),
		],
		reporters: ["default"],
		coverage: {
			reporter: ["text", "json", "html"],
			exclude: ["**/node_modules/**", "**/dist/**"],
		},
	},
});
