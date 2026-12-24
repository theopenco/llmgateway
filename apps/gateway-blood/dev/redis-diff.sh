#!/usr/bin/env bash
# Compares the Redis commands both gateways issue for one warm request, JSON then streaming.
set -euo pipefail
. "$(cd "$(dirname "$0")" && pwd)/stackvars.sh"
mkdir -p "$BENCH_ROOT/logs"
cd "$BENCH_ROOT"
TOKEN="${TOKEN:-test-token}"
H=(-H "authorization: Bearer $TOKEN" -H 'content-type: application/json' -H 'x-forwarded-for: 203.0.113.7')
B='{"model":"openai/gpt-4o-mini","messages":[{"role":"system","content":"You are concise."},{"role":"user","content":"Say hello in one sentence."}]}'
S='{"model":"openai/gpt-4o-mini","stream":true,"messages":[{"role":"system","content":"You are concise."},{"role":"user","content":"Say hello in one sentence."}]}'
for side in ts:14001 blood:14002; do
	name="${side%%:*}"
	port="${side##*:}"
	for shape in json stream; do
		body="$B"
		[ "$shape" = stream ] && body="$S"
		curl -s -m 10 -o /dev/null "http://127.0.0.1:$port/v1/chat/completions" "${H[@]}" -d "$body"
		sleep 0.5
		redis-cli -p "$REDIS_PORT" monitor >"logs/diff-$name-$shape.txt" &
		pid=$!
		sleep 0.3
		curl -s -m 10 -o "logs/diff-$name-$shape.body" "http://127.0.0.1:$port/v1/chat/completions" "${H[@]}" -d "$body"
		sleep 0.5
		kill $pid
		wait $pid 2>/dev/null || true
	done
done
node - <<'EOF'
const fs = require("fs");
const load = (name) =>
	fs
		.readFileSync(`logs/${name}.txt`, "utf8")
		.split("\n")
		.filter((line) => /^[0-9.]+ \[0 127/.test(line))
		.map((line) => {
			const args = [...line.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((match) => match[1]);
			return { t: Number(line.split(" ")[0]), from: line.split(" ")[2], args };
		})
		// Other tools may be talking to this Redis: keep the connection that logged the request.
		.filter((item, _, all) => item.from === all.find((other) => other.args[0] === "lpush" && other.args[1].startsWith("log_queue"))?.from);
const norm = ({ args }) =>
	args
		.map((arg, i) =>
			args[0] === "lpush" && i === 2
				? "ROW"
				: arg
						.replace(/\d{13}:[0-9a-f-]{36}/g, "MEMBER")
						.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "UUID")
						.replace(/\b179\d{10}\b/g, "MS"),
		)
		.join(" ")
		.replace(/^SET /, "set ");
for (const shape of ["json", "stream"]) {
	const a = load(`diff-ts-${shape}`);
	const b = load(`diff-blood-${shape}`);
	const A = a.map(norm);
	const B = b.map(norm);
	const span = (list) => ((list.at(-1).t - list[0].t) * 1000).toFixed(2);
	console.log(`${shape}: ts ${A.length} commands in ${span(a)} ms, blood ${B.length} in ${span(b)} ms, identical: ${JSON.stringify(A) === JSON.stringify(B)}`);
	for (let i = 0; i < Math.max(A.length, B.length); i++) {
		if (A[i] !== B[i]) {
			console.log(` #${i}\n  ts    ${(A[i] ?? "-").slice(0, 260)}\n  blood ${(B[i] ?? "-").slice(0, 260)}`);
			break;
		}
	}
	const row = (list) => JSON.parse(JSON.parse(`"${list.find((item) => item.args[0] === "lpush").args[2]}"`));
	const ra = row(a);
	const rb = row(b);
	const same = JSON.stringify(Object.keys(ra)) === JSON.stringify(Object.keys(rb));
	const diffs = [...new Set([...Object.keys(ra), ...Object.keys(rb)])].filter((key) => JSON.stringify(ra[key]) !== JSON.stringify(rb[key]));
	console.log(`  log row: same key order ${same}; differing fields: ${diffs.map((key) => `${key} ${JSON.stringify(ra[key])?.slice(0, 60)} | ${JSON.stringify(rb[key])?.slice(0, 60)}`).join("\n    ")}`);
}
EOF
