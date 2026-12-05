import {
  AuthService,
  type AuthServiceShape,
  type ForgeError,
  ForgeForbiddenError,
  ForgeService,
  type ForgeServiceShape,
  type PermissionLevel,
  type Repository,
  type User,
} from "@effect-forge/core";
import { Context, Effect, Layer, Option } from "effect";
import type { HttpServerRequest } from "effect/http";

export interface AuthPolicyShape {
  readonly requireAuthForWrites: boolean;
  readonly requireAuthForPrivateRepos: boolean;
}

export const defaultAuthPolicy: AuthPolicyShape = {
  requireAuthForWrites: false,
  requireAuthForPrivateRepos: true,
};

export class AuthPolicy extends Context.Service<AuthPolicy, AuthPolicyShape>()(
  "@effect-forge/http/AuthPolicy",
) {}

export const DefaultAuthPolicyLive: Layer.Layer<AuthPolicy> = Layer.succeed(
  AuthPolicy,
  defaultAuthPolicy,
);

export const StrictAuthPolicyLive: Layer.Layer<AuthPolicy> = Layer.succeed(AuthPolicy, {
  requireAuthForWrites: true,
  requireAuthForPrivateRepos: true,
});

export const makeAuthPolicyLayer = (policy: Partial<AuthPolicyShape>): Layer.Layer<AuthPolicy> =>
  Layer.succeed(AuthPolicy, {
    ...defaultAuthPolicy,
    ...policy,
  });

export interface ResolvedAuthContext {
  readonly auth: Option.Option<AuthServiceShape>;
  readonly policy: AuthPolicyShape;
  readonly forge?: Option.Option<ForgeServiceShape> | undefined;
}

export const resolveAuthContext: Effect.Effect<ResolvedAuthContext> = Effect.gen(function* () {
  const auth = yield* Effect.serviceOption(AuthService);
  const policy = Option.getOrElse(yield* Effect.serviceOption(AuthPolicy), () => defaultAuthPolicy);
  const forge = yield* Effect.serviceOption(ForgeService);
  return { auth, policy, forge };
});

export const getAuthorizationHeader = (
  req: HttpServerRequest.HttpServerRequest,
): string | undefined => req.headers["authorization"];

const resolveEffectiveAuth = (ctx?: ResolvedAuthContext): Effect.Effect<ResolvedAuthContext> =>
  ctx ? Effect.succeed(ctx) : resolveAuthContext;

/**
 * Authenticates the request if `AuthService` is provided in context.
 * When `required` is true, missing or invalid credentials fail with `ForgeUnauthorizedError`.
 * When `required` is false, missing credentials return `Option.none()`, while an explicitly
 * supplied invalid `Authorization` header still fails with `ForgeUnauthorizedError`.
 */
export const authenticateRequest = (
  req: HttpServerRequest.HttpServerRequest,
  required: boolean,
  ctx?: ResolvedAuthContext,
): Effect.Effect<Option.Option<User>, ForgeError> =>
  Effect.gen(function* () {
    const { auth } = yield* resolveEffectiveAuth(ctx);
    if (Option.isNone(auth)) {
      return Option.none<User>();
    }
    const authHeader = getAuthorizationHeader(req);
    if (!required && !authHeader) {
      return Option.none<User>();
    }
    const user = yield* auth.value.authenticate(authHeader);
    return Option.some(user);
  });

/**
 * Enforces write authentication according to `AuthPolicy.requireAuthForWrites`
 * when `AuthService` is provided in context.
 */
export const enforceWriteAuth = (
  req: HttpServerRequest.HttpServerRequest,
  ctx?: ResolvedAuthContext,
): Effect.Effect<Option.Option<User>, ForgeError> =>
  Effect.gen(function* () {
    const resolved = yield* resolveEffectiveAuth(ctx);
    return yield* authenticateRequest(req, resolved.policy.requireAuthForWrites, resolved);
  });

const ensureRepoAccess = (
  user: User,
  repo: Repository,
  required: PermissionLevel,
  ctx: ResolvedAuthContext,
): Effect.Effect<void, ForgeError> =>
  Effect.gen(function* () {
    if (user.isAdmin || user.username.toLowerCase() === repo.owner.toLowerCase()) {
      return;
    }
    if (ctx.forge && Option.isSome(ctx.forge)) {
      const allowed = yield* ctx.forge.value.checkRepoAccess(
        repo.owner,
        repo.name,
        user.username,
        required,
      );
      if (allowed) {
        return;
      }
    }
    return yield* new ForgeForbiddenError({
      message: `User "${user.username}" does not have ${required} access to private repository "${repo.owner}/${repo.name}"`,
    });
  });

/**
 * Enforces read authentication on private repositories according to
 * `AuthPolicy.requireAuthForPrivateRepos` when `AuthService` is provided in context.
 */
export const enforceRepoReadAuth = (
  req: HttpServerRequest.HttpServerRequest,
  repo: Repository,
  ctx?: ResolvedAuthContext,
): Effect.Effect<Option.Option<User>, ForgeError> =>
  Effect.gen(function* () {
    const resolved = yield* resolveEffectiveAuth(ctx);
    const mustAuth = repo.isPrivate && resolved.policy.requireAuthForPrivateRepos;
    const maybeUser = yield* authenticateRequest(req, mustAuth, resolved);
    if (mustAuth && Option.isSome(maybeUser)) {
      yield* ensureRepoAccess(maybeUser.value, repo, "read", resolved);
    }
    return maybeUser;
  });

/**
 * Enforces write authentication on repository write operations (including `git-receive-pack`)
 * according to `AuthPolicy` when `AuthService` is provided in context.
 */
export const enforceRepoWriteAuth = (
  req: HttpServerRequest.HttpServerRequest,
  repo: Repository,
  ctx?: ResolvedAuthContext,
): Effect.Effect<Option.Option<User>, ForgeError> =>
  Effect.gen(function* () {
    const resolved = yield* resolveEffectiveAuth(ctx);
    const mustAuth =
      resolved.policy.requireAuthForWrites ||
      (repo.isPrivate && resolved.policy.requireAuthForPrivateRepos);
    const maybeUser = yield* authenticateRequest(req, mustAuth, resolved);
    if (repo.isPrivate && resolved.policy.requireAuthForPrivateRepos && Option.isSome(maybeUser)) {
      yield* ensureRepoAccess(maybeUser.value, repo, "write", resolved);
    }
    return maybeUser;
  });
