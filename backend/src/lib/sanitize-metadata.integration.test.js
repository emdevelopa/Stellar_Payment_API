import { describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { sanitizeMetadataMiddleware } from "./sanitize-metadata.js";

function appWithSink(sink) {
  const app = express();
  app.use(express.json());
  app.post("/payments", sanitizeMetadataMiddleware, (req, res) => {
    sink(req.body.metadata);
    res.status(201).json({ metadata: req.body.metadata });
  });
  return app;
}

describe("metadata sanitization request pipeline", () => {
  it("passes sanitized nested metadata to the payment handler", async () => {
    const sink = vi.fn();
    const response = await request(appWithSink(sink)).post("/payments").send({
      metadata: { items: [{ note: '<script>alert(1)</script>Hello' }] },
    });
    expect(response.status).toBe(201);
    expect(response.body.metadata.items[0].note).toBe("Hello");
    expect(sink).toHaveBeenCalledWith(response.body.metadata);
  });

  it("rejects over-deep and prototype-polluting metadata before the handler", async () => {
    const sink = vi.fn();
    const app = appWithSink(sink);
    const nested = await request(app).post("/payments").send({ metadata: { a: { b: { c: { d: { e: 1 } } } } } });
    expect(nested.status).toBe(400);
    const pollution = await request(app).post("/payments").set("Content-Type", "application/json").send('{"metadata":{"__proto__":{"admin":true}}}');
    expect(pollution.status).toBe(400);
    expect(sink).not.toHaveBeenCalled();
    expect({}.admin).toBeUndefined();
  });
});
