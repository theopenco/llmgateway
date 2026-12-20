import { testWorkerId, workerDatabaseUrl } from "./test-workers.js";

/**
 * Point this worker at its own clone of the test database and its own Redis
 * logical database, both prepared by vitest/global-setup.ts. Sharing a single
 * database is what forced the unit suite to run one file at a time.
 *
 * Unit tests only: the e2e suite deliberately shares one database so its
 * concurrent cases exercise the same state a deployment would.
 */
const workerId = testWorkerId();
process.env.DATABASE_URL = workerDatabaseUrl(workerId);
// Redis numbers its logical databases from 0, and TEST_WORKER_COUNT is capped
// at the 16 a default Redis provides, so worker ids map onto them one to one.
process.env.REDIS_DB = String(workerId - 1);
process.env.STORAGE_REDIS_DB = String(workerId - 1);
// Postgres allows 100 connections by default, which the app's 20-connection
// pool would exhaust on its own once every worker opens one.
process.env.DATABASE_POOL_MAX ??= "8";
process.env.DATABASE_POOL_MIN ??= "1";
// The API loads the developer's .env on import, and that file can hold live
// mail credentials. No unit test may reach the provider with them: tests that
// exercise Resend set their own values and stub fetch.
process.env.RESEND_API_KEY = "";
process.env.RESEND_NEWSLETTER_TOPIC_ID = "";
process.env.RESEND_NEWSLETTER_SEGMENT_ID = "";
// Sign-in protection counts across specs in one worker (and a developer .env
// could enforce it), so pin it; sign-in-protection specs stub their own modes.
process.env.SIGN_IN_BRAKE = "off";
process.env.SIGN_IN_ACCOUNT_LIMIT = "monitor";
