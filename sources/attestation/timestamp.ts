import { createHash, verify, type KeyObject } from "node:crypto";
import * as asn1js from "asn1js";
import {
  bytesEqual,
  child,
  children,
  expectSequence,
  expectSet,
  generalizedTime,
  integer,
  integerBytes,
  isContextTag,
  octetContents,
  octetString,
  oid,
  parseDer,
  rawBytes,
  type Asn1Node,
} from "@/attestation/asn1";
import { AttestationError } from "@/attestation/errors";
import { subjectKeyIdentifier, verifyChain, type ParsedCertificate, parseCertificate } from "@/attestation/x509";

const OID_SIGNED_DATA = "1.2.840.113549.1.7.2";
const OID_TST_INFO = "1.2.840.113549.1.9.16.1.4";
const OID_ATTR_CONTENT_TYPE = "1.2.840.113549.1.9.3";
const OID_ATTR_MESSAGE_DIGEST = "1.2.840.113549.1.9.4";
const OID_KP_TIME_STAMPING = "1.3.6.1.5.5.7.3.8";

const HASH_BY_OID: Record<string, string> = {
  "1.3.14.3.2.26": "sha1",
  "2.16.840.1.101.3.4.2.1": "sha256",
  "2.16.840.1.101.3.4.2.2": "sha384",
  "2.16.840.1.101.3.4.2.3": "sha512",
};

type SignatureScheme = { kind: "ecdsa" | "rsa"; hash: string } | { kind: "ed25519" };

// signatureAlgorithm OID -> required digestAlgorithm OID (or undefined: any).
const SIGNATURE_ALGORITHMS: Record<string, { kind: "ecdsa" | "rsa" | "ed25519"; digest?: string }> = {
  "1.2.840.10045.4.3.2": { kind: "ecdsa", digest: "2.16.840.1.101.3.4.2.1" },
  "1.2.840.10045.4.3.3": { kind: "ecdsa", digest: "2.16.840.1.101.3.4.2.2" },
  "1.2.840.10045.4.3.4": { kind: "ecdsa", digest: "2.16.840.1.101.3.4.2.3" },
  "1.2.840.10045.2.1": { kind: "ecdsa" },
  "1.2.840.113549.1.1.11": { kind: "rsa", digest: "2.16.840.1.101.3.4.2.1" },
  "1.2.840.113549.1.1.12": { kind: "rsa", digest: "2.16.840.1.101.3.4.2.2" },
  "1.2.840.113549.1.1.13": { kind: "rsa", digest: "2.16.840.1.101.3.4.2.3" },
  "1.3.101.112": { kind: "ed25519" },
};

export type TimestampAuthority = {
  leaf: ParsedCertificate;
  roots: readonly ParsedCertificate[];
};

// Verifies a base64 RFC 3161 TimeStampResp over one of `payloads` and returns
// its genTime. Mirrors iOS `verifyTimestampResponse` + `verifyRFC3161Signature`:
// granted status, attached TSTInfo, message imprint matching a reconstructed
// payload, exactly one signer that is the pinned TSA leaf, valid CMS signature,
// and a TSA chain that is valid at genTime with the timeStamping EKU.
export function verifyTimestampResponse(
  response: Uint8Array,
  authority: TimestampAuthority,
  payloads: readonly Uint8Array[]
): Date {
  const fail = (message: string): never => {
    throw new AttestationError("sigstore-timestamp", message);
  };

  const resp = expectSequence(parseDer(response, "TimeStampResp"), "TimeStampResp");
  const statusInfo = expectSequence(resp[0] as Asn1Node, "PKIStatusInfo");
  const status = integer(statusInfo[0], "PKIStatus");
  if (status !== 0n && status !== 1n) {
    fail(`RFC3161 response status ${status} is not granted`);
  }
  const token = resp[1];
  if (!token) {
    fail("RFC3161 response is missing timeStampToken");
  }
  const contentInfo = expectSequence(token as Asn1Node, "ContentInfo");
  if (oid(contentInfo[0], "ContentInfo contentType") !== OID_SIGNED_DATA) {
    fail("timeStampToken is not CMS SignedData");
  }
  const explicit = contentInfo[1];
  if (!explicit || !isContextTag(explicit, 0)) {
    fail("timeStampToken is missing content");
  }
  const signedData = expectSequence(child(explicit as Asn1Node, 0, "ContentInfo content"), "SignedData");

  const digestAlgorithms = expectSet(signedData[1] as Asn1Node, "SignedData digestAlgorithms").map((alg) =>
    algorithmOid(alg, "SignedData digestAlgorithm")
  );
  const encap = expectSequence(signedData[2] as Asn1Node, "EncapsulatedContentInfo");
  const eContentType = oid(encap[0], "eContentType");
  if (eContentType !== OID_TST_INFO) {
    fail("token eContentType is not TSTInfo");
  }
  const eContentWrapper = encap[1];
  if (!eContentWrapper || !isContextTag(eContentWrapper, 0)) {
    fail("token is missing attached TSTInfo");
  }
  const tstInfoBytes = octetString(child(eContentWrapper as Asn1Node, 0, "eContent"), "eContent");

  let embeddedCerts: ParsedCertificate[] = [];
  let signerInfosNode: Asn1Node | undefined;
  for (const node of signedData.slice(3)) {
    if (isContextTag(node, 0)) {
      embeddedCerts = children(node, "SignedData certificates").map((cert, i) =>
        parseCertificate(rawBytes(cert), `timestamp embedded certificate ${i}`, "sigstore-timestamp")
      );
    } else if (isContextTag(node, 1)) {
      continue;
    } else {
      signerInfosNode = node;
    }
  }
  const signerInfos = expectSet(signerInfosNode as Asn1Node, "SignerInfos");
  if (signerInfos.length !== 1) {
    fail("timestamp token must have exactly one signer");
  }

  const tstInfo = expectSequence(parseDer(tstInfoBytes, "TSTInfo"), "TSTInfo");
  const imprint = expectSequence(tstInfo[2] as Asn1Node, "MessageImprint");
  const imprintHash = hashName(algorithmOid(imprint[0] as Asn1Node, "MessageImprint hashAlgorithm"));
  const hashedMessage = octetString(imprint[1], "MessageImprint hashedMessage");
  const genTime = generalizedTime(tstInfo[4], "TSTInfo genTime");
  if (!payloads.some((payload) => bytesEqual(digest(imprintHash, payload), hashedMessage))) {
    fail("timestamp message imprint does not match reconstructed SignablePayload");
  }

  const signer = expectSequence(signerInfos[0] as Asn1Node, "SignerInfo");
  const sid = signer[1] as Asn1Node;
  const signerDigestOid = algorithmOid(signer[2] as Asn1Node, "SignerInfo digestAlgorithm");
  if (!digestAlgorithms.includes(signerDigestOid)) {
    fail("timestamp token digest algorithm mismatch");
  }
  let cursor = 3;
  let signedAttrs: Asn1Node | undefined;
  if (signer[cursor] && isContextTag(signer[cursor] as Asn1Node, 0)) {
    signedAttrs = signer[cursor];
    cursor += 1;
  }
  const scheme = signatureScheme(algorithmOid(signer[cursor] as Asn1Node, "SignerInfo signatureAlgorithm"), signerDigestOid);
  const signature = octetString(signer[cursor + 1], "SignerInfo signature");

  const signingCert =
    embeddedCerts.find((cert) => matchesSignerIdentifier(cert, sid)) ??
    (matchesSignerIdentifier(authority.leaf, sid) ? authority.leaf : undefined);
  if (!signingCert) {
    fail("unable to locate timestamp signing certificate");
  }
  const cert = signingCert as ParsedCertificate;

  let signedContent: Uint8Array;
  if (signedAttrs) {
    const attrs = children(signedAttrs, "signedAttrs");
    const contentType = singleAttribute(attrs, OID_ATTR_CONTENT_TYPE);
    if (!contentType || oid(contentType, "contentType attribute") !== eContentType) {
      fail("timestamp token signed content type mismatch");
    }
    const messageDigest = singleAttribute(attrs, OID_ATTR_MESSAGE_DIGEST);
    if (!messageDigest) {
      fail("timestamp token is missing message digest");
    }
    const expected = digest(hashName(signerDigestOid), tstInfoBytes);
    if (!bytesEqual(octetString(messageDigest, "messageDigest attribute"), expected)) {
      fail("timestamp token message digest mismatch");
    }
    // The signature covers the DER SET OF, not the [0] IMPLICIT encoding.
    signedContent = rawBytes(signedAttrs);
    signedContent[0] = 0x31;
  } else {
    signedContent = tstInfoBytes;
  }

  if (!verifySignature(scheme, cert.x509.publicKey, signedContent, signature)) {
    fail("timestamp token signature is invalid");
  }
  if (!bytesEqual(cert.der, authority.leaf.der)) {
    fail("timestamp signer does not match the trusted TSA leaf");
  }

  const [root, ...otherRoots] = authority.roots;
  let lastError: unknown;
  for (const anchor of [root, ...otherRoots]) {
    if (!anchor) {
      continue;
    }
    try {
      verifyChain(cert, embeddedCerts, anchor, {
        label: "timestamp signer",
        failure: "sigstore-timestamp",
        at: genTime,
        requiredExtendedKeyUsage: OID_KP_TIME_STAMPING,
      });
      return genTime;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new AttestationError("sigstore-timestamp", "no TSA root");
}

function algorithmOid(node: Asn1Node, label: string): string {
  return oid(expectSequence(node, label)[0], label);
}

function hashName(algorithm: string): string {
  const name = HASH_BY_OID[algorithm];
  if (!name) {
    throw new AttestationError("sigstore-timestamp", `unsupported RFC3161 hash algorithm ${algorithm}`);
  }
  return name;
}

function digest(algorithm: string, data: Uint8Array): Uint8Array {
  return new Uint8Array(createHash(algorithm).update(data).digest());
}

function signatureScheme(signatureOid: string, digestOid: string): SignatureScheme {
  const entry = SIGNATURE_ALGORITHMS[signatureOid];
  if (!entry) {
    throw new AttestationError("sigstore-timestamp", `unsupported timestamp signature algorithm ${signatureOid}`);
  }
  if (entry.kind === "ed25519") {
    return { kind: "ed25519" };
  }
  if (entry.digest && entry.digest !== digestOid) {
    throw new AttestationError("sigstore-timestamp", "timestamp token digest and signature algorithm mismatch");
  }
  const hash = hashName(digestOid);
  if (hash === "sha1") {
    throw new AttestationError("sigstore-timestamp", "SHA-1 timestamp signatures are not accepted");
  }
  return { kind: entry.kind, hash };
}

function verifySignature(scheme: SignatureScheme, key: KeyObject, data: Uint8Array, signature: Uint8Array): boolean {
  try {
    if (scheme.kind === "ed25519") {
      return verify(null, data, key, signature);
    }
    return verify(scheme.hash, data, key, signature);
  } catch {
    return false;
  }
}

function matchesSignerIdentifier(cert: ParsedCertificate, sid: Asn1Node): boolean {
  if (sid instanceof asn1js.Sequence) {
    const [issuer, serial] = children(sid, "IssuerAndSerialNumber");
    if (!issuer || !serial) {
      return false;
    }
    return bytesEqual(rawBytes(issuer), cert.issuer) && bytesEqual(integerBytes(serial, "serialNumber"), cert.serialNumber);
  }
  if (isContextTag(sid, 0)) {
    const keyId = subjectKeyIdentifier(cert, "timestamp signer");
    return keyId !== undefined && bytesEqual(octetContents(sid, "subjectKeyIdentifier"), keyId);
  }
  return false;
}

function singleAttribute(attributes: Asn1Node[], attributeOid: string): Asn1Node | undefined {
  const matches = attributes.filter(
    (attribute) => oid(expectSequence(attribute, "Attribute")[0], "Attribute type") === attributeOid
  );
  if (matches.length === 0) {
    return undefined;
  }
  if (matches.length > 1) {
    throw new AttestationError("sigstore-timestamp", `duplicate signed attribute ${attributeOid}`);
  }
  const values = expectSet(child(matches[0] as Asn1Node, 1, "Attribute values"), "Attribute values");
  if (values.length !== 1) {
    throw new AttestationError("sigstore-timestamp", `signed attribute ${attributeOid} must have a single value`);
  }
  return values[0];
}
