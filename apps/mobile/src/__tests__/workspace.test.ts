import * as Keychain from "react-native-keychain";

import { client, queryClient } from "@/api/client";
import { ApiError } from "@/api/errors";
import {
	clearWorkspace,
	restoreWorkspace,
	selectWorkspace,
} from "@/lib/workspace";

jest.mock("@/api/client", () => ({
	...jest.requireActual("@/api/client"),
	client: { GET: jest.fn() },
}));
jest.mock("react-native-keychain", () => ({
	getGenericPassword: jest.fn(),
	setGenericPassword: jest.fn(),
	resetGenericPassword: jest.fn(),
	ACCESSIBLE: { WHEN_UNLOCKED_THIS_DEVICE_ONLY: "WhenUnlockedThisDeviceOnly" },
	STORAGE_TYPE: { AES_GCM_NO_AUTH: "AES_GCM_NO_AUTH" },
}));
const get = client.GET as jest.Mock<
	Promise<unknown>,
	[string, { params?: { path?: { id: string } } }?]
>;
const service = "io.llmgateway.lounge.workspace";
const storedResult = {
	service,
	storage: Keychain.STORAGE_TYPE.AES_GCM_NO_AUTH,
};
let saved: string | undefined;
let plan: { chatPlan: string; regularCredits: string };
let team: { role: string; credits?: string };
let projects: { id: string; status: string }[];
beforeEach(() => {
	jest.restoreAllMocks();
	jest.resetAllMocks();
	queryClient.clear();
	jest.spyOn(queryClient, "setQueryData");
	saved = undefined;
	plan = { chatPlan: "plus", regularCredits: "0" };
	team = { role: "owner", credits: "0" };
	projects = [
		{ id: "project", status: "active" },
		{ id: "second", status: "active" },
	];
	jest
		.mocked(Keychain.getGenericPassword)
		.mockImplementation(async () =>
			saved
				? { ...storedResult, username: "workspace", password: saved }
				: false,
		);
	jest
		.mocked(Keychain.setGenericPassword)
		.mockImplementation(async (_user, password) => {
			saved = password;
			return storedResult;
		});
	jest.mocked(Keychain.resetGenericPassword).mockImplementation(async () => {
		saved = undefined;
		return true;
	});
	get.mockImplementation(async (path) => ({
		response: new Response(),
		data:
			path === "/playground/chat-org"
				? { organizationId: "personal", projectId: "project" }
				: path === "/chat-plans/status"
					? plan
					: path === "/orgs"
						? {
								organizations: [
									{ id: "personal", kind: "chat", name: "Default" },
									{
										id: "organization",
										kind: "default",
										name: "Test Organization",
										...team,
									},
								],
							}
						: { projects },
	}));
});
afterEach(() => queryClient.clear());

test("a late restoration cannot replace a newly selected workspace", async () => {
	let finishRestore: (value: unknown) => void = () => {
		throw new Error("Restore not started");
	};
	const previous = queryClient.fetchQuery({
		queryKey: ["native-workspace"],
		queryFn: () =>
			new Promise((resolve) => {
				finishRestore = resolve;
			}),
	});
	const cancelled = expect(previous).rejects.toThrow();
	await selectWorkspace("organization");
	finishRestore({
		organizationId: "personal",
		projectId: "project",
		name: "Personal Lounge",
	});
	await cancelled;
	expect(queryClient.getQueryData(["native-workspace"])).toMatchObject({
		organizationId: "organization",
	});
});

const testOrganization = {
	organizationId: "organization",
	projectId: "project",
	name: "Test Organization",
};
const personalLounge = {
	organizationId: "personal",
	projectId: "project",
	name: "Personal Lounge",
};

test("new installations resolve the personal workspace, and run calls in a regular one", async () => {
	expect(await restoreWorkspace()).toEqual({
		...personalLounge,
		voice: testOrganization,
	});
	expect(get).toHaveBeenCalledWith("/playground/chat-org", {
		signal: undefined,
	});
});

test.each([
	["a funded organization they run", { role: "owner", credits: "5" }],
	["a team whose balance is hidden", { role: "developer" }],
])(
	"without a personal allowance, new installations start in %s",
	async (_name, membership) => {
		plan = { chatPlan: "none", regularCredits: "0" };
		team = membership;
		expect(await restoreWorkspace()).toEqual({
			...testOrganization,
			voice: testOrganization,
		});
		expect(Keychain.setGenericPassword).not.toHaveBeenCalled();
	},
);

test.each([
	["there is a plan", { chatPlan: "starter", regularCredits: "0" }, "5"],
	[
		"there are personal credits",
		{ chatPlan: "none", regularCredits: "1" },
		"5",
	],
	["no organization can pay", { chatPlan: "none", regularCredits: "0" }, "0"],
])(
	"starts in the personal workspace when %s",
	async (_name, status, credits) => {
		plan = status;
		team = { role: "owner", credits };
		expect(await restoreWorkspace()).toMatchObject({
			organizationId: "personal",
		});
	},
);

test("the personal workspace opens even when the one for calls does not", async () => {
	const answer = get.getMockImplementation();
	get.mockImplementation(async (path, options) => {
		if (options?.params?.path?.id === "organization") {
			throw new ApiError("Service unavailable", 503);
		}
		return await answer?.(path, options);
	});
	expect(await restoreWorkspace()).toEqual({
		...personalLounge,
		voice: personalLounge,
	});
});

test("selection survives a fresh restore without consulting the personal default", async () => {
	await selectWorkspace("organization");
	expect(Keychain.setGenericPassword).toHaveBeenCalledWith(
		"workspace",
		JSON.stringify({ organizationId: "organization", projectId: "project" }),
		{ service, accessible: Keychain.ACCESSIBLE.WHEN_UNLOCKED_THIS_DEVICE_ONLY },
	);
	get.mockClear();
	expect(await restoreWorkspace()).toEqual({
		...testOrganization,
		voice: testOrganization,
	});
	expect(get).not.toHaveBeenCalledWith(
		"/playground/chat-org",
		expect.anything(),
	);
});

test("restores the exact saved project instead of choosing the first available one", async () => {
	saved = JSON.stringify({
		organizationId: "organization",
		projectId: "second",
	});
	expect(await restoreWorkspace()).toMatchObject({ projectId: "second" });
});

test.each(["missing", "inactive"])(
	"does not switch billing when the saved project is %s",
	async (state) => {
		saved = JSON.stringify({
			organizationId: "organization",
			projectId: "project",
		});
		projects =
			state === "missing"
				? [{ id: "second", status: "active" }]
				: [
						{ id: "project", status: "inactive" },
						{ id: "second", status: "active" },
					];
		await expect(restoreWorkspace()).rejects.toThrow("no longer available");
		expect(Keychain.setGenericPassword).not.toHaveBeenCalled();
		expect(get).not.toHaveBeenCalledWith(
			"/playground/chat-org",
			expect.anything(),
		);
	},
);

test.each([403, 404, 503])(
	"keeps the saved choice when restoration returns %s",
	async (status) => {
		saved = JSON.stringify({
			organizationId: "organization",
			projectId: "project",
		});
		get.mockRejectedValue(new ApiError("Service unavailable", status));
		await expect(restoreWorkspace()).rejects.toThrow(
			status === 503 ? "Service unavailable" : "no longer available",
		);
		expect(Keychain.setGenericPassword).not.toHaveBeenCalled();
		expect(Keychain.resetGenericPassword).not.toHaveBeenCalled();
	},
);

test("requires another explicit choice if organization membership is gone", async () => {
	saved = JSON.stringify({ organizationId: "removed", projectId: "project" });
	await expect(restoreWorkspace()).rejects.toThrow("no longer available");
	expect(get).toHaveBeenCalledTimes(1);
});

test("corrupt storage does not silently select a billing workspace", async () => {
	saved = "invalid";
	await expect(restoreWorkspace()).rejects.toThrow("could not be read");
	expect(get).not.toHaveBeenCalled();
});

test.each([false, "throw"])(
	"does not activate an unsaved selection when storage returns %s",
	async (failure) => {
		if (failure === false) {
			jest.mocked(Keychain.setGenericPassword).mockResolvedValue(false);
		} else {
			jest
				.mocked(Keychain.setGenericPassword)
				.mockRejectedValue(new Error("Keychain unavailable"));
		}
		await expect(selectWorkspace("organization")).rejects.toThrow();
		expect(queryClient.setQueryData).not.toHaveBeenCalled();
	},
);

test("sign-out clears an in-flight storage write before a new session can restore it", async () => {
	let finishWrite: () => void = () => {
		throw new Error("Write not started");
	};
	let writeStarted: () => void = () => {};
	const started = new Promise<void>((resolve) => {
		writeStarted = resolve;
	});
	jest
		.mocked(Keychain.setGenericPassword)
		.mockImplementation(async (_user, password) => {
			writeStarted();
			await new Promise<void>((resolve) => {
				finishWrite = resolve;
			});
			saved = password;
			return storedResult;
		});
	const selection = selectWorkspace("organization");
	const rejected = expect(selection).rejects.toThrow("session changed");
	await started;
	const clearing = clearWorkspace();
	finishWrite();
	await rejected;
	await clearing;
	expect(saved).toBeUndefined();
	expect(queryClient.setQueryData).not.toHaveBeenCalled();
	expect(await restoreWorkspace()).toMatchObject({
		organizationId: "personal",
	});
});
