// The OAuth endpoints an MCP client gets access with. Every step may use what the answers before it said.
import { casesWith, headersFor, nextTenant } from "../lib/cases.mjs";
import { encodeRequest } from "../lib/client.mjs";
import { invalidateTables, orgId, token } from "../lib/seed.mjs";

const { add } = casesWith({ env: "openai" });

const AT_HOME = "https://app.example/callback";
const FORM = "application/x-www-form-urlencoded";
const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const PKCE = {
	code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
	code_challenge_method: "S256",
};

/** Requests one after the other on one connection. Each is an object, or a function of the answers so far. */
export function talk(
	name,
	requests,
	{ tenant = nextTenant(), ...options } = {},
) {
	const encode = ({ method = "GET", path, headers, body }) =>
		encodeRequest({
			method,
			path,
			body,
			headers: headersFor(tenant, body, { Authorization: null, ...headers }),
		});
	const isBeside = (request) => "beside" in request;
	const methods = requests
		.filter((request) => !isBeside(request) && !request.sleep && !request.run)
		.map((request) =>
			typeof request === "function" ? "POST" : (request.method ?? "GET"),
		);
	let own = 0;
	add(name, {
		tenant,
		methods,
		steps: requests.flatMap((request) => {
			if (request.sleep || request.run) {
				return [request];
			}
			if (isBeside(request)) {
				const { beside, method } = request;
				return [
					{
						beside: (answers) =>
							encode(typeof beside === "function" ? beside(answers) : beside),
						method,
					},
				];
			}
			own += 1;
			return [
				{
					write:
						typeof request === "function"
							? (answers) => encode(request(answers))
							: encode(request),
				},
				request.leavesAfter
					? { hangUpAfter: { ms: request.leavesAfter } }
					: request.staysOpen
						? { sleep: 300 }
						: { expect: own },
			];
		}),
		...options,
	});
}

export const read = (answer) => JSON.parse(answer.body.toString("utf8"));
const locationOf = (answer) =>
	new URL(answer.headers.find(([name]) => /^location$/i.test(name))[1]);
const basic = ({ client_id, client_secret }) => ({
	Authorization: `Basic ${Buffer.from(`${client_id}:${client_secret}`).toString("base64")}`,
});
const query = (params) => String(new URLSearchParams(params));

export const register = (tenant, more = {}, headers = {}) => ({
	method: "POST",
	path: "/oauth/register",
	headers,
	body: JSON.stringify({
		client_name: 'An "é" client',
		redirect_uris: [AT_HOME, "http://localhost:3000/cb"],
		api_key: token(tenant),
		...more,
	}),
});
const authorize =
	(params = {}) =>
	([client]) => ({
		path: `/oauth/authorize?${query({
			client_id: read(client).client_id,
			redirect_uri: AT_HOME,
			state: "a b&c",
			...PKCE,
			...params,
		})}`,
	});
export const exchange =
	(params, { headers, path = "/oauth/token" } = {}) =>
	(answers) => ({
		method: "POST",
		path,
		headers: {
			"Content-Type": FORM,
			...(headers ?? basic(read(answers[0]))),
		},
		body: query(typeof params === "function" ? params(answers) : params),
	});
const byCode = (at, more = {}) =>
	exchange((answers) => ({
		grant_type: "authorization_code",
		code: locationOf(answers[at]).searchParams.get("code"),
		code_verifier: VERIFIER,
		...more,
	}));
const byRefresh = (at) =>
	exchange((answers) => ({
		grant_type: "refresh_token",
		refresh_token: read(answers[at]).refresh_token,
	}));
export const revoke = (at, kind) =>
	exchange((answers) => ({ token: read(answers[at])[kind] }), {
		path: "/oauth/revoke",
	});
const removal = (headers) => (answers) => ({
	method: "DELETE",
	path: `/oauth/register/${read(answers[0]).client_id}`,
	headers: headers ?? basic(read(answers[0])),
});

// Metadata ----------------------------------------------------------------------------------------
for (const [name, path] of [
	["server", "/.well-known/oauth-authorization-server"],
	["server-mcp", "/.well-known/oauth-authorization-server/mcp"],
	["resource", "/.well-known/oauth-protected-resource"],
	["resource-mcp", "/.well-known/oauth-protected-resource/mcp"],
]) {
	talk(`oauth/metadata-${name}`, [{ path }], { expect: 200 });
	talk(`oauth/metadata-${name}-head`, [{ method: "HEAD", path }], {
		expect: 200,
	});
	talk(
		`oauth/metadata-${name}-posted`,
		[{ method: "POST", path, body: "{}" }],
		{ expect: 404 },
	);
}
const METADATA = "/.well-known/oauth-protected-resource/mcp";
for (const [name, headers] of Object.entries({
	https: { "x-forwarded-proto": "https" },
	chain: { "x-forwarded-proto": " HTTPS , http" },
	odd: { "x-forwarded-proto": "wss" },
	port: { Host: "Gateway.Example:8443" },
	origin: { Origin: "https://claude.example" },
})) {
	talk(`oauth/seen-as-${name}`, [{ path: METADATA, headers }], { expect: 200 });
}
talk(
	"oauth/seen-as-absolute",
	[{ path: `http://other.example:81${METADATA}?a=1` }],
	{ expect: 200 },
);

// A whole life ------------------------------------------------------------------------------------
{
	const tenant = nextTenant();
	talk(
		"oauth/life",
		[
			register(tenant),
			authorize(),
			byCode(1, { redirect_uri: AT_HOME }),
			byCode(1),
			byRefresh(2),
			byRefresh(2),
			revoke(4, "access_token"),
			revoke(4, "access_token"),
			revoke(4, "refresh_token"),
			byRefresh(4),
			exchange({ grant_type: "client_credentials" }),
			exchange({}, { path: "/oauth/revoke" }),
			removal({}),
			removal({ Authorization: "Basic eDp5" }),
			removal(),
			removal(),
			exchange({ grant_type: "client_credentials" }),
			authorize(),
		],
		{
			tenant,
			expect:
				"201,302,200,400,200,400,200,200,200,400,200,400,401,401,204,401,401,401",
		},
	);
}
{
	const tenant = nextTenant();
	talk(
		"oauth/wrong-codes",
		[
			register(tenant),
			authorize(),
			byCode(1, { code_verifier: "wrong" }),
			authorize(),
			byCode(3, { redirect_uri: "https://other.example" }),
			authorize(),
			byCode(5, { grant_type: "client_credentials" }),
			register(tenant),
			// A code belongs to the client it was given to.
			(answers) => ({
				...byCode(5)(answers),
				headers: { "Content-Type": FORM, ...basic(read(answers[7])) },
			}),
		],
		{ tenant, expect: "201,302,400,302,400,302,200,201,400" },
	);
}

// Registering -------------------------------------------------------------------------------------
for (const [name, body, expect] of [
	["no-key", { redirect_uris: [] }, 400],
	["empty-key", { redirect_uris: [], api_key: "" }, 400],
	["unknown-key", { redirect_uris: [], api_key: "nobody" }, 401],
	["no-uris", { api_key: token("t01") }, 400],
	["null-uris", { api_key: token("t01"), redirect_uris: null }, 201],
	[
		"odd-uris",
		{
			api_key: token("t01"),
			redirect_uris: ["http://a.example", 5, "x", "HTTPS://A.example/ü"],
		},
		201,
	],
	["bad-name", { redirect_uris: [], client_name: 5 }, 400],
	["no-json", "{", 400],
	["empty", "", 400],
	["list", "[]", 400],
]) {
	talk(
		`oauth/register-${name}`,
		[
			{
				method: "POST",
				path: "/oauth/register",
				body: typeof body === "string" ? body : JSON.stringify(body),
			},
		],
		{ expect },
	);
}
talk(
	"oauth/register-bearer",
	[
		{
			method: "POST",
			path: "/oauth/register",
			headers: { Authorization: `bearer  ${token("t02")}` },
			body: JSON.stringify({ redirect_uris: [] }),
		},
	],
	{ expect: 201 },
);
talk(
	"oauth/register-x-api-key",
	[
		{
			method: "POST",
			path: "/oauth/register",
			headers: { "x-api-key": token("t02") },
			body: JSON.stringify({ redirect_uris: [] }),
		},
	],
	{ expect: 400 },
);
for (const tenant of ["keyoff", "keydeleted", "keyexpired"]) {
	talk(`oauth/register-${tenant}`, [register(tenant)], { tenant, expect: 401 });
}

// Asking for a code -------------------------------------------------------------------------------
for (const [name, params, expect] of [
	["elsewhere", { redirect_uri: "https://other.example/" }, 400],
	["any-port", { redirect_uri: "http://localhost:4999/cb" }, 302],
	["no-proof", { code_challenge: "" }, 302],
	["plain-proof", { code_challenge_method: "plain" }, 302],
	["no-state", { state: "" }, 302],
	["no-uri", { redirect_uri: "" }, 400],
	["unknown", { client_id: "mcp_client_nobody" }, 401],
	["no-client", { client_id: "" }, 400],
]) {
	const tenant = nextTenant();
	talk(`oauth/authorize-${name}`, [register(tenant), authorize(params)], {
		tenant,
		expect: `201,${expect}`,
	});
}

// Asking for tokens -------------------------------------------------------------------------------
for (const [name, type, body, expect] of [
	["nothing", FORM, "", 400],
	["odd-type", FORM, "grant_type=password", 400],
	["odd-type-json", "application/json", '{"grant_type":"password"}', 400],
	["broken-json", "application/json", "{", 400],
	["text", "text/plain", "grant_type=client_credentials", 400],
	["no-code", FORM, "grant_type=authorization_code", 400],
	["no-verifier", FORM, "grant_type=authorization_code&code=x", 400],
	["no-refresh", FORM, "grant_type=refresh_token", 400],
	["no-client", FORM, "grant_type=client_credentials", 401],
	[
		"unknown-client",
		FORM,
		"grant_type=client_credentials&client_id=a&client_secret=b",
		401,
	],
]) {
	talk(
		`oauth/token-${name}`,
		[
			{
				method: "POST",
				path: "/oauth/token",
				headers: { "Content-Type": type },
				body,
			},
		],
		{ expect },
	);
}
{
	const tenant = nextTenant();
	talk(
		"oauth/token-secret-in-body",
		[
			register(tenant),
			(answers) => {
				const { client_id, client_secret } = read(answers[0]);
				return exchange(
					{ grant_type: "client_credentials", client_id, client_secret },
					{ headers: {} },
				)(answers);
			},
		],
		{ tenant, expect: "201,200" },
	);
}
{
	const tenant = nextTenant();
	const become = async (redis, database, status) => {
		await database.query(
			"update api_key set status = $1 where project_id in (select id from project where organization_id = $2)",
			[status, orgId(tenant)],
		);
		await invalidateTables(redis, ["api_key"]);
	};
	let held;
	talk(
		"oauth/tokens-of-a-dead-key",
		[
			register(tenant),
			exchange({ grant_type: "client_credentials" }),
			{ run: async () => await become(...held, "inactive") },
			exchange({ grant_type: "client_credentials" }),
		],
		{
			tenant,
			expect: "201,200,400",
			before: (redis, database) => {
				held = [redis, database];
			},
			after: async (redis, database) => await become(redis, database, "active"),
		},
	);
}
