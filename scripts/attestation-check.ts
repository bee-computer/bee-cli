// Connects to a Bee developer API enclave, runs the same attestation gate the
// CLI uses, and prints what was verified. Optionally saves the presented TLS
// leaf so it can be added as a test fixture.
//
//   bun scripts/attestation-check.ts [prod|staging] [--url https://host/] [--save leaf.der]
import { writeFileSync } from "node:fs";
import { AttestationGate } from "@/attestation/gate";
import { verifyAttestationCertificate } from "@/attestation/verifier";
import { createAttestedClient } from "@/client";
import { getEnvironmentConfig, type Environment } from "@/environment";

const args = process.argv.slice(2);
const env: Environment = args.includes("staging") ? "staging" : "prod";
const option = (name: string) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};

const config = getEnvironmentConfig(env);
const baseUrl = option("--url") ?? config.apiUrl;
const savePath = option("--save");
let presented: Uint8Array | undefined;
const gate = new AttestationGate({
  policy: config.attestation,
  verify: (leafDer, options) => {
    presented = leafDer;
    return verifyAttestationCertificate(leafDer, options);
  },
});

const client = createAttestedClient({ env, baseUrl, caCerts: config.caCerts, gate });
try {
  const response = await client.fetch("/", { method: "HEAD" });
  const result = gate.resultFor(new URL(baseUrl).hostname);
  console.log(JSON.stringify({ env, baseUrl, status: response.status, policy: config.attestation, result }, null, 2));
  if (savePath && presented) {
    writeFileSync(savePath, presented);
    console.error(`Saved presented leaf to ${savePath}`);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
