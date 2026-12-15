import { X509Certificate } from "node:crypto";
import * as asn1js from "asn1js";
import {
  boolean,
  bytesEqual,
  child,
  expectSequence,
  integer,
  isContextTag,
  octetString,
  oid,
  parseDer,
  rawBytes,
  type Asn1Node,
} from "@/attestation/asn1";
import { AttestationError, type AttestationFailure } from "@/attestation/errors";

const OID_BASIC_CONSTRAINTS = "2.5.29.19";
const OID_KEY_USAGE = "2.5.29.15";
const OID_EXT_KEY_USAGE = "2.5.29.37";
const OID_SUBJECT_ALT_NAME = "2.5.29.17";
const OID_SUBJECT_KEY_ID = "2.5.29.14";

// Critical extensions the chain validator understands. Anything else marked
// critical makes the certificate unusable, as RFC 5280 requires.
const UNDERSTOOD_CRITICAL_EXTENSIONS = new Set([
  OID_BASIC_CONSTRAINTS,
  OID_KEY_USAGE,
  OID_EXT_KEY_USAGE,
  OID_SUBJECT_ALT_NAME,
]);

const KEY_USAGE_KEY_CERT_SIGN = 5;
const MAX_CHAIN_DEPTH = 8;

export type CertificateExtension = {
  critical: boolean;
  value: Uint8Array;
};

export type ParsedCertificate = {
  der: Uint8Array;
  x509: X509Certificate;
  tbs: Uint8Array;
  spki: Uint8Array;
  issuer: Uint8Array;
  serialNumber: Uint8Array;
  notBefore: Date;
  notAfter: Date;
  extensions: ReadonlyMap<string, CertificateExtension>;
};

export function parseCertificate(
  der: Uint8Array,
  label: string,
  failure: AttestationFailure = "asn1"
): ParsedCertificate {
  let x509: X509Certificate;
  try {
    x509 = new X509Certificate(der);
  } catch (error) {
    throw new AttestationError(failure, `${label}: cannot parse certificate (${describe(error)})`);
  }

  const root = parseDer(der, label);
  const [tbsNode] = expectSequence(root, label);
  if (!tbsNode) {
    throw new AttestationError(failure, `${label}: missing TBSCertificate`);
  }
  const tbsFields = expectSequence(tbsNode, `${label} TBSCertificate`);
  // version [0] EXPLICIT is optional; everything after it is positional.
  const offset = tbsFields[0] && isContextTag(tbsFields[0], 0) ? 1 : 0;
  const serialNode = tbsFields[offset];
  const issuerNode = tbsFields[offset + 2];
  const validityNode = tbsFields[offset + 3];
  const spkiNode = tbsFields[offset + 5];
  if (!serialNode || !issuerNode || !validityNode || !spkiNode) {
    throw new AttestationError(failure, `${label}: truncated TBSCertificate`);
  }
  const [notBeforeNode, notAfterNode] = expectSequence(validityNode, `${label} validity`);

  return {
    der: new Uint8Array(der),
    x509,
    tbs: rawBytes(tbsNode),
    spki: rawBytes(spkiNode),
    issuer: rawBytes(issuerNode),
    serialNumber: new Uint8Array((serialNode as asn1js.Integer).valueBlock.valueHexView),
    notBefore: parseTime(notBeforeNode, `${label} notBefore`),
    notAfter: parseTime(notAfterNode, `${label} notAfter`),
    extensions: parseExtensions(tbsFields.slice(offset + 6), label),
  };
}

function parseTime(node: Asn1Node | undefined, label: string): Date {
  if (node instanceof asn1js.UTCTime || node instanceof asn1js.GeneralizedTime) {
    const date = node.toDate();
    if (!Number.isNaN(date.getTime())) {
      return date;
    }
  }
  throw new AttestationError("asn1", `${label}: invalid time`);
}

function parseExtensions(trailing: Asn1Node[], label: string): Map<string, CertificateExtension> {
  const extensions = new Map<string, CertificateExtension>();
  const wrapper = trailing.find((node) => isContextTag(node, 3));
  if (!wrapper) {
    return extensions;
  }
  const list = expectSequence(child(wrapper, 0, `${label} extensions`), `${label} extensions`);
  for (const extension of list) {
    const fields = expectSequence(extension, `${label} extension`);
    const extnId = oid(fields[0], `${label} extension id`);
    const critical = fields.length === 3 ? boolean(fields[1], `${label} extension critical`) : false;
    const value = octetString(fields[fields.length - 1], `${label} extension ${extnId}`);
    if (extensions.has(extnId)) {
      throw new AttestationError("asn1", `${label}: duplicate extension ${extnId}`);
    }
    extensions.set(extnId, { critical, value });
  }
  return extensions;
}

type BasicConstraints = { ca: boolean; pathLength?: bigint };

function basicConstraints(cert: ParsedCertificate, label: string): BasicConstraints | undefined {
  const ext = cert.extensions.get(OID_BASIC_CONSTRAINTS);
  if (!ext) {
    return undefined;
  }
  const fields = expectSequence(parseDer(ext.value, `${label} basicConstraints`), `${label} basicConstraints`);
  let ca = false;
  let pathLength: bigint | undefined;
  for (const field of fields) {
    if (field instanceof asn1js.Boolean) {
      ca = field.valueBlock.value;
    } else if (field instanceof asn1js.Integer) {
      pathLength = integer(field, `${label} pathLenConstraint`);
    }
  }
  return pathLength === undefined ? { ca } : { ca, pathLength };
}

function hasKeyUsageBit(cert: ParsedCertificate, bit: number, label: string): boolean | undefined {
  const ext = cert.extensions.get(OID_KEY_USAGE);
  if (!ext) {
    return undefined;
  }
  const node = parseDer(ext.value, `${label} keyUsage`);
  if (!(node instanceof asn1js.BitString)) {
    throw new AttestationError("asn1", `${label}: keyUsage is not a BIT STRING`);
  }
  const bytes = new Uint8Array(node.valueBlock.valueHexView);
  const byte = bytes[Math.floor(bit / 8)] ?? 0;
  return (byte & (0x80 >> bit % 8)) !== 0;
}

export function extendedKeyUsages(cert: ParsedCertificate, label: string): string[] | undefined {
  const ext = cert.extensions.get(OID_EXT_KEY_USAGE);
  if (!ext) {
    return undefined;
  }
  const list = expectSequence(parseDer(ext.value, `${label} extKeyUsage`), `${label} extKeyUsage`);
  return list.map((node) => oid(node, `${label} extKeyUsage`));
}

export function subjectKeyIdentifier(cert: ParsedCertificate, label: string): Uint8Array | undefined {
  const ext = cert.extensions.get(OID_SUBJECT_KEY_ID);
  if (!ext) {
    return undefined;
  }
  return octetString(parseDer(ext.value, `${label} subjectKeyIdentifier`), `${label} subjectKeyIdentifier`);
}

export function isValidAt(cert: ParsedCertificate, at: Date): boolean {
  const time = at.getTime();
  return cert.notBefore.getTime() <= time && time <= cert.notAfter.getTime();
}

export type ChainOptions = {
  label: string;
  failure: AttestationFailure;
  // Validation time. Attestation chains are evaluated at a signed historical
  // time, never at "now", matching SecTrustSetVerifyDate / PKIXParameters.date.
  at: Date;
  requiredExtendedKeyUsage?: string;
};

// Builds and validates leaf -> intermediates* -> anchor. Intermediates may be in
// any order and may include the anchor itself (Nitro cabundles do). Only the
// given anchor terminates the path, so nothing else in the bundle is trusted.
export function verifyChain(
  leaf: ParsedCertificate,
  intermediates: readonly ParsedCertificate[],
  anchor: ParsedCertificate,
  options: ChainOptions
): ParsedCertificate[] {
  const { label, failure, at } = options;
  const fail = (message: string): never => {
    throw new AttestationError(failure, `${label}: ${message}`);
  };

  const path: ParsedCertificate[] = [leaf];
  const candidates = intermediates.filter((cert) => !bytesEqual(cert.der, anchor.der));
  let current = leaf;
  for (;;) {
    if (path.length > MAX_CHAIN_DEPTH) {
      fail("chain too long");
    }
    if (issuedBy(current, anchor)) {
      break;
    }
    const issuer = candidates.find((cert) => !path.includes(cert) && issuedBy(current, cert));
    if (!issuer) {
      fail("does not chain to the pinned root");
    }
    path.push(issuer as ParsedCertificate);
    current = issuer as ParsedCertificate;
  }

  const full = [...path, anchor];
  for (const [index, cert] of full.entries()) {
    const certLabel = index === 0 ? "leaf" : index === full.length - 1 ? "root" : `intermediate ${index}`;
    if (!isValidAt(cert, at)) {
      fail(
        `${certLabel} not valid at ${at.toISOString()} ` +
          `(${cert.notBefore.toISOString()} - ${cert.notAfter.toISOString()})`
      );
    }
    for (const [extnId, ext] of cert.extensions) {
      if (ext.critical && !UNDERSTOOD_CRITICAL_EXTENSIONS.has(extnId)) {
        fail(`${certLabel} has unsupported critical extension ${extnId}`);
      }
    }
    if (index === 0) {
      continue;
    }
    const constraints = basicConstraints(cert, `${label} ${certLabel}`);
    if (!constraints?.ca) {
      fail(`${certLabel} is not a CA certificate`);
    }
    if (hasKeyUsageBit(cert, KEY_USAGE_KEY_CERT_SIGN, `${label} ${certLabel}`) === false) {
      fail(`${certLabel} key usage does not allow certificate signing`);
    }
    // Number of intermediates below this issuer, excluding the leaf.
    const below = BigInt(index - 1);
    if (constraints?.pathLength !== undefined && below > constraints.pathLength) {
      fail(`${certLabel} path length constraint exceeded`);
    }
  }

  if (options.requiredExtendedKeyUsage) {
    const usages = extendedKeyUsages(leaf, `${label} leaf`);
    if (!usages?.includes(options.requiredExtendedKeyUsage)) {
      fail(`leaf is missing extended key usage ${options.requiredExtendedKeyUsage}`);
    }
  }

  return full;
}

function issuedBy(cert: ParsedCertificate, issuer: ParsedCertificate): boolean {
  try {
    return cert.x509.checkIssued(issuer.x509) && cert.x509.verify(issuer.x509.publicKey);
  } catch {
    return false;
  }
}

export function pemToDerList(pem: string): Uint8Array[] {
  const blocks = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
  return blocks.map((block) => {
    const body = block
      .replace("-----BEGIN CERTIFICATE-----", "")
      .replace("-----END CERTIFICATE-----", "")
      .replace(/\s+/g, "");
    return new Uint8Array(Buffer.from(body, "base64"));
  });
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
