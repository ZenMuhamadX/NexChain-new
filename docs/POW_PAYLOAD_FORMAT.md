# NexChain mining payload format (forks `pow-bytes` + `job-salt`, layout 3)

This file is the single source of truth for the opaque `nex_getWork.payload`
introduced by the `pow-bytes` fork. Both the TypeScript node and the Rust miner
must implement it exactly.

## Transport

`nex_getWork.payload` is a lowercase hex string of a canonical byte buffer.
It is opaque to the miner: the miner must not parse, re-encode, or reconstruct
it. JSON-RPC cannot carry raw bytes, hence hex on the wire.

The buffer contains **all** commitments that lived in the old canonical JSON
preimage (removed in this fork), plus a 4-byte nonce slot at the very end. There
are no JSON keys, no whitespace, and no decimal nonce text.

## Layout

All integers are little-endian. Hashes/addresses are raw bytes, not hex text.

| offset | size | field             | encoding                                                                   |
| -----: | ---: | ----------------- | -------------------------------------------------------------------------- |
|      0 |    4 | magic             | `u32le = 0x4e584d31` (ASCII `"NXM1"` big-endian; wire bytes `31 4d 58 4e`) |
|      4 |    2 | layoutVersion     | `u16le = 3`                                                                |
|      6 |    8 | salt              | raw 8 bytes from `header.salt` (16 lowercase hex chars)                    |
|     14 |   32 | previousBlockHash | raw 32 bytes from 64-hex                                                   |
|     46 |    8 | timestampMs       | `u64le`, full block timestamp                                              |
|     54 |    1 | versionMajor      | `u8` from block `version`                                                  |
|     55 |    1 | versionMinor      | `u8`                                                                       |
|     56 |    1 | versionPatch      | `u8`                                                                       |
|     57 |    1 | hashingAlgorithm  | `u8` enum: `1 = SHA256D`                                                   |
|     58 |    4 | bits              | `u32le` compact difficulty                                                 |
|     62 |   32 | stateRoot         | raw 32 bytes from 64-hex                                                   |
|     94 |    4 | height            | `u32le`                                                                    |
|     98 |   32 | merkleRoot        | raw 32 bytes; strip `TxC` prefix if present                                |
|    130 |    4 | chainId           | `u32le`                                                                    |
|    134 |    1 | status            | `u8` enum: `1 = confirmed`, `2 = pending`, `0 = other`                     |
|    135 |    8 | blockReward       | `u64le` nexu amount                                                        |
|    143 |   20 | minerId           | raw 20 bytes of `NxC` address                                              |
|    163 |    8 | totalReward       | `u64le` nexu amount                                                        |
|    171 |    8 | coinbaseAmount    | `u64le` nexu amount                                                        |
|    179 |   20 | coinbaseReceiver  | raw 20 bytes of `NxC` address                                              |
|    199 |    2 | extraDataLen      | `u16le` byte length of `coinbaseTransaction.extraData`                     |
|    201 |    N | extraData         | raw bytes, optional `0x` prefix stripped                                   |
|  201+N |    4 | nonce             | `u32le` slot; template value is `0`                                        |

Base length before `extraData` is 201 bytes. Total length is `205 + N`.

## Per-job salt

The 8 salt bytes are minted when a **new** job is built
(`createBlockTemplate`), so every distinct `(tip, minerAddress)` job gets its
own puzzle. A cached job keeps its salt until the tip moves or the job expires;
two miners with different reward addresses never share a preimage. The salt is
carried in `header.salt`, committed by the block hash, and transmitted in the
P2P block codec — a peer cannot change it without invalidating the PoW. Genesis
uses a fixed all-zero salt so it stays deterministic.

## Mining rule

The miner writes `nonce.to_le_bytes()` into the last four bytes, then computes:

```text
hash = SHA256(SHA256(payloadBytes))
```

The digest is compared big-endian against `compactToTarget(bits)`:
`hash <= target`. Do not reverse the digest for display/target comparison;
NexChain does not use Bitcoin's reversed display convention.

Nonce is `uint32` in the range `0..4294967295`. If exhausted, get a fresh job;
do not wrap to `0` and do not mutate any other field locally.

## Metadata

`nex_getWork` keeps flat metadata (`status`, `jobId`, `difficulty`, `height`,
`previousBlockHash`, `minerAddress`, `expiresAt`, `targetBlockTimeMs`) for UI
and logging. Metadata is derived from the same job but is **never** an input to
hashing. `difficulty` must equal the `bits` field in the payload.

## Long-poll `nex_getWork` (optional, non-consensus)

The payload format above is unchanged. Long-poll is a transport convenience:
the same `WorkOk` shape comes back, just later.

```json
{
	"minerAddress": "NxC…",
	"longPoll": true,
	"jobId": "<jobId currently being mined>",
	"timeoutMs": 25000
}
```

- The node only holds the request when `jobId` is the live job for that
  `minerAddress`. A stale/absent `jobId` returns the current job immediately,
  so an old miner that sends no `jobId` is never delayed.
- `timeoutMs` is clamped to 5000–60000; the default is 25000. On timeout the
  node returns the **same** job, so the miner can simply repeat the call.
- The request is released as soon as the chain tip changes (new block, reorg).
  The waiter does **not** carry a job: the node re-enters the normal
  `nex_getWork` path, so template building and validation stay single-source.
- Only one waiter per `minerAddress` (cap 100 overall); a second request for
  the same address is answered immediately with the current job.
- `nex_getWork` does not hold the serial work queue while waiting, so
  `nex_submitWork` from another miner is never blocked behind a long-poll.

Miners should watch on a **separate connection** from the one used to submit,
otherwise the submit would wait behind the held request.

## Mining statistics (non-consensus)

`nex_getMiningStats` (read-only) returns in-memory counters: work requests,
jobs created/reused, long-poll requests/wakes/timeouts, active waiters,
submit outcomes (accepted/stale/bad hash/low difficulty), the last job and the
last accepted block. They are process observability, not chain state, and are
reset by a node restart.

`nex_reportMining` (write/auth) accepts optional miner telemetry
`{minerAddress, hashRate, jobId?, height?}` and stores it in the same
in-memory table (`miners[]`). Reporting is best-effort: a failed report must
never affect mining or `nex_submitWork`.

## Fork identity

- block `hashingAlgorithm` becomes `SHA256D`
- block `version` becomes `0.2.0`
- P2P wire version becomes `4`
- payload layout version `3` adds an 8-byte per-job salt at offset 6
- genesis nonce/hash re-solved to `1044645` /
  `000009bb2c6b3eff7ba2c3bf5988346b9542f9e1a63091d60b3c2f06ca9f27a6`
- existing `data/` directories are incompatible and must be reset
