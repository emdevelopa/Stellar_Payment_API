import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { getEnvironmentValidationErrors } from "./env-validation.js";

const required = {
  SUPABASE_URL: "https://example.test",
  SUPABASE_SERVICE_ROLE_KEY: "test-service-role-key-long-enough",
  STELLAR_NETWORK: "testnet",
  DATABASE_URL: "postgres://example.test/db",
  REDIS_URL: "redis://example.test",
};

function validate(overrides = {}) {
  return spawnSync(process.execPath, ["--input-type=module", "-e", "import { validateEnvironmentVariables } from './src/lib/env-validation.js'; validateEnvironmentVariables();"], {
    cwd: process.cwd(),
    encoding: "utf8",
    env: { PATH: process.env.PATH, ...required, ...overrides },
  });
}

describe("environment validation in a fresh process", () => {
  it("accepts the required configuration for both supported networks", () => {
    for (const network of ["testnet", "public"]) {
      expect(validate({ STELLAR_NETWORK: network }).status).toBe(0);
    }
  });

  it("exits with a useful error when each required value is missing", () => {
    for (const key of Object.keys(required)) {
      const result = validate({ [key]: "" });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(key);
    }
  });

  it("rejects an invalid network and non-positive optional limits", () => {
    expect(validate({ STELLAR_NETWORK: "other" }).status).toBe(1);
    for (const key of ["CREATE_PAYMENT_RATE_LIMIT_MAX", "CREATE_PAYMENT_RATE_LIMIT_WINDOW_MS", "LOG_RETENTION_DAYS", "LOG_PURGE_BATCH_SIZE", "LOG_PURGE_MAX_DURATION_MS"]) {
      expect(validate({ [key]: "-1" }).status).toBe(1);
    }
  });

  it("rejects unsafe service URL schemes and partially numeric limits", () => {
    expect(getEnvironmentValidationErrors({
      ...required,
      REDIS_URL: "https://cache.example.test",
      CREATE_PAYMENT_RATE_LIMIT_MAX: "10requests",
    })).toEqual([
      "REDIS_URL must use redis or rediss.",
      "CREATE_PAYMENT_RATE_LIMIT_MAX must be a positive integer.",
    ]);
  });

  it("validates concurrent environment snapshots without shared mutable state", async () => {
    const results = await Promise.all(
      Array.from({ length: 32 }, () => Promise.resolve(getEnvironmentValidationErrors(required))),
    );
    expect(results).toEqual(Array.from({ length: 32 }, () => []));
  });
});
