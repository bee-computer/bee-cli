import type { PeerCertificate } from "node:tls";
import { AttestationError } from "@/attestation/errors";
import { AttestationGate } from "@/attestation/gate";
import { getEnvironmentConfig, type Environment } from "@/environment";
import type { ProxyConfig } from "@/secureStore";
import {
  expandHomePath,
  isSocketPath,
  normalizeProxyAddress,
} from "@/utils/proxyAddress";

type TlsOptions = {
  ca?: string | string[];
  checkServerIdentity?: (hostname: string, cert: PeerCertificate) => Error | undefined;
};

type FetchInit = RequestInit & {
  tls?: TlsOptions;
  unix?: string;
};

export type DeveloperClient = {
  env: Environment;
  baseUrl: string;
  isProxy: boolean;
  proxyAddress?: string;
  fetch: (path: string, init?: FetchInit) => Promise<Response>;
};

// Opt-in for staging only, mirroring the iOS/Android non-production
// development bypass. Production always enforces.
export const ATTESTATION_BYPASS_ENV = "BEE_STAGING_ATTESTATION_BYPASS";

const gates = new Map<Environment, AttestationGate>();

export function getAttestationGate(env: Environment): AttestationGate {
  let gate = gates.get(env);
  if (!gate) {
    const config = getEnvironmentConfig(env);
    gate = new AttestationGate({
      policy: config.attestation,
      developmentBypass: env === "staging" && process.env[ATTESTATION_BYPASS_ENV] === "1",
      onBypassedFailure: (host, error) => {
        process.stderr.write(`Warning: ${ATTESTATION_BYPASS_ENV}=1, ignoring for ${host}: ${error.message}\n`);
      },
    });
    gates.set(env, gate);
  }
  return gate;
}

export function createDeveloperClient(env: Environment): DeveloperClient {
  const config = getEnvironmentConfig(env);
  return createAttestedClient({
    env,
    baseUrl: config.apiUrl,
    caCerts: config.caCerts,
    gate: getAttestationGate(env),
  });
}

type AttestedClientOptions = {
  env: Environment;
  baseUrl: string;
  caCerts: readonly string[];
  gate: AttestationGate;
};

// Every request is pinned to the environment CA and passes the attestation
// gate inside the TLS handshake. Before the first request of the process the
// client sends an unauthenticated `HEAD /` and refuses to continue unless the
// gate actually ran for that host, so a runtime that ignored
// `checkServerIdentity` could never receive the developer token.
export function createAttestedClient(options: AttestedClientOptions): DeveloperClient {
  const base = new URL(options.baseUrl);
  const tls: TlsOptions = {
    ca: [...options.caCerts],
    checkServerIdentity: options.gate.checkServerIdentity,
  };

  let inflight: Promise<void> | undefined;
  const ensureAttested = async (signal: AbortSignal | null | undefined): Promise<void> => {
    if (options.gate.isAttested(base.hostname)) {
      return;
    }
    inflight ??= runPreflight(signal).finally(() => {
      inflight = undefined;
    });
    await inflight;
  };

  const runPreflight = async (signal: AbortSignal | null | undefined): Promise<void> => {
    const preflight: FetchInit = { method: "HEAD", redirect: "manual", tls };
    if (signal) {
      preflight.signal = signal;
    }
    const response = await fetch(new URL("/", base), preflight);
    await response.body?.cancel();
    if (!options.gate.isAttested(base.hostname)) {
      throw new AttestationError(
        "not-verified",
        `TLS attestation hook did not run for ${base.hostname}; refusing to send requests`
      );
    }
  };

  return {
    env: options.env,
    baseUrl: base.toString(),
    isProxy: false,
    fetch: async (path, init) => {
      // The CA pin and the attestation hook ride on Bun's `fetch` `tls`
      // option. Node's fetch silently ignores it, so refuse before any I/O.
      if (typeof Bun === "undefined") {
        throw new AttestationError("not-verified", "the attested developer client requires the Bun runtime");
      }
      const url = new URL(path, base);
      if (url.origin !== base.origin) {
        throw new Error(`Refusing to send a request outside ${base.origin}.`);
      }
      await ensureAttested(init?.signal);
      const requestInit: FetchInit = { ...init, tls };
      // Credentials never follow redirects: a 3xx is returned to the caller
      // instead, so the token cannot be replayed to another origin or over http.
      if (carriesCredentials(init?.headers)) {
        requestInit.redirect = "manual";
      }
      return fetch(url, requestInit);
    },
  };
}

function carriesCredentials(headers: RequestInit["headers"]): boolean {
  if (!headers) {
    return false;
  }
  const names = [...new Headers(headers).keys()];
  return names.some((name) => name === "authorization" || name === "cookie" || name.startsWith("x-bee-"));
}

// Proxy clients talk to a `bee proxy` (or compatible) endpoint that holds the
// developer token itself and enforces attestation on its own upstream
// connection. The CLI never attaches the token in proxy mode, and these
// clients refuse to forward one if a caller tries.
export function createProxyClient(
  env: Environment,
  proxyConfig: ProxyConfig
): DeveloperClient {
  const address = normalizeProxyAddress(proxyConfig.address);
  if (!address) {
    throw new Error("Proxy address cannot be empty.");
  }

  if (isSocketPath(address)) {
    const socketPath = expandHomePath(address);
    const baseUrl = "http://localhost/";
    return {
      env,
      baseUrl,
      isProxy: true,
      proxyAddress: address,
      fetch: async (path, init) => {
        rejectProxyCredentials(init?.headers);
        const url = new URL(path, baseUrl);
        const requestInit: FetchInit = init ? { ...init, unix: socketPath } : { unix: socketPath };
        return fetch(url, requestInit);
      },
    };
  }

  let baseUrl: string;
  try {
    const parsed = new URL(address);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("Proxy URL must start with http:// or https://.");
    }
    baseUrl = parsed.toString();
  } catch (error) {
    if (error instanceof Error) {
      throw new Error(`Invalid proxy address: ${error.message}`);
    }
    throw new Error("Invalid proxy address.");
  }

  return {
    env,
    baseUrl,
    isProxy: true,
    proxyAddress: address,
    fetch: async (path, init) => {
      rejectProxyCredentials(init?.headers);
      const url = new URL(path, baseUrl);
      return fetch(url, init);
    },
  };
}

function rejectProxyCredentials(headers: RequestInit["headers"]): void {
  if (headers && new Headers(headers).has("authorization")) {
    throw new Error("Refusing to send credentials through a proxy; the proxy holds the token.");
  }
}
