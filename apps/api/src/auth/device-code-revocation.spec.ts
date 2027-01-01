import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { app } from "@/index.js";
import {
	approveDevice,
	post,
	signInDevice,
} from "@/testing-sign-in-methods.js";
import { createTestUser, deleteAll, getTestToken } from "@/testing.js";

const origin = { Origin: "http://localhost:3002" };

// An approved device code mints a session, so it must not outlive the sessions
// a recovery revokes.
describe("device codes approved before a recovery", () => {
	let owner: string;
	let deviceCode: string;

	beforeEach(async () => {
		owner = await createTestUser();
		deviceCode = await approveDevice(await getTestToken(app));
	});

	afterEach(async () => {
		await deleteAll();
	});

	async function expectRefused() {
		const device = await signInDevice(deviceCode);
		expect(device.status).toBe(400);
		expect(await device.json()).toMatchObject({ error: "invalid_grant" });
	}

	test("end with a password change", async () => {
		const changed = await post(
			"/auth/change-password",
			{
				currentPassword: "admin@example.com1A",
				newPassword: "another-password1A",
			},
			{ Cookie: owner, ...origin },
		);
		expect(changed.status).toBe(200);
		await expectRefused();
	});

	test("end with signing out everywhere", async () => {
		const revoked = await post(
			"/auth/revoke-sessions",
			{},
			{ Cookie: owner, ...origin },
		);
		expect(revoked.status).toBe(200);
		await expectRefused();
	});

	test("still sign in without a recovery", async () => {
		expect((await signInDevice(deviceCode)).status).toBe(200);
	});
});
