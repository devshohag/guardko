import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ConnectorRegistry, connectorRegistryFromEnv } from "../dist/index.js";

const TOKEN = "connector-test-token-abcdef";
const ACTIONS = [
  { tool_id: "kella.get_active_threats", risk_tier: "SILENT", params: {} },
  { tool_id: "wp.clear_cache", risk_tier: "LOGGED", params: { site_id: "shop-1" } },
  { tool_id: "mailmon.pause_sending", risk_tier: "CONFIRMED", params: { domain: "example.com" } },
];

describe("Phase 1.8 Task 5: GUARDKO_MOCK_CONNECTORS=0 fail-closed", () => {
  test("unconfigured connectors return CONNECTOR_NOT_CONFIGURED, never mock", async () => {
    for (const off of ["0", "false", " FALSE "]) {
      const registry = connectorRegistryFromEnv({ GUARDKO_MOCK_CONNECTORS: off });
      assert.deepEqual(registry.describe(), {
        kella: "not_configured", wp: "not_configured",
        mailmon: "not_configured", vps: "not_connected", pc: "not_connected", mail: "not_configured", jobs: "live",
      }, off);
      for (const action of ACTIONS) {
        const result = await registry.execute(action);
        assert.equal(result.ok, false, action.tool_id);
        assert.equal(result.mock, false, action.tool_id);
        assert.equal(result.error.code, "CONNECTOR_NOT_CONFIGURED");
        assert.equal(result.error.retryable, false);
        assert.equal(result.data, undefined);
      }
    }
  });

  test("configured source stays live, others fail closed under =0", async () => {
    let fetches = 0;
    const registry = connectorRegistryFromEnv({
      GUARDKO_MOCK_CONNECTORS: "0",
      KELLA_API_URL: "https://k.example.com",
      KELLA_API_TOKEN: TOKEN,
    }, {
      fetchImpl: async () => {
        fetches++;
        return new Response(JSON.stringify({ threats: [], count: 0 }),
          { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    assert.equal(registry.describe().kella, "live");
    assert.equal(registry.describe().wp, "not_configured");
    const live = await registry.execute(ACTIONS[0]);
    assert.equal(live.ok, true);
    assert.equal(live.mock, false);
    const missing = await registry.execute(ACTIONS[1]);
    assert.equal(missing.error.code, "CONNECTOR_NOT_CONFIGURED");
    assert.equal(fetches, 1, "fail-closed path must not fetch");
  });

  test("unset flag keeps labelled mock; =1 forces mock (dev modes)", async () => {
    const unset = connectorRegistryFromEnv({});
    assert.equal((await unset.execute(ACTIONS[0])).mock, true);
    assert.equal(unset.describe().kella, "mock");
    const forced = connectorRegistryFromEnv({ GUARDKO_MOCK_CONNECTORS: "1" });
    assert.equal((await forced.execute(ACTIONS[0])).mock, true);
  });

  test("require-live is stricter: startup fails, with or without =0", () => {
    assert.throws(() => connectorRegistryFromEnv({
      GUARDKO_MOCK_CONNECTORS: "0",
      GUARDKO_REQUIRE_LIVE_CONNECTORS: "1",
    }), /REQUIRE_LIVE_CONNECTORS=1 but connector\(s\) unconfigured/);
    assert.throws(() => connectorRegistryFromEnv({
      GUARDKO_REQUIRE_LIVE_CONNECTORS: "1",
    }), /REQUIRE_LIVE_CONNECTORS=1 but connector\(s\) unconfigured/);
    // require-live off + mock off: boots, fails closed per call instead.
    const registry = connectorRegistryFromEnv({
      GUARDKO_MOCK_CONNECTORS: "0",
      GUARDKO_REQUIRE_LIVE_CONNECTORS: "0",
    });
    assert.equal(registry.describe().kella, "not_configured");
  });

  test("mockAll + failClosedUnconfigured conflict is rejected", () => {
    assert.throws(
      () => new ConnectorRegistry({ mockAll: true, failClosedUnconfigured: true }),
      /conflicts/);
  });
});
