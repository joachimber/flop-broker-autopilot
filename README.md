# flop-broker-autopilot

Multi-model endpoint discovery, cryptographic `info-proof` admission (`flop-static-miners/v1`), and fee-multiplier guard sidecar for FLOP's official [`tools/broker`](https://github.com/flop-labs/network/blob/main/networks/testnet-broker.md) gateway (`ghcr.io/flop-labs/flop-core/broker-gateway`).

## What it solves for broker operators

When running FLOP's stock `tools/broker` setup on Testnet runtime `1014058`:

1. **Automatic HTTPS endpoint discovery:** Signed chain offers do not include miner HTTPS URLs. `flop-broker-autopilot` discovers live HTTPS origins from public directories (default `https://flopmesh.com/api/miners?all=1`), filters workers that are offline or gas-paused, and checks each candidate directly with FLOP's cryptographic `/session/info-proof` enclave session-key challenge (`computeChannel.fetchProvenSessionInfo`).
2. **Multi-model, multi-miner `static-miners.json` renewal:** Stock `static-miner.mjs admit` writes a single miner entry for one model and expires after 24 hours. Autopilot proves up to `N` healthy, low-latency miners **per model** and atomically replaces `miners/static-miners.json` on a schedule so `broker-gateway` reloads routes without a restart.
3. **`MAX_BUDGET_FLOP` offer matching on runtime `>=1014058`:** After `computeChannel.basePerTurn` changed to `1` atom on chain, `forceSettlePayable(basePerTurn, 1, 1n, pricePerGn)` evaluates to `~2e-8 FLOP`, below live Testnet `minEscrow` offers. Autopilot matches offers up to `--max-budget-flop` (default `10` FLOP) while verifying `blacklisted === false` and `fraudUpheld === 0`.
4. **Fee-multiplier spike guard:** Reads `transactionPayment.nextFeeMultiplier` at finalized head and preserves unexpired warm routes when L1 fees exceed `--max-fee-multiplier`, avoiding unnecessary channel churn during congestion spikes.

## Quick start

```bash
git clone https://github.com/joachimber/flop-broker-autopilot.git
cd flop-broker-autopilot
npm install
npm test
```

### Read-only dry run against FLOP Testnet (spends 0 FLOP)

```bash
npm run dry-run
```

### Write and maintain `miners/static-miners.json` for `broker-gateway`

```bash
node ./src/broker-autopilot.mjs \
  --models qwen/qwen3-14b,qwen/qwen3-8b,qwen/qwen3-4b \
  --limit-per-model 5 \
  --max-budget-flop 10 \
  --max-fee-multiplier 75 \
  --interval-min 15 \
  --out ~/flop-broker/miners/static-miners.json
```

See [`examples/compose.autopilot.yaml`](examples/compose.autopilot.yaml) to run it as a Docker Compose sidecar next to `broker-gateway`.

## License

MIT
