import { readFileSync } from "node:fs";
import { gzipSync, gunzipSync } from "node:zlib";
import { Decoder, Encoder } from "cbor-x";
import { parseCertificate, type ParsedCertificate } from "@/attestation/x509";
import { ATTESTATION_EXTENSION_OID } from "@/attestation/verifier";

// Test-only helpers around the recorded production attestation fixtures.
// `prod-leaf-a.der` and `prod-leaf-b.der` are two consecutive TLS leaves served
// by https://app-api-developer.ce.bee.amazon.dev/ on 2026-12-15, each carrying
// real NitroTPM + Sigstore evidence bound to its own key.

export function fixtureBytes(name: string): Uint8Array {
  return new Uint8Array(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));
}

export function fixtureText(name: string): string {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
}

export type LeafFixture = {
  der: Uint8Array;
  leaf: ParsedCertificate;
  evidence: Uint8Array;
  // A moment at which the fixture verifies: after the attestation timestamp
  // and before the leaf expires.
  now: Date;
};

export function leafFixture(name: "prod-leaf-a.der" | "prod-leaf-b.der"): LeafFixture {
  const der = fixtureBytes(name);
  const leaf = parseCertificate(der, name);
  const evidence = leaf.extensions.get(ATTESTATION_EXTENSION_OID)?.value;
  if (!evidence) {
    throw new Error(`${name} has no attestation extension`);
  }
  return {
    der,
    leaf,
    evidence,
    now: new Date(name === "prod-leaf-a.der" ? "2026-12-15T22:00:00Z" : "2026-12-15T22:10:00Z"),
  };
}

const decoder = new Decoder({ mapsAsObjects: false, useRecords: false });
const encoder = new Encoder({ mapsAsObjects: false, useRecords: false, tagUint8Array: false });

export function decodeCbor<T = unknown>(bytes: Uint8Array): T {
  return decoder.decode(bytes) as T;
}

export function encodeCbor(value: unknown): Uint8Array {
  return new Uint8Array(encoder.encode(value));
}

export type EvidenceParts = {
  top: Map<string, unknown>;
  metadata: Map<string, unknown>;
  // [protected, unprotected (a map), payload, signature]
  cose: unknown[];
  payload: Map<unknown, unknown>;
  sigstore: Record<string, unknown>;
};

export function splitEvidence(evidence: Uint8Array): EvidenceParts {
  const top = decodeCbor<Map<string, unknown>>(evidence);
  const [metadata, coseBytes] = top.get("nitrotpm") as [Map<string, unknown>, Uint8Array];
  const cose = decodeCbor<unknown[]>(coseBytes);
  const payload = decodeCbor<Map<unknown, unknown>>(cose[2] as Uint8Array);
  const sigstore = JSON.parse(gunzipSync(top.get("sigstore") as Uint8Array).toString("utf8"));
  return { top, metadata, cose, payload, sigstore };
}

// Re-assembles evidence from (possibly tampered) parts. The COSE array is
// re-encoded only when `reencodeCose` is set so untouched signatures stay byte-exact.
export function joinEvidence(parts: EvidenceParts, options: { reencodeCose?: boolean } = {}): Uint8Array {
  const top = new Map(parts.top);
  const [, originalCose] = parts.top.get("nitrotpm") as [unknown, Uint8Array];
  const cose = options.reencodeCose ? encodeCbor(parts.cose.map((part) => (part instanceof Uint8Array ? Buffer.from(part) : part))) : originalCose;
  top.set("nitrotpm", [parts.metadata, Buffer.from(cose)]);
  top.set("sigstore", gzipSync(Buffer.from(JSON.stringify(parts.sigstore))));
  return encodeCbor(top);
}
