import { createHash, verify } from "node:crypto";
import { gunzipSync } from "node:zlib";
// The no-eval build is pure JS: no native cbor-extract addon and no generated
// code, so it behaves the same in every `bun build --compile` target.
import type { Tag as CborTag } from "cbor-x";
import * as cborNoEval from "cbor-x/decode-no-eval";
import { bytesEqual, concatBytes } from "@/attestation/asn1";
import { canonicalJson } from "@/attestation/canonicalJson";
import { AttestationError } from "@/attestation/errors";
import { decodeBase64, verifyTransparencyLogEntry, type TransparencyLogEntry } from "@/attestation/rekor";
import { verifyTimestampResponse, type TimestampAuthority } from "@/attestation/timestamp";
import { checkNitroRootPin, defaultTrustAnchors, type TrustAnchors } from "@/attestation/trust";
import { isValidAt, parseCertificate, pemToDerList, verifyChain, type ParsedCertificate } from "@/attestation/x509";

// Bee enclaves embed their attestation evidence in the TLS leaf certificate,
// in the NitroTPM CMW extension. There is no separate attestation endpoint and
// no client nonce: the evidence is bound to the TLS key through `user_data`,
// and freshness comes from the short-lived leaf plus the signed timestamps.
export const ATTESTATION_EXTENSION_OID = "2.23.133.5.4.9";
const CMW_CONTENT_TYPE = "application/vnd.amazon.nitro-tpm-attestation";
const COSE_ALG_ES384 = -35;
const COSE_SIGN1_TAG = 18;
const REQUIRED_SIGSTORE_PCRS = ["PCR4", "PCR7", "PCR12", "PCR14"];
const MAX_SIGSTORE_BYTES = 4 * 1024 * 1024;
// How far the attestation document's timestamp may sit outside the TLS leaf's
// validity window. The leaf is issued right after the document is produced.
const ATTESTATION_CLOCK_SKEW_MS = 5 * 60 * 1000;

export type SigstoreEnvironment = "production" | "staging";

export type AttestationPolicy = {
  // Expected `context.env` of the signed AMI measurement.
  env: SigstoreEnvironment;
  // Expected `context.serviceName`, when the environment pins one.
  serviceName?: string;
};

export type VerifyOptions = {
  policy: AttestationPolicy;
  now?: Date;
  trust?: TrustAnchors;
};

export type AttestationResult = {
  moduleId: string;
  attestedAt: Date;
  sigstoreTimestamp: Date;
  // The verified result may be reused for this leaf until this instant.
  validUntil: Date;
  spkiSha256: string;
  pcrs: Record<string, string>;
  context: Record<string, unknown>;
};

type SigstoreBundle = {
  version: number;
  context: Record<string, unknown>;
  expiry: number;
  pcrMap: Record<string, string>;
  caChain: string;
  signingCertificateEntries: { certificateBytes: string; inclusionProofs: TransparencyLogEntry[] }[];
  amiInclusionProofs: TransparencyLogEntry[];
  timestamp: string[];
};

type HashedRekordBody = {
  apiVersion: string;
  kind: string;
  spec: {
    hashedRekordV002: {
      data: { algorithm: string; digest: string };
      signature?: {
        content: string;
        verifier?: { keyDetails: string; publicKey?: { rawBytes: string } };
      };
    };
  };
};

// decode.d.ts omits `Tag`, which the no-eval build does export.
const { Decoder, Tag } = cborNoEval as unknown as { Decoder: typeof cborNoEval.Decoder; Tag: typeof CborTag };
const cbor = new Decoder({ mapsAsObjects: false, useRecords: false });

// Full pipeline for one TLS leaf certificate (DER). Throws AttestationError on
// the first failed check; never returns a partial result.
export function verifyAttestationCertificate(leafDer: Uint8Array, options: VerifyOptions): AttestationResult {
  const leaf = parseCertificate(leafDer, "TLS leaf");
  const now = options.now ?? new Date();
  if (!isValidAt(leaf, now)) {
    throw new AttestationError("freshness", "TLS leaf certificate is not currently valid");
  }
  const extension = leaf.extensions.get(ATTESTATION_EXTENSION_OID);
  if (!extension) {
    throw new AttestationError("extension-not-found", `attestation extension ${ATTESTATION_EXTENSION_OID} not found`);
  }
  return verifyAttestationEvidence(extension.value, leaf, options);
}

// Steps 2-9 on the raw extension value. Split out so tests can tamper with the
// evidence without re-signing the TLS certificate.
export function verifyAttestationEvidence(
  evidence: Uint8Array,
  leaf: ParsedCertificate,
  options: VerifyOptions
): AttestationResult {
  const now = options.now ?? new Date();
  const trust = options.trust ?? defaultTrustAnchors();

  // Step 2: CMW container.
  const cmw = decodeCmw(evidence);
  const payload = attestationPayload(cmw.coseSign1);

  // Step 3: COSE_Sign1 (ES384) by the enclave certificate.
  const enclaveCert = parseCertificate(bytesField(payload, "certificate", "cose-decode"), "enclave certificate", "ca-chain");
  verifyCoseSign1(cmw.coseSign1, enclaveCert);

  // Step 4: enclave certificate chains to the pinned AWS Nitro root, evaluated
  // at the enclave certificate's issuance time (as iOS/Android do).
  checkNitroRootPin(trust.nitroRootDer);
  const nitroRoot = parseCertificate(trust.nitroRootDer, "Nitro root", "ca-chain");
  const cabundle = arrayField(payload, "cabundle", "ca-chain").map((der, i) => {
    if (!(der instanceof Uint8Array)) {
      throw new AttestationError("ca-chain", `cabundle item ${i} is not a byte string`);
    }
    return parseCertificate(der, `cabundle ${i}`, "ca-chain");
  });
  if (cabundle.length < 2) {
    throw new AttestationError("ca-chain", "cabundle too short");
  }
  verifyChain(enclaveCert, cabundle, nitroRoot, {
    label: "Nitro CA chain",
    failure: "ca-chain",
    at: enclaveCert.notBefore,
  });

  // Freshness: the document is produced while its enclave certificate is valid,
  // just before the TLS leaf is issued. Rejects evidence replayed onto a leaf
  // minted later (stricter than iOS, which only reads the timestamp).
  const attestedAt = timestampField(payload);
  if (!isValidAt(enclaveCert, attestedAt)) {
    throw new AttestationError("freshness", "attestation timestamp outside enclave certificate validity");
  }
  if (
    attestedAt.getTime() < leaf.notBefore.getTime() - ATTESTATION_CLOCK_SKEW_MS ||
    attestedAt.getTime() > leaf.notAfter.getTime() ||
    attestedAt.getTime() > now.getTime() + ATTESTATION_CLOCK_SKEW_MS
  ) {
    throw new AttestationError("freshness", "attestation timestamp outside TLS leaf validity window");
  }

  // Step 5: the attested key is the TLS key.
  const spkiHash = sha256(leaf.spki);
  verifyPublicKeyBinding(cmw.metadata, payload, spkiHash);

  // Step 6: Sigstore bundle.
  const bundle = parseSigstoreBundle(cmw.sigstore);
  validateSigstoreBundle(bundle, now);
  validateContext(bundle.context, options.policy);
  const nitroPcrs = extractNitroPcrs(payload);

  // Step 7: RFC 3161 timestamp, then Sigstore signing chain at that time.
  const amiPayload = buildAmiCanonicalPayload(bundle, nitroPcrs);
  const amiDigest = sha256(amiPayload);
  const authority: TimestampAuthority = {
    leaf: parseCertificate(pemToDerList(trust.tsaLeafPem)[0] ?? new Uint8Array(), "TSA leaf", "sigstore-timestamp"),
    roots: pemToDerList(trust.tsaRootPem).map((der) => parseCertificate(der, "TSA root", "sigstore-timestamp")),
  };
  const sigstoreTimestamp = verifyBundleTimestamp(bundle, amiDigest, authority);
  const trustedSigningCerts = verifySigstoreCertChain(bundle, trust.amiBuilderRootPem, sigstoreTimestamp);

  // Step 8: Rekor inclusion proofs, digests, and AMI signatures.
  bundle.amiInclusionProofs.forEach((entry, i) =>
    verifyTransparencyLogEntry(entry, trust.rekorLogs, `AMI inclusion proof ${i}`)
  );
  bundle.signingCertificateEntries.forEach((entry, i) =>
    entry.inclusionProofs.forEach((proof, j) =>
      verifyTransparencyLogEntry(proof, trust.rekorLogs, `signing cert ${i} proof ${j}`)
    )
  );
  bundle.amiInclusionProofs.forEach((entry, i) => verifyAmiEntryDigest(entry, amiDigest, i));
  verifySigningCertificateProofDigests(bundle, trustedSigningCerts);
  verifyAmiSignatures(bundle, amiPayload, trustedSigningCerts);

  // Step 9: every Sigstore PCR matches the NitroTPM measurement.
  const pcrs = verifyPcrConsistency(bundle.pcrMap, nitroPcrs);

  const validUntil = new Date(Math.min(leaf.notAfter.getTime(), bundle.expiry * 1000));
  return {
    moduleId: typeof payload.get("module_id") === "string" ? (payload.get("module_id") as string) : "unknown",
    attestedAt,
    sigstoreTimestamp,
    validUntil,
    spkiSha256: Buffer.from(spkiHash).toString("hex"),
    pcrs,
    context: bundle.context,
  };
}

// --- Step 2: CMW container ---

type Cmw = {
  metadata: Map<unknown, unknown>;
  coseSign1: unknown[];
  sigstore: Uint8Array;
};

function decodeCmw(evidence: Uint8Array): Cmw {
  const top = decodeCbor(evidence, "top-level");
  if (!(top instanceof Map)) {
    throw new AttestationError("cbor-decode", "expected top-level map");
  }
  const type = top.get("__cmwc_t");
  if (type === undefined) {
    throw new AttestationError("missing-cmw-field", "__cmwc_t");
  }
  if (type !== CMW_CONTENT_TYPE) {
    throw new AttestationError("cbor-decode", `invalid CMW type: ${String(type)}`);
  }
  const nitrotpm = top.get("nitrotpm");
  if (nitrotpm === undefined) {
    throw new AttestationError("missing-cmw-field", "nitrotpm");
  }
  if (!Array.isArray(nitrotpm) || nitrotpm.length < 2) {
    throw new AttestationError("cbor-decode", "nitrotpm should be an array of 2+");
  }
  const sigstore = untag(top.get("sigstore"));
  if (sigstore === undefined) {
    throw new AttestationError("missing-cmw-field", "sigstore");
  }
  if (!(sigstore instanceof Uint8Array)) {
    throw new AttestationError("sigstore-decode", "sigstore is not a byte string");
  }

  let metadata = untag(nitrotpm[0]);
  if (metadata instanceof Uint8Array) {
    metadata = decodeCbor(metadata, "metadata");
  }
  if (!(metadata instanceof Map)) {
    throw new AttestationError("cbor-decode", "metadata is not a map");
  }

  let cose = nitrotpm[1];
  if (cose instanceof Uint8Array) {
    cose = decodeCbor(cose, "COSE_Sign1");
  }
  if (cose instanceof Tag) {
    if (cose.tag !== COSE_SIGN1_TAG) {
      throw new AttestationError("cose-decode", `unexpected COSE tag ${cose.tag}`);
    }
    cose = cose.value;
  }
  if (!Array.isArray(cose) || cose.length !== 4) {
    throw new AttestationError("cose-decode", "expected 4-element COSE_Sign1 array");
  }

  return { metadata, coseSign1: cose, sigstore };
}

function decodeCbor(bytes: Uint8Array, label: string): unknown {
  try {
    return cbor.decode(bytes);
  } catch (error) {
    throw new AttestationError("cbor-decode", `${label} decode failed: ${describe(error)}`);
  }
}

function untag(value: unknown): unknown {
  return value instanceof Tag ? value.value : value;
}

function attestationPayload(cose: unknown[]): Map<unknown, unknown> {
  const payloadBytes = cose[2];
  if (!(payloadBytes instanceof Uint8Array)) {
    throw new AttestationError("cose-decode", "no payload in COSE array");
  }
  const payload = decodeCbor(payloadBytes, "attestation payload");
  if (!(payload instanceof Map)) {
    throw new AttestationError("cose-decode", "payload is not a CBOR map");
  }
  return payload;
}

function bytesField(map: Map<unknown, unknown>, key: string, failure: "cose-decode" | "public-key-binding"): Uint8Array {
  const value = map.get(key);
  if (!(value instanceof Uint8Array)) {
    throw new AttestationError(failure, `missing ${key}`);
  }
  return value;
}

function arrayField(map: Map<unknown, unknown>, key: string, failure: "ca-chain"): unknown[] {
  const value = map.get(key);
  if (!Array.isArray(value)) {
    throw new AttestationError(failure, `no ${key} in payload`);
  }
  return value;
}

function timestampField(payload: Map<unknown, unknown>): Date {
  const value = payload.get("timestamp");
  const ms = typeof value === "bigint" ? Number(value) : value;
  if (typeof ms !== "number" || !Number.isSafeInteger(ms) || ms <= 0) {
    throw new AttestationError("freshness", "missing or invalid attestation timestamp");
  }
  return new Date(ms);
}

// --- Step 3: COSE_Sign1 ---

function verifyCoseSign1(cose: unknown[], enclaveCert: ParsedCertificate): void {
  const [protectedBytes, , payload, signature] = cose;
  if (!(protectedBytes instanceof Uint8Array) || !(payload instanceof Uint8Array) || !(signature instanceof Uint8Array)) {
    throw new AttestationError("cose-decode", "expected byte string fields");
  }
  const headers = decodeCbor(protectedBytes, "COSE protected header");
  if (!(headers instanceof Map) || headers.get(1) !== COSE_ALG_ES384) {
    throw new AttestationError("cose-decode", "COSE algorithm is not ES384");
  }
  const key = enclaveCert.x509.publicKey;
  if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "secp384r1") {
    throw new AttestationError("cose-decode", "enclave certificate key is not P-384");
  }
  const sigStructure = encodeSigStructure(protectedBytes, payload);
  let valid = false;
  try {
    valid = verify("sha384", sigStructure, { key, dsaEncoding: "ieee-p1363" }, signature);
  } catch {
    valid = false;
  }
  if (!valid) {
    throw new AttestationError("signature", "COSE_Sign1 signature invalid");
  }
}

// Sig_structure = ["Signature1", body_protected, external_aad = h'', payload],
// encoded by hand so the bytes are exactly RFC 9052 deterministic CBOR.
function encodeSigStructure(protectedBytes: Uint8Array, payload: Uint8Array): Uint8Array {
  return concatBytes([
    Uint8Array.of(0x84),
    cborHeader(3, 10),
    new TextEncoder().encode("Signature1"),
    cborHeader(2, protectedBytes.length),
    protectedBytes,
    cborHeader(2, 0),
    cborHeader(2, payload.length),
    payload,
  ]);
}

function cborHeader(major: number, length: number): Uint8Array {
  const type = major << 5;
  if (length < 24) {
    return Uint8Array.of(type | length);
  }
  if (length < 0x100) {
    return Uint8Array.of(type | 24, length);
  }
  if (length < 0x10000) {
    return Uint8Array.of(type | 25, length >> 8, length & 0xff);
  }
  return Uint8Array.of(type | 26, (length >>> 24) & 0xff, (length >>> 16) & 0xff, (length >>> 8) & 0xff, length & 0xff);
}

// --- Step 5: public key binding ---

function verifyPublicKeyBinding(metadata: Map<unknown, unknown>, payload: Map<unknown, unknown>, spkiHash: Uint8Array): void {
  const pubkeyHash = metadata.get("pubkey-hash");
  if (!(pubkeyHash instanceof Uint8Array)) {
    throw new AttestationError("public-key-binding", "no pubkey-hash in metadata");
  }
  if (!bytesEqual(pubkeyHash, spkiHash)) {
    throw new AttestationError("public-key-binding", "metadata pubkey-hash does not match the TLS key");
  }
  // user_data carries the lowercase hex of SHA-256(SPKI), as UTF-8 bytes.
  const userData = bytesField(payload, "user_data", "public-key-binding");
  const expected = Buffer.from(spkiHash).toString("hex");
  if (Buffer.from(userData).toString("utf8") !== expected) {
    throw new AttestationError("public-key-binding", "attested user_data does not match the TLS key");
  }
}

// --- Step 6: Sigstore bundle ---

function parseSigstoreBundle(compressed: Uint8Array): SigstoreBundle {
  let json: Uint8Array = compressed;
  if (compressed[0] === 0x1f && compressed[1] === 0x8b) {
    try {
      json = new Uint8Array(gunzipSync(compressed, { maxOutputLength: MAX_SIGSTORE_BYTES }));
    } catch (error) {
      throw new AttestationError("gunzip", `gzip decompression failed: ${describe(error)}`);
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(json).toString("utf8"));
  } catch (error) {
    throw new AttestationError("sigstore-decode", `JSON decode failed: ${describe(error)}`);
  }
  if (!isRecord(parsed)) {
    throw new AttestationError("sigstore-decode", "bundle is not an object");
  }
  const entries = Array.isArray(parsed["signingCertificateEntries"]) ? parsed["signingCertificateEntries"] : [];
  return {
    version: parsed["version"] as number,
    context: isRecord(parsed["context"]) ? parsed["context"] : {},
    expiry: parsed["expiry"] as number,
    pcrMap: isRecord(parsed["pcrMap"]) ? (parsed["pcrMap"] as Record<string, string>) : {},
    caChain: typeof parsed["caChain"] === "string" ? parsed["caChain"] : "",
    signingCertificateEntries: entries.map((entry: unknown, i: number) => {
      if (!isRecord(entry) || typeof entry["certificateBytes"] !== "string") {
        throw new AttestationError("sigstore-cert-chain", `signing cert entry ${i} has no certificateBytes`);
      }
      const proofs = Array.isArray(entry["inclusionProofs"]) ? entry["inclusionProofs"] : [];
      return {
        certificateBytes: entry["certificateBytes"],
        inclusionProofs: proofs.map((proof: unknown, j: number) => logEntry(proof, `signing cert ${i} proof ${j}`)),
      };
    }),
    amiInclusionProofs: (Array.isArray(parsed["amiInclusionProofs"]) ? parsed["amiInclusionProofs"] : []).map(
      (proof: unknown, i: number) => logEntry(proof, `AMI inclusion proof ${i}`)
    ),
    timestamp: Array.isArray(parsed["timestamp"]) ? (parsed["timestamp"] as string[]) : [],
  };
}

// Log entries arrive either as objects or double-encoded JSON strings.
function logEntry(value: unknown, label: string): TransparencyLogEntry {
  let entry = value;
  if (typeof entry === "string") {
    try {
      entry = JSON.parse(entry);
    } catch {
      throw new AttestationError("sigstore-decode", `${label}: invalid stringified log entry`);
    }
  }
  const proof = isRecord(entry) ? entry["inclusionProof"] : undefined;
  const checkpoint = isRecord(proof) ? proof["checkpoint"] : undefined;
  const logId = isRecord(entry) ? entry["logId"] : undefined;
  if (
    !isRecord(entry) ||
    typeof entry["logIndex"] !== "string" ||
    typeof entry["canonicalizedBody"] !== "string" ||
    !isRecord(logId) ||
    typeof logId["keyId"] !== "string" ||
    !isRecord(proof) ||
    typeof proof["logIndex"] !== "string" ||
    typeof proof["rootHash"] !== "string" ||
    typeof proof["treeSize"] !== "string" ||
    !Array.isArray(proof["hashes"]) ||
    !proof["hashes"].every((hash) => typeof hash === "string") ||
    !isRecord(checkpoint) ||
    typeof checkpoint["envelope"] !== "string"
  ) {
    throw new AttestationError("sigstore-decode", `${label}: malformed transparency log entry`);
  }
  return entry as unknown as TransparencyLogEntry;
}

function validateSigstoreBundle(bundle: SigstoreBundle, now: Date): void {
  const fail = (message: string): never => {
    throw new AttestationError("sigstore-decode", message);
  };
  if (bundle.version !== 1) {
    fail(`unexpected sigstore version: ${String(bundle.version)}`);
  }
  if (typeof bundle.expiry !== "number" || !Number.isSafeInteger(bundle.expiry)) {
    fail("missing sigstore expiry");
  }
  if (bundle.expiry * 1000 <= now.getTime()) {
    fail(`sigstore payload expired at ${new Date(bundle.expiry * 1000).toISOString()}`);
  }
  if (!bundle.caChain) {
    fail("missing sigstore caChain");
  }
  if (bundle.amiInclusionProofs.length === 0) {
    fail("missing sigstore AMI inclusion proofs");
  }
  if (bundle.signingCertificateEntries.length === 0) {
    fail("missing sigstore signing certificate entries");
  }
  if (bundle.timestamp.length === 0 || !bundle.timestamp.every((entry) => typeof entry === "string")) {
    fail("missing sigstore timestamp");
  }
}

export function validateContext(context: Record<string, unknown>, policy: AttestationPolicy): void {
  const fail = (message: string): never => {
    throw new AttestationError("sigstore-context", message);
  };
  if (Object.keys(context).length === 0) {
    fail("missing context");
  }
  if (context["owner"] !== "bee") {
    fail(`unexpected context owner: ${String(context["owner"] ?? "<missing>")}`);
  }
  if (context["env"] !== policy.env) {
    fail(`unexpected context env: ${String(context["env"] ?? "<missing>")} (expected ${policy.env})`);
  }
  // The backend encodes context values as JSON strings, so accept "true" too.
  const allowKeys = context["allowKeys"];
  const allowed = allowKeys === true || (typeof allowKeys === "string" && allowKeys.toLowerCase() === "true");
  if (!allowed) {
    fail(`context allowKeys is not true: ${String(allowKeys ?? "<missing>")}`);
  }
  if (policy.serviceName !== undefined && context["serviceName"] !== policy.serviceName) {
    fail(
      `unexpected context serviceName: ${String(context["serviceName"] ?? "<missing>")} (expected ${policy.serviceName})`
    );
  }
}

function extractNitroPcrs(payload: Map<unknown, unknown>): Map<number, Uint8Array> {
  const result = new Map<number, Uint8Array>();
  for (const field of ["nitrotpm_pcrs", "pcrs"]) {
    const pcrs = payload.get(field);
    if (!(pcrs instanceof Map)) {
      continue;
    }
    for (const [index, value] of pcrs) {
      if (typeof index === "number" && value instanceof Uint8Array) {
        if (result.has(index) && !bytesEqual(result.get(index) as Uint8Array, value)) {
          throw new AttestationError("pcr-mismatch", `conflicting values for PCR${index}`);
        }
        result.set(index, value);
      }
    }
  }
  if (result.size === 0) {
    throw new AttestationError("pcr-mismatch", "no pcrs in attestation payload");
  }
  return result;
}

function pcrIndex(key: string): number {
  const match = /^PCR(\d{1,2})$/.exec(key);
  if (!match) {
    throw new AttestationError("pcr-mismatch", `invalid PCR key: ${key}`);
  }
  return Number(match[1]);
}

// Reconstructs the canonical {context, expires, pcrs, version} payload that the
// AMI builder signed and logged. Each Sigstore PCR must equal the NitroTPM one.
function buildAmiCanonicalPayload(bundle: SigstoreBundle, nitroPcrs: Map<number, Uint8Array>): Uint8Array {
  const entries = Object.entries(bundle.pcrMap);
  if (entries.length === 0) {
    throw new AttestationError("pcr-mismatch", "missing pcrMap");
  }
  for (const required of REQUIRED_SIGSTORE_PCRS) {
    if (!(required in bundle.pcrMap)) {
      throw new AttestationError("pcr-mismatch", `missing Sigstore ${required} for AMI proof reconstruction`);
    }
  }
  const pcrs: Record<string, string> = {};
  for (const [key, want] of entries) {
    const index = pcrIndex(key);
    const got = nitroPcrs.get(index);
    if (!got) {
      throw new AttestationError("pcr-mismatch", `missing NitroTPM PCR${index}`);
    }
    if (typeof want !== "string" || Buffer.from(got).toString("hex") !== want.toLowerCase()) {
      throw new AttestationError("pcr-mismatch", `PCR${index}: NitroTPM value does not match Sigstore`);
    }
    pcrs[key] = want.toLowerCase();
  }
  return canonicalJson({
    context: bundle.context,
    expires: bundle.expiry,
    pcrs,
    version: bundle.version,
  });
}

// --- Step 7: timestamp + signing certificate chain ---

function verifyBundleTimestamp(bundle: SigstoreBundle, amiDigest: Uint8Array, authority: TimestampAuthority): Date {
  const payloads = bundle.amiInclusionProofs.map((entry, i) => {
    verifyAmiEntryDigest(entry, amiDigest, i);
    const body = parseRekorBody(entry.canonicalizedBody, `AMI entry ${i}`);
    const record = body.spec.hashedRekordV002;
    const signature = record.signature;
    const publicKey = signature?.verifier?.publicKey;
    if (!signature || !signature.verifier || !publicKey) {
      throw new AttestationError("sigstore-decode", `AMI entry ${i}: missing Rekor signature payload`);
    }
    return canonicalJson({
      digest: record.data.digest,
      digestAlgorithm: record.data.algorithm,
      signature: signature.content,
      publicKey: publicKey.rawBytes,
      keyDetails: signature.verifier.keyDetails,
    });
  });

  const failures: string[] = [];
  for (const [i, encoded] of bundle.timestamp.entries()) {
    try {
      return verifyTimestampResponse(decodeBase64(encoded, `timestamp ${i}`), authority, payloads);
    } catch (error) {
      failures.push(`timestamp ${i}: ${describe(error)}`);
    }
  }
  throw new AttestationError("sigstore-timestamp", `failed to verify sigstore timestamp: ${failures.join("; ")}`);
}

function verifySigstoreCertChain(bundle: SigstoreBundle, rootPem: string, at: Date): ParsedCertificate[] {
  const pinnedRootDer = pemToDerList(rootPem)[0];
  if (!pinnedRootDer) {
    throw new AttestationError("sigstore-cert-chain", "cannot decode pinned root PEM");
  }
  const pinnedRoot = parseCertificate(pinnedRootDer, "pinned Sigstore root", "sigstore-cert-chain");
  const chain = pemToDerList(bundle.caChain).map((der, i) =>
    parseCertificate(der, `caChain cert ${i}`, "sigstore-cert-chain")
  );
  if (!chain.some((cert) => bytesEqual(cert.der, pinnedRoot.der))) {
    throw new AttestationError("sigstore-cert-chain", "caChain does not include the pinned root CA");
  }
  const intermediates = chain.filter((cert) => !bytesEqual(cert.der, pinnedRoot.der));
  intermediates.forEach((cert, i) =>
    verifyChain(cert, intermediates, pinnedRoot, { label: `caChain cert ${i}`, failure: "sigstore-cert-chain", at })
  );

  return bundle.signingCertificateEntries.map((entry, i) => {
    // Chaining to the pinned root alone is not trust: the certificate must also
    // be logged (proofs verified in step 8).
    if (entry.inclusionProofs.length === 0) {
      throw new AttestationError("sigstore-cert-chain", `signing cert entry ${i} has no inclusion proofs`);
    }
    const cert = parseCertificate(
      decodeBase64(entry.certificateBytes, `signing cert entry ${i}`),
      `signing cert entry ${i}`,
      "sigstore-cert-chain"
    );
    verifyChain(cert, intermediates, pinnedRoot, {
      label: `signing cert entry ${i}`,
      failure: "sigstore-cert-chain",
      at,
    });
    return cert;
  });
}

// --- Step 8: Rekor bodies ---

function parseRekorBody(encoded: string, label: string): HashedRekordBody {
  let body: unknown;
  try {
    body = JSON.parse(Buffer.from(decodeBase64(encoded, `${label} canonicalizedBody`)).toString("utf8"));
  } catch (error) {
    if (error instanceof AttestationError) {
      throw error;
    }
    throw new AttestationError("sigstore-decode", `${label}: failed to parse hashedrekord body`);
  }
  const spec = isRecord(body) ? body["spec"] : undefined;
  const record = isRecord(spec) ? spec["hashedRekordV002"] : undefined;
  const data = isRecord(record) ? record["data"] : undefined;
  if (!isRecord(body) || !isRecord(data) || typeof data["digest"] !== "string" || typeof data["algorithm"] !== "string") {
    throw new AttestationError("sigstore-decode", `${label}: failed to parse hashedrekord body`);
  }
  if (body["kind"] !== "hashedrekord") {
    throw new AttestationError("sigstore-decode", `${label}: unexpected Rekor kind: ${String(body["kind"])}`);
  }
  if (body["apiVersion"] !== "0.0.2") {
    throw new AttestationError("sigstore-decode", `${label}: unexpected apiVersion: ${String(body["apiVersion"])}`);
  }
  if (data["algorithm"] !== "SHA2_256") {
    throw new AttestationError("sigstore-decode", `${label}: unexpected digest algorithm`);
  }
  return body as unknown as HashedRekordBody;
}

function verifyAmiEntryDigest(entry: TransparencyLogEntry, expected: Uint8Array, index: number): void {
  const body = parseRekorBody(entry.canonicalizedBody, `AMI entry ${index}`);
  const digest = decodeBase64(body.spec.hashedRekordV002.data.digest, `AMI entry ${index} digest`);
  if (!bytesEqual(digest, expected)) {
    throw new AttestationError("merkle-inclusion", `AMI entry ${index}: digest mismatch`);
  }
}

function verifySigningCertificateProofDigests(bundle: SigstoreBundle, certs: ParsedCertificate[]): void {
  bundle.signingCertificateEntries.forEach((entry, i) => {
    const cert = certs[i] as ParsedCertificate;
    if (entry.inclusionProofs.length === 0) {
      throw new AttestationError("sigstore-cert-chain", `signing cert entry ${i} has no inclusion proofs`);
    }
    const expected = Buffer.from(sha256(cert.tbs)).toString("base64");
    entry.inclusionProofs.forEach((proof, j) => {
      const body = parseRekorBody(proof.canonicalizedBody, `signing cert entry ${i} proof ${j}`);
      if (body.spec.hashedRekordV002.data.digest !== expected) {
        throw new AttestationError(
          "sigstore-cert-chain",
          `signing cert entry ${i} proof ${j} does not match certificate digest`
        );
      }
    });
  });
}

const AMI_SIGNATURE_HASH: Record<string, { hash: string; curve: string }> = {
  PKIX_ECDSA_P256_SHA_256: { hash: "sha256", curve: "prime256v1" },
  PKIX_ECDSA_P384_SHA_384: { hash: "sha384", curve: "secp384r1" },
  PKIX_ECDSA_P521_SHA_512: { hash: "sha512", curve: "secp521r1" },
};

// Every AMI entry must be signed, over the reconstructed payload, by the key of
// a signing certificate that chained to the pinned root and is itself logged.
function verifyAmiSignatures(bundle: SigstoreBundle, signedPayload: Uint8Array, trustedCerts: ParsedCertificate[]): void {
  if (trustedCerts.length === 0) {
    throw new AttestationError("sigstore-cert-chain", "no trusted signing certificates to bind AMI signatures");
  }
  bundle.amiInclusionProofs.forEach((entry, i) => {
    const label = `AMI entry ${i}`;
    const signature = parseRekorBody(entry.canonicalizedBody, label).spec.hashedRekordV002.signature;
    const rawKey = signature?.verifier?.publicKey?.rawBytes;
    if (!signature || !signature.verifier || typeof rawKey !== "string" || typeof signature.content !== "string") {
      throw new AttestationError("sigstore-cert-chain", `${label}: missing Rekor signature`);
    }
    const publicKeyDer = decodeBase64(rawKey, `${label} verifier public key`);
    const cert = trustedCerts.find((candidate) => bytesEqual(candidate.spki, publicKeyDer));
    if (!cert) {
      throw new AttestationError(
        "sigstore-cert-chain",
        `${label}: signing key is not a trusted root-chained signing certificate`
      );
    }
    const scheme = AMI_SIGNATURE_HASH[signature.verifier.keyDetails];
    if (!scheme) {
      throw new AttestationError("sigstore-cert-chain", `unsupported AMI Rekor keyDetails: ${signature.verifier.keyDetails}`);
    }
    const key = cert.x509.publicKey;
    if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== scheme.curve) {
      throw new AttestationError("sigstore-cert-chain", `${label}: key does not match keyDetails`);
    }
    let valid = false;
    try {
      valid = verify(scheme.hash, signedPayload, key, decodeBase64(signature.content, `${label} signature`));
    } catch {
      valid = false;
    }
    if (!valid) {
      throw new AttestationError("sigstore-cert-chain", `${label}: Rekor signature is invalid`);
    }
  });
}

// --- Step 9: PCR consistency ---

function verifyPcrConsistency(pcrMap: Record<string, string>, nitroPcrs: Map<number, Uint8Array>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, want] of Object.entries(pcrMap)) {
    const got = nitroPcrs.get(pcrIndex(key));
    if (!got) {
      throw new AttestationError("pcr-mismatch", `sigstore ${key} missing from NitroTPM attestation`);
    }
    const hex = Buffer.from(got).toString("hex");
    if (typeof want !== "string" || hex !== want.toLowerCase()) {
      throw new AttestationError("pcr-mismatch", `sigstore ${key} does not match NitroTPM attestation`);
    }
    result[key] = hex;
  }
  return result;
}

// --- helpers ---

function sha256(data: Uint8Array): Uint8Array {
  return new Uint8Array(createHash("sha256").update(data).digest());
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
