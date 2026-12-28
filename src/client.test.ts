import { afterEach, describe, expect, it, vi } from "vitest";

import { Cm360Client } from "./cm360Client.js";
import { ALL_GMP_PRODUCTS, type ServerConfig } from "./config.js";
import { GoogleApiClient } from "./googleApiClient.js";
import { jsonResult } from "./response.js";
import { runGuardedGoogleRequest, safeRun } from "./toolHelpers.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("API retry safety", () => {
  it("does not retry a non-idempotent Google API POST", async () => {
    const fetchMock = vi.fn(async () => new Response("failed", { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new GoogleApiClient(
      "Test API",
      "https://displayvideo.googleapis.com/v4",
      testConfig({ maxRetries: 3 }),
      { getAccessToken: async () => "token" }
    );

    await expect(
      client.request({ method: "POST", path: "/advertisers/1/campaigns", body: {} })
    ).rejects.toThrow(/HTTP 500/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not retry a non-idempotent CM360 POST", async () => {
    const fetchMock = vi.fn(async () => new Response("failed", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new Cm360Client(testConfig({ maxRetries: 3 }), {
      getAccessToken: async () => "token"
    });

    await expect(
      client.request({ method: "POST", path: "/userprofiles/1/campaigns", body: {} })
    ).rejects.toThrow(/HTTP 503/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("still retries an idempotent GET", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response("busy", { status: 503, headers: { "retry-after": "0.001" } })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" }
        })
      );
    vi.stubGlobal("fetch", fetchMock);
    const client = new GoogleApiClient(
      "Test API",
      "https://displayvideo.googleapis.com/v4",
      testConfig({ maxRetries: 1 }),
      { getAccessToken: async () => "token" }
    );

    await expect(client.request({ method: "GET", path: "/advertisers/1" })).resolves.toEqual({
      ok: true
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("Google error explanations", () => {
  const clients = {
    google: (config: ServerConfig) =>
      new GoogleApiClient("Test API", "https://displayvideo.googleapis.com/v4", config, {
        getAccessToken: async () => "token"
      }),
    cm360: (config: ServerConfig) => new Cm360Client(config, { getAccessToken: async () => "token" })
  };

  async function toolErrorText(kind: keyof typeof clients, body: string, status = 400): Promise<string> {
    vi.stubGlobal("fetch", async () => new Response(body, { status }));
    const client = clients[kind](testConfig());
    const result = await safeRun(async () => jsonResult(await client.request({ method: "GET", path: "/things/1" })));
    expect(result.isError).toBe(true);
    return result.content[0]?.type === "text" ? result.content[0].text : "";
  }

  it.each(["google", "cm360"] as const)("reaches the caller of a %s tool", async (kind) => {
    const text = await toolErrorText(
      kind,
      JSON.stringify(
        {
          error: {
            code: 400,
            status: "INVALID_ARGUMENT",
            message: "Request contains an invalid argument.",
            details: [{ errors: [{ message: "Unrecognized field in the query: 'campaign.nme'." }] }]
          }
        },
        null,
        2
      )
    );

    expect(text).toMatch(/HTTP 400/);
    expect(text).toContain("Request contains an invalid argument.");
    expect(text).toContain("Unrecognized field in the query: 'campaign.nme'.");
  });

  it("keeps the readable part of an HTML error page and caps very long bodies", async () => {
    const page = await toolErrorText(
      "google",
      "<!DOCTYPE html><html><style>p{color:red}</style><p>The requested URL <code>/v4/nope</code> was not found.</p></html>",
      404
    );
    expect(page).toMatch(/HTTP 404/);
    expect(page).toContain("The requested URL /v4/nope was not found.");
    expect(page).not.toMatch(/[<>]|color/);

    const long = await toolErrorText("google", JSON.stringify({ error: { message: "x".repeat(100_000) } }));
    expect(long.length).toBeLessThan(5_000);
  });

  it("adds nothing when Google sends no body", async () => {
    expect(await toolErrorText("cm360", "", 403)).toBe("CM360 API request failed with HTTP 403.");
  });
});

describe("extra request headers", () => {
  it("go to the API but never to a signed download URL", async () => {
    const seen: Array<{ host: string; manager: string | null }> = [];
    vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
      seen.push({ host: url.hostname, manager: new Headers(init.headers).get("login-customer-id") });
      return new Response("{}");
    });
    const config = testConfig({ downloadDir: `/tmp/gmp-mcp-client-test-downloads-${process.pid}` });
    const token = { getAccessToken: async () => "token" };
    const manager = new GoogleApiClient("SA360", config.sa360ApiBaseUrl, config, token, {
      "login-customer-id": "1234567890"
    });
    const plain = new GoogleApiClient("SA360 Legacy", config.sa360LegacyApiBaseUrl, config, token);

    await manager.request({ method: "POST", path: "/customers/1/searchAds360:search", body: {} });
    await manager.downloadSignedFile({ url: "https://storage.googleapis.com/b/o.csv", fileName: "o.csv" });
    await plain.request({ method: "GET", path: "/customer/1/conversion" });

    expect(seen).toEqual([
      { host: "searchads360.googleapis.com", manager: "1234567890" },
      { host: "storage.googleapis.com", manager: null },
      { host: "www.googleapis.com", manager: null }
    ]);
  });
});

describe("post-success audit handling", () => {
  it("returns the remote result with a warning when completion auditing fails", async () => {
    const config = testConfig({
      auditLogPath: `/tmp/gmp-mcp-audit-warning-${process.pid}.log`,
      productWritesEnabled: {
        cm360: true,
        dv360: false,
        bidManager: false,
        ga4: false,
        gtm: false,
        sa360: false
      }
    });
    const request = {
      method: "POST" as const,
      path: "/things",
      body: { name: "Reviewed" }
    };
    const client = {
      request: async () => {
        config.auditLogPath = "/dev/null/audit.log";
        return { id: "created" };
      }
    } as unknown as GoogleApiClient;

    await runGuardedGoogleRequest({
      client,
      config,
      product: "cm360",
      toolName: "test_audit_warning",
      dryRun: true,
      request
    });

    const result = await runGuardedGoogleRequest({
      client,
      config,
      product: "cm360",
      toolName: "test_audit_warning",
      dryRun: false,
      confirm: true,
      request
    });
    const payload = JSON.parse(result.content[0]?.type === "text" ? result.content[0].text : "{}");

    expect(result.isError).not.toBe(true);
    expect(payload.result).toEqual({ id: "created" });
    expect(payload.warning.code).toBe("audit_log_failed");
  });
});

function testConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
  const productFlags = {
    cm360: false,
    dv360: false,
    bidManager: false,
    ga4: false,
    gtm: false,
    sa360: false
  };

  return {
    apiBaseUrl: "https://dfareporting.googleapis.com/dfareporting/v5",
    dv360ApiBaseUrl: "https://displayvideo.googleapis.com/v4",
    bidManagerApiBaseUrl: "https://doubleclickbidmanager.googleapis.com/v2",
    ga4AdminApiBaseUrl: "https://analyticsadmin.googleapis.com/v1beta",
    ga4AdminAlphaApiBaseUrl: "https://analyticsadmin.googleapis.com/v1alpha",
    ga4DataApiBaseUrl: "https://analyticsdata.googleapis.com/v1beta",
    gtmApiBaseUrl: "https://tagmanager.googleapis.com/tagmanager/v2",
    sa360ApiBaseUrl: "https://searchads360.googleapis.com/v0",
    sa360LegacyApiBaseUrl: "https://www.googleapis.com/doubleclicksearch/v2",
    scopes: [],
    enabledProducts: new Set(ALL_GMP_PRODUCTS),
    authMode: "auto",
    writesEnabled: false,
    rawRequestEnabled: false,
    productWritesEnabled: productFlags,
    productRawRequestEnabled: productFlags,
    allowedProfileIds: new Set(),
    allowedAdvertiserIds: new Set(),
    allowedCampaignIds: new Set(),
    allowedDv360PartnerIds: new Set(),
    allowedDv360AdvertiserIds: new Set(),
    allowedDv360CampaignIds: new Set(),
    allowedDv360InsertionOrderIds: new Set(),
    allowedDv360LineItemIds: new Set(),
    allowedBidManagerQueryIds: new Set(),
    allowedGa4AccountIds: new Set(),
    allowedGa4PropertyIds: new Set(),
    allowedGtmAccountIds: new Set(),
    allowedGtmContainerIds: new Set(),
    allowedSa360CustomerIds: new Set(),
    auditLogPath: "/tmp/gmp-mcp-client-test-audit.log",
    downloadDir: "/tmp/gmp-mcp-client-test-downloads",
    requestsPerSecond: 100_000,
    maxRetries: 0,
    requestTimeoutMs: 5_000,
    maxDownloadBytes: 1_024,
    allowUnsafeBaseUrls: false,
    ...overrides
  };
}
