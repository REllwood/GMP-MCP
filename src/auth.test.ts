import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { JWT, UserRefreshClient } from "google-auth-library";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createAuthClient } from "./auth.js";
import type { ServerConfig } from "./config.js";

const userCredentials = {
  type: "authorized_user",
  client_id: "test-client-id",
  client_secret: "test-client-secret",
  refresh_token: "test-refresh-token"
};
const serviceAccountKey = {
  type: "service_account",
  client_email: "robot@example.iam.gserviceaccount.com",
  private_key: "test-private-key"
};

describe("credential files", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "gmp-mcp-auth-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function connect(credentials: unknown, overrides: Partial<ServerConfig> = {}) {
    const file = path.join(dir, "credentials.json");
    await writeFile(file, JSON.stringify(credentials));
    return createAuthClient({
      authMode: "auto",
      scopes: ["https://www.googleapis.com/auth/display-video"],
      serviceAccountKeyFile: file,
      ...overrides
    } as ServerConfig);
  }

  it("accepts gcloud user credentials in auto mode", async () => {
    expect(await connect(userCredentials)).toBeInstanceOf(UserRefreshClient);
  });

  it("still uses a service account key directly, with its delegated subject", async () => {
    const client = await connect(serviceAccountKey, { delegatedSubject: "user@example.com" });

    expect(client).toBeInstanceOf(JWT);
    expect(client).toMatchObject({ email: serviceAccountKey.client_email, subject: "user@example.com" });
  });

  it("refuses to drop a delegated subject that user credentials cannot honour", async () => {
    await expect(connect(userCredentials, { delegatedSubject: "user@example.com" })).rejects.toThrow(
      /GMP_DELEGATED_SUBJECT needs a service account key/
    );
  });

  it("keeps service_account mode and broken service account keys strict", async () => {
    await expect(connect(userCredentials, { authMode: "service_account" })).rejects.toThrow(/missing client_email/);
    await expect(connect({ type: "service_account" })).rejects.toThrow(/missing client_email/);
  });
});
