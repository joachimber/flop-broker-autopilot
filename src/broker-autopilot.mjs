#!/usr/bin/env node
// flop-broker-autopilot: Multi-Model, Multi-Miner Discovery, Cryptographic `info-proof` Admission,
// and Fee-Multiplier Guard Sidecar for FLOP Labs' official `broker-gateway` (`tools/broker`).
//
// Why this exists (fixing 3 critical gaps in FLOP's `tools/broker/static-miner.mjs` & `cost.mjs`):
//   1. `static-miner.mjs` requires manually pasting HTTPS endpoints ("there is no public directory of endpoints yet").
//      Autopilot discovers live HTTPS endpoints automatically from public directories + custom seed lists.
//   2. `static-miner.mjs admit` overwrites `miners/static-miners.json` with ONE single miner for ONE model that expires in 24h!
//      Autopilot cryptographically proves (`cc.fetchProvenSessionInfo`) up to N healthy, low-latency miners PER MODEL
//      and atomically writes a unified `flop-static-miners/v1` file before routes expire, hot-reloaded by `broker-gateway`.
//   3. `broker-gateway` has NO fee-multiplier limit ("This setup has no fee limit").
//      Autopilot checks `transactionPayment.nextFeeMultiplier` on finalized head; when L1 fee multiplier exceeds
//      `--max-fee-multiplier` (e.g. 50x), it preserves existing warm miners so `broker-gateway` reuses open channels
//      instead of churning fresh channel openings during congestion spikes.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  computeChannel as cc,
  connectFlopApi,
  getFlopNetworkProfile,
  listDirectSessionOffers,
  readMeasuredRoot,
} from "@flop-labs/sdk";

const PRECISIONS = ["FP32", "FP16", "BF16", "INT8", "INT4", "Mixed"];
const hex = (u8) => `0x${Buffer.from(u8).toString("hex")}`;
const bytes = (h) => Buffer.from(String(h).replace(/^0x/, ""), "hex");
const formatFlop = (atoms) => {
  const s = BigInt(atoms).toString().padStart(19, "0");
  return `${s.slice(0, -18)}.${s.slice(-18)}`.replace(/\.?0+$/, "") || "0";
};

async function getJson(url, timeoutMs = 25_000) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (res.ok) return res.json();
    if (attempt >= 3 || ![429, 502, 503, 504].includes(res.status)) {
      throw new Error(`${url} HTTP ${res.status}`);
    }
    await new Promise((r) => setTimeout(r, attempt * 2000));
  }
}

export function normalizeBareHttpsOrigin(rawEndpoint) {
  try {
    const u = new URL(String(rawEndpoint).trim());
    if (u.protocol !== "https:" || u.username || u.password) return null;
    return u.origin;
  } catch {
    return null;
  }
}

/** Pull miner -> { endpoint, latencyMs, ready, capacityFits, operator, capGflops } from public directories. */
export async function discoverDirectoryEndpoints({
  directoryUrls = [process.env.FLOP_DIRECTORY_URL || "https://flopmesh.com/api/miners?all=1&limit=2500"],
  excludeFlaggedSybil = process.env.FLOP_EXCLUDE_FLAGGED !== "0",
  integrityUrl = process.env.FLOP_INTEGRITY_URL || "https://flopmesh.com/api/integrity",
} = {}) {
  const flaggedMiners = new Set();
  if (excludeFlaggedSybil && integrityUrl) {
    try {
      const integ = await getJson(integrityUrl, 15_000);
      const perMiner = integ?.perMiner || integ?.miners || {};
      if (Array.isArray(perMiner)) {
        for (const m of perMiner) {
          if (m?.miner && (m.sybil || Number(m.flaggedPct || 0) >= 50)) flaggedMiners.add(m.miner);
        }
      } else if (typeof perMiner === "object") {
        for (const [addr, info] of Object.entries(perMiner)) {
          if (info?.syb || info?.sybil || Number(info?.flaggedPct || 0) >= 50) flaggedMiners.add(addr);
        }
      }
    } catch {
      // Non-fatal: proceed with directory + chain cryptographic info-proof verification
    }
  }

  const byMiner = new Map();
  for (const url of directoryUrls) {
    try {
      const payload = await getJson(url, 25_000);
      const list = Array.isArray(payload) ? payload : payload?.miners || payload?.data || [];
      for (const row of list) {
        const miner = row?.miner || row?.wallet || row?.address;
        const origin = normalizeBareHttpsOrigin(row?.endpoint || row?.url);
        if (!miner || !origin) continue;
        if (flaggedMiners.has(miner)) continue;
        if (row.ready === false || row.gasPaused === true) continue;

        const prev = byMiner.get(miner);
        const candidate = {
          miner,
          endpoint: origin,
          operator: row.operator || "independent",
          model: row.model || null,
          ready: row.ready !== false,
          capacityFits: row.capacity_fits !== false,
          freeSlots: Number(row.capacity_free_slots ?? 1),
          capGflops: Number(row.cap_gflops ?? 0),
          latencyMs: Number(row.latencyMs ?? 9999),
        };
        if (!prev || (candidate.capacityFits && !prev.capacityFits) || candidate.latencyMs < prev.latencyMs) {
          byMiner.set(miner, candidate);
        }
      }
    } catch (err) {
      console.error(`[autopilot] directory fetch warning (${url}): ${err.message}`);
    }
  }
  return { byMiner, flaggedCount: flaggedMiners.size };
}

/** Run one full discovery + chain fee check + cryptographic `info-proof` admission cycle. */
export async function runAutopilotCycle({
  network = process.env.FLOP_NETWORK || "testnet",
  rpcUrl = process.env.FLOP_RPC,
  catalogUrl = process.env.FLOP_CATALOG_URL || "https://gateway.testnet.flop.network",
  offersUrl = process.env.FLOP_INDEXER_URL || "https://mailbox.testnet.flop.network",
  directoryUrls,
  modelsFilter = (process.env.FLOP_MODELS || "").split(",").map((s) => s.trim()).filter(Boolean),
  limitPerModel = Number(process.env.FLOP_MINERS_PER_MODEL || 5),
  maxBudgetFlop = Number(process.env.MAX_BUDGET_FLOP || 10),
  maxDurationBlocks = Number(process.env.MAX_DURATION_BLOCKS || 3600),
  maxFeeMultiplier = Number(process.env.FLOP_MAX_FEE_MULTIPLIER || 150),
  admissionHours = 24,
  outFile = process.env.GATEWAY_STATIC_MINERS_FILE || "./miners/static-miners.json",
  dryRun = false,
  concurrency = 4,
} = {}) {
  const profile = getFlopNetworkProfile(network);
  const api = await connectFlopApi(rpcUrl || profile.rpc, undefined, {
    expectedGenesisHash: profile.expectedGenesisHash,
  });

  try {
    await cc.ready();
    const headHash = await api.rpc.chain.getFinalizedHead();
    const [header, at] = await Promise.all([api.rpc.chain.getHeader(headHash), api.at(headHash)]);
    const finalizedBlock = header.number.toNumber();
    const rawMult = (await at.query.transactionPayment.nextFeeMultiplier()).toBigInt();
    const feeMultiplier = Number(rawMult) / 1e18;
    const basePerTurn = BigInt(at.consts.computeChannel.basePerTurn.toString());
    const blockMs = Number(at.consts.babe.expectedBlockTime.toString());

    // Fee-multiplier guard: if fee multiplier exceeds operator cap and an unexpired static-miners.json exists, preserve warm routes!
    if (feeMultiplier > maxFeeMultiplier && existsSync(outFile)) {
      try {
        const existing = JSON.parse(readFileSync(outFile, "utf8"));
        const now = Date.now();
        const validEntries = (existing.entries || []).filter(
          (e) => new Date(e?.deployment?.expiresAt || 0).getTime() > now + 30 * 60_000
        );
        if (validEntries.length > 0) {
          return {
            action: "held-warm-routes-due-to-fee-spike",
            finalizedBlock,
            feeMultiplier: Number(feeMultiplier.toFixed(2)),
            maxFeeMultiplier,
            preservedEntries: validEntries.length,
            outFile,
          };
        }
      } catch {}
    }

    const [{ data: catalogRows }, { byMiner, flaggedCount }] = await Promise.all([
      getJson(`${catalogUrl}/v1/models`),
      discoverDirectoryEndpoints({ directoryUrls }),
    ]);

    const selectedCatalog = (catalogRows || []).filter(
      (row) => row?.["x-flop"] && (!modelsFilter.length || modelsFilter.includes(row.id))
    );

    const admittedEntries = [];
    const modelSummaries = [];

    for (const entry of selectedCatalog) {
      const modelSlug = entry.id;
      const listed = entry["x-flop"];
      const pricePerGn = await cc.readModelPricePerGn(at, listed.model_hash);
      // Note: On runtime >=1014058 `basePerTurn` was lowered to 1 atom, causing FLOP's `static-miner.mjs`
      // `forceSettlePayable(basePerTurn, 1, 1n, pricePerGn)` to collapse to 2e-8 FLOP (matching 0 miners on chain!).
      // Autopilot uses `max(oneUnitPayable, maxBudgetFlop * 1e18)` so offers within the broker's `MAX_BUDGET_FLOP` qualify.
      const oneUnitLimit = cc.forceSettlePayable(basePerTurn, 1, 1n, pricePerGn);
      const budgetAtoms = BigInt(Math.round(maxBudgetFlop * 1e6)) * 10n ** 12n;
      const minEscrowLimit = budgetAtoms > oneUnitLimit ? budgetAtoms : oneUnitLimit;
      const measuredRoot = await readMeasuredRoot(at, listed.model_hash, PRECISIONS[listed.precision]);
      if (!measuredRoot) continue;

      const usable = (offer, facts) =>
        BigInt(offer.minEscrow) > 0n &&
        BigInt(offer.minEscrow) <= minEscrowLimit &&
        Number(offer.maxDuration) <= maxDurationBlocks &&
        Number(offer.maxDuration) * blockMs * 0.75 >= 60_000 &&
        facts?.blacklisted !== true &&
        Number(facts?.reliability?.fraudUpheld ?? 0) === 0;

      // Page through live signed session offers for this model and intersect with known HTTPS directory endpoints
      const candidateOffers = new Map();
      for (let page = 0; page < 10; page++) {
        const q = new URLSearchParams({
          model: listed.model_hash,
          minExpiry: String(finalizedBlock + 30),
          limit: "100",
          offset: String(page * 100),
        });
        const { data, pagination } = await getJson(`${offersUrl}/api/session-offers?${q}`);
        for (const item of data || []) {
          const { offer, onChainFacts } = item;
          if (offer.precision !== listed.precision || offer.forward || !usable(offer, onChainFacts)) continue;
          const dirInfo = byMiner.get(offer.miner);
          if (!dirInfo) continue;
          const prev = candidateOffers.get(offer.miner);
          const paidAt = onChainFacts?.recentPaidSettlementAt ? new Date(onChainFacts.recentPaidSettlementAt).getTime() : 0;
          const settled = Number(onChainFacts?.reliability?.settledCount ?? 0);
          const timeouts = Number(onChainFacts?.reliability?.timeoutCount ?? 0);
          const reliabilityScore = settled + timeouts > 10 ? settled / (settled + timeouts) : 0.8;
          if (!prev || BigInt(offer.minEscrow) < BigInt(prev.offer.minEscrow)) {
            candidateOffers.set(offer.miner, { offer, dirInfo, paidAt, reliabilityScore, onChainFacts });
          }
        }
        if (!pagination?.hasMore) break;
      }

      // Rank candidates: capacityFits -> high on-chain settlement reliability (>=70%) -> recent paid settlement -> lowest latency
      const ranked = [...candidateOffers.values()].sort((a, b) => {
        if (a.dirInfo.capacityFits !== b.dirInfo.capacityFits) return a.dirInfo.capacityFits ? -1 : 1;
        const aGood = a.reliabilityScore >= 0.7;
        const bGood = b.reliabilityScore >= 0.7;
        if (aGood !== bGood) return aGood ? -1 : 1;
        if ((a.paidAt > 0) !== (b.paidAt > 0)) return a.paidAt > 0 ? -1 : 1;
        if (a.dirInfo.latencyMs !== b.dirInfo.latencyMs) return a.dirInfo.latencyMs - b.dirInfo.latencyMs;
        return b.dirInfo.capGflops - a.dirInfo.capGflops;
      });

      const modelIdentity = {
        requestedSlug: modelSlug,
        registryModel: listed.registry_model,
        registryVersion: listed.registry_version,
        modelHash: listed.model_hash,
        precision: listed.precision,
        decodePolicyHash: listed.decode_policy_hash,
        measuredRoot,
        backendModelName: listed.backend_model_name,
      };

      // Probe candidates in small parallel batches until `limitPerModel` pass cryptographic `fetchProvenSessionInfo`!
      const provenForModel = [];
      const shortlist = ranked.slice(0, Math.max(limitPerModel * 3, 8));

      for (let i = 0; i < shortlist.length && provenForModel.length < limitPerModel; i += concurrency) {
        const slice = shortlist.slice(i, i + concurrency);
        const results = await Promise.allSettled(
          slice.map(async ({ offer, dirInfo }) => {
            // Double-check live direct offer & run cryptographic enclave session-key challenge (`info-proof`)
            const { offers } = await listDirectSessionOffers({
              api,
              indexerUrl: offersUrl,
              miner: offer.miner,
              maxFlop: minEscrowLimit,
              modelHash: bytes(listed.model_hash),
              precision: listed.precision,
            });
            const signed = offers.find(({ offer: o, onChainFacts: f }) => usable(o, f));
            if (!signed) throw new Error("no usable direct offer");

            const info = await cc.fetchProvenSessionInfo(dirInfo.endpoint, {
              genesisHash: api.genesisHash.toU8a(),
              account: api.registry.createType("AccountId", offer.miner).toU8a(),
              minerAddress: offer.miner,
              enclaveKey: signed.offer.enclaveKey,
              modelIdentity: {
                ...modelIdentity,
                modelHash: bytes(modelIdentity.modelHash),
                decodePolicyHash: bytes(modelIdentity.decodePolicyHash),
                measuredRoot: bytes(measuredRoot),
              },
            });
            const now = Date.now();
            return {
              entry: {
                endpoint: dirInfo.endpoint,
                channelSigned: true,
                minerAddress: offer.miner,
                enclaveKey: hex(signed.offer.enclaveKey),
                modelIdentity,
                maxBudgetFlop,
                maxDurationBlocks,
                deployment: {
                  countryCode: "ZZ",
                  source: "operator-checked:info-proof",
                  observedAt: new Date(now).toISOString(),
                  expiresAt: new Date(now + admissionHours * 3_600_000).toISOString(),
                },
              },
              meta: {
                operator: dirInfo.operator,
                endpoint: dirInfo.endpoint,
                workerVersion: info?.image?.version || "unstamped",
                latencyMs: dirInfo.latencyMs,
              },
            };
          })
        );
        for (const r of results) {
          if (r.status === "fulfilled" && provenForModel.length < limitPerModel) {
            provenForModel.push(r.value);
          }
        }
      }

      for (const p of provenForModel) admittedEntries.push(p.entry);
      modelSummaries.push({
        model: modelSlug,
        minEscrowLimitFlop: formatFlop(minEscrowLimit),
        eligibleDirectoryCandidates: ranked.length,
        cryptographicallyAdmitted: provenForModel.length,
        operators: [...new Set(provenForModel.map((p) => p.meta.operator))],
      });
    }

    const staticMinersDoc = {
      schema: "flop-static-miners/v1",
      catalog: [],
      entries: admittedEntries,
    };

    if (!dryRun && admittedEntries.length > 0) {
      mkdirSync(dirname(outFile), { recursive: true });
      const tmp = `${outFile}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(staticMinersDoc, null, 2)}\n`, { mode: 0o644 });
      renameSync(tmp, outFile);
    }

    return {
      action: dryRun ? "dry-run-verified" : "wrote-static-miners",
      finalizedBlock,
      feeMultiplier: Number(feeMultiplier.toFixed(2)),
      directoryEndpointsKnown: byMiner.size,
      sybilFlaggedExcluded: flaggedCount,
      totalAdmittedRoutes: admittedEntries.length,
      models: modelSummaries,
      outFile: dryRun ? null : outFile,
      staticMinersDoc,
    };
  } finally {
    await api.disconnect();
  }
}

// Standalone CLI runner (`--once`, `--dry-run`, `--interval-min 15`, `--models qwen/qwen3-14b,qwen/qwen3-8b`, `--out ./miners/static-miners.json`)
if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  let once = false;
  let dryRun = false;
  let intervalMin = Number(process.env.FLOP_AUTOPILOT_INTERVAL_MIN || 15);
  let limitPerModel = Number(process.env.FLOP_MINERS_PER_MODEL || 4);
  let outFile = process.env.GATEWAY_STATIC_MINERS_FILE || "./miners/static-miners.json";
  let modelsFilter = (process.env.FLOP_MODELS || "").split(",").map((s) => s.trim()).filter(Boolean);
  let maxFeeMultiplier = Number(process.env.FLOP_MAX_FEE_MULTIPLIER || 150);
  let maxBudgetFlop = Number(process.env.MAX_BUDGET_FLOP || 10);

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--once") once = true;
    else if (args[i] === "--dry-run") dryRun = true;
    else if (args[i] === "--interval-min") intervalMin = Number(args[++i]);
    else if (args[i] === "--limit-per-model") limitPerModel = Number(args[++i]);
    else if (args[i] === "--out") outFile = args[++i];
    else if (args[i] === "--models") modelsFilter = args[++i].split(",").map((s) => s.trim()).filter(Boolean);
    else if (args[i] === "--max-fee-multiplier") maxFeeMultiplier = Number(args[++i]);
    else if (args[i] === "--max-budget-flop") maxBudgetFlop = Number(args[++i]);
  }

  const tick = async () => {
    const t0 = Date.now();
    const res = await runAutopilotCycle({
      modelsFilter,
      limitPerModel,
      outFile,
      dryRun,
      maxFeeMultiplier,
      maxBudgetFlop,
    });
    const { staticMinersDoc, ...summary } = res;
    console.log(JSON.stringify({ ...summary, elapsedMs: Date.now() - t0 }, null, 2));
  };

  await tick();
  if (!once) {
    setInterval(() => {
      tick().catch((err) => console.error("[autopilot] cycle error:", err.message));
    }, Math.max(1, intervalMin) * 60_000);
  }
}
