import test from "node:test";
import assert from "node:assert/strict";
import { normalizeBareHttpsOrigin } from "../src/broker-autopilot.mjs";

test("normalizeBareHttpsOrigin enforces bare https:// origin matching static-miner.mjs", () => {
  assert.equal(normalizeBareHttpsOrigin("https://m4.chaindeai.org/v1/models"), "https://m4.chaindeai.org");
  assert.equal(normalizeBareHttpsOrigin("http://insecure.example.com"), null);
  assert.equal(normalizeBareHttpsOrigin("https://user:secret@example.com"), null);
});
