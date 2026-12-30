import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	PLAYGROUND_KEY_COOKIE_NAME,
	PLAYGROUND_PROJECT_HEADER,
	playgroundKeyCookieName,
} from "@/lib/constants";
import { resolvePlaygroundKey } from "@/lib/playground-key";

const jar = vi.hoisted(() => new Map<string, string>());
vi.mock("next/headers", () => ({
	cookies: async () => ({
		get: (name: string) => {
			const value = jar.get(name);
			return value === undefined ? undefined : { name, value };
		},
		set: (name: string, value: string) => {
			jar.set(name, value);
		},
	}),
}));
vi.mock("@/lib/config-server", () => ({
	getConfig: () => ({ apiBackendUrl: "https://api.test" }),
}));

const fetchMock = vi.fn();

function request(projectId?: string) {
	return new Request("http://localhost/api/chat", {
		method: "POST",
		headers: projectId ? { [PLAYGROUND_PROJECT_HEADER]: projectId } : {},
	});
}

beforeEach(() => {
	jar.clear();
	jar.set("better-auth.session_token", "session");
	fetchMock.mockReset();
	vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("resolvePlaygroundKey", () => {
	it("keeps the shared key for requests without a project", async () => {
		jar.set(PLAYGROUND_KEY_COOKIE_NAME, "shared-key");
		await expect(resolvePlaygroundKey(request())).resolves.toBe("shared-key");
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("uses the project's own key even when another tab replaced the shared one", async () => {
		jar.set(PLAYGROUND_KEY_COOKIE_NAME, "other-org-key");
		jar.set(playgroundKeyCookieName("project-a"), "project-a-key");
		await expect(resolvePlaygroundKey(request("project-a"))).resolves.toBe(
			"project-a-key",
		);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("issues a key for a project this browser has none for", async () => {
		jar.set(PLAYGROUND_KEY_COOKIE_NAME, "other-org-key");
		fetchMock.mockResolvedValue(
			Response.json({ ok: true, token: "project-b-key", expiresIn: 60 }),
		);

		await expect(resolvePlaygroundKey(request("project-b"))).resolves.toBe(
			"project-b-key",
		);

		const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		expect(url).toBe("https://api.test/playground/ensure-key");
		expect(JSON.parse(String(init.body))).toEqual({ projectId: "project-b" });
		expect(new Headers(init.headers).get("cookie")).toBe(
			`better-auth.session_token=session; ${PLAYGROUND_KEY_COOKIE_NAME}=other-org-key`,
		);
		expect(jar.get(playgroundKeyCookieName("project-b"))).toBe("project-b-key");
		expect(jar.get(PLAYGROUND_KEY_COOKIE_NAME)).toBe("project-b-key");
	});

	it("returns no key when the project cannot be used", async () => {
		fetchMock.mockResolvedValue(
			Response.json({ message: "Project not found" }, { status: 404 }),
		);
		await expect(
			resolvePlaygroundKey(request("someone-elses-project")),
		).resolves.toBeUndefined();
		expect(jar.has(playgroundKeyCookieName("someone-elses-project"))).toBe(
			false,
		);
	});

	it("shares one key between concurrent first requests", async () => {
		fetchMock.mockImplementation(async () =>
			Response.json({ ok: true, token: "project-c-key", expiresIn: 60 }),
		);
		const keys = await Promise.all([
			resolvePlaygroundKey(request("project-c")),
			resolvePlaygroundKey(request("project-c")),
			resolvePlaygroundKey(request("project-c")),
		]);
		expect(keys).toEqual(["project-c-key", "project-c-key", "project-c-key"]);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("returns no key when the API cannot be reached", async () => {
		fetchMock.mockRejectedValue(new TypeError("fetch failed"));
		await expect(
			resolvePlaygroundKey(request("project-d")),
		).resolves.toBeUndefined();
	});

	it("ignores a malformed project header", async () => {
		jar.set(PLAYGROUND_KEY_COOKIE_NAME, "shared-key");
		await expect(resolvePlaygroundKey(request("a;b=c"))).resolves.toBe(
			"shared-key",
		);
		expect(fetchMock).not.toHaveBeenCalled();
	});
});
