// The cases, in the order they were added. Each one is a plain object, so adding a case is adding a
// call in one of the files of corpus/ with the builders of lib/cases.mjs.
//
// name        unique, "group/what"
// tenant      a tenant from lib/seed.mjs; ordinary cases rotate over t01 to t24
// env         the providers the gateways are started with: openai, all, or keys (two keys each)
// steps       what is written on the socket and when; `chat`, `get` and `raw` build it
// upstream    how the provider answers (lib/answers.mjs, lib/formats.mjs); a list gives one answer per
//             attempt, and its last one goes on answering
// token       how Google answers the exchange of a service account for an access token
// expect      the status TypeScript has to answer with; anything else means the case misses its point
// before      prepares Redis and Postgres before every run, for limits and metrics
// warmUp      send the request once before the one that is compared, and keep the limits it used up
// refuseUpstream  nothing listens where the provider should be, for `forMs` or for the whole case
// strict      wait out the 5 second mirror skip first, so every mirror write is compared
// coldOnly    skip the run on filled caches, where another case of the group covers it
// cross       also run each gateway on the caches the other one wrote
// after       cleans up what `before` wrote where the flush of Redis does not reach
// fresh       both gateways are restarted first, so that they remember nothing at all
// poisons     the gateway remembers this failure in memory, so both are restarted afterwards
// logsNothing the request calls the provider and leaves no log row
// inspect     what the request changed in Postgres, to be compared as well
// settleMs    how long the gateway goes on by itself after the client is gone
// slow        only with --slow, which starts the gateways with production timeouts
import "./corpus/openai.mjs";
import "./corpus/routes.mjs";
import "./corpus/wires.mjs";
import "./corpus/names.mjs";
import "./corpus/tenants.mjs";
import "./corpus/managed.mjs";
import "./corpus/refusals.mjs";
import "./corpus/retries.mjs";
import "./corpus/held.mjs";
import "./corpus/images.mjs";
import "./corpus/videos.mjs";

export { cases } from "./lib/cases.mjs";
