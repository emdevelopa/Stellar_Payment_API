/**
 * Unit tests for Email Notification Service input validation, sanitization,
 * distributed Redis caching, and throughput telemetry.
 *
 * Closes #1636, #1637
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  sanitizeHeaderText,
  sanitizeEmailHtml,
  validateEmailMessage,
  getEmailThroughputSnapshot,
  resetEmailThroughputSnapshot,
  wasRecentlySent,
  markRecentlySent,
  flushEmailThroughput,
  sendReceiptEmail,
} from "./email.js";

vi.mock("resend", () => {
  const mockSend = vi.fn();
  return {
    Resend: vi.fn().mockImplementation(() => ({ emails: { send: mockSend } })),
    __mockSend: mockSend,
  };
});

vi.mock("./logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("./redis.js", () => ({
  connectRedisClient: vi.fn(async () => {
    throw new Error("no redis in unit tests");
  }),
}));

beforeEach(async () => {
  resetEmailThroughputSnapshot();
  const mod = await import("resend");
  mod.__mockSend.mockReset();
  mod.__mockSend.mockResolvedValue({ data: { id: "x" }, error: null });
});

describe("sanitizeHeaderText", () => {
  it("strips CR/LF to block SMTP header injection", () => {
    expect(sanitizeHeaderText("Hi\r\nBcc: evil@example.com")).toBe(
      "Hi Bcc: evil@example.com"
    );
    expect(sanitizeHeaderText("Subject\nwith\nnewlines")).toBe("Subject with newlines");
  });

  it("returns empty string for non-strings", () => {
    expect(sanitizeHeaderText(undefined)).toBe("");
    expect(sanitizeHeaderText(42)).toBe("");
  });
});

describe("sanitizeEmailHtml", () => {
  it("removes null and disallowed control characters", () => {
    expect(sanitizeEmailHtml("<p>a\u0000b\u0007c</p>")).toBe("<p>abc</p>");
    expect(sanitizeEmailHtml("<p>ok</p>")).toBe("<p>ok</p>");
  });
});

describe("validateEmailMessage", () => {
  it("accepts a well-formed message and returns sanitized fields", () => {
    const result = validateEmailMessage({
      to: " merchant@example.com ",
      subject: " Receipt \r\n ",
      html: "<p>hello</p>",
    });
    expect(result.ok).toBe(true);
    expect(result.value).toEqual({
      to: "merchant@example.com",
      subject: "Receipt",
      html: "<p>hello</p>",
    });
  });

  it("rejects invalid recipients", () => {
    expect(validateEmailMessage({ to: "not-an-email", subject: "s", html: "<p>x</p>" }).ok).toBe(
      false
    );
    expect(validateEmailMessage({ to: "a@b@c.com", subject: "s", html: "<p>x</p>" }).ok).toBe(
      false
    );
    expect(validateEmailMessage({ to: "", subject: "s", html: "<p>x</p>" }).ok).toBe(false);
    expect(validateEmailMessage(null).ok).toBe(false);
  });

  it("rejects empty subject/html and oversized subject", () => {
    expect(
      validateEmailMessage({ to: "a@b.co", subject: "   ", html: "<p>x</p>" }).ok
    ).toBe(false);
    expect(validateEmailMessage({ to: "a@b.co", subject: "s", html: "" }).ok).toBe(false);
    expect(
      validateEmailMessage({
        to: "a@b.co",
        subject: "x".repeat(201),
        html: "<p>x</p>",
      }).ok
    ).toBe(false);
  });
});

describe("throughput telemetry", () => {
  it("tracks attempted / sent / failed / validationRejected", async () => {
    await sendReceiptEmail({
      to: "merchant@example.com",
      subject: "Receipt",
      html: "<p>hi</p>",
    });
    let snap = getEmailThroughputSnapshot();
    expect(snap.attempted).toBe(1);
    expect(snap.sent).toBe(1);
    expect(snap.failed).toBe(0);

    await sendReceiptEmail({ to: "bad", subject: "s", html: "<p>x</p>" });
    snap = getEmailThroughputSnapshot();
    expect(snap.validationRejected).toBe(1);
  });

  it("exposes a snapshot copy that reset clears", () => {
    resetEmailThroughputSnapshot();
    expect(getEmailThroughputSnapshot()).toMatchObject({
      attempted: 0,
      sent: 0,
      failed: 0,
      cacheHits: 0,
    });
  });
});

describe("distributed redis cache helpers", () => {
  it("wasRecentlySent / markRecentlySent round-trip against a fake redis", async () => {
    const store = new Map();
    const fake = {
      async get(k) {
        return store.has(k) ? store.get(k) : null;
      },
      async set(k, v, _opts) {
        store.set(k, v);
        return "OK";
      },
    };
    const payload = {
      to: "a@b.co",
      subject: "s",
      html: "<p>hello world</p>",
    };
    expect(await wasRecentlySent(payload, fake)).toBe(false);
    await markRecentlySent(payload, fake);
    expect(await wasRecentlySent(payload, fake)).toBe(true);
    await flushEmailThroughput(fake);
    expect(store.has("email:throughput")).toBe(true);
  });

  it("degrades gracefully when redis is unavailable", async () => {
    expect(
      await wasRecentlySent(
        { to: "a@b.co", subject: "s", html: "<p>x</p>" },
        { get: () => Promise.reject(new Error("down")) }
      )
    ).toBe(false);
  });
});
