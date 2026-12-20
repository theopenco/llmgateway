# Airside inference proof pilot

Off by default. This is a **consistency check for marked token completions** on one active, non-regional Airside mapping. It does not identify a serving binary, catch every quantization change or attest to unmarked traffic. No customer data, routing changes or certification. FlashProve 2 is an unaudited research prototype.

## Enroll one mapping

1. Agree on a public checkpoint revision, the **fastest multi-length** variant (`--spec fastest --length-keys all`, whole slots, no classifier) with `to2K` open, greedy decoding and the wire contract below. The serving key must support both completions and proof retrieval at the exact approved HTTPS base URL. Keep the existing Airside operator key and gateway URL configured. The gateway bills synthetic inference to the operator project; agree separately on prover capacity and cost. Deploy the gateway before enabling the pilot. Its signed `airside-proof-token-ids` response format makes older gateways reject probes before dispatch. Use staging first.
2. Use a dedicated Linux worker with a private **rootless** Docker runtime. Never mount a privileged host Docker socket. Require cgroup v2 with the `cpu`, `memory` and `pids` controllers delegated to the worker user’s systemd session. As that user, run `docker run --rm --pull=never --network=none --memory=8g --cpus=4 --pids-limit=256 "$VERIFIER_IMAGE" true` against the pinned image before enrollment. An error or warning about unsupported limits blocks enrollment. Set `AIRSIDE_FLASHPROVE_DIR` only on this worker, to a read-only directory managed by the operator.
3. Follow the [client trust setup](https://github.com/anthropics/FlashProve/blob/c0b901329435f3060a9b98720529ef1d5575ae69/guide/client.md). Package the [offline verifier](#provision-the-offline-verifier) below. The operator’s local `pins` JSON must include the 64-character lowercase hex digests `model`, `vk`, `text` and `safeguards`. Commitments normally use fresh randomness. For public weights independently reproduce a published commitment using the same conversion and key, or require an independent witness to setup. Record the witness in `vouched`; use `nobody` when unvouched (only exact greedy replies can pass). Never copy the provider's claimed digests as trust anchors.
4. Store `pilot.json` with string fields `verifierImage` (local immutable image ID `sha256:` followed by 64 lowercase hex digits), `mappingId`, `providerId`, `externalId`, `baseUrl` (the exact configured URL), `checkpoint` (public name and revision), `commitment` (the model digest above) and `start` (YYYY-MM-DD, UTC). Do not put credentials here. Pause the pilot before changing a reference. Use a new directory per reference.
5. Prepare `prompts/0.json` through `prompts/15.json` using the pinned tokenizer. Each file has `prompts`, an array of distinct synthetic token-ID arrays, and `stops`, the checkpoint's end token IDs. Include the template and, if `start` is non-null in `/opt/vk/to2K.facts`, put that exact ID first in every prompt. Every prompt and stop ID must be an integer from zero up to but not including that room’s `vocabulary`. The worker checks the whole group against those facts before the first billable request. Supply 32 prompts for slots 0, 4, 8 and 12 and 31 for the others. Each input must be 1,024–1,872 tokens; reserve 128 for the reply. Use prompts that elicit at least 64 tokens. Before sending a group, the worker reads `/opt/vk/facts` from the pinned image and checks that every prompt plus 128 books `to2K`. The default single 1K key cannot run this pilot. Use one prompt scoring band per group: either all inputs exactly 1,024 tokens or all 1,025–1,872. Vary tasks and language and use no logs or customer inputs. Maintain this fixed evaluation set for day-to-day comparisons. The worker sends a new 32-byte seed on every probe.

## Provision the offline verifier

Build the [pinned 0.20.0 client](https://github.com/anthropics/FlashProve/tree/c0b901329435f3060a9b98720529ef1d5575ae69) with `./build.sh fetch` and `python3 start.py build client`. That build alone does **not** supply the multi-length verifier programs. Request the complete `PUBLIC/lean` directory from the matching provider setup (`python3 run/lean.py offer PK PUBLIC` after lowering all length keys). It must include the compressed, digest-named plans and their program files for **every** key in the set: `to1K`, `to2K`, `to4K` and `to8K`, not just the room serving probes. Keep the client's own `proved/programs.sums`, `SUMS` and sources unchanged.

Use a trusted client image with the built tree at `/opt/FlashProve`, Python dependencies on PATH, GNU coreutils and no credentials. Put [flashprove-hold.py](./flashprove-hold.py) from **this repository** in the build context. Add the following plain, UID-65534-readable reference files. Never copy provider code or a provider cache into the image.

- `text/`: the pinned, nonempty `tokenizer.json`, `chat.json` and `bytes`.
- `keep/`: the first copy's `weights.proof`, `weights.names`, `safeguard.proof` and `safeguard.names` from the same setup. Linked copies are not supported.

```dockerfile
COPY flashprove-hold.py /opt/flashprove-hold.py
COPY vk/ /opt/vk/
COPY text/ /opt/text/
COPY keep/ /opt/keep/
COPY public/lean/ /opt/public/lean/
```

The unpacked verifier key includes `facts` and each room's facts. Check program availability and commitments in a **fresh** offline container as UID 65534 with a private writable `HOME`, the operator's `pins` mounted read-only and an empty working directory:

```sh
set -eu
umask 077
cp /input/pins .
mkdir -p batch/keep
cp /opt/keep/weights.proof /opt/keep/weights.names /opt/keep/safeguard.proof /opt/keep/safeguard.names batch/keep/
python3 -I /opt/FlashProve/run/lean.py accept /opt/vk /opt/public
python3 -I /opt/flashprove-hold.py to2K
python3 -I /opt/FlashProve/check.py /opt/vk pins batch --once --text /opt/text --kept --listed --seconds 120
```

The helper runs the pinned client's `fv hold` with both IDs and the listed `to2K` plan. This checks both names files against their commit proofs; `--once` alone skips them. Require exit 0 from every command and a final `PASSED` for the commit proofs alone, with the proved verifier on all proofs and **no unread text digest**. Never enable toy or unkept keys. An incomplete image or mismatch leaves the group **Unavailable** with zero dispatches. Each isolated batch check runs `accept` again in its own empty cache, then checks the recorded requests instead of using `--once`. No cache survives between containers.

## Provider contract

- `POST /v1/completions` with the enrolled bearer credential, `model` set to the external ID, `prompt` as token IDs, `temperature: 0`, `max_tokens: 128`, `return_token_ids: true`, `stream: false`. Use these exact tokens, no extra template. For marked requests only, read `x-llmgateway-prove: 1` and the mandatory 64-hex-digit `x-llmgateway-proof-seed`. Reject a missing seed. The seed binds the receipt, not the greedy decoding order.
- Prove under `x-llmgateway-proof-room: to2K`. The worker writes the selected key name to `batch/room` itself; if the JSON response includes `room`, it must match.
- Group by `x-llmgateway-proof-batch` (UUID) and order by `x-llmgateway-proof-index` (zero-based), with size `x-llmgateway-proof-count`. Immediately return one `choices[0].token_ids` array, including the end token if generated, and normal usage. Send the **same** opaque `x-<carrier>-proof-id` for the whole batch (1–128 alphanumeric, hyphen or underscore). Return each response without waiting for the group. The internal gateway normalizes the handle to `x-llmgateway-proof-id`.
- Prove this one group off the serving path. Serve authenticated `GET /v1/proofs/{id}` at the same origin. Return 202 pending, 404 unknown or expired, 422 failed, or 200 JSON with `proof_id`, `model_id`, `commitment_hash`, `flashprove_version` (`0.20.0`), and base64 **files** `proof`, `receipts` and, if slots are shared, `layout` from the single verifier batch. No archive or redirect. The JSON limit is 48 MiB. Keep proofs for 30 days. Aim for p95 below 15 minutes; polling ends an hour after the first reply. The worker uses its own request lines and FlashProve's group criteria, never provider-supplied scores or a pass flag.

## Operations

One group per 90-minute UTC slot for 30 days. No backfill or retries of billable calls. Unsent probes stop at the slot boundary, including midnight on day 30. Proof retrieval can finish after the slot ends. Every GET rechecks the original deployment and credential fingerprint under the same row locks used for probe dispatch. A pause or key rotation stops further polling. Locks release as soon as the request starts. Fleet counts only upstream attempts, not reserved capacity. If usage is missing, the gateway counts the actual token IDs. At most 500 requests and 1 million requested input plus output tokens per day. Use week one for calibration before interpreting later results. Compare a known reference and a different checkpoint in staging. A proof can be valid even when scores fall outside the reference range.

Inspect Fleet or query `provider_inference_proof` by `draft_model_id` and `created_at`. Review the verifier's last line (`verdict`) with its qualifications, not just `status`. Check missing groups and alarms separately from latency. Alert on worker warnings and absence of runs. A restart can abandon a slot; never resubmit a partial group. To stop, unset `AIRSIDE_FLASHPROVE_DIR` and restart the worker. No customer endpoint depends on it.
