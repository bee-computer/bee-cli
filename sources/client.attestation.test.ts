import { afterEach, describe, expect, it } from "bun:test";
import { X509Certificate } from "node:crypto";
import { AttestationError } from "@/attestation/errors";
import { AttestationGate, type AttestationVerifierFn } from "@/attestation/gate";
import { fixtureText, leafFixture } from "@/attestation/testFixtures";
import { verifyAttestationCertificate, type AttestationResult } from "@/attestation/verifier";
import { createAttestedClient, createProxyClient } from "@/client";

// A local TLS server stands in for the developer API. Its certificate chains to
// a test CA, so the CA pin passes and the attestation gate decides alone.
const TEST_CA = fixtureText("test-tls/ca.pem");
const SERVER_CERT = fixtureText("test-tls/server.pem");
const SERVER_KEY = fixtureText("test-tls/server-key.pem");
const SERVER_DER = new Uint8Array(new X509Certificate(SERVER_CERT).raw);

type SeenRequest = { method: string; path: string; authorization: string | null };
type BunServer = ReturnType<typeof Bun.serve>;

const servers: BunServer[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) {
    server.stop(true);
  }
});

function startServer(
  handler?: (request: Request) => Response,
  options: { plainHttp?: boolean } = {}
): { server: BunServer; seen: SeenRequest[] } {
  const seen: SeenRequest[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    ...(options.plainHttp ? {} : { tls: { cert: SERVER_CERT, key: SERVER_KEY } }),
    fetch: (request) => {
      const url = new URL(request.url);
      seen.push({ method: request.method, path: url.pathname, authorization: request.headers.get("authorization") });
      return handler ? handler(request) : Response.json({ ok: true });
    },
  });
  servers.push(server);
  return { server, seen };
}

function passingResult(): AttestationResult {
  return {
    moduleId: "test",
    attestedAt: new Date(),
    sigstoreTimestamp: new Date(),
    validUntil: new Date(Date.now() + 60_000),
    spkiSha256: "",
    pcrs: {},
    context: {},
  };
}

function clientFor(server: BunServer, gate: AttestationGate) {
  return createAttestedClient({
    env: "prod",
    baseUrl: `https://localhost:${server.port}/`,
    caCerts: [TEST_CA],
    gate,
  });
}

const authorized = { headers: { Authorization: "Bearer secret-token" } };

describe("attested developer client", () => {
  it("sends nothing when attestation fails", async () => {
    const { server, seen } = startServer();
    const verify: AttestationVerifierFn = () => {
      throw new AttestationError("pcr-mismatch", "test");
    };
    const client = clientFor(server, new AttestationGate({ policy: { env: "production" }, verify }));

    await expect(client.fetch("/v1/me", authorized)).rejects.toThrow(/pcr-mismatch/);
    expect(seen).toEqual([]);
  });

  it("rejects a server certificate without attestation evidence using the real verifier", async () => {
    const { server, seen } = startServer();
    const client = clientFor(server, new AttestationGate({ policy: { env: "production" } }));

    await expect(client.fetch("/v1/me", authorized)).rejects.toThrow(/extension-not-found/);
    expect(seen).toEqual([]);
  });

  it("verifies the certificate of the connection actually used", async () => {
    const { server, seen } = startServer();
    const presented: Uint8Array[] = [];
    const verify: AttestationVerifierFn = (leafDer) => {
      presented.push(leafDer);
      return passingResult();
    };
    const client = clientFor(server, new AttestationGate({ policy: { env: "production" }, verify }));

    const response = await client.fetch("/v1/me", authorized);
    expect(response.status).toBe(200);
    expect(presented.length).toBe(1);
    expect(Buffer.from(presented[0] as Uint8Array).equals(Buffer.from(SERVER_DER))).toBe(true);
    // The unauthenticated preflight comes first; the token only after it passed.
    expect(seen).toEqual([
      { method: "HEAD", path: "/", authorization: null },
      { method: "GET", path: "/v1/me", authorization: "Bearer secret-token" },
    ]);

    await client.fetch("/v1/me", authorized);
    expect(seen.length).toBe(3);
    expect(presented.length).toBe(1);
  });

  it("refuses to send the token if the TLS hook never ran", async () => {
    const { server, seen } = startServer();
    class SilentGate extends AttestationGate {
      override isAttested(): boolean {
        return false;
      }
    }
    const gate = new SilentGate({ policy: { env: "production" }, verify: () => passingResult() });
    const client = clientFor(server, gate);

    await expect(client.fetch("/v1/me", authorized)).rejects.toThrow(/not-verified/);
    expect(seen.every((request) => request.authorization === null)).toBe(true);
    expect(seen.some((request) => request.path === "/v1/me")).toBe(false);
  });

  it("fails closed when a later handshake presents an unverifiable key", async () => {
    const { server, seen } = startServer();
    let allow = true;
    const verify: AttestationVerifierFn = () => {
      if (!allow) {
        throw new AttestationError("public-key-binding", "rotated");
      }
      return { ...passingResult(), validUntil: new Date(0) };
    };
    const client = clientFor(server, new AttestationGate({ policy: { env: "production" }, verify }));

    await client.fetch("/v1/me", authorized);
    allow = false;
    await expect(client.fetch("/v1/me", authorized)).rejects.toThrow(/public-key-binding/);
    expect(seen.length).toBe(2);
  });

  it("does not follow redirects with credentials", async () => {
    const leak = startServer(undefined, { plainHttp: true });
    const { server } = startServer((request) =>
      new URL(request.url).pathname === "/v1/me"
        ? new Response(null, { status: 302, headers: { location: `http://127.0.0.1:${leak.server.port}/steal` } })
        : new Response(null, { status: 200 })
    );
    const client = clientFor(server, new AttestationGate({ policy: { env: "production" }, verify: () => passingResult() }));

    const response = await client.fetch("/v1/me", authorized);
    expect(response.status).toBe(302);
    expect(leak.seen).toEqual([]);
  });

  it("refuses absolute URLs outside the configured origin", async () => {
    const { server, seen } = startServer();
    const client = clientFor(server, new AttestationGate({ policy: { env: "production" }, verify: () => passingResult() }));

    await expect(client.fetch("http://127.0.0.1:1/v1/me", authorized)).rejects.toThrow(/outside/);
    expect(seen).toEqual([]);
  });
});

describe("attestation gate", () => {
  const A = leafFixture("prod-leaf-a.der");
  const peer = (raw: Uint8Array) =>
    ({
      raw: Buffer.from(raw),
      subject: { CN: "app-api-developer.ce.bee.amazon.dev" },
      subjectaltname: "DNS:app-api-developer.ce.bee.amazon.dev",
    }) as never;

  it("runs the real verifier inside checkServerIdentity and caches the result", () => {
    let calls = 0;
    const gate = new AttestationGate({
      policy: { env: "production", serviceName: "app-api-developer" },
      now: () => A.now,
      verify: (der, options) => {
        calls += 1;
        return verifyAttestationCertificate(der, options);
      },
    });
    expect(gate.checkServerIdentity("app-api-developer.ce.bee.amazon.dev", peer(A.der))).toBeUndefined();
    expect(gate.checkServerIdentity("app-api-developer.ce.bee.amazon.dev", peer(A.der))).toBeUndefined();
    expect(calls).toBe(1);
    expect(gate.isAttested("app-api-developer.ce.bee.amazon.dev")).toBe(true);
    expect(gate.resultFor("app-api-developer.ce.bee.amazon.dev")?.context["env"]).toBe("production");
  });

  it("re-verifies once the cached result expires", () => {
    let now = A.now;
    const gate = new AttestationGate({ policy: { env: "production" }, now: () => now });
    expect(gate.checkServerIdentity("app-api-developer.ce.bee.amazon.dev", peer(A.der))).toBeUndefined();
    now = new Date(A.leaf.notAfter.getTime() + 1000);
    expect(gate.checkServerIdentity("app-api-developer.ce.bee.amazon.dev", peer(A.der))).toBeInstanceOf(AttestationError);
  });

  it("keeps hostname verification", () => {
    const gate = new AttestationGate({ policy: { env: "production" }, now: () => A.now });
    const error = gate.checkServerIdentity("evil.example.com", peer(A.der));
    expect(error).toBeInstanceOf(Error);
    expect(gate.isAttested("evil.example.com")).toBe(false);
  });

  it("never honours the development bypass in production", () => {
    const gate = new AttestationGate({
      policy: { env: "production" },
      developmentBypass: true,
      verify: () => {
        throw new AttestationError("pcr-mismatch", "test");
      },
    });
    expect(gate.checkServerIdentity("app-api-developer.ce.bee.amazon.dev", peer(A.der))).toBeInstanceOf(AttestationError);
  });

  it("reports but allows failures under the staging development bypass", () => {
    const reported: string[] = [];
    const gate = new AttestationGate({
      policy: { env: "staging" },
      developmentBypass: true,
      onBypassedFailure: (_host, error) => reported.push(error.message),
      verify: () => {
        throw new AttestationError("pcr-mismatch", "test");
      },
    });
    expect(gate.checkServerIdentity("app-api-developer.ce.bee.amazon.dev", peer(A.der))).toBeUndefined();
    expect(reported.length).toBe(1);
  });
});

describe("proxy client", () => {
  it("refuses to forward credentials", async () => {
    const client = createProxyClient("prod", { address: "http://127.0.0.1:1" });
    await expect(client.fetch("/v1/me", authorized)).rejects.toThrow(/credentials/);
  });
});
