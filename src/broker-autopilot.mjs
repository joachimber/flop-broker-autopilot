#!/usr/bin/env node
// flop-broker-autopilot: Multi-Model, Multi-Miner Discovery, Cryptographic `info-proof` Admission,
// and Fee-Multiplier Guard Sidecar for FLOP Labs' official `broker-gateway` (`tools/broker`).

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

const DEFAULT_DIRECTORY_URLS = [
  "https://flopmesh.com/live",
  "https://flopmesh.com/api/miners?all=1&limit=2500",
];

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

/** Pull miner -> endpoint & live telemetry from the live queue and public directory. */
export async function discoverDirectoryEndpoints({
  directoryUrls = process.env.FLOP_DIRECTORY_URL
    ? process.env.FLOP_DIRECTORY_URL.split(",").map((s) => s.trim()).filter(Boolean)
    : DEFAULT_DIRECTORY_URLS,
  excludeFlagged = process.env.FLOP_EXCLUDE_FLAGGED !== "0",
  integrityUrl = process.env.FLOP_INTEGRITY_URL || "https://flopmesh.com/api/block-rewards",
} = {}) {
  const flaggedOps = new Set();
  if (excludeFlagged && integrityUrl) {
    try {
      const br = await getJson(integrityUrl, 15_000);
      for (const [opName, info] of Object.entries(br?.byOperator || {})) {
        if (Number(info?.flaggedPct || 0) >= 50) {
          flaggedOps.add(String(opName).toLowerCase());
        }
      }
    } catch {}
  }

  const byMiner = new Map();
  for (let tier = 0; tier < directoryUrls.length; tier++) {
    const url = directoryUrls[tier];
    try {
      const payload = await getJson(url, 25_000);
      const list = Array.isArray(payload) ? payload : payload?.miners || payload?.data || [];
      for (const row of list) {
        const miner = row?.miner || row?.wallet || row?.address;
        const origin = normalizeBareHttpsOrigin(row?.endpoint || row?.url);
        if (!miner || !origin) continue;
        if (row.ready === false || row.gasPaused === true) continue;
        if (flaggedOps.has(String(row.operator || "").toLowerCase())) continue;

        const prev = byMiner.get(miner);
        const minEscrowFlop = Number(row.minEscrowFlop ?? 0);
        const candidate = {
          miner,
          endpoint: origin,
          operator: row.operator || "Independent",
          model: row.model || null,
          modelHash: row.modelHash || null,
          tier: prev ? Math.min(prev.tier, tier) : tier,
          ready: row.ready !== false,
          capacityFits: row.capacity_fits !== false,
          signedOffer: row.signed_offer === true,
          minEscrowFlop: Number.isFinite(minEscrowFlop) && minEscrowFlop > 0 ? minEscrowFlop : null,
          inProgress: row.in_progress === null || row.in_progress === undefined ? null : Number(row.in_progress),
          freeSlots: Number(row.capacity_free_slots ?? 1),
          capGflops: Number(row.cap_gflops ?? 0),
          latencyMs: Number(row.latencyMs) > 0 ? Number(row.latencyMs) : 5000,
        };
        if (!prev || candidate.tier < prev.tier || (candidate.capacityFits && !prev.capacityFits)) {
          byMiner.set(miner, candidate);
        }
      }
    } catch (err) {
      console.error(`[autopilot] directory fetch warning (${url}): ${err.message}`);
    }
  }
  return { byMiner };
}

/**
 * Rank directory candidates and build an operator-diverse shortlist so a broker always spreads
 * routes across multiple operators (satisfying FLOP's multi-operator broker rule while prioritizing
 * any `--prefer-operator` fleet plus verified high-capacity queues).
 */
export function selectDiverseCandidates(candidates, {
  maxBudgetFlop = 10,
  preferOperators = [],
  maxPerOperator = 4,
  shortlistSize = 40,
} = {}) {
  const prefSet = new Set(
    preferOperators
      .map((s) => String(s || "").trim().toLowerCase())
      .filter((s) => s && s !== "your_operator_name")
  );

  const eligible = candidates.filter((c) => {
    if (!c.capacityFits) return false;
    if (c.minEscrowFlop !== null && c.minEscrowFlop > maxBudgetFlop) return false;
    return true;
  });

  const score = (c) => {
    const opLower = String(c.operator || "").toLowerCase();
    const isPref = prefSet.has(opLower) || [...prefSet].some((p) => c.endpoint.toLowerCase().includes(p));
    const tierBonus = c.tier === 0 ? 700_000 : 0;
    const probedBonus = c.inProgress !== null ? 150_000 : 0;
    const stableDns = /\.(ts\.net|trycloudflare\.com|ngrok)/i.test(c.endpoint) ? 0.65 : 1.0;
    const raw = (tierBonus + probedBonus + Math.min(900_000, c.capGflops)) * stableDns;
    return isPref ? raw + 5_000_000 : raw;
  };

  const sorted = [...eligible].sort((a, b) => score(b) - score(a));

  // Keep backup candidates per operator and interleave across the top-ranked operators first,
  // while keeping non-primary tiers to 1-2 cards each so >=5 operators share the pool cleanly.
  const byOp = new Map();
  for (const c of sorted) {
    const opKey = String(c.operator || "independent").toLowerCase();
    const arr = byOp.get(opKey) || [];
    if (arr.length < maxPerOperator * 4) {
      arr.push(c);
      byOp.set(opKey, arr);
    }
  }

  const topOps = [...byOp.entries()].slice(0, 7);
  const restOps = [...byOp.entries()].slice(7);
  const picked = [];
  const maxWaves = maxPerOperator * 4;
  for (let wave = 0; wave < maxWaves && picked.length < shortlistSize; wave++) {
    for (const [, arr] of topOps) {
      if (wave < arr.length && picked.length < shortlistSize) {
        if (wave === 0 || arr[0].tier === 0 || prefSet.has(String(arr[0].operator || "").toLowerCase()) || wave < 2) {
          picked.push(arr[wave]);
        }
      }
    }
  }
  for (const [, arr] of restOps) {
    if (picked.length >= shortlistSize) break;
    picked.push(arr[0]);
  }
  return picked;
}

/** Run one full discovery + chain fee check + cryptographic `info-proof` admission cycle. */
export async function runAutopilotCycle({
  network = process.env.FLOP_NETWORK || "testnet",
  rpcUrl = process.env.FLOP_RPC,
  catalogUrl = process.env.FLOP_CATALOG_URL || "https://gateway.testnet.flop.network",
  offersUrl = process.env.FLOP_INDEXER_URL || "https://mailbox.testnet.flop.network",
  directoryUrls,
  modelsFilter = (process.env.FLOP_MODELS || "").split(",").map((s) => s.trim()).filter(Boolean),
  preferOperators = (process.env.FLOP_PREFER_OPERATOR || "").split(",").map((s) => s.trim()).filter(Boolean),
  limitPerModel = Number(process.env.FLOP_MINERS_PER_MODEL || 8),
  maxPerOperator = Number(process.env.FLOP_MAX_PER_OPERATOR || 4),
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

    const [{ data: catalogRows }, { byMiner }] = await Promise.all([
      getJson(`${catalogUrl}/v1/models`),
      discoverDirectoryEndpoints({ directoryUrls }),
    ]);

    const allDirectoryMiners = [...byMiner.values()];
    const selectedCatalog = (catalogRows || []).filter(
      (row) => row?.["x-flop"] && (!modelsFilter.length || modelsFilter.includes(row.id))
    );

    const admittedEntries = [];
    const modelSummaries = [];

    for (const entry of selectedCatalog) {
      const modelSlug = entry.id;
      const listed = entry["x-flop"];
      const pricePerGn = await cc.readModelPricePerGn(at, listed.model_hash);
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

      // Match directory miners serving this model directly (no 10-page mailbox truncation!)
      const forModel = allDirectoryMiners.filter(
        (m) =>
          (m.model && m.model.toLowerCase() === modelSlug.toLowerCase()) ||
          (m.modelHash && m.modelHash.toLowerCase() === String(listed.model_hash).toLowerCase())
      );

      const shortlist = selectDiverseCandidates(forModel, {
        maxBudgetFlop,
        preferOperators,
        maxPerOperator: Math.min(maxPerOperator, Math.max(2, Math.ceil(limitPerModel * 0.45))),
        shortlistSize: Math.max(limitPerModel * 4, 24),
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

      const provenForModel = [];
      const admittedPerOp = new Map();
      const opCap = Math.min(maxPerOperator, Math.max(2, Math.ceil(limitPerModel * 0.45)));

      for (let i = 0; i < shortlist.length && provenForModel.length < limitPerModel; i += concurrency) {
        const slice = shortlist.slice(i, i + concurrency);
        const results = await Promise.allSettled(
          slice.map(async (dirInfo) => {
            const { offers } = await listDirectSessionOffers({
              api,
              indexerUrl: offersUrl,
              miner: dirInfo.miner,
              maxFlop: minEscrowLimit,
              modelHash: bytes(listed.model_hash),
              precision: listed.precision,
            });
            const signed = offers.find(({ offer: o, onChainFacts: f }) => usable(o, f));
            if (!signed) throw new Error("no usable direct offer");

            const info = await cc.fetchProvenSessionInfo(dirInfo.endpoint, {
              genesisHash: api.genesisHash.toU8a(),
              account: api.registry.createType("AccountId", dirInfo.miner).toU8a(),
              minerAddress: dirInfo.miner,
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
                minerAddress: dirInfo.miner,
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
              },
            };
          })
        );
        for (const r of results) {
          if (r.status === "fulfilled" && provenForModel.length < limitPerModel) {
            const opKey = String(r.value.meta.operator || "independent").toLowerCase();
            const c = admittedPerOp.get(opKey) || 0;
            if (c >= opCap) continue;
            admittedPerOp.set(opKey, c + 1);
            provenForModel.push(r.value);
          }
        }
      }

      for (const p of provenForModel) admittedEntries.push(p.entry);
      modelSummaries.push({
        model: modelSlug,
        minEscrowLimitFlop: formatFlop(minEscrowLimit),
        directoryCandidatesForModel: forModel.length,
        cryptographicallyAdmitted: provenForModel.length,
        operators: provenForModel.map((p) => p.meta.operator),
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
      totalAdmittedRoutes: admittedEntries.length,
      models: modelSummaries,
      outFile: dryRun ? null : outFile,
      staticMinersDoc,
    };
  } finally {
    await api.disconnect();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  let once = false;
  let dryRun = false;
  let intervalMin = Number(process.env.FLOP_AUTOPILOT_INTERVAL_MIN || 15);
  let limitPerModel = Number(process.env.FLOP_MINERS_PER_MODEL || 8);
  let maxPerOperator = Number(process.env.FLOP_MAX_PER_OPERATOR || 4);
  let outFile = process.env.GATEWAY_STATIC_MINERS_FILE || "./miners/static-miners.json";
  let modelsFilter = (process.env.FLOP_MODELS || "").split(",").map((s) => s.trim()).filter(Boolean);
  let preferOperators = (process.env.FLOP_PREFER_OPERATOR || "").split(",").map((s) => s.trim()).filter(Boolean);
  let maxFeeMultiplier = Number(process.env.FLOP_MAX_FEE_MULTIPLIER || 150);
  let maxBudgetFlop = Number(process.env.MAX_BUDGET_FLOP || 10);

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--once") once = true;
    else if (args[i] === "--dry-run") dryRun = true;
    else if (args[i] === "--interval-min") intervalMin = Number(args[++i]);
    else if (args[i] === "--limit-per-model") limitPerModel = Number(args[++i]);
    else if (args[i] === "--max-per-operator") maxPerOperator = Number(args[++i]);
    else if (args[i] === "--prefer-operator") preferOperators = args[++i].split(",").map((s) => s.trim()).filter(Boolean);
    else if (args[i] === "--out") outFile = args[++i];
    else if (args[i] === "--models") modelsFilter = args[++i].split(",").map((s) => s.trim()).filter(Boolean);
    else if (args[i] === "--max-fee-multiplier") maxFeeMultiplier = Number(args[++i]);
    else if (args[i] === "--max-budget-flop") maxBudgetFlop = Number(args[++i]);
  }

  const tick = async () => {
    const t0 = Date.now();
    const res = await runAutopilotCycle({
      modelsFilter,
      preferOperators,
      limitPerModel,
      maxPerOperator,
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
