import { Context, Effect, Layer } from "effect";
import type { HttpServerRequest } from "effect/http";

export const SESSION_COOKIE_NAME = "ef_session";
const DEFAULT_SESSION_SECRET = "effect-forge-dev-session-secret";

export interface SessionConfig {
  readonly secret: string;
}

export class SessionSecret extends Context.Service<SessionSecret, SessionConfig>()(
  "@effect-forge/ui/SessionSecret",
) {}

export const makeSessionSecretLayer = (secret: string): Layer.Layer<SessionSecret> =>
  Layer.succeed(SessionSecret, { secret });

const textEncoder = new TextEncoder();

const toHex = (bytes: Uint8Array): string => {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
};

const constantTimeEqual = (a: string, b: string): boolean => {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
};

const signPayload = (payload: string, secret: string): Effect.Effect<string> =>
  Effect.promise(async () => {
    const key = await crypto.subtle.importKey(
      "raw",
      textEncoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const sig = await crypto.subtle.sign("HMAC", key, textEncoder.encode(payload));
    return toHex(new Uint8Array(sig));
  });

export const signSessionToken = (
  username: string,
  secret: string = DEFAULT_SESSION_SECRET,
): Effect.Effect<string> =>
  Effect.gen(function* () {
    const encoded = encodeURIComponent(username);
    const sig = yield* signPayload(encoded, secret);
    return `${encoded}.${sig}`;
  });

export const verifySessionToken = (
  token: string,
  secret: string = DEFAULT_SESSION_SECRET,
): Effect.Effect<string | null> =>
  Effect.gen(function* () {
    const dotIndex = token.lastIndexOf(".");
    if (dotIndex <= 0 || dotIndex >= token.length - 1) return null;
    const encoded = token.slice(0, dotIndex);
    const providedSig = token.slice(dotIndex + 1);
    const expectedSig = yield* signPayload(encoded, secret);
    if (!constantTimeEqual(providedSig, expectedSig)) return null;
    try {
      const username = decodeURIComponent(encoded);
      return username.length > 0 ? username : null;
    } catch {
      return null;
    }
  });

export const parseCookies = (cookieHeader: string | undefined): Record<string, string> => {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;
  for (const part of cookieHeader.split(";")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0) continue;
    const name = part.slice(0, eqIdx).trim();
    const value = part.slice(eqIdx + 1).trim();
    if (name.length > 0) {
      result[name] = value;
    }
  }
  return result;
};

export const createSessionCookie = (
  username: string,
  secret: string = DEFAULT_SESSION_SECRET,
): Effect.Effect<string> =>
  signSessionToken(username, secret).pipe(
    Effect.map((token) => `${SESSION_COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Lax`),
  );

export const clearSessionCookie = (): string =>
  `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;

export const verifySessionCookie = (
  cookieHeader: string | undefined,
  secret: string = DEFAULT_SESSION_SECRET,
): Effect.Effect<string | null> => {
  const cookies = parseCookies(cookieHeader);
  const raw = cookies[SESSION_COOKIE_NAME];
  if (!raw) return Effect.succeed(null);
  return verifySessionToken(raw, secret);
};

export const readSessionUsername = (
  req: HttpServerRequest.HttpServerRequest,
  secret: string = DEFAULT_SESSION_SECRET,
): Effect.Effect<string | null> => {
  const cookieHeader = req.headers["cookie"];
  return verifySessionCookie(cookieHeader, secret);
};

export const resolveSessionSecret: Effect.Effect<string> = Effect.serviceOption(SessionSecret).pipe(
  Effect.map((opt) => (opt._tag === "Some" ? opt.value.secret : DEFAULT_SESSION_SECRET)),
);
