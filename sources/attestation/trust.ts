import { createHash } from "node:crypto";
import { AttestationError } from "@/attestation/errors";

// Trust material for enclave attestation. Every value here is copied verbatim
// from the iOS client (Shared/Crypto/AttestationVerifier.swift and
// Resources/Crypto/nitro-enclaves-root.der). Changing any of it changes which
// enclaves the CLI accepts; treat edits as trust-anchor rotations.

// SHA-256 of the AWS Nitro Enclaves root CA DER
// (https://aws-nitro-enclaves.amazonaws.com/AWS_NitroEnclaves_Root-G1.zip).
export const NITRO_ROOT_SHA256 = "641a0321a3e244efe456463195d606317ed7cdcc3c1756e09893f3c68f79bb5b";

// sources/attestation/nitro-enclaves-root.der, inlined so the verifier loads
// the same bytes under Bun, a compiled binary, and Node. A test keeps the two
// identical, and checkNitroRootPin re-checks the fingerprint on every use.
const NITRO_ROOT_DER_BASE64 = `
MIICETCCAZagAwIBAgIRAPkxdWgbkK/hHUbMtOTn+FYwCgYIKoZIzj0EAwMwSTEL
MAkGA1UEBhMCVVMxDzANBgNVBAoMBkFtYXpvbjEMMAoGA1UECwwDQVdTMRswGQYD
VQQDDBJhd3Mubml0cm8tZW5jbGF2ZXMwHhcNMTkxMDI4MTMyODA1WhcNNDkxMDI4
MTQyODA1WjBJMQswCQYDVQQGEwJVUzEPMA0GA1UECgwGQW1hem9uMQwwCgYDVQQL
DANBV1MxGzAZBgNVBAMMEmF3cy5uaXRyby1lbmNsYXZlczB2MBAGByqGSM49AgEG
BSuBBAAiA2IABPwCVOumCMHzaHDimtqQvkY4MpJzbolL//Zy2YlES1BR5TSksfbb
48C8WBoyt7F2Bw7eEtaaP+ohG2bnUs990d0JX28TcPQXCEPZ3BABIeTPYwEoCWZE
h8l5YoQwTcU/9KNCMEAwDwYDVR0TAQH/BAUwAwEB/zAdBgNVHQ4EFgQUkCW1DdkF
R+eWw5b6cp3PmanfS5YwDgYDVR0PAQH/BAQDAgGGMAoGCCqGSM49BAMDA2kAMGYC
MQCjfy+Rocm9Xue4YnwWmNJVA44fA0P5W2OpYow9OYCVRaEevL8uO1XYru5xtMPW
rfMCMQCi85sWBbJwKKXdS6BptQFuZbT73o/gBh1qUxl/nNr12UO8Yfwr6wPLb+6N
IwLz3/Y=
`;

let nitroRootCache: Uint8Array | undefined;

export function loadNitroRoot(): Uint8Array {
  nitroRootCache ??= new Uint8Array(Buffer.from(NITRO_ROOT_DER_BASE64.replace(/\s+/g, ""), "base64"));
  return nitroRootCache;
}

export function checkNitroRootPin(der: Uint8Array): void {
  const digest = createHash("sha256").update(der).digest("hex");
  if (digest !== NITRO_ROOT_SHA256) {
    throw new AttestationError("root-pin", "Nitro root CA fingerprint mismatch");
  }
}

// Root of the Sigstore signing certificates that sign Bee AMI measurements.
// Must appear in the bundle caChain.
export const PCE_AMI_BUILDER_ROOT_CA_PEM = `-----BEGIN CERTIFICATE-----
MIIB/DCCAaOgAwIBAgIRAPjurvXLZQWHp1JtRZyrLwEwCgYIKoZIzj0EAwIwXjEL
MAkGA1UEBhMCVVMxFTATBgNVBAoMDEFtYXpvbiwgSW5jLjEaMBgGA1UECwwRVHJ1
c3QgYW5kIFByaXZhY3kxHDAaBgNVBAMME1BjZUFtaUJ1aWxkZXJSb290Q2EwHhcN
MjYwMzA0MjMzMjIzWhcNMzYwMzA1MDAzMjIzWjBeMQswCQYDVQQGEwJVUzEVMBMG
A1UECgwMQW1hem9uLCBJbmMuMRowGAYDVQQLDBFUcnVzdCBhbmQgUHJpdmFjeTEc
MBoGA1UEAwwTUGNlQW1pQnVpbGRlclJvb3RDYTBZMBMGByqGSM49AgEGCCqGSM49
AwEHA0IABNF4adKnQc/fHZ+op7w8DFZkoG87PkLHw76M4sp5VdPjwUxtDK0M4Mzx
ppCOVQNdR5Rmd/S7ngjM4ofSYwOX+/mjQjBAMA8GA1UdEwEB/wQFMAMBAf8wHQYD
VR0OBBYEFEkxjLFm0GSxFimuKvebnQ5vZ8qXMA4GA1UdDwEB/wQEAwIBhjAKBggq
hkjOPQQDAgNHADBEAiAH1vtquWP430JyqJms1a6T6PUy1SE1RPYy4/FrwbdJ4gIg
IV3YrKTG0ec3vKGnQMESoB9GjgKCLoboD/TYdRO3Zcg=
-----END CERTIFICATE-----`;

// Sigstore timestamp authority (RFC 3161) leaf and root.
export const SIGSTORE_TSA_LEAF_PEM = `-----BEGIN CERTIFICATE-----
MIICEDCCAZagAwIBAgIUOhNULwyQYe68wUMvy4qOiyojiwwwCgYIKoZIzj0EAwMw
OTEVMBMGA1UEChMMc2lnc3RvcmUuZGV2MSAwHgYDVQQDExdzaWdzdG9yZS10c2Et
c2VsZnNpZ25lZDAeFw0yNTA0MDgwNjU5NDNaFw0zNTA0MDYwNjU5NDNaMC4xFTAT
BgNVBAoTDHNpZ3N0b3JlLmRldjEVMBMGA1UEAxMMc2lnc3RvcmUtdHNhMHYwEAYH
KoZIzj0CAQYFK4EEACIDYgAE4ra2Z8hKNig2T9kFjCAToGG30jky+WQv3BzL+mKv
h1SKNR/UwuwsfNCg4sryoYAd8E6isovVA3M4aoNdm9QDi50Z8nTEyvqgfDPtTIwX
ItfiW/AFf1V7uwkbkAoj0xxco2owaDAOBgNVHQ8BAf8EBAMCB4AwHQYDVR0OBBYE
FIn9eUOHz9BlRsMCRscsc1t9tOsDMB8GA1UdIwQYMBaAFJjsAe9/u1H/1JUeb4qI
mFMHic6/MBYGA1UdJQEB/wQMMAoGCCsGAQUFBwMIMAoGCCqGSM49BAMDA2gAMGUC
MDtpsV/6KaO0qyF/UMsX2aSUXKQFdoGTptQGc0ftq1csulHPGG6dsmyMNd3JB+G3
EQIxAOajvBcjpJmKb4Nv+2Taoj8Uc5+b6ih6FXCCKraSqupe07zqswMcXJTe1cEx
vHvvlw==
-----END CERTIFICATE-----`;

export const SIGSTORE_TSA_ROOT_PEM = `-----BEGIN CERTIFICATE-----
MIIB9zCCAXygAwIBAgIUV7f0GLDOoEzIh8LXSW80OJiUp14wCgYIKoZIzj0EAwMw
OTEVMBMGA1UEChMMc2lnc3RvcmUuZGV2MSAwHgYDVQQDExdzaWdzdG9yZS10c2Et
c2VsZnNpZ25lZDAeFw0yNTA0MDgwNjU5NDNaFw0zNTA0MDYwNjU5NDNaMDkxFTAT
BgNVBAoTDHNpZ3N0b3JlLmRldjEgMB4GA1UEAxMXc2lnc3RvcmUtdHNhLXNlbGZz
aWduZWQwdjAQBgcqhkjOPQIBBgUrgQQAIgNiAAQUQNtfRT/ou3YATa6wB/kKTe70
cfJwyRIBovMnt8RcJph/COE82uyS6FmppLLL1VBPGcPfpQPYJNXzWwi8icwhKQ6W
/Qe2h3oebBb2FHpwNJDqo+TMaC/tdfkv/ElJB72jRTBDMA4GA1UdDwEB/wQEAwIB
BjASBgNVHRMBAf8ECDAGAQH/AgEAMB0GA1UdDgQWBBSY7AHvf7tR/9SVHm+KiJhT
B4nOvzAKBggqhkjOPQQDAwNpADBmAjEAwGEGrfGZR1cen1R8/DTVMI943LssZmJR
tDp/i7SfGHmGRP6gRbuj9vOK3b67Z0QQAjEAuT2H673LQEaHTcyQSZrkp4mX7Wwk
mF+sVbkYY5mXN+RMH13KUEHHOqASaemYWK/E
-----END CERTIFICATE-----`;

export type RekorKeyType = "ecdsa-p256" | "ed25519";

export type RekorLog = {
  keyIdBase64: string;
  origin: string;
  publicKeyBase64: string;
  keyType: RekorKeyType;
};

// Trusted Rekor logs, from the Sigstore public-good trusted_root.json.
export const TRUSTED_REKOR_LOGS: readonly RekorLog[] = [
  {
    keyIdBase64: "wNI9atQGlz+VWfO6LRygH4QUfY/8W4RFwiT5i5WRgB0=",
    origin: "rekor.sigstore.dev",
    publicKeyBase64:
      "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE2G2Y+2tabdTV5BcGiBIx0a9fAFwrkBbmLSGtks4L3qX6yYY0zufBnhC8Ur/iy55GhWP/9A/bY2LhC30M9+RYtw==",
    keyType: "ecdsa-p256",
  },
  {
    keyIdBase64: "zxGZFVvd0FEmjR8WrFwMdcAJ9vtaY/QXf44Y1wUeP6A=",
    origin: "log2025-1.rekor.sigstore.dev",
    publicKeyBase64: "MCowBQYDK2VwAyEAt8rlp1knGwjfbcXAYPYAkn0XiLz1x8O4t0YkEhie244=",
    keyType: "ed25519",
  },
];

export type TrustAnchors = {
  nitroRootDer: Uint8Array;
  amiBuilderRootPem: string;
  tsaLeafPem: string;
  tsaRootPem: string;
  rekorLogs: readonly RekorLog[];
};

export function defaultTrustAnchors(): TrustAnchors {
  const nitroRootDer = loadNitroRoot();
  checkNitroRootPin(nitroRootDer);
  return {
    nitroRootDer,
    amiBuilderRootPem: PCE_AMI_BUILDER_ROOT_CA_PEM,
    tsaLeafPem: SIGSTORE_TSA_LEAF_PEM,
    tsaRootPem: SIGSTORE_TSA_ROOT_PEM,
    rekorLogs: TRUSTED_REKOR_LOGS,
  };
}
