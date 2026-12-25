# flop-broker-autopilot

> **Please use FLOP's official image 0.1.882 instead of the patch in this repository** (25 December 2026). [FLOP's broker guide](https://github.com/flop-labs/network/blob/main/networks/testnet-broker.md) uses it. It has its own settings for higher minimum escrows, tips and waiting times, and it can refresh routes from a directory. FLOP asks operators to remove local patches before they switch.
>
> The patch below is only for 0.1.770, and it doesn't fully solve [`flop-labs/network#4446`](https://github.com/flop-labs/network/issues/4446). It lifts the limit in `openingLimit`, but `offerEligibility` still rejects every offer above the request's own quote when an ordinary API key is used.

Drop-in toolkit for [FLOP Testnet brokers](https://github.com/flop-labs/network/blob/main/networks/testnet-broker.md) (`broker-gateway` `0.1.770`).

Fixes the three blockers currently stopping self-hosted brokers from routing to independent miners on runtime `1014058` — without rebuilding FLOP's Cosign-verified Docker image:

1. **Minimum-escrow `1 G_n` limit ([`flop-labs/network#4446`](https://github.com/flop-labs/network/issues/4446)):** On runtime `1014058`, `computeChannel.basePerTurn` is `1` atom, so stock `0.1.770` and `static-miner.mjs` reject any miner offer whose `minEscrow` is above `~0.00000002 FLOP` (nearly every miner on Testnet uses `0.5–10 FLOP`). Adds `BROKER_MAX_MIN_ESCROW_FLOP` (default `10` FLOP).
2. **Untipped channel opens expiring in busy blocks ([`flop-labs/network#4396`](https://github.com/flop-labs/network/issues/4396)):** Stock `0.1.770` signs channel opens, closes, and timeouts with `tip: 0` and stops waiting for finality after `60s`. When blocks are full at `100x` fees, untipped opens expire (`HTTP 409 miner_unavailable`). Adds `BROKER_TX_TIP_FLOP` (default `0.2` FLOP) and `BROKER_FINALITY_WAIT_MS` (default `120000` ms).
3. **Automatic multi-miner endpoint discovery & renewal:** Chain offers do not include miner HTTPS URLs, and stock `static-miner.mjs admit` overwrites `miners/static-miners.json` with a single miner that expires in 24h. Autopilot finds live HTTPS endpoints automatically, runs FLOP's cryptographic `/session/info-proof` check against each miner, and keeps multiple healthy miners **per model** fresh in `miners/static-miners.json`.

---

## Setup (on top of FLOP's broker guide)

Assumes you already created `~/flop-broker` following [`networks/testnet-broker.md`](https://github.com/flop-labs/network/blob/main/networks/testnet-broker.md).

```bash
git clone https://github.com/joachimber/flop-broker-autopilot.git
cd flop-broker-autopilot
npm install
```

### Step 1 — Patch `broker-gateway` `0.1.770` (`#4446` + `#4396`)

Extracts the three plain JS files from your verified `BROKER_IMAGE`, adds `BROKER_MAX_MIN_ESCROW_FLOP` and `BROKER_TX_TIP_FLOP`, checks their syntax, and writes a read-only Docker Compose overlay (`compose.patches.yaml`):

```bash
node ./src/patch-gateway.mjs ~/flop-broker --max-min-escrow 10 --tip 0.2
```

### Step 2 — Populate `miners/static-miners.json` automatically

Discovers live miner HTTPS endpoints, verifies their signed chain offers + enclave `/session/info-proof` signatures, and writes `~/flop-broker/miners/static-miners.json` (run with `--once` to populate once, or omit `--once` to refresh every 15 minutes):

```bash
node ./src/broker-autopilot.mjs \
  --once \
  --models qwen/qwen3-14b,qwen/qwen3-8b,qwen/qwen3-4b \
  --limit-per-model 8 \
  --max-budget-flop 10 \
  --prefer-operator YOUR_OPERATOR_NAME \
  --out ~/flop-broker/miners/static-miners.json
```

*(If you also run your own miners, pass `--prefer-operator <name>` to include your fleet first alongside a diverse pool of independent operators; omit it if you only run a broker.)*

### Step 3 — Start (or restart) your broker with the patch overlay

```bash
cd ~/flop-broker
docker compose -f compose.yaml -f compose.patches.yaml up -d
```

To adjust the escrow cap or transaction tip later, edit `BROKER_MAX_MIN_ESCROW_FLOP` or `BROKER_TX_TIP_FLOP` in `~/flop-broker/compose.patches.yaml` and run `docker compose -f compose.yaml -f compose.patches.yaml up -d`.

---

## Settings

| Variable / Flag | Default | Meaning |
|---|---|---|
| `BROKER_MAX_MIN_ESCROW_FLOP` (`--max-min-escrow`) | `10` | Highest miner `minEscrow` (in FLOP) `broker-gateway` accepts when opening a channel (`#4446`). |
| `BROKER_TX_TIP_FLOP` (`--tip`) | `0.2` | Priority tip (in FLOP) attached to broker channel opens, settlements, and timeouts (`#4396`). Set `0` to disable. |
| `BROKER_FINALITY_WAIT_MS` (`--finality-wait-ms`) | `120000` | How long (in ms) `broker-gateway` waits for block finality before marking an opening unknown (`#4396`). |
| `--limit-per-model` | `8` | Number of `info-proof`-verified miners kept in `static-miners.json` per model (spread across multiple operators). |
| `--prefer-operator` | *(none)* | Optional operator name(s) or domain substring to prioritize first before filling remaining slots from the public pool. |
| `--max-fee-multiplier` | `150` | Holds existing warm routes instead of rotating miners when `transactionPayment.nextFeeMultiplier` exceeds this cap. |

See [`examples/compose.autopilot.yaml`](examples/compose.autopilot.yaml) to keep `broker-autopilot.mjs` running continuously as a sidecar container so routes never expire after 24 hours.

## License

MIT
