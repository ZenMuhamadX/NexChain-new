# Nexchain Core

**A proof-of-work blockchain with Bitcoin-style mining and Ethereum-style accounts — plus a MetaMask gateway.**

Nexchain Core is a node for a small proof-of-work blockchain. It combines two familiar ideas:

- **Bitcoin-style consensus.** Blocks are not signed by anyone. Security comes from proof of work — SHA-256d over a canonical mining payload with a uint32 little-endian nonce in the final 4 bytes, compact `bits` difficulty — and an external miner performs the work via `nex_getWork` / `nex_submitWork`. The node verifies the work and the hash chain before accepting a block. The genesis reward is burned to an unrecoverable address (like Bitcoin's genesis).

- **Ethereum-style accounts.** Transactions are signed by their sender (secp256k1 / ECDSA) and state is kept per account (balance + nonce). It is account-based, not UTXO-based.

The node is **not EVM-compatible**: it has no EVM execution, no smart contracts, and no ERC-20 layer. To let people hold and move assets with a standard browser wallet such as MetaMask, this repository ships a **MetaMask gateway** (`apps/metamask-gateway/`) that translates between the `eth_*` JSON-RPC methods MetaMask speaks and the node's own JSON-RPC surface.

This README is deliberately plain-spoken: it explains what Nexchain is, what it is not, and how the pieces fit.

## What Nexchain is — and is not

**It is:**

- A proof-of-work chain with keyless external mining (the miner supplies a `minerAddress`; the coinbase pays it; the node never signs or mines itself).
- An account-based chain with ECDSA-signed transactions and per-account balance/nonce state.

**It is not:**

- An EVM chain. There is no EVM, no smart-contract execution, and no ERC-20 token standard.
- A node with a built-in wallet. The node holds no keys; keys live in clients (the browser wallet vault, and MetaMask through the gateway).

## How the chain works

### Consensus (Bitcoin-style PoW)

- A block is a header, a list of transactions, and a hash linking it to the previous block.
- `nex_getWork` returns an opaque lowercase-hex mining payload (built by `buildMiningPayload`); the miner writes the uint32 nonce into the final 4 bytes and computes SHA-256d. Difficulty is a compact `bits` value — an 8-digit hex string such as `"0x1e100000"` on JSON surfaces, quantized to 0.25-bit steps internally.
- `nex_submitWork` sends the solved block; the node verifies work, structure, merkle root, rewards, and difficulty before committing.

### Accounts and transactions (Ethereum-style)

- Transactions are signed by the sender and carry the sender's nonce; balances are account state.
- An address is 20 bytes. The MetaMask-style `0x…` form and the NexChain-style `NxC…` form encode the **same 20 bytes** — only the prefix differs. This byte-identity is what the gateway relies on.

### Node RPC

- The node serves plain JSON-RPC at `POST /rpc`.
- Write methods (`nex_sendTransaction`, `nex_sendRawTransaction`, `nex_getWork`, `nex_submitWork`, `nex_reportMining`) are Basic-Auth protected: they require `RPC_USER` / `RPC_PASSWORD` when set, are loopback-only when unset, and the node refuses to start on a non-loopback bind without them.

## The MetaMask Gateway

Because the node is not EVM-compatible, MetaMask cannot call it directly. The gateway is a separate process (`bun run bridge:start`) that sits between MetaMask and the node.

```
MetaMask (browser / mobile app) ──HTTPS──> Gateway (:8545) ──loopback + Basic Auth──> Node (:8000) ──> Chain
```

- The gateway speaks `eth_*` to MetaMask and translates to the node's `nex_*` methods.
- Read methods are forwarded to the corresponding node methods. The only write method forwarded is `eth_sendRawTransaction`; `nex_getWork`, `nex_submitWork`, `eth_sign`, and `personal_sign` are never forwarded.
- **Registration:** MetaMask signs (via `personal_sign`) a one-time message carrying the chain ID and nonce; the gateway recovers the public key (EIP-191), checks the MetaMask account matches, and stores the `0x… ↔ NxC…` mapping. Without registration, balance queries return zero.
- **Sending:** `eth_sendRawTransaction` accepts EIP-155 format (`v = recovery + 2 × chainId + 35`; chain ID 2010 → `v` 4055/4056), wraps it into a type-`0x03` payload, and the node recovers the sender via `ecrecover`, applies the value and gas conversions (wei → nexu, exact BigInt arithmetic, no rounding), and credits the 20-byte `to` address.

- Two transaction hashes exist for the same transfer: MetaMask sees `keccak(raw)`, the node stores `sha256(0x03 ‖ raw)`.

### Gateway limits

- No EVM, no contracts, no ERC-20 — transfers are plain signed transactions.
- The `to` field must be a 20-byte address; the receipt is always `status: 0x1`.
- MetaMask has no standard RPC for transaction history, so use the block explorer to track transfers.

## Quickstart

```bash
bun run node:start                       # node — JSON-RPC at POST /rpc (default :8000)
bun run miner:rs -- --address NxC...    # external Rust miner (apps/miner-rs)
bun run bridge:start                     # MetaMask gateway (default :8545)
```

- **Node:** serves JSON-RPC; writes are Basic-Auth protected; attempts to create the genesis block on an empty chain (deterministic constants, fail-closed on mismatch).
- **Miner:** external Rust binary that pulls work via `nex_getWork` and submits solutions via `nex_submitWork`.
- **Gateway:** bridges MetaMask (`eth_*`) to the node (`nex_*`).
- **Explorers / wallets:** the Vite explorer (port 5173) and the MV3 wallet popup (port 5184) are separate packages that read the same chain.

## Devnet facts

- Network: devnet · Chain ID: 2010 (`NEX_CHAIN_ID`, fallback 2010)
- Genesis hash: `000009bb2c6b3eff7ba2c3bf5988346b9542f9e1a63091d60b3c2f06ca9f27a6` · Nonce: `1044645`
- Genesis timestamp: `2024-09-28T12:00:00Z` · Initial difficulty: 20 bits · Reward: 0 NXC (burned address `NxC000…0000`)
- No premine; devnet funds are transferred through normal transactions after genesis (e.g. airdrops).

## Status and honest boundaries

- The chain is a normal proof-of-work chain, not a next-generation platform. It does not run smart contracts or dApps, and it is not EVM-compatible.
- The MetaMask gateway makes ordinary wallets usable, but within its stated limits (no contracts, no history via MetaMask RPC, plain transfers only).
- Optional P2P layer (`src/p2p/`) is off by default and provides gossip/chain-sync; consensus rules live in the core node.

## Development and testing

- Full gate suite: `bun run check:all` (offline → P2P → live → explorer phases; Husky pre-push runs it).
- Individual gates include `check` (typecheck), `check:pow`, `check:tx`, `check:difficulty`, `check:mining`, `check:state`, `check:reorg`, `check:journal`, `check:log`, `check:p2p`, `check:rpc`, `check:metamask`, `check:ethTx`, `check:browser`, `check:wallet`, `genesis:check`.

## License

Nexchain Core is released under the MIT license. See [LICENSE](LICENSE).
