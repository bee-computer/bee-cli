import { createHash, createPublicKey, verify } from "node:crypto";
import { bytesEqual, concatBytes } from "@/attestation/asn1";
import { AttestationError } from "@/attestation/errors";
import type { RekorLog } from "@/attestation/trust";

export type TransparencyLogEntry = {
  logIndex: string;
  logId: { keyId: string };
  inclusionProof: {
    logIndex: string;
    rootHash: string;
    treeSize: string;
    hashes: string[];
    checkpoint: { envelope: string };
  };
  canonicalizedBody: string;
};

const EM_DASH_PREFIX = "\u2014 ";

// Verifies one Rekor entry offline: the log is pinned, its checkpoint is signed
// by the pinned key, and the entry body is included under that checkpoint's
// root (RFC 6962 inclusion proof). Mirrors iOS `verifyTransparencyLogEntry`.
export function verifyTransparencyLogEntry(
  entry: TransparencyLogEntry,
  logs: readonly RekorLog[],
  label: string
): void {
  const fail = (message: string): never => {
    throw new AttestationError("merkle-inclusion", `${label}: ${message}`);
  };

  const keyId = decodeBase64(entry.logId.keyId, `${label} logId.keyId`);
  const log = logs.find((candidate) => bytesEqual(decodeBase64(candidate.keyIdBase64, "trusted log id"), keyId));
  if (!log) {
    fail(`untrusted Rekor log ID ${Buffer.from(keyId).toString("hex")}`);
  }
  const trusted = log as RekorLog;

  const envelope = entry.inclusionProof.checkpoint.envelope;
  const firstNewline = envelope.indexOf("\n");
  if (firstNewline <= 0) {
    fail("invalid checkpoint envelope");
  }
  const origin = envelope.slice(0, firstNewline);
  if (origin !== trusted.origin) {
    fail(`checkpoint origin ${origin} != trusted origin ${trusted.origin}`);
  }

  const checkpoint = verifyCheckpoint(envelope, trusted, keyId, label);

  const proofRoot = decodeBase64(entry.inclusionProof.rootHash, `${label} rootHash`);
  if (!bytesEqual(proofRoot, checkpoint.rootHash)) {
    fail("rootHash mismatch: proof vs signed checkpoint");
  }
  const treeSize = parseUnsigned(entry.inclusionProof.treeSize, `${label} treeSize`);
  if (treeSize !== checkpoint.treeSize) {
    fail(`treeSize mismatch: ${treeSize} vs checkpoint ${checkpoint.treeSize}`);
  }
  if (entry.inclusionProof.logIndex !== entry.logIndex) {
    fail(`logIndex mismatch: proof ${entry.inclusionProof.logIndex} vs entry ${entry.logIndex}`);
  }
  const logIndex = parseUnsigned(entry.inclusionProof.logIndex, `${label} logIndex`);

  const body = decodeBase64(entry.canonicalizedBody, `${label} canonicalizedBody`);
  const hashes = entry.inclusionProof.hashes.map((hash) => decodeBase64(hash, `${label} proof hash`));
  verifyMerkleInclusion(body, logIndex, treeSize, hashes, checkpoint.rootHash, label);
}

type Checkpoint = { treeSize: bigint; rootHash: Uint8Array };

// Signed note (C2SP signed-note / tlog-checkpoint):
//   <origin>\n<tree size>\n<base64 root hash>\n[extension lines]\n\n— <name> <base64(keyhash4 || sig)>\n...
// Witness cosignatures may follow; only the line naming the log itself, with
// the log's key hash, is checked. iOS tries every line against the log key.
function verifyCheckpoint(envelope: string, log: RekorLog, keyId: Uint8Array, label: string): Checkpoint {
  const fail = (message: string): never => {
    throw new AttestationError("merkle-inclusion", `${label}: ${message}`);
  };

  const separator = envelope.lastIndexOf("\n\n");
  if (separator < 0) {
    fail("checkpoint envelope has no blank-line separator");
  }
  const bodyText = envelope.slice(0, separator);
  const signatures = envelope.slice(separator + 2);
  const lines = bodyText.split("\n");
  if (lines.length < 3) {
    fail(`checkpoint body has ${lines.length} lines, need >= 3`);
  }
  const treeSize = parseUnsigned(lines[1] ?? "", `${label} checkpoint tree size`);
  const rootHash = decodeBase64(lines[2] ?? "", `${label} checkpoint root hash`);
  const message = Buffer.from(`${bodyText}\n`, "utf8");

  const publicKey = createPublicKey({
    key: Buffer.from(log.publicKeyBase64, "base64"),
    format: "der",
    type: "spki",
  });
  const keyHash = keyId.subarray(0, 4);

  let verified = false;
  for (const line of signatures.split("\n")) {
    if (!line.startsWith(EM_DASH_PREFIX)) {
      continue;
    }
    const parts = line.slice(EM_DASH_PREFIX.length).split(" ");
    if (parts.length !== 2 || parts[0] !== log.origin) {
      continue;
    }
    const payload = Buffer.from(parts[1] ?? "", "base64");
    if (payload.length <= 4 || !bytesEqual(payload.subarray(0, 4), keyHash)) {
      continue;
    }
    const signature = payload.subarray(4);
    try {
      verified =
        log.keyType === "ed25519"
          ? verify(null, message, publicKey, signature)
          : verify("sha256", message, publicKey, signature);
    } catch {
      verified = false;
    }
    if (verified) {
      break;
    }
  }
  if (!verified) {
    fail(`checkpoint signature verification failed for log ${log.origin}`);
  }
  return { treeSize, rootHash };
}

export function verifyMerkleInclusion(
  leaf: Uint8Array,
  index: bigint,
  size: bigint,
  proof: readonly Uint8Array[],
  expectedRoot: Uint8Array,
  label: string
): void {
  if (index >= size) {
    throw new AttestationError("merkle-inclusion", `${label}: index ${index} beyond tree size ${size}`);
  }
  const inner = innerProofSize(index, size);
  const border = onesCount(index >> BigInt(inner));
  if (proof.length !== inner + border) {
    throw new AttestationError(
      "merkle-inclusion",
      `${label}: hash count ${proof.length} != expected inner(${inner}) + border(${border})`
    );
  }

  let hash = sha256(concatBytes([Uint8Array.of(0x00), leaf]));
  for (let i = 0; i < inner; i += 1) {
    const sibling = proof[i] as Uint8Array;
    hash = ((index >> BigInt(i)) & 1n) === 0n ? hashChildren(hash, sibling) : hashChildren(sibling, hash);
  }
  for (let i = inner; i < inner + border; i += 1) {
    hash = hashChildren(proof[i] as Uint8Array, hash);
  }

  if (!bytesEqual(hash, expectedRoot)) {
    throw new AttestationError("merkle-inclusion", `${label}: merkle root mismatch`);
  }
}

// bits.Len64(index ^ (size - 1)), as in transparency-dev/merkle.
function innerProofSize(index: bigint, size: bigint): number {
  let xor = index ^ (size - 1n);
  let bits = 0;
  while (xor > 0n) {
    bits += 1;
    xor >>= 1n;
  }
  return bits;
}

function onesCount(value: bigint): number {
  let count = 0;
  let rest = value;
  while (rest > 0n) {
    count += Number(rest & 1n);
    rest >>= 1n;
  }
  return count;
}

function hashChildren(left: Uint8Array, right: Uint8Array): Uint8Array {
  return sha256(concatBytes([Uint8Array.of(0x01), left, right]));
}

function sha256(data: Uint8Array): Uint8Array {
  return new Uint8Array(createHash("sha256").update(data).digest());
}

function parseUnsigned(value: string, label: string): bigint {
  if (!/^\d+$/.test(value)) {
    throw new AttestationError("merkle-inclusion", `${label}: not an unsigned integer: '${value}'`);
  }
  return BigInt(value);
}

export function decodeBase64(value: string, label: string): Uint8Array {
  if (typeof value !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 !== 0) {
    throw new AttestationError("sigstore-decode", `${label}: invalid base64`);
  }
  return new Uint8Array(Buffer.from(value, "base64"));
}
