import * as asn1js from "asn1js";
import { AttestationError } from "@/attestation/errors";

// Thin typed layer over asn1js. The verifier only ever walks a handful of fixed
// structures (X.509, CMS SignedData, RFC 3161), so it needs positional access to
// children, the raw TLV bytes of a node, and a few scalar decoders.

export type Asn1Node = asn1js.AsnType;

const TAG_CLASS_UNIVERSAL = 1;
const TAG_CLASS_CONTEXT = 3;

export function parseDer(bytes: Uint8Array, label: string): Asn1Node {
  const copy = new Uint8Array(bytes);
  const parsed = asn1js.fromBER(copy.buffer);
  if (parsed.offset === -1 || parsed.result.error) {
    throw new AttestationError("asn1", `${label}: invalid ASN.1 (${parsed.result.error || "parse failed"})`);
  }
  if (parsed.offset !== copy.byteLength) {
    throw new AttestationError("asn1", `${label}: trailing bytes after ASN.1 value`);
  }
  return parsed.result;
}

export function children(node: Asn1Node, label: string): Asn1Node[] {
  const block = (node as { valueBlock?: { value?: unknown } }).valueBlock;
  if (!block || !Array.isArray(block.value)) {
    throw new AttestationError("asn1", `${label}: expected a constructed value`);
  }
  return block.value as Asn1Node[];
}

export function child(node: Asn1Node, index: number, label: string): Asn1Node {
  const value = children(node, label)[index];
  if (!value) {
    throw new AttestationError("asn1", `${label}: missing element ${index}`);
  }
  return value;
}

export function rawBytes(node: Asn1Node): Uint8Array {
  return new Uint8Array(node.valueBeforeDecodeView);
}

export function isContextTag(node: Asn1Node, tagNumber: number): boolean {
  return node.idBlock.tagClass === TAG_CLASS_CONTEXT && node.idBlock.tagNumber === tagNumber;
}

export function isUniversal(node: Asn1Node, tagNumber: number): boolean {
  return node.idBlock.tagClass === TAG_CLASS_UNIVERSAL && node.idBlock.tagNumber === tagNumber;
}

export function expectSequence(node: Asn1Node, label: string): Asn1Node[] {
  if (!(node instanceof asn1js.Sequence)) {
    throw new AttestationError("asn1", `${label}: expected SEQUENCE`);
  }
  return children(node, label);
}

export function expectSet(node: Asn1Node, label: string): Asn1Node[] {
  if (!(node instanceof asn1js.Set)) {
    throw new AttestationError("asn1", `${label}: expected SET`);
  }
  return children(node, label);
}

export function oid(node: Asn1Node | undefined, label: string): string {
  if (!(node instanceof asn1js.ObjectIdentifier)) {
    throw new AttestationError("asn1", `${label}: expected OBJECT IDENTIFIER`);
  }
  return node.valueBlock.toString();
}

export function integer(node: Asn1Node | undefined, label: string): bigint {
  if (!(node instanceof asn1js.Integer)) {
    throw new AttestationError("asn1", `${label}: expected INTEGER`);
  }
  return node.toBigInt();
}

export function integerBytes(node: Asn1Node | undefined, label: string): Uint8Array {
  if (!(node instanceof asn1js.Integer)) {
    throw new AttestationError("asn1", `${label}: expected INTEGER`);
  }
  return new Uint8Array(node.valueBlock.valueHexView);
}

export function octetString(node: Asn1Node | undefined, label: string): Uint8Array {
  if (!(node instanceof asn1js.OctetString)) {
    throw new AttestationError("asn1", `${label}: expected OCTET STRING`);
  }
  return octetContents(node, label);
}

// The OCTET STRING contents of a node whose tag may have been replaced by an
// IMPLICIT context tag. Handles BER constructed encodings by concatenation.
export function octetContents(node: Asn1Node, label: string): Uint8Array {
  const block = (node as { valueBlock?: { value?: unknown; valueHexView?: Uint8Array } }).valueBlock;
  if (!block) {
    throw new AttestationError("asn1", `${label}: expected OCTET STRING`);
  }
  // asn1js also parses primitive OCTET STRING contents that happen to be valid
  // DER into `value`, so only the identifier says whether this is constructed.
  if (node.idBlock.isConstructed) {
    const parts = (Array.isArray(block.value) ? (block.value as Asn1Node[]) : []).map((part) =>
      octetContents(part, label)
    );
    return concatBytes(parts);
  }
  return new Uint8Array(block.valueHexView ?? new Uint8Array());
}

export function bitStringBytes(node: Asn1Node | undefined, label: string): Uint8Array {
  if (!(node instanceof asn1js.BitString)) {
    throw new AttestationError("asn1", `${label}: expected BIT STRING`);
  }
  if (node.valueBlock.unusedBits !== 0) {
    throw new AttestationError("asn1", `${label}: unexpected unused bits`);
  }
  return new Uint8Array(node.valueBlock.valueHexView);
}

export function generalizedTime(node: Asn1Node | undefined, label: string): Date {
  if (!(node instanceof asn1js.GeneralizedTime)) {
    throw new AttestationError("asn1", `${label}: expected GeneralizedTime`);
  }
  const date = node.toDate();
  if (Number.isNaN(date.getTime())) {
    throw new AttestationError("asn1", `${label}: invalid GeneralizedTime`);
  }
  return date;
}

export function boolean(node: Asn1Node | undefined, label: string): boolean {
  if (!(node instanceof asn1js.Boolean)) {
    throw new AttestationError("asn1", `${label}: expected BOOLEAN`);
  }
  return node.valueBlock.value;
}

export function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}
