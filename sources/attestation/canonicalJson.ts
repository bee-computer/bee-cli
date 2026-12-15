import { AttestationError } from "@/attestation/errors";

// Canonical JSON matching the iOS `canonicalizeJavaJSON` (and the Java signer):
// object keys sorted by raw UTF-8 byte order, every string NFKC-normalized,
// no whitespace, and `/` left unescaped. Byte-for-byte equality matters: the
// SHA-256 of this output is what the Rekor entries and RFC 3161 timestamps sign.
export function canonicalJson(value: unknown): Uint8Array {
  return new TextEncoder().encode(serialize(value));
}

function serialize(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (typeof value === "string") {
    return JSON.stringify(value.normalize("NFKC"));
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new AttestationError("sigstore-decode", "non-finite number in canonical JSON");
    }
    return JSON.stringify(value);
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (Array.isArray(value)) {
    return `[${value.map(serialize).join(",")}]`;
  }
  if (typeof value === "object") {
    const entries = new Map<string, unknown>();
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      entries.set(key.normalize("NFKC"), entry);
    }
    const keys = [...entries.keys()].sort(compareUtf8);
    return `{${keys.map((key) => `${JSON.stringify(key)}:${serialize(entries.get(key))}`).join(",")}}`;
  }
  throw new AttestationError("sigstore-decode", `unsupported value in canonical JSON: ${typeof value}`);
}

function compareUtf8(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}
