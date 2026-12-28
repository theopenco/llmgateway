# The TypeScript gateway's own tests, against Blood

`apps/gateway/src` has about 150 spec files that send requests to the whole gateway with `app.request`. Here they run
unchanged, but `app` is a gateway in a process of its own: the Blood one, or the compiled TypeScript to see which tests
can be run this way at all.

```sh
export TEST_DATABASE_URL=postgres://postgres@127.0.0.1:6332/conformance  # has the schema and no rows
export REDIS_HOST=127.0.0.1 REDIS_PORT=14990                             # emptied by the tests
npx vitest run --config apps/gateway-blood/conformance/vitest.config.mts [part of a file name]...
```

| Variable              | Default             | Meaning                                                    |
| --------------------- | ------------------- | ---------------------------------------------------------- |
| `CONFORMANCE_TARGET`  | `blood`             | `ts` runs the tests against the compiled TypeScript        |
| `CONFORMANCE_OUT`     | `conformance.jsonl` | One line per test, written as soon as it is over           |
| `CONFORMANCE_KEEP`    | none                | `1` starts a gateway per file, not per test: a first look  |
| `CONFORMANCE_LOG`     | none                | What the gateways print                                    |
| `CONFORMANCE_WORKERS` | 3                   | Files at a time, each with a database and Redis of its own |

## How it works

- `vitest.config.mts` picks the specs that import `app.ts` and hands them `app.ts` of this folder.
- `gateway.ts` starts the gateway with the environment a test has set, for each test anew and again when a test changes
  a variable. So nothing a gateway remembers reaches the next test.
- `relay.ts` stands between the gateway and the outside. Many tests play a provider by replacing `fetch`: the gateway
  sends its requests to the relay (`GATEWAY_PROVIDER_PROXY`), which asks the `fetch` of the test for the answer. The tools of
  the MCP server find this same gateway and the platform's API behind the relay too.
- `pending.ts` stands in for `waitForPendingWork`: the gateway is asked to stop and writes what it still has to. The next
  request starts another.
- A test that changes `NODE_ENV` gets the log rows out of the queue it knows. One that plays the EU gateway gets the second
  Redis a gateway asks for when it starts.

Use a build without `--dev`: some tests give the gateway a second from its start to its first call.

A test that looks inside the process cannot pass here: one that replaces a module, the clock or the logger, or reads what a
module remembers. Those are the tests that fail with `CONFORMANCE_TARGET=ts` as well. All others have to pass with Blood, but
for those that need a customer's host to exist (`refused-url-message`, "requests a public base URL"): Blood asks DNS for it, not
the relay.

Settings a test replaces in a module can often come from the database instead. Three tests of `tool-load-routing` need other
priorities of providers. They pass, for both gateways, with triggers in the database that give every new organization the
enterprise plan and every new project a row in `routing_config` with `provider_priorities` of `{"azure": 2}`. One request in a
hundred explores another route in either gateway, unless `EXPLORATION_RATE=0`.
