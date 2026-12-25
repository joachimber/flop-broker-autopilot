#!/usr/bin/env node
// Extracts and patches the three JS modules from a Cosign-verified `broker-gateway:0.1.770` image
// so an operator can mount them read-only (`:ro`) in Docker Compose without rebuilding the image.
//
// Fixes:
//   1. flop-labs/network#4446 — `openingLimit` in `dist/session-offers.js` caps API-key `minEscrow` at 1 G_n (~2e-8 FLOP).
//      Adds `BROKER_MAX_MIN_ESCROW_FLOP` (or `MAX_BUDGET_FLOP`) override.
//   2. flop-labs/network#4396 — `dist/session-pool-submitter.js` signs channel transactions with `tip: 0` and gives up after 60 s.
//      Adds `BROKER_TX_TIP_FLOP` (e.g. `0.2`) and `BROKER_FINALITY_WAIT_MS` (default `120000`), and updates
//      `dist/owner-broker-budget.js` so `tip` is included in `feeLimit` (and runtime `1014058` is recognized).

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import vm from "node:vm";

const DEFAULT_IMAGE =
  "ghcr.io/flop-labs/flop-core/broker-gateway@sha256:771e45a3027e58177d311a55fac0cbcb1e523ef88a4f20717f362d2371b1cf7e";

function replaceExactOnce(src, label, target, replacement) {
  if (src.includes(replacement)) return src; // idempotent if already patched
  const count = src.split(target).length - 1;
  if (count !== 1) {
    throw new Error(`[patch-gateway] Expected exactly 1 match for ${label}, found ${count}`);
  }
  return src.replace(target, replacement);
}

export function patchSessionOffersJs(src) {
  const target = `async function openingLimit(at, sdk, model) {
    return sdk.forceSettlePayable(BigInt(at.consts.computeChannel.basePerTurn.toString()), 1, 1n, await sdk.readModelPricePerGn(at, model));
}`;
  const replacement = `async function openingLimit(at, sdk, model) {
    const oneGn = sdk.forceSettlePayable(BigInt(at.consts.computeChannel.basePerTurn.toString()), 1, 1n, await sdk.readModelPricePerGn(at, model));
    const cfg = Number(process.env.BROKER_MAX_MIN_ESCROW_FLOP ?? process.env.MAX_BUDGET_FLOP ?? 0);
    if (Number.isFinite(cfg) && cfg > 0) {
        const cap = BigInt(Math.round(cfg * 1e6)) * 1000000000000n;
        if (cap > oneGn) return cap;
    }
    return oneGn;
}`;
  const out = replaceExactOnce(src, "session-offers.js openingLimit", target, replacement);
  new vm.Script(out, { filename: "session-offers.js" });
  return out;
}

export function patchSessionPoolSubmitterJs(src) {
  const targetSign = `            const signingOptions = { nonce: nonce.toString(), era, blockHash };`;
  const replacementSign = `            const tipFlop = Number(process.env.BROKER_TX_TIP_FLOP ?? 0);
            const tipAtoms = Number.isFinite(tipFlop) && tipFlop > 0 ? BigInt(Math.round(tipFlop * 1e6)) * 1000000000000n : 0n;
            const signingOptions = tipAtoms > 0n ? { nonce: nonce.toString(), era, blockHash, tip: tipAtoms } : { nonce: nonce.toString(), era, blockHash };`;

  const targetWait = `            const timer = setTimeout(() => finish(new Error("pooled transaction finality unknown; recovery retained")), 60_000);`;
  const replacementWait = `            const waitMs = Math.max(15_000, Number(process.env.BROKER_FINALITY_WAIT_MS ?? 120_000) || 120_000);
            const timer = setTimeout(() => finish(new Error("pooled transaction finality unknown; recovery retained")), waitMs);`;

  let out = replaceExactOnce(src, "session-pool-submitter.js signingOptions", targetSign, replacementSign);
  out = replaceExactOnce(out, "session-pool-submitter.js finality timer", targetWait, replacementWait);
  new vm.Script(out, { filename: "session-pool-submitter.js" });
  return out;
}

export function patchOwnerBrokerBudgetJs(src) {
  const targetSpec = `    if (api.genesisHash.toHex() !== TESTNET || (spec !== 1014049 && spec !== 1014057)`;
  const replacementSpec = `    if (api.genesisHash.toHex() !== TESTNET || (spec !== 1014049 && spec !== 1014057 && spec !== 1014058)`;

  const targetQuote = `    const signing = { ...options, tip: 0, genesisHash: api.genesisHash, runtimeVersion: runtime,
        signedExtensions: api.registry.signedExtensions, version: api.extrinsicVersion };
    const bytes = tx.signFake(address, signing).toU8a();
    const estimate = await view.call.transactionPaymentApi.queryInfo(bytes, bytes.length);
    const fee = BigInt(String(estimate.partialFee));
    if (fee <= 0n)
        throw new Error("owner broker fee bound is unavailable");
    return { signing, feeLimit: (fee * 5n + 3n) / 4n };`;

  const replacementQuote = `    const tip = BigInt(options.tip ?? 0);
    const signing = { ...options, tip, genesisHash: api.genesisHash, runtimeVersion: runtime,
        signedExtensions: api.registry.signedExtensions, version: api.extrinsicVersion };
    const bytes = tx.signFake(address, signing).toU8a();
    const estimate = await view.call.transactionPaymentApi.queryInfo(bytes, bytes.length);
    const fee = BigInt(String(estimate.partialFee));
    if (fee <= 0n)
        throw new Error("owner broker fee bound is unavailable");
    return { signing, feeLimit: (fee * 5n + 3n) / 4n + tip };`;

  let out = replaceExactOnce(src, "owner-broker-budget.js spec check", targetSpec, replacementSpec);
  out = replaceExactOnce(out, "owner-broker-budget.js signing quote", targetQuote, replacementQuote);
  new vm.Script(out, { filename: "owner-broker-budget.js" });
  return out;
}

function readBrokerEnvImage(brokerDir) {
  const envFile = join(brokerDir, ".env");
  if (!existsSync(envFile)) return null;
  for (const line of readFileSync(envFile, "utf8").split("\n")) {
    const m = /^\s*BROKER_IMAGE\s*=\s*(.+?)\s*$/.exec(line);
    if (m) return m[1].replace(/^["']|["']$/g, "");
  }
  return null;
}

function extractFromDocker(image, containerPath) {
  return execFileSync(
    "docker",
    ["run", "--rm", "--platform", "linux/amd64", "--entrypoint", "cat", image, containerPath],
    { encoding: "utf8", maxBuffer: 10 * 1024 * 1024 }
  );
}

export function buildComposeOverlayYaml({ maxMinEscrowFlop = 10, txTipFlop = 0.2, finalityWaitMs = 120000 } = {}) {
  return `# Read-only patch overlay for FLOP's broker-gateway:0.1.770 (fixes #4446 minEscrow + #4396 tx tips)
# Start with: docker compose -f compose.yaml -f compose.patches.yaml up -d
services:
  broker:
    environment:
      BROKER_MAX_MIN_ESCROW_FLOP: "${maxMinEscrowFlop}"
      BROKER_TX_TIP_FLOP: "${txTipFlop}"
      BROKER_FINALITY_WAIT_MS: "${finalityWaitMs}"
    volumes:
      - ./patches/session-offers.js:/app/dist/session-offers.js:ro
      - ./patches/session-pool-submitter.js:/app/dist/session-pool-submitter.js:ro
      - ./patches/owner-broker-budget.js:/app/dist/owner-broker-budget.js:ro
`;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  let brokerDir = ".";
  let image = process.env.BROKER_IMAGE || "";
  let maxMinEscrowFlop = Number(process.env.BROKER_MAX_MIN_ESCROW_FLOP || 10);
  let txTipFlop = Number(process.env.BROKER_TX_TIP_FLOP || 0.2);
  let finalityWaitMs = Number(process.env.BROKER_FINALITY_WAIT_MS || 120000);

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--image") image = args[++i];
    else if (args[i] === "--max-min-escrow") maxMinEscrowFlop = Number(args[++i]);
    else if (args[i] === "--tip") txTipFlop = Number(args[++i]);
    else if (args[i] === "--finality-wait-ms") finalityWaitMs = Number(args[++i]);
    else if (!args[i].startsWith("--")) brokerDir = args[i];
  }

  const targetDir = resolve(brokerDir);
  const resolvedImage = image || readBrokerEnvImage(targetDir) || DEFAULT_IMAGE;
  const patchesDir = join(targetDir, "patches");
  mkdirSync(patchesDir, { recursive: true });

  console.log(`[patch-gateway] Extracting /app/dist files from ${resolvedImage}...`);
  const offersRaw = extractFromDocker(resolvedImage, "/app/dist/session-offers.js");
  const submitterRaw = extractFromDocker(resolvedImage, "/app/dist/session-pool-submitter.js");
  const budgetRaw = extractFromDocker(resolvedImage, "/app/dist/owner-broker-budget.js");

  writeFileSync(join(patchesDir, "session-offers.js"), patchSessionOffersJs(offersRaw), "utf8");
  writeFileSync(join(patchesDir, "session-pool-submitter.js"), patchSessionPoolSubmitterJs(submitterRaw), "utf8");
  writeFileSync(join(patchesDir, "owner-broker-budget.js"), patchOwnerBrokerBudgetJs(budgetRaw), "utf8");

  const overlayPath = join(targetDir, "compose.patches.yaml");
  writeFileSync(overlayPath, buildComposeOverlayYaml({ maxMinEscrowFlop, txTipFlop, finalityWaitMs }), "utf8");

  console.log(`[patch-gateway] Wrote verified read-only patches to ${patchesDir}/`);
  console.log(`[patch-gateway] Wrote Compose overlay to ${overlayPath}`);
  console.log(`\nNext step inside ${targetDir}:`);
  console.log(`  docker compose -f compose.yaml -f compose.patches.yaml up -d`);
}
