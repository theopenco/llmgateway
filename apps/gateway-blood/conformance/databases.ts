import { Client } from "pg";

import {
	testDatabaseTemplate,
	workerDatabaseName,
} from "../../../vitest/test-workers.js";

import type { TestProject } from "vitest/node";

/** The databases of `vitest/global-setup.ts`, only as many as there are workers. */
export default async function setup(project: TestProject): Promise<void> {
	const template = testDatabaseTemplate();
	const client = new Client({ connectionString: template.adminUrl });
	await client.connect();
	try {
		const count = Number(project.config.maxWorkers);
		for (let worker = 1; worker <= count; worker++) {
			const name = workerDatabaseName(worker);
			await client.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
			await client.query(
				`CREATE DATABASE "${name}" TEMPLATE "${template.name}"`,
			);
		}
	} finally {
		await client.end();
	}
}
