import {
  InMemoryGitObjectStoreLive,
  InMemoryGitRefStoreLive,
  PureTsGitBackendLive,
} from "@effect-forge/git";
import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import {
  BlobStore,
  ForgeService,
  ForgeServiceLive,
  InMemoryBlobStoreLive,
  InMemoryMetadataStoreLive,
  InMemoryMultiTenantStoreLive,
  NoopWebhookDispatcherLive,
} from "../src/index.js";

const makeTestLayer = () => {
  const metadata = InMemoryMetadataStoreLive;
  const blobs = InMemoryBlobStoreLive;
  const multiTenant = InMemoryMultiTenantStoreLive;
  const git = PureTsGitBackendLive.pipe(
    Layer.provide(Layer.merge(InMemoryGitObjectStoreLive, InMemoryGitRefStoreLive)),
  );
  const forge = ForgeServiceLive.pipe(
    Layer.provide(Layer.mergeAll(metadata, git, NoopWebhookDispatcherLive, multiTenant, blobs)),
  );
  return Layer.merge(forge, blobs);
};

describe("@effect-forge/core multi-tenant domain (orgs, teams, RBAC, releases)", () => {
  it("manages organizations, teams, team members, and org-scoped RBAC", async () => {
    const layer = makeTestLayer();
    const res = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const forge = yield* ForgeService;

          yield* forge.createUser({ username: "alice", email: "alice@example.com" });
          yield* forge.createUser({ username: "bob", email: "bob@example.com" });
          yield* forge.createUser({
            username: "root",
            email: "root@example.com",
            isAdmin: true,
          });

          const org = yield* forge.createOrg({
            name: "acme",
            displayName: "Acme Corp",
            description: "Engineering org",
          });
          const dupOrg = yield* Effect.exit(forge.createOrg({ name: "ACME" }));
          const fetchedOrg = yield* forge.getOrg("acme");
          const allOrgs = yield* forge.listOrgs();

          const devs = yield* forge.createTeam("acme", {
            name: "developers",
            permission: "write",
          });
          const viewers = yield* forge.createTeam("acme", {
            name: "viewers",
            permission: "read",
          });
          const updatedDevs = yield* forge.addTeamMember("acme", "developers", "alice");
          yield* forge.addTeamMember("acme", "viewers", "bob");
          const teams = yield* forge.listTeams("acme");

          yield* forge.createRepo({
            owner: "acme",
            name: "secret-app",
            isPrivate: true,
            autoInit: true,
          });

          const anonRead = yield* forge.checkRepoAccess("acme", "secret-app", undefined, "read");
          const bobRead = yield* forge.checkRepoAccess("acme", "secret-app", "bob", "read");
          const bobWrite = yield* forge.checkRepoAccess("acme", "secret-app", "bob", "write");
          const aliceWrite = yield* forge.checkRepoAccess("acme", "secret-app", "alice", "write");
          const aliceAdmin = yield* forge.checkRepoAccess("acme", "secret-app", "alice", "admin");
          const rootAdmin = yield* forge.checkRepoAccess("acme", "secret-app", "root", "admin");

          return {
            org,
            dupOrg,
            fetchedOrg,
            allOrgs,
            devs,
            viewers,
            updatedDevs,
            teams,
            anonRead,
            bobRead,
            bobWrite,
            aliceWrite,
            aliceAdmin,
            rootAdmin,
          };
        }),
        layer,
      ),
    );

    expect(res.org.name).toBe("acme");
    expect(res.dupOrg._tag).toBe("Failure");
    expect(res.fetchedOrg.displayName).toBe("Acme Corp");
    expect(res.allOrgs).toHaveLength(1);
    expect(res.teams).toHaveLength(2);
    expect(res.updatedDevs.members).toEqual(["alice"]);
    expect(res.anonRead).toBe(false);
    expect(res.bobRead).toBe(true);
    expect(res.bobWrite).toBe(false);
    expect(res.aliceWrite).toBe(true);
    expect(res.aliceAdmin).toBe(false);
    expect(res.rootAdmin).toBe(true);
  });

  it("manages direct repo collaborators and public vs private access checks", async () => {
    const layer = makeTestLayer();
    const res = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const forge = yield* ForgeService;

          yield* forge.createUser({ username: "ben", email: "ben@example.com" });
          yield* forge.createUser({ username: "carol", email: "carol@example.com" });
          yield* forge.createRepo({ owner: "ben", name: "public-lib", isPrivate: false });
          yield* forge.createRepo({ owner: "ben", name: "private-lib", isPrivate: true });

          const pubAnonRead = yield* forge.checkRepoAccess("ben", "public-lib", undefined, "read");
          const pubAnonWrite = yield* forge.checkRepoAccess(
            "ben",
            "public-lib",
            undefined,
            "write",
          );
          const privCarolBefore = yield* forge.checkRepoAccess(
            "ben",
            "private-lib",
            "carol",
            "read",
          );

          yield* forge.addCollaborator("ben", "private-lib", "carol", "read");
          const privCarolRead = yield* forge.checkRepoAccess("ben", "private-lib", "carol", "read");
          const privCarolWrite = yield* forge.checkRepoAccess(
            "ben",
            "private-lib",
            "carol",
            "write",
          );

          // Upgrade collaborator permission to admin
          yield* forge.addCollaborator("ben", "private-lib", "carol", "admin");
          const privCarolAdmin = yield* forge.checkRepoAccess(
            "ben",
            "private-lib",
            "carol",
            "admin",
          );
          const ownerAdmin = yield* forge.checkRepoAccess("ben", "private-lib", "ben", "admin");
          const collaborators = yield* forge.listCollaborators("ben", "private-lib");

          return {
            pubAnonRead,
            pubAnonWrite,
            privCarolBefore,
            privCarolRead,
            privCarolWrite,
            privCarolAdmin,
            ownerAdmin,
            collaborators,
          };
        }),
        layer,
      ),
    );

    expect(res.pubAnonRead).toBe(true);
    expect(res.pubAnonWrite).toBe(false);
    expect(res.privCarolBefore).toBe(false);
    expect(res.privCarolRead).toBe(true);
    expect(res.privCarolWrite).toBe(false);
    expect(res.privCarolAdmin).toBe(true);
    expect(res.ownerAdmin).toBe(true);
    expect(res.collaborators).toHaveLength(1);
    expect(res.collaborators[0]?.permission).toBe("admin");
  });

  it("creates releases and uploads/downloads release assets via BlobStore", async () => {
    const layer = makeTestLayer();
    const payload = new TextEncoder().encode("binary-release-bundle-v1.0.0");

    const res = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const forge = yield* ForgeService;
          const blobs = yield* BlobStore;

          yield* forge.createUser({ username: "ben", email: "ben@example.com" });
          yield* forge.createRepo({ owner: "ben", name: "cli", autoInit: true });

          const release = yield* forge.createRelease("ben", "cli", {
            tagName: "v1.0.0",
            title: "Initial Release",
            body: "First stable release!",
            draft: false,
            prerelease: false,
            authorUsername: "ben",
          });

          const dupRelease = yield* Effect.exit(
            forge.createRelease("ben", "cli", {
              tagName: "v1.0.0",
              title: "Duplicate",
              authorUsername: "ben",
            }),
          );

          const asset = yield* forge.uploadReleaseAsset("ben", "cli", release.id, {
            name: "cli-darwin-arm64.tar.gz",
            contentType: "application/gzip",
            data: payload,
          });

          const storedInBlobStore = yield* blobs.get(asset.blobKey);
          const downloaded = yield* forge.downloadReleaseAsset(
            "ben",
            "cli",
            release.id,
            "cli-darwin-arm64.tar.gz",
          );
          const missingAsset = yield* Effect.exit(
            forge.downloadReleaseAsset("ben", "cli", release.id, "nope.bin"),
          );
          const releases = yield* forge.listReleases("ben", "cli");

          return {
            release,
            dupRelease,
            asset,
            storedInBlobStore,
            downloaded,
            missingAsset,
            releases,
          };
        }),
        layer,
      ),
    );

    expect(res.release.tagName).toBe("v1.0.0");
    expect(res.dupRelease._tag).toBe("Failure");
    expect(res.asset.size).toBe(payload.byteLength);
    expect(res.asset.contentType).toBe("application/gzip");
    expect(res.storedInBlobStore?.data).toEqual(payload);
    expect(new TextDecoder().decode(res.downloaded.data)).toBe("binary-release-bundle-v1.0.0");
    expect(res.downloaded.asset.name).toBe("cli-darwin-arm64.tar.gz");
    expect(res.missingAsset._tag).toBe("Failure");
    expect(res.releases).toHaveLength(1);
    expect(res.releases[0]?.assets).toHaveLength(1);
  });
});
