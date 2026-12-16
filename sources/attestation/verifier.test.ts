import { describe, expect, it } from "bun:test";
import { Tag } from "cbor-x";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { AttestationError, type AttestationFailure } from "@/attestation/errors";
import {
  decodeCbor,
  encodeCbor,
  fixtureBytes,
  joinEvidence,
  leafFixture,
  splitEvidence,
  type EvidenceParts,
} from "@/attestation/testFixtures";
import { defaultTrustAnchors, NITRO_ROOT_SHA256, type TrustAnchors } from "@/attestation/trust";
import {
  verifyAttestationCertificate,
  verifyAttestationEvidence,
  type AttestationPolicy,
  type VerifyOptions,
} from "@/attestation/verifier";
import { parseCertificate, verifyChain } from "@/attestation/x509";
import { PROD_ROOT_CA } from "@/certs";

const PROD_POLICY: AttestationPolicy = { env: "production", serviceName: "app-api-developer" };
const A = leafFixture("prod-leaf-a.der");
const B = leafFixture("prod-leaf-b.der");

function options(overrides: Partial<VerifyOptions> = {}): VerifyOptions {
  return { policy: PROD_POLICY, now: A.now, ...overrides };
}

function expectFailure(run: () => unknown, failure: AttestationFailure, message?: RegExp): void {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(AttestationError);
  expect((caught as AttestationError).failure).toBe(failure);
  if (message) {
    expect((caught as AttestationError).message).toMatch(message);
  }
}

function tamper(mutate: (parts: EvidenceParts) => void, reencodeCose = false): Uint8Array {
  const parts = splitEvidence(A.evidence);
  mutate(parts);
  return joinEvidence(parts, { reencodeCose });
}

function verifyTampered(evidence: Uint8Array, overrides: Partial<VerifyOptions> = {}) {
  return verifyAttestationEvidence(evidence, A.leaf, options(overrides));
}

function sigstoreOf(parts: EvidenceParts) {
  return parts.sigstore as {
    pcrMap: Record<string, string>;
    context: Record<string, unknown>;
    expiry: number;
    caChain: string;
    timestamp: string[];
    amiInclusionProofs: { inclusionProof: { hashes: string[]; checkpoint: { envelope: string } } }[];
    signingCertificateEntries: { certificateBytes: string; inclusionProofs: unknown[] }[];
  };
}

describe("verifyAttestationCertificate with recorded production evidence", () => {
  it("verifies both recorded leaves end to end", () => {
    const a = verifyAttestationCertificate(A.der, options());
    expect(a.moduleId).toBe("i-0deee2f36c0c80dc7-tpm0000000000000000");
    expect(a.context).toMatchObject({ owner: "bee", env: "production", serviceName: "app-api-developer" });
    expect(Object.keys(a.pcrs).sort()).toEqual(["PCR12", "PCR14", "PCR4", "PCR7"]);
    expect(a.spkiSha256).toBe(createHash("sha256").update(A.leaf.spki).digest("hex"));
    expect(a.validUntil.toISOString()).toBe(A.leaf.notAfter.toISOString());

    const b = verifyAttestationCertificate(B.der, options({ now: B.now }));
    expect(b.spkiSha256).not.toBe(a.spkiSha256);
  });

  it("still verifies after a lossless decode/re-encode of the evidence", () => {
    expect(() => verifyTampered(tamper(() => {}))).not.toThrow();
    expect(() => verifyTampered(tamper(() => {}, true))).not.toThrow();
  });

  it("rejects a certificate without the attestation extension", () => {
    const intermediate = fixtureBytes("prod-intermediate.der");
    expectFailure(
      () => verifyAttestationCertificate(intermediate, options({ now: new Date("2026-12-15T22:00:00Z") })),
      "extension-not-found"
    );
  });

  it("rejects an expired TLS leaf", () => {
    const after = new Date(A.leaf.notAfter.getTime() + 1000);
    expectFailure(() => verifyAttestationCertificate(A.der, options({ now: after })), "freshness");
  });
});

describe("Nitro evidence", () => {
  it("rejects a bad COSE_Sign1 signature", () => {
    const evidence = tamper((parts) => {
      const signature = new Uint8Array(parts.cose[3] as Uint8Array);
      signature[10] = (signature[10] ?? 0) ^ 0x01;
      parts.cose[3] = signature;
    }, true);
    expectFailure(() => verifyTampered(evidence), "signature");
  });

  it("rejects a re-signed payload (changed PCR) under the original signature", () => {
    const evidence = tamper((parts) => {
      const pcrs = parts.payload.get("nitrotpm_pcrs") as Map<number, Uint8Array>;
      pcrs.set(4, new Uint8Array(48));
      parts.cose[2] = encodeCbor(parts.payload);
    }, true);
    expectFailure(() => verifyTampered(evidence), "signature");
  });

  it("rejects a COSE algorithm other than ES384", () => {
    const evidence = tamper((parts) => {
      parts.cose[0] = encodeCbor(new Map([[1, -7]]));
    }, true);
    expectFailure(() => verifyTampered(evidence), "cose-decode", /ES384/);
  });

  it("rejects the wrong Nitro root (fingerprint pin)", () => {
    const trust: TrustAnchors = { ...defaultTrustAnchors(), nitroRootDer: fixtureBytes("prod-root.der") };
    expectFailure(() => verifyTampered(A.evidence, { trust }), "root-pin");
  });

  it("rejects an enclave chain that does not reach the pinned root", () => {
    const { payload } = splitEvidence(A.evidence);
    const enclave = parseCertificate(payload.get("certificate") as Uint8Array, "enclave");
    const cabundle = (payload.get("cabundle") as Uint8Array[]).map((der, i) => parseCertificate(der, `ca ${i}`));
    const root = parseCertificate(defaultTrustAnchors().nitroRootDer, "root");
    // Drop the zonal/instance intermediates.
    expect(() =>
      verifyChain(enclave, cabundle.slice(0, 2), root, { label: "test", failure: "ca-chain", at: enclave.notBefore })
    ).toThrow(/does not chain/);
    // A different anchor (the Bee TLS root) does not terminate the Nitro chain.
    const beeRoot = parseCertificate(fixtureBytes("prod-root.der"), "bee root");
    expect(() =>
      verifyChain(enclave, cabundle, beeRoot, { label: "test", failure: "ca-chain", at: enclave.notBefore })
    ).toThrow(/does not chain/);
    expect(() =>
      verifyChain(enclave, cabundle, root, { label: "test", failure: "ca-chain", at: enclave.notBefore })
    ).not.toThrow();
  });

  it("rejects an expired enclave chain at the validation time", () => {
    const { payload } = splitEvidence(A.evidence);
    const enclave = parseCertificate(payload.get("certificate") as Uint8Array, "enclave");
    const cabundle = (payload.get("cabundle") as Uint8Array[]).map((der, i) => parseCertificate(der, `ca ${i}`));
    const root = parseCertificate(defaultTrustAnchors().nitroRootDer, "root");
    const afterExpiry = new Date(enclave.notAfter.getTime() + 1000);
    expect(() =>
      verifyChain(enclave, cabundle, root, { label: "test", failure: "ca-chain", at: afterExpiry })
    ).toThrow(/not valid at/);
  });
});

describe("TLS key binding", () => {
  it("rejects evidence presented on a different TLS key", () => {
    expectFailure(() => verifyAttestationEvidence(A.evidence, B.leaf, options()), "public-key-binding");
  });

  it("rejects unsigned metadata pointing at another key (user_data is signed)", () => {
    const otherHash = createHash("sha256").update(B.leaf.spki).digest();
    const evidence = tamper((parts) => {
      parts.metadata.set("pubkey-hash", new Uint8Array(otherHash));
    });
    expectFailure(
      () => verifyAttestationEvidence(evidence, B.leaf, options()),
      "public-key-binding",
      /user_data/
    );
  });

  it("rejects missing pubkey-hash", () => {
    const evidence = tamper((parts) => {
      parts.metadata.delete("pubkey-hash");
    });
    expectFailure(() => verifyTampered(evidence), "public-key-binding");
  });
});

describe("freshness", () => {
  // The protocol has no client nonce: evidence is fetched inside the TLS
  // handshake and bound to the TLS key, so staleness is bounded by the leaf
  // validity and the signed attestation timestamp instead.
  it("rejects evidence replayed onto a leaf issued later", () => {
    const laterLeaf = {
      ...A.leaf,
      notBefore: new Date(A.leaf.notAfter.getTime() + 60 * 60 * 1000),
      notAfter: new Date(A.leaf.notAfter.getTime() + 75 * 60 * 1000),
    };
    expectFailure(
      () => verifyAttestationEvidence(A.evidence, laterLeaf, options({ now: laterLeaf.notBefore })),
      "freshness",
      /TLS leaf validity window/
    );
  });

  it("rejects an attestation timestamp in the future", () => {
    expectFailure(() => verifyTampered(A.evidence, { now: new Date("2026-12-15T21:00:00Z") }), "freshness");
  });

  it("rejects an expired Sigstore bundle", () => {
    const parts = splitEvidence(A.evidence);
    const afterExpiry = new Date((sigstoreOf(parts).expiry + 1) * 1000);
    const staleLeaf = { ...A.leaf, notAfter: new Date(afterExpiry.getTime() + 1000) };
    expectFailure(
      () => verifyAttestationEvidence(A.evidence, staleLeaf, options({ now: afterExpiry })),
      "sigstore-decode",
      /expired/
    );
  });
});

describe("Sigstore measurements", () => {
  it("rejects a PCR mismatch between Sigstore and NitroTPM", () => {
    const evidence = tamper((parts) => {
      sigstoreOf(parts).pcrMap["PCR4"] = "00".repeat(48);
    });
    expectFailure(() => verifyTampered(evidence), "pcr-mismatch", /PCR4/);
  });

  it("rejects a bundle missing a required PCR", () => {
    const evidence = tamper((parts) => {
      delete sigstoreOf(parts).pcrMap["PCR7"];
    });
    expectFailure(() => verifyTampered(evidence), "pcr-mismatch", /PCR7/);
  });

  it("rejects the wrong environment", () => {
    expectFailure(() => verifyTampered(A.evidence, { policy: { env: "staging" } }), "sigstore-context", /env/);
  });

  it("rejects the wrong service", () => {
    expectFailure(
      () => verifyTampered(A.evidence, { policy: { env: "production", serviceName: "app-api" } }),
      "sigstore-context",
      /serviceName/
    );
  });

  it("rejects an edited context even when it satisfies the policy", () => {
    const evidence = tamper((parts) => {
      sigstoreOf(parts).context["env"] = "staging";
    });
    expectFailure(() => verifyTampered(evidence, { policy: { env: "staging" } }), "merkle-inclusion", /digest mismatch/);
  });

  it("rejects an extended expiry (it is part of the signed payload)", () => {
    const evidence = tamper((parts) => {
      sigstoreOf(parts).expiry += 86400;
    });
    expectFailure(() => verifyTampered(evidence), "merkle-inclusion", /digest mismatch/);
  });

  it("rejects a caChain without the pinned AMI builder root", () => {
    const evidence = tamper((parts) => {
      const sigstore = sigstoreOf(parts);
      const blocks = sigstore.caChain.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
      sigstore.caChain = blocks.slice(0, 1).join("\n");
    });
    expect(() => verifyTampered(evidence)).toThrow(AttestationError);
  });

  it("rejects a different pinned AMI builder root", () => {
    const trust: TrustAnchors = { ...defaultTrustAnchors(), amiBuilderRootPem: PROD_ROOT_CA };
    expectFailure(() => verifyTampered(A.evidence, { trust }), "sigstore-cert-chain");
  });

  it("rejects a signing certificate without inclusion proofs", () => {
    const evidence = tamper((parts) => {
      const entry = sigstoreOf(parts).signingCertificateEntries[0];
      if (entry) {
        entry.inclusionProofs = [];
      }
    });
    expectFailure(() => verifyTampered(evidence), "sigstore-cert-chain", /inclusion proofs/);
  });

  it("rejects a tampered RFC 3161 timestamp", () => {
    const evidence = tamper((parts) => {
      const sigstore = sigstoreOf(parts);
      const bytes = Buffer.from(sigstore.timestamp[0] ?? "", "base64");
      const index = bytes.length - 20;
      bytes[index] = (bytes[index] ?? 0) ^ 0x01;
      sigstore.timestamp = [bytes.toString("base64")];
    });
    expectFailure(() => verifyTampered(evidence), "sigstore-timestamp");
  });

  it("rejects an untrusted timestamp authority", () => {
    const anchors = defaultTrustAnchors();
    const trust: TrustAnchors = { ...anchors, tsaLeafPem: anchors.tsaRootPem };
    expectFailure(() => verifyTampered(A.evidence, { trust }), "sigstore-timestamp");
  });

  it("rejects a tampered Merkle inclusion proof", () => {
    const evidence = tamper((parts) => {
      const proof = sigstoreOf(parts).amiInclusionProofs[0]?.inclusionProof;
      if (proof) {
        proof.hashes[0] = Buffer.alloc(32).toString("base64");
      }
    });
    expectFailure(() => verifyTampered(evidence), "merkle-inclusion", /merkle root mismatch/);
  });

  it("rejects a forged Rekor checkpoint signature", () => {
    const evidence = tamper((parts) => {
      const proof = sigstoreOf(parts).amiInclusionProofs[0]?.inclusionProof;
      if (proof) {
        proof.checkpoint.envelope = proof.checkpoint.envelope.replace(/(— log2025-1\.rekor\.sigstore\.dev \S{10})\S/, "$1A");
      }
    });
    expectFailure(() => verifyTampered(evidence), "merkle-inclusion", /checkpoint signature/);
  });

  it("rejects an untrusted Rekor log", () => {
    const trust: TrustAnchors = { ...defaultTrustAnchors(), rekorLogs: [] };
    expectFailure(() => verifyTampered(A.evidence, { trust }), "merkle-inclusion", /untrusted Rekor log/);
  });
});

describe("CMW container", () => {
  it("rejects a wrong content type", () => {
    const evidence = tamper((parts) => {
      parts.top.set("__cmwc_t", "application/json");
    });
    expectFailure(() => verifyTampered(evidence), "cbor-decode");
  });

  it("rejects missing sigstore evidence", () => {
    const top = decodeCbor<Map<string, unknown>>(A.evidence);
    top.delete("sigstore");
    expectFailure(() => verifyTampered(encodeCbor(top)), "missing-cmw-field");
  });

  it("accepts COSE_Sign1 as a tag-18 array and rejects other tags", () => {
    const withTag = (tag: number) => {
      const top = decodeCbor<Map<string, unknown>>(A.evidence);
      const [metadata, coseBytes] = top.get("nitrotpm") as [unknown, Uint8Array];
      const cose = decodeCbor<unknown[]>(coseBytes).map((part) => (part instanceof Uint8Array ? Buffer.from(part) : part));
      top.set("nitrotpm", [metadata, new Tag(cose, tag)]);
      return encodeCbor(top);
    };
    expect(() => verifyTampered(withTag(18))).not.toThrow();
    expectFailure(() => verifyTampered(withTag(98)), "cose-decode", /tag/);
  });

  it("rejects garbage", () => {
    expectFailure(() => verifyTampered(new Uint8Array([0xff, 0x00])), "cbor-decode");
  });
});

describe("trust material", () => {
  it("ships the Nitro root that iOS pins", () => {
    const digest = createHash("sha256").update(defaultTrustAnchors().nitroRootDer).digest("hex");
    expect(digest).toBe(NITRO_ROOT_SHA256);
    const file = new Uint8Array(readFileSync(new URL("./nitro-enclaves-root.der", import.meta.url)));
    expect(Buffer.from(defaultTrustAnchors().nitroRootDer).equals(Buffer.from(file))).toBe(true);
  });

  it("recorded leaves chain to the pinned production Bee CA", () => {
    const root = parseCertificate(fixtureBytes("prod-root.der"), "root");
    const pinned = new Uint8Array(Buffer.from(PROD_ROOT_CA.replace(/-----[A-Z ]+-----|\s/g, ""), "base64"));
    expect(Buffer.from(root.der).equals(Buffer.from(pinned))).toBe(true);
    const intermediate = parseCertificate(fixtureBytes("prod-intermediate.der"), "intermediate");
    expect(() => verifyChain(A.leaf, [intermediate], root, { label: "tls", failure: "ca-chain", at: A.now })).not.toThrow();
  });
});
