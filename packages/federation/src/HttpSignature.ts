import { nowUtcString } from "@effect-forge/core";
import { Data, Effect } from "effect";

export class HttpSignatureError extends Data.TaggedError("HttpSignatureError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export type HttpSignatureAlgorithm = "rsa-sha256" | "hmac-sha256";

export interface ParsedSignatureHeader {
  readonly keyId: string;
  readonly algorithm: string;
  readonly headers: ReadonlyArray<string>;
  readonly signature: string;
}

export interface SignHttpRequestInput {
  readonly method: string;
  readonly path: string;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly body?: Uint8Array | string | undefined;
  readonly keyId: string;
  readonly algorithm: HttpSignatureAlgorithm;
  readonly key: CryptoKey | string | Uint8Array;
  readonly headerNames?: ReadonlyArray<string> | undefined;
}

export interface SignedHttpHeaders {
  readonly signatureHeader: string;
  readonly digestHeader?: string | undefined;
  readonly dateHeader: string;
  readonly headers: Readonly<Record<string, string>>;
}

export interface VerifyHttpRequestInput {
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body?: Uint8Array | string | undefined;
  readonly key: CryptoKey | string | Uint8Array;
  readonly expectedAlgorithm?: HttpSignatureAlgorithm | undefined;
}

export interface RsaKeyPair {
  readonly publicKey: CryptoKey;
  readonly privateKey: CryptoKey;
  readonly publicKeyPem: string;
  readonly privateKeyPem: string;
}

const textEncoder = new TextEncoder();

const toBytes = (input: Uint8Array | string): Uint8Array<ArrayBuffer> => {
  if (typeof input === "string") {
    const encoded = textEncoder.encode(input);
    const owned = new Uint8Array(encoded.byteLength);
    owned.set(encoded);
    return owned;
  }
  const owned = new Uint8Array(input.byteLength);
  owned.set(input);
  return owned;
};

const encodeBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return globalThis.btoa(binary);
};

const decodeBase64 = (input: string): Uint8Array<ArrayBuffer> => {
  const binary = globalThis.atob(input);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
};

const toPem = (label: string, der: ArrayBuffer): string => {
  const b64 = encodeBase64(new Uint8Array(der));
  const lines = b64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----`;
};

const fromPem = (pem: string): Uint8Array<ArrayBuffer> => {
  const cleaned = pem
    .replace(/-----BEGIN [^-]+-----/g, "")
    .replace(/-----END [^-]+-----/g, "")
    .replace(/\s+/g, "");
  return decodeBase64(cleaned);
};

const isCryptoKey = (value: unknown): value is CryptoKey =>
  typeof value === "object" && value !== null && "type" in value && "algorithm" in value;

const importSigningKey = (
  algorithm: HttpSignatureAlgorithm,
  key: CryptoKey | string | Uint8Array,
): Effect.Effect<CryptoKey, HttpSignatureError> =>
  Effect.tryPromise({
    try: async () => {
      if (isCryptoKey(key)) return key;
      if (algorithm === "hmac-sha256") {
        const raw = toBytes(key);
        return globalThis.crypto.subtle.importKey(
          "raw",
          raw,
          { name: "HMAC", hash: "SHA-256" },
          false,
          ["sign"],
        );
      }
      if (typeof key !== "string") {
        throw new Error("RSA private key must be a CryptoKey or PKCS8 PEM string");
      }
      const pkcs8 = fromPem(key);
      return globalThis.crypto.subtle.importKey(
        "pkcs8",
        pkcs8,
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["sign"],
      );
    },
    catch: (cause) =>
      new HttpSignatureError({
        message: `Failed to import ${algorithm} signing key`,
        cause,
      }),
  });

const importVerifyKey = (
  algorithm: HttpSignatureAlgorithm,
  key: CryptoKey | string | Uint8Array,
): Effect.Effect<CryptoKey, HttpSignatureError> =>
  Effect.tryPromise({
    try: async () => {
      if (isCryptoKey(key)) return key;
      if (algorithm === "hmac-sha256") {
        const raw = toBytes(key);
        return globalThis.crypto.subtle.importKey(
          "raw",
          raw,
          { name: "HMAC", hash: "SHA-256" },
          false,
          ["verify"],
        );
      }
      if (typeof key !== "string") {
        throw new Error("RSA public key must be a CryptoKey or SPKI PEM string");
      }
      const spki = fromPem(key);
      return globalThis.crypto.subtle.importKey(
        "spki",
        spki,
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["verify"],
      );
    },
    catch: (cause) =>
      new HttpSignatureError({
        message: `Failed to import ${algorithm} verification key`,
        cause,
      }),
  });

/**
 * Generates an RSASSA-PKCS1-v1_5 (SHA-256) key pair with PEM-encoded public/private keys.
 */
export const generateRsaKeyPair = (): Effect.Effect<RsaKeyPair, HttpSignatureError> =>
  Effect.tryPromise({
    try: async () => {
      const pair = await globalThis.crypto.subtle.generateKey(
        {
          name: "RSASSA-PKCS1-v1_5",
          modulusLength: 2048,
          publicExponent: new Uint8Array([1, 0, 1]),
          hash: "SHA-256",
        },
        true,
        ["sign", "verify"],
      );
      const [spki, pkcs8] = await Promise.all([
        globalThis.crypto.subtle.exportKey("spki", pair.publicKey),
        globalThis.crypto.subtle.exportKey("pkcs8", pair.privateKey),
      ]);
      return {
        publicKey: pair.publicKey,
        privateKey: pair.privateKey,
        publicKeyPem: toPem("PUBLIC KEY", spki),
        privateKeyPem: toPem("PRIVATE KEY", pkcs8),
      };
    },
    catch: (cause) =>
      new HttpSignatureError({
        message: "Failed to generate RSA key pair",
        cause,
      }),
  });

/**
 * Computes the HTTP `Digest` header value (`SHA-256=<base64>`) for a request body.
 */
export const computeDigestHeader = (
  body: Uint8Array | string,
): Effect.Effect<string, HttpSignatureError> =>
  Effect.tryPromise({
    try: async () => {
      const digest = await globalThis.crypto.subtle.digest("SHA-256", toBytes(body));
      return `SHA-256=${encodeBase64(new Uint8Array(digest))}`;
    },
    catch: (cause) =>
      new HttpSignatureError({
        message: "Failed to compute SHA-256 digest",
        cause,
      }),
  });

/**
 * Verifies an HTTP `Digest: SHA-256=...` header against the raw request body.
 */
export const verifyDigestHeader = (
  body: Uint8Array | string,
  digestHeader: string,
): Effect.Effect<boolean, HttpSignatureError> =>
  Effect.map(computeDigestHeader(body), (expected) => expected === digestHeader.trim());

/**
 * Builds the canonical HTTP Signatures signing string (draft-cavage).
 */
export const buildSigningString = (input: {
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly headerNames: ReadonlyArray<string>;
}): string => {
  const normalizedHeaders = new Map<string, string>();
  for (const [k, v] of Object.entries(input.headers)) {
    if (v !== undefined) {
      normalizedHeaders.set(k.toLowerCase(), v);
    }
  }

  return input.headerNames
    .map((name) => {
      const lower = name.toLowerCase();
      if (lower === "(request-target)") {
        return `(request-target): ${input.method.toLowerCase()} ${input.path}`;
      }
      return `${lower}: ${normalizedHeaders.get(lower) ?? ""}`;
    })
    .join("\n");
};

/**
 * Parses an HTTP `Signature` header (`keyId="...",algorithm="...",headers="...",signature="..."`).
 */
export const parseSignatureHeader = (header: string): ParsedSignatureHeader | undefined => {
  const parts = new Map<string, string>();
  const regex = /([a-zA-Z0-9_-]+)="([^"]*)"/g;
  let match: RegExpExecArray | null = regex.exec(header);
  while (match !== null) {
    const key = match[1];
    const value = match[2];
    if (key !== undefined && value !== undefined) {
      parts.set(key, value);
    }
    match = regex.exec(header);
  }

  const keyId = parts.get("keyId");
  const algorithm = parts.get("algorithm");
  const signature = parts.get("signature");
  if (!keyId || !algorithm || !signature) {
    return undefined;
  }

  const headersRaw = parts.get("headers") ?? "date";
  const headers = headersRaw
    .split(/\s+/)
    .map((h) => h.trim().toLowerCase())
    .filter((h) => h.length > 0);

  return { keyId, algorithm, headers, signature };
};

/**
 * Signs an HTTP request using Web Crypto (`rsa-sha256` or `hmac-sha256`),
 * producing `Signature`, `Date`, and (when `body` is provided) `Digest: SHA-256=...` headers.
 */
export const signHttpRequest = (
  input: SignHttpRequestInput,
): Effect.Effect<SignedHttpHeaders, HttpSignatureError> =>
  Effect.gen(function* () {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(input.headers ?? {})) {
      headers[k.toLowerCase()] = v;
    }

    const dateHeader = headers["date"] ?? (yield* nowUtcString);
    headers["date"] = dateHeader;

    let digestHeader: string | undefined;
    if (input.body !== undefined) {
      digestHeader = yield* computeDigestHeader(input.body);
      headers["digest"] = digestHeader;
    }

    const defaultHeaderNames = [
      "(request-target)",
      ...(headers["host"] !== undefined ? ["host"] : []),
      "date",
      ...(digestHeader !== undefined ? ["digest"] : []),
    ];
    const headerNames = (input.headerNames ?? defaultHeaderNames).map((h) => h.toLowerCase());

    const signingString = buildSigningString({
      method: input.method,
      path: input.path,
      headers,
      headerNames,
    });

    const cryptoKey = yield* importSigningKey(input.algorithm, input.key);
    const algoParam =
      input.algorithm === "hmac-sha256" ? { name: "HMAC" } : { name: "RSASSA-PKCS1-v1_5" };

    const sigBytes = yield* Effect.tryPromise({
      try: async () => {
        const sig = await globalThis.crypto.subtle.sign(
          algoParam,
          cryptoKey,
          toBytes(signingString),
        );
        return new Uint8Array(sig);
      },
      catch: (cause) =>
        new HttpSignatureError({
          message: `Failed to sign request with ${input.algorithm}`,
          cause,
        }),
    });

    const signatureB64 = encodeBase64(sigBytes);
    const signatureHeader = [
      `keyId="${input.keyId}"`,
      `algorithm="${input.algorithm}"`,
      `headers="${headerNames.join(" ")}"`,
      `signature="${signatureB64}"`,
    ].join(",");

    headers["signature"] = signatureHeader;

    return {
      signatureHeader,
      ...(digestHeader !== undefined ? { digestHeader } : {}),
      dateHeader,
      headers,
    };
  });

/**
 * Verifies an incoming HTTP request's `Signature` header (and `Digest` header if present).
 */
export const verifyHttpRequest = (
  input: VerifyHttpRequestInput,
): Effect.Effect<boolean, HttpSignatureError> =>
  Effect.gen(function* () {
    const normalized: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(input.headers)) {
      normalized[k.toLowerCase()] = v;
    }

    const rawSigHeader = normalized["signature"];
    if (!rawSigHeader) return false;

    const parsed = parseSignatureHeader(rawSigHeader);
    if (!parsed) return false;

    const algoLower = parsed.algorithm.toLowerCase();
    if (algoLower !== "rsa-sha256" && algoLower !== "hmac-sha256") {
      return false;
    }
    if (input.expectedAlgorithm && algoLower !== input.expectedAlgorithm) {
      return false;
    }

    // Verify Digest header if body is provided and either Digest header or signed "digest" is present
    const digestHeader = normalized["digest"];
    if (
      input.body !== undefined &&
      (digestHeader !== undefined || parsed.headers.includes("digest"))
    ) {
      if (!digestHeader) return false;
      const digestOk = yield* verifyDigestHeader(input.body, digestHeader);
      if (!digestOk) return false;
    }

    const signingString = buildSigningString({
      method: input.method,
      path: input.path,
      headers: normalized,
      headerNames: parsed.headers,
    });

    const cryptoKey = yield* importVerifyKey(algoLower, input.key);
    const algoParam =
      algoLower === "hmac-sha256" ? { name: "HMAC" } : { name: "RSASSA-PKCS1-v1_5" };
    const signatureBytes = decodeBase64(parsed.signature);

    return yield* Effect.tryPromise({
      try: () =>
        globalThis.crypto.subtle.verify(
          algoParam,
          cryptoKey,
          signatureBytes,
          toBytes(signingString),
        ),
      catch: (cause) =>
        new HttpSignatureError({
          message: `Failed to verify ${algoLower} signature`,
          cause,
        }),
    });
  });
