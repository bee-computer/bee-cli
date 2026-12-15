// Which verification step rejected the evidence. Mirrors the error cases of the
// iOS `AttestationError` so failures read the same across clients.
export type AttestationFailure =
  | "asn1"
  | "extension-not-found"
  | "cbor-decode"
  | "missing-cmw-field"
  | "cose-decode"
  | "signature"
  | "ca-chain"
  | "root-pin"
  | "public-key-binding"
  | "freshness"
  | "sigstore-decode"
  | "sigstore-context"
  | "sigstore-cert-chain"
  | "sigstore-timestamp"
  | "merkle-inclusion"
  | "pcr-mismatch"
  | "gunzip"
  | "hostname"
  | "not-verified";

export class AttestationError extends Error {
  readonly failure: AttestationFailure;

  constructor(failure: AttestationFailure, message: string) {
    super(`Attestation failed (${failure}): ${message}`);
    this.name = "AttestationError";
    this.failure = failure;
  }
}
