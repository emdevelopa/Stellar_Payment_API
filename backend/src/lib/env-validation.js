import {
  environmentValidationDuration,
  environmentValidationTotal,
} from "./metrics.js";

const REQUIRED_ENVIRONMENT_VARIABLES = [
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "STELLAR_NETWORK",
  "DATABASE_URL",
  "REDIS_URL",
];

const OPTIONAL_POSITIVE_INTEGER_VARIABLES = [
  "CREATE_PAYMENT_RATE_LIMIT_MAX",
  "CREATE_PAYMENT_RATE_LIMIT_WINDOW_MS",
  "LOG_RETENTION_DAYS",
  "LOG_PURGE_BATCH_SIZE",
  "LOG_PURGE_MAX_DURATION_MS",
];

export function getEnvironmentValidationErrors(env = process.env) {
  const errors = [];
  const missing = REQUIRED_ENVIRONMENT_VARIABLES.filter(key => !env[key]);

  if (missing.length > 0) {
    errors.push(...missing.map(key => `Missing required environment variable: ${key}`));
  }

  const validNetworks = ["testnet", "public"];
  if (env.STELLAR_NETWORK && !validNetworks.includes(env.STELLAR_NETWORK)) {
    errors.push(`Invalid STELLAR_NETWORK. Valid options: ${validNetworks.join(", ")}`);
  }

  if (env.SUPABASE_URL) {
    try {
      if (new URL(env.SUPABASE_URL).protocol !== "https:") {
        errors.push("SUPABASE_URL must use https.");
      }
    } catch {
      errors.push("SUPABASE_URL must be a valid HTTPS URL.");
    }
  }

  if (env.REDIS_URL) {
    try {
      const protocol = new URL(env.REDIS_URL).protocol;
      if (protocol !== "redis:" && protocol !== "rediss:") {
        errors.push("REDIS_URL must use redis or rediss.");
      }
    } catch {
      errors.push("REDIS_URL must be a valid Redis URL.");
    }
  }

  if (env.SUPABASE_SERVICE_ROLE_KEY && env.SUPABASE_SERVICE_ROLE_KEY.length < 20) {
    errors.push("SUPABASE_SERVICE_ROLE_KEY is too short.");
  }

  for (const key of OPTIONAL_POSITIVE_INTEGER_VARIABLES) {
    const value = env[key];
    if (value === undefined || value === "") continue;

    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) <= 0) {
      errors.push(`${key} must be a positive integer.`);
    }
  }

  return errors;
}

function validateEnvironmentVariables() {
  const startedAt = process.hrtime.bigint();
  const errors = getEnvironmentValidationErrors();
  const outcome = errors.length === 0 ? "success" : "failure";

  environmentValidationTotal.inc({ outcome });
  environmentValidationDuration.observe(Number(process.hrtime.bigint() - startedAt) / 1e9);

  if (errors.length > 0) {
    console.error("❌ Environment configuration is invalid:");
    errors.forEach(error => console.error(`   - ${error}`));
    console.error("\nCreate your local env file before starting the API:");
    console.error("   cp .env.example .env");
    console.error("Then fill in the required values in backend/.env.");
    console.error("Setup guide: README.md#quick-start-backend");
    process.exit(1);
  }

  if (!process.env.RESEND_API_KEY) {
    console.warn("⚠️  RESEND_API_KEY is not set — receipt emails will be disabled.");
  }

  console.log("✅ Environment variables validated");
}

export { validateEnvironmentVariables };
