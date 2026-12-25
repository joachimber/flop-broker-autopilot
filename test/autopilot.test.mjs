import test from "node:test";
import assert from "node:assert/strict";
import { normalizeBareHttpsOrigin } from "../src/broker-autopilot.mjs";
import {
  buildComposeOverlayYaml,
  patchOwnerBrokerBudgetJs,
  patchSessionOffersJs,
  patchSessionPoolSubmitterJs,
} from "../src/patch-gateway.mjs";

test("normalizeBareHttpsOrigin enforces bare https:// origin matching static-miner.mjs", () => {
  assert.equal(normalizeBareHttpsOrigin("https://m4.chaindeai.org/v1/models"), "https://m4.chaindeai.org");
  assert.equal(normalizeBareHttpsOrigin("http://insecure.example.com"), null);
  assert.equal(normalizeBareHttpsOrigin("https://user:secret@example.com"), null);
});

test("patchSessionOffersJs fixes #4446 1-G_n openingLimit and is idempotent", async () => {
  const stock = `"use strict";
async function openingLimit(at, sdk, model) {
    return sdk.forceSettlePayable(BigInt(at.consts.computeChannel.basePerTurn.toString()), 1, 1n, await sdk.readModelPricePerGn(at, model));
}
module.exports = { openingLimit };`;

  const patched = patchSessionOffersJs(stock);
  assert.equal(patchSessionOffersJs(patched), patched, "must be idempotent");
  assert.match(patched, /BROKER_MAX_MIN_ESCROW_FLOP/);

  // Evaluate patched openingLimit dynamically to verify 10 FLOP overrides 2e-8 FLOP
  const fn = new Function("process", `${patched.replace('"use strict";', "").replace("module.exports = { openingLimit };", "")}; return openingLimit;`);
  const fakeAt = { consts: { computeChannel: { basePerTurn: 1n } } };
  const fakeSdk = {
    forceSettlePayable: (b, t, g, p) => b * BigInt(t) + p * g,
    readModelPricePerGn: async () => 20_000_000_000n,
  };

  const defaultLimit = await fn({ env: {} })(fakeAt, fakeSdk, "0x00");
  assert.equal(defaultLimit, 20_000_000_001n);

  const raisedLimit = await fn({ env: { BROKER_MAX_MIN_ESCROW_FLOP: "10" } })(fakeAt, fakeSdk, "0x00");
  assert.equal(raisedLimit, 10n * 10n ** 18n);
});

test("patchSessionPoolSubmitterJs & patchOwnerBrokerBudgetJs fix #4396 tip + finality wait + runtime 1014058", () => {
  const stockSubmitter = `"use strict";
async function demo() {
            const nonce = 7n, era = {}, blockHash = "0x00";
            const signingOptions = { nonce: nonce.toString(), era, blockHash };
            const finish = () => {};
            const timer = setTimeout(() => finish(new Error("pooled transaction finality unknown; recovery retained")), 60_000);
            return { signingOptions, timer };
}`;
  const patchedSub = patchSessionPoolSubmitterJs(stockSubmitter);
  assert.equal(patchSessionPoolSubmitterJs(patchedSub), patchedSub);
  assert.match(patchedSub, /BROKER_TX_TIP_FLOP/);
  assert.match(patchedSub, /BROKER_FINALITY_WAIT_MS/);

  const stockBudget = `"use strict";
const TESTNET = "0x918a";
async function ownerBrokerSigningQuote(api, config, tx, address, options) {
    const runtime = { specVersion: { toNumber: () => 1014058 } };
    const spec = runtime.specVersion.toNumber();
    if (api.genesisHash.toHex() !== TESTNET || (spec !== 1014049 && spec !== 1014057)
        || api.runtimeVersion.specVersion.toNumber() !== spec) {
        throw new Error("owner broker fee bound is unavailable for this runtime");
    }
    const view = api;
    const signing = { ...options, tip: 0, genesisHash: api.genesisHash, runtimeVersion: runtime,
        signedExtensions: api.registry.signedExtensions, version: api.extrinsicVersion };
    const bytes = tx.signFake(address, signing).toU8a();
    const estimate = await view.call.transactionPaymentApi.queryInfo(bytes, bytes.length);
    const fee = BigInt(String(estimate.partialFee));
    if (fee <= 0n)
        throw new Error("owner broker fee bound is unavailable");
    return { signing, feeLimit: (fee * 5n + 3n) / 4n };
}`;
  const patchedBud = patchOwnerBrokerBudgetJs(stockBudget);
  assert.equal(patchOwnerBrokerBudgetJs(patchedBud), patchedBud);
  assert.match(patchedBud, /1014058/);
  assert.match(patchedBud, /\+ tip/);

  const yaml = buildComposeOverlayYaml({ maxMinEscrowFlop: 10, txTipFlop: 0.2, finalityWaitMs: 120000 });
  assert.match(yaml, /BROKER_TX_TIP_FLOP: "0.2"/);
  assert.match(yaml, /session-pool-submitter\.js:\/app\/dist\/session-pool-submitter\.js:ro/);
});
