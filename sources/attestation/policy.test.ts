import { describe, expect, it } from "bun:test";
import { canonicalJson } from "@/attestation/canonicalJson";
import { AttestationError } from "@/attestation/errors";
import { validateContext } from "@/attestation/verifier";

const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

describe("validateContext (mirrors iOS AttestationVerifierTests)", () => {
  const policy = { env: "production" as const };

  it("accepts the expected Bee policy", () => {
    expect(() => validateContext({ owner: "bee", env: "production", allowKeys: true }, policy)).not.toThrow();
  });

  it("accepts allowKeys encoded as the string true", () => {
    expect(() => validateContext({ owner: "bee", env: "production", allowKeys: "true" }, policy)).not.toThrow();
    expect(() => validateContext({ owner: "bee", env: "production", allowKeys: "TRUE" }, policy)).not.toThrow();
  });

  for (const [name, context] of [
    ["missing context", {}],
    ["wrong owner", { owner: "other", env: "production", allowKeys: true }],
    ["wrong environment", { owner: "bee", env: "staging", allowKeys: true }],
    ["allowKeys false", { owner: "bee", env: "production", allowKeys: false }],
    ["allowKeys string false", { owner: "bee", env: "production", allowKeys: "false" }],
    ["malformed allowKeys", { owner: "bee", env: "production", allowKeys: 1 }],
    ["missing allowKeys", { owner: "bee", env: "production" }],
  ] as const) {
    it(`rejects ${name}`, () => {
      expect(() => validateContext(context as Record<string, unknown>, policy)).toThrow(AttestationError);
    });
  }

  it("enforces serviceName only when the policy pins one", () => {
    const context = { owner: "bee", env: "production", allowKeys: "true", serviceName: "app-api-developer" };
    expect(() => validateContext(context, policy)).not.toThrow();
    expect(() => validateContext(context, { ...policy, serviceName: "app-api-developer" })).not.toThrow();
    expect(() => validateContext(context, { ...policy, serviceName: "developer" })).toThrow(/serviceName/);
  });
});

describe("canonicalJson (mirrors Android AttestationCanonicalizationTest)", () => {
  it("sorts keys by UTF-8 byte order, not numerically", () => {
    const out = decode(canonicalJson({ PCR7: "d", PCR4: "c", PCR14: "b", PCR12: "a" }));
    expect(out).toBe('{"PCR12":"a","PCR14":"b","PCR4":"c","PCR7":"d"}');
  });

  it("does not escape forward slashes", () => {
    expect(decode(canonicalJson({ v: "a/b+c==" }))).toBe('{"v":"a/b+c=="}');
  });

  it("sorts nested objects and keeps array order", () => {
    expect(decode(canonicalJson({ b: { z: 1, a: [3, 1] }, a: true }))).toBe('{"a":true,"b":{"a":[3,1],"z":1}}');
  });

  it("NFKC-normalizes strings", () => {
    expect(decode(canonicalJson({ v: "\uFB01" }))).toBe('{"v":"fi"}');
  });

  it("serializes numbers and booleans like Java", () => {
    expect(decode(canonicalJson({ expires: 1828857788, version: 1, ok: false, none: null }))).toBe(
      '{"expires":1828857788,"none":null,"ok":false,"version":1}'
    );
  });
});
