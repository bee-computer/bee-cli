import { createHash } from "node:crypto";
import { checkServerIdentity as checkHostname, type PeerCertificate } from "node:tls";
import { AttestationError } from "@/attestation/errors";
import {
  verifyAttestationCertificate,
  type AttestationPolicy,
  type AttestationResult,
  type VerifyOptions,
} from "@/attestation/verifier";

export type AttestationVerifierFn = (leafDer: Uint8Array, options: VerifyOptions) => AttestationResult;

export type AttestationGateOptions = {
  policy: AttestationPolicy;
  verify?: AttestationVerifierFn;
  now?: () => Date;
  // Non-production development bypass (iOS `AttestationGate`): failures are
  // reported but the connection proceeds. Never honoured for production.
  developmentBypass?: boolean;
  onBypassedFailure?: (host: string, error: Error) => void;
};

// Runs inside the TLS handshake through `tls.checkServerIdentity`, so it sees
// the certificate of the connection the request is about to use. Returning an
// error aborts that connection before any request bytes are written, which is
// what makes the gate fail closed (iOS CertPinningDelegate, Android
// AttestingTrustManager).
export class AttestationGate {
  private readonly policy: AttestationPolicy;
  private readonly verify: AttestationVerifierFn;
  private readonly now: () => Date;
  private readonly developmentBypass: boolean;
  private readonly onBypassedFailure: ((host: string, error: Error) => void) | undefined;
  // Verified leaves by SHA-256 of their DER, valid until min(leaf notAfter, Sigstore expiry).
  private readonly verified = new Map<string, AttestationResult>();
  // Hosts whose handshake passed this hook at least once in this process.
  private readonly attestedHosts = new Map<string, string>();

  constructor(options: AttestationGateOptions) {
    this.policy = options.policy;
    this.verify = options.verify ?? verifyAttestationCertificate;
    this.now = options.now ?? (() => new Date());
    this.developmentBypass = options.developmentBypass === true && options.policy.env !== "production";
    this.onBypassedFailure = options.onBypassedFailure;
  }

  readonly checkServerIdentity = (hostname: string, cert: PeerCertificate): Error | undefined => {
    const hostError = checkHostname(hostname, cert);
    if (hostError) {
      return hostError;
    }
    const raw = cert?.raw;
    if (!(raw instanceof Uint8Array) || raw.length === 0) {
      return new AttestationError("not-verified", "TLS peer certificate is unavailable");
    }
    const fingerprint = createHash("sha256").update(raw).digest("hex");
    const now = this.now();

    const cached = this.verified.get(fingerprint);
    if (cached && cached.validUntil.getTime() > now.getTime()) {
      this.attestedHosts.set(normalizeHost(hostname), fingerprint);
      return undefined;
    }

    try {
      const result = this.verify(new Uint8Array(raw), { policy: this.policy, now });
      this.prune(now);
      this.verified.set(fingerprint, result);
      this.attestedHosts.set(normalizeHost(hostname), fingerprint);
      return undefined;
    } catch (error) {
      const failure =
        error instanceof Error ? error : new AttestationError("not-verified", String(error));
      if (this.developmentBypass) {
        this.onBypassedFailure?.(hostname, failure);
        this.attestedHosts.set(normalizeHost(hostname), fingerprint);
        return undefined;
      }
      return failure;
    }
  };

  isAttested(hostname: string): boolean {
    return this.attestedHosts.has(normalizeHost(hostname));
  }

  resultFor(hostname: string): AttestationResult | undefined {
    const fingerprint = this.attestedHosts.get(normalizeHost(hostname));
    return fingerprint ? this.verified.get(fingerprint) : undefined;
  }

  private prune(now: Date): void {
    for (const [fingerprint, result] of this.verified) {
      if (result.validUntil.getTime() <= now.getTime()) {
        this.verified.delete(fingerprint);
      }
    }
  }
}

function normalizeHost(host: string): string {
  return host.trim().replace(/\.$/, "").toLowerCase();
}
