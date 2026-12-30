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
import "./corpus/plans.mjs";
import "./corpus/guests.mjs";
import "./corpus/guardrails.mjs";
import "./corpus/licensed.mjs";
import "./corpus/shared.mjs";
import "./corpus/routing.mjs";
import "./corpus/policies.mjs";
import "./corpus/eu.mjs";
import "./corpus/sponsored.mjs";
import "./corpus/videos.mjs";
import "./corpus/videos-create.mjs";
import "./corpus/videos-read.mjs";
import "./corpus/videos-scans.mjs";
import "./corpus/leftovers.mjs";
import "./corpus/written.mjs";
import "./corpus/outages.mjs";
import "./corpus/bond.mjs";
import "./corpus/safety.mjs";
import "./corpus/main-sync.mjs";
import "./corpus/canceled.mjs";
import "./corpus/canceled-mix.mjs";
import "./corpus/canceled-count.mjs";
import "./corpus/free.mjs";
import "./corpus/custom.mjs";
import "./corpus/rivals.mjs";
import "./corpus/rivals-auto.mjs";
import "./corpus/carriers-auto.mjs";
import "./corpus/carriers-rules.mjs";
import "./corpus/carriers-wording.mjs";
import "./corpus/smart.mjs";
import "./corpus/graphs.mjs";
import "./corpus/carriers.mjs";
import "./corpus/outside.mjs";
import "./corpus/strays.mjs";
import "./corpus/bodies.mjs";
import "./corpus/kept.mjs";
import "./corpus/looked-into.mjs";
import "./corpus/respond.mjs";
import "./corpus/batches.mjs";
import "./corpus/archived.mjs";
import "./corpus/airside.mjs";
import "./corpus/audio.mjs";
import "./corpus/transcriptions.mjs";
import "./corpus/refused.mjs";
import "./corpus/contents.mjs";
import "./corpus/decisions.mjs";
import "./corpus/media.mjs";
import "./corpus/scans.mjs";
import "./corpus/drawings.mjs";
import "./corpus/image-endpoints.mjs";
import "./corpus/search.mjs";
import "./corpus/search-loop.mjs";
import "./corpus/inner.mjs";
import "./corpus/messages.mjs";
import "./corpus/options.mjs";
import "./corpus/embeddings.mjs";
import "./corpus/single.mjs";
import "./corpus/wishes.mjs";
import "./corpus/gates.mjs";
import "./corpus/chains.mjs";
import "./corpus/aim.mjs";
import "./corpus/listing.mjs";
import "./corpus/aisdk.mjs";
import "./corpus/mcp.mjs";
import "./corpus/mcp-tools.mjs";
import "./corpus/realtime.mjs";
import "./corpus/unverified.mjs";
import "./corpus/drawings-responses.mjs";
import "./corpus/money.mjs";
import "./corpus/holds.mjs";
import "./corpus/mix.mjs";
import "./corpus/found.mjs";
import "./corpus/missing-tables.mjs";
import "./corpus/tool-loads.mjs";
import "./corpus/fuzz.mjs";

export { cases } from "./lib/cases.mjs";
