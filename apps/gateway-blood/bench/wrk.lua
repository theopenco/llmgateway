-- Cross-check of benchtool with wrk: round-robin tenants, every body checked.
-- Env: BENCH_KEYS (file with one API key per line), BENCH_TENANTS, BENCH_BODY, BENCH_EXPECT.
local threads = {}

function setup(thread)
	thread:set("id", #threads)
	table.insert(threads, thread)
end

function init()
	requests = {}
	wrong = 0
	local limit = tonumber(os.getenv("BENCH_TENANTS"))
	local body = os.getenv("BENCH_BODY")
	expect = os.getenv("BENCH_EXPECT")
	for key in io.lines(os.getenv("BENCH_KEYS")) do
		if #requests == limit then
			break
		end
		requests[#requests + 1] = wrk.format("POST", "/v1/chat/completions", {
			["Content-Type"] = "application/json",
			["Accept"] = "*/*",
			["User-Agent"] = "llmgateway-bench/1",
			["X-Forwarded-For"] = "203.0.113.7",
			["Authorization"] = "Bearer " .. key,
		}, body)
	end
	-- Threads start at different tenants so that no tenant sees two of them at once.
	next_request = math.floor(id * #requests / 8)
end

function request()
	next_request = next_request % #requests + 1
	return requests[next_request]
end

function response(status, _, body)
	if status ~= 200 or not body:find(expect, 1, true) or not body:find('"finish_reason":"stop"', 1, true) then
		wrong = wrong + 1
	end
end

function done(summary, latency)
	local failed = summary.errors.connect + summary.errors.read + summary.errors.write + summary.errors.timeout
	for _, thread in ipairs(threads) do
		failed = failed + thread:get("wrong")
	end
	io.write(string.format(
		'JSON {"requests":%d,"failed":%d,"elapsed_s":%.6f,"rps":%.2f,"latency":{"mean_ms":%.4f,"p50_ms":%.4f,"p95_ms":%.4f,"p99_ms":%.4f,"max_ms":%.4f}}\n',
		summary.requests, failed, summary.duration / 1e6, summary.requests / (summary.duration / 1e6),
		latency.mean / 1e3, latency:percentile(50) / 1e3, latency:percentile(95) / 1e3,
		latency:percentile(99) / 1e3, latency.max / 1e3))
end
