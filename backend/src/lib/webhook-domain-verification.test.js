import { describe, expect, it, vi } from "vitest";
import nock from "nock";
import {
  createWebhookDomainVerificationState,
  getWebhookVerificationDomain,
  getWebhookVerificationFileUrl,
  readWebhookDomainVerification,
  verifyWebhookDomain,
} from "./webhook-domain-verification.js";

describe("webhook domain verification", () => {
  it("creates an unverified state with a token and well-known file URL", () => {
    const result = createWebhookDomainVerificationState(
      "https://merchant.example/webhooks/stellar",
      null,
    );

    expect(result.verification).toMatchObject({
      status: "unverified",
      domain: "merchant.example",
      verification_file_url:
        "https://merchant.example/.well-known/stellar-pay-verification.txt",
      checked_at: null,
      verified_at: null,
      failure_reason: null,
    });
    expect(result.verification.verification_token).toMatch(/^spv_[a-f0-9]{48}$/);
  });

  it("preserves an existing verification token for the same domain", () => {
    const metadata = {
      webhook_domain_verification: {
        status: "verified",
        domain: "merchant.example",
        verification_token: "spv_keep_me",
        verification_file_url:
          "https://merchant.example/.well-known/stellar-pay-verification.txt",
        checked_at: null,
        verified_at: "2026-03-28T00:00:00.000Z",
        failure_reason: null,
      },
    };

    const result = createWebhookDomainVerificationState(
      "https://merchant.example/hooks/payments",
      metadata,
    );

    expect(result.verification.verification_token).toBe("spv_keep_me");
    expect(result.verification.status).toBe("verified");
  });

  it("clears verification metadata when the webhook URL is removed", () => {
    const result = createWebhookDomainVerificationState("", {
      webhook_domain_verification: {
        status: "verified",
      },
      other_key: true,
    });

    expect(result.verification).toBeNull();
    expect(result.metadata).toEqual({ other_key: true });
  });

  it("marks the domain verified when the file contains the expected token", async () => {
    const initial = createWebhookDomainVerificationState(
      "https://merchant.example/webhooks/stellar",
      null,
    );

    nock("https://merchant.example")
      .get("/.well-known/stellar-pay-verification.txt")
      .reply(200, `${initial.verification.verification_token}\n`);

    const result = await verifyWebhookDomain({
      webhookUrl: "https://merchant.example/webhooks/stellar",
      metadata: initial.metadata,
    });

    expect(result.verification.status).toBe("verified");
    expect(result.verification.failure_reason).toBeNull();
    expect(result.verification.verified_at).toBeTruthy();
  });

  it("keeps the domain unverified when the token is missing", async () => {
    const initial = createWebhookDomainVerificationState(
      "https://merchant.example/webhooks/stellar",
      null,
    );

    nock("https://merchant.example")
      .get("/.well-known/stellar-pay-verification.txt")
      .reply(200, "wrong-token");

    const result = await verifyWebhookDomain({
      webhookUrl: "https://merchant.example/webhooks/stellar",
      metadata: initial.metadata,
    });

    expect(result.verification.status).toBe("unverified");
    expect(result.verification.failure_reason).toContain("Verification token not found");
  });

  it("reads the verification metadata only when it matches the webhook domain", () => {
    const metadata = {
      webhook_domain_verification: {
        status: "verified",
        domain: "merchant.example",
        verification_token: "spv_token",
        verification_file_url:
          "https://merchant.example/.well-known/stellar-pay-verification.txt",
        checked_at: null,
        verified_at: null,
        failure_reason: null,
      },
    };

    expect(
      readWebhookDomainVerification(
        metadata,
        "https://merchant.example/webhooks/stellar",
      ),
    ).not.toBeNull();
    expect(
      readWebhookDomainVerification(
        metadata,
        "https://other.example/webhooks/stellar",
      ),
    ).toBeNull();
    expect(getWebhookVerificationDomain("https://merchant.example/hooks")).toBe(
      "merchant.example",
    );
    expect(
      getWebhookVerificationFileUrl("https://merchant.example/hooks/stellar"),
    ).toBe("https://merchant.example/.well-known/stellar-pay-verification.txt");
  });
});

// ---------------------------------------------------------------------------
// Input validation & sanitization tests
// ---------------------------------------------------------------------------

describe("input validation — getWebhookVerificationFileUrl", () => {
  it("throws for a non-string URL", () => {
    expect(() => getWebhookVerificationFileUrl(42)).toThrow("webhookUrl must be a string");
  });

  it("throws for a blank string", () => {
    expect(() => getWebhookVerificationFileUrl("   ")).toThrow("webhookUrl must not be blank");
  });

  it("throws for a URL that exceeds the maximum length", () => {
    const long = `https://example.com/${"a".repeat(2100)}`;
    expect(() => getWebhookVerificationFileUrl(long)).toThrow("maximum allowed length");
  });

  it("throws for a non-HTTP scheme", () => {
    expect(() => getWebhookVerificationFileUrl("ftp://example.com/hooks")).toThrow(
      'scheme "ftp:" is not allowed',
    );
  });

  it("throws for a javascript: URL", () => {
    expect(() => getWebhookVerificationFileUrl("javascript:alert(1)")).toThrow(
      "is not allowed",
    );
  });

  it("throws for a raw IPv4 address", () => {
    expect(() => getWebhookVerificationFileUrl("https://192.168.1.1/hooks")).toThrow(
      "domain name, not a raw IP address",
    );
  });

  it("throws for a raw IPv6 address", () => {
    expect(() => getWebhookVerificationFileUrl("https://[::1]/hooks")).toThrow(
      "domain name, not an IPv6 address",
    );
  });

  it("accepts a valid https URL and returns the well-known path", () => {
    expect(
      getWebhookVerificationFileUrl("https://merchant.example/webhooks/pay"),
    ).toBe("https://merchant.example/.well-known/stellar-pay-verification.txt");
  });
});

describe("input validation — getWebhookVerificationDomain", () => {
  it("throws for null", () => {
    expect(() => getWebhookVerificationDomain(null)).toThrow("webhookUrl is required");
  });

  it("returns a lowercased hostname", () => {
    expect(
      getWebhookVerificationDomain("https://MERCHANT.EXAMPLE/hooks"),
    ).toBe("merchant.example");
  });
});

describe("input validation — createWebhookDomainVerificationState", () => {
  it("throws when webhookUrl is an invalid URL", () => {
    expect(() =>
      createWebhookDomainVerificationState("not-a-url", null),
    ).toThrow("Invalid webhookUrl");
  });

  it("throws when webhookUrl uses a disallowed scheme", () => {
    expect(() =>
      createWebhookDomainVerificationState("ftp://example.com/hooks", null),
    ).toThrow("is not allowed");
  });

  it("throws when webhookUrl is a raw IP address", () => {
    expect(() =>
      createWebhookDomainVerificationState("https://10.0.0.1/hooks", null),
    ).toThrow("domain name, not a raw IP address");
  });

  it("clears metadata when webhookUrl is an empty string", () => {
    const { verification } = createWebhookDomainVerificationState("", {
      webhook_domain_verification: { status: "verified" },
    });
    expect(verification).toBeNull();
  });
});

describe("input validation — verifyWebhookDomain", () => {
  it("throws when webhookUrl is missing", async () => {
    await expect(
      verifyWebhookDomain({ webhookUrl: "", metadata: null }),
    ).rejects.toThrow("not configured");
  });

  it("throws when webhookUrl is an invalid URL", async () => {
    await expect(
      verifyWebhookDomain({ webhookUrl: "not-a-url", metadata: null }),
    ).rejects.toThrow("Invalid webhookUrl");
  });

  it("throws when webhookUrl uses a disallowed scheme", async () => {
    await expect(
      verifyWebhookDomain({ webhookUrl: "ftp://example.com/hooks", metadata: null }),
    ).rejects.toThrow("is not allowed");
  });

  it("throws when no verification token is configured", async () => {
    await expect(
      verifyWebhookDomain({
        webhookUrl: "https://example.com/hooks",
        metadata: null,
      }),
    ).rejects.toThrow("not configured");
  });
});

describe("sanitization — normalizeVerification strips control characters", () => {
  it("removes control characters from stored string fields", () => {
    const metadata = {
      webhook_domain_verification: {
        status: "unverified",
        domain: "merchant.example\x00",
        verification_token: "spv_" + "a".repeat(48),
        verification_file_url:
          "https://merchant.example/.well-known/stellar-pay-verification.txt",
        checked_at: null,
        verified_at: null,
        failure_reason: "error\x1Fwith control char",
      },
    };
    const result = readWebhookDomainVerification(
      metadata,
      "https://merchant.example/hooks",
    );
    // Control char should be stripped from failure_reason
    expect(result?.failure_reason).not.toContain("\x1F");
    // Domain mismatch after strip may cause null — either outcome is correct behavior
  });
});

describe("sanitization — verifyWebhookDomain ignores lines with control characters", () => {
  it("does not match a token that is embedded in a line containing control chars", async () => {
    const initial = createWebhookDomainVerificationState(
      "https://merchant.example/webhooks/stellar",
      null,
    );
    const token = initial.verification.verification_token;

    nock("https://merchant.example")
      .get("/.well-known/stellar-pay-verification.txt")
      .reply(200, `\x01${token}\x01\n`);

    const result = await verifyWebhookDomain({
      webhookUrl: "https://merchant.example/webhooks/stellar",
      metadata: initial.metadata,
    });

    expect(result.verification.status).toBe("unverified");
  });

  it("matches a valid token on a clean line", async () => {
    const initial = createWebhookDomainVerificationState(
      "https://merchant.example/webhooks/stellar",
      null,
    );

    nock("https://merchant.example")
      .get("/.well-known/stellar-pay-verification.txt")
      .reply(200, `${initial.verification.verification_token}\n`);

    const result = await verifyWebhookDomain({
      webhookUrl: "https://merchant.example/webhooks/stellar",
      metadata: initial.metadata,
    });

    expect(result.verification.status).toBe("verified");
  });
});
