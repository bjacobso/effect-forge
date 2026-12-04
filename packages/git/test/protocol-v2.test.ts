import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import {
  concatBytes,
  DELIM_PKT,
  encodePktLine,
  FLUSH_PKT,
  GitBackend,
  InMemoryGitObjectStoreLive,
  InMemoryGitRefStoreLive,
  parseGitProtocolHeader,
  parsePack,
  parsePktLines,
  PureTsGitBackendLive,
  ZERO_OID,
} from "../src/index.js";

const makeTestLayer = () =>
  PureTsGitBackendLive.pipe(
    Layer.provide(Layer.merge(InMemoryGitObjectStoreLive, InMemoryGitRefStoreLive)),
  );

const author = {
  name: "Ben",
  email: "ben@example.com",
  timestamp: 1733260800,
  timezone: "+0000",
};

const extractSidebandPack = (
  lines: ReadonlyArray<
    | { readonly _tag: "Flush" }
    | { readonly _tag: "Delim" }
    | { readonly _tag: "Data"; readonly raw: Uint8Array; readonly text: string }
  >,
): Uint8Array => {
  const packChunks: Array<Uint8Array> = [];
  let inPackfile = false;
  for (const line of lines) {
    if (line._tag === "Data") {
      if (!inPackfile) {
        if (line.text === "packfile\n") {
          inPackfile = true;
        }
        continue;
      }
      if (line.raw[0] === 1) {
        packChunks.push(line.raw.subarray(1));
      }
    }
  }
  return concatBytes(packChunks);
};

describe("Git Protocol v2", () => {
  it("parses Git-Protocol headers accurately", () => {
    expect(parseGitProtocolHeader(undefined)).toBe(1);
    expect(parseGitProtocolHeader("")).toBe(1);
    expect(parseGitProtocolHeader("version=1")).toBe(1);
    expect(parseGitProtocolHeader("version=2")).toBe(2);
    expect(parseGitProtocolHeader("foo=bar:version=2:baz=qux")).toBe(2);
  });

  it("advertises Protocol v2 capabilities for git-upload-pack while keeping v1 and receive-pack intact", async () => {
    const layer = makeTestLayer();
    const res = await Effect.runPromise(
      Effect.gen(function* () {
        const git = yield* GitBackend;
        yield* git.initRepo("r1", "main");
        yield* git.createCommit("r1", {
          ref: "refs/heads/main",
          files: { "README.md": "hello\n" },
          author,
          message: "init\n",
        });

        const v2Upload = yield* git.infoRefs("r1", "git-upload-pack", { protocolVersion: 2 });
        const v1Upload = yield* git.infoRefs("r1", "git-upload-pack");
        const receive = yield* git.infoRefs("r1", "git-receive-pack", { protocolVersion: 2 });

        const v2Lines = yield* parsePktLines(v2Upload.body);
        const v1Lines = yield* parsePktLines(v1Upload.body);
        const receiveLines = yield* parsePktLines(receive.body);

        return { v2Upload, v2Lines, v1Lines, receiveLines };
      }).pipe(Effect.provide(layer)),
    );

    expect(res.v2Upload.contentType).toBe("application/x-git-upload-pack-advertisement");
    const v2Texts = res.v2Lines.lines.filter((l) => l._tag === "Data").map((l) => l.text.trim());
    expect(v2Texts).toContain("# service=git-upload-pack");
    expect(v2Texts).toContain("version 2");
    expect(v2Texts).toContain("ls-refs=unborn");
    expect(v2Texts).toContain("fetch");
    expect(v2Texts).toContain("object-format=sha1");

    // v1 advertisement still lists refs directly with NUL capabilities
    const v1Texts = res.v1Lines.lines.filter((l) => l._tag === "Data").map((l) => l.text);
    expect(v1Texts.some((t) => t.includes("HEAD\0") && t.includes("side-band-64k"))).toBe(true);

    // receive-pack falls back to v1 advertisement even when protocolVersion: 2 is passed
    const recvTexts = res.receiveLines.lines.filter((l) => l._tag === "Data").map((l) => l.text);
    expect(recvTexts.some((t) => t.includes("report-status"))).toBe(true);
  });

  it("handles ls-refs with symrefs, ref-prefix, unborn HEAD, and peeled tags", async () => {
    const layer = makeTestLayer();
    const res = await Effect.runPromise(
      Effect.gen(function* () {
        const git = yield* GitBackend;
        yield* git.initRepo("empty", "main");

        // Unborn repo ls-refs
        const unbornReq = concatBytes([
          encodePktLine("command=ls-refs\n"),
          DELIM_PKT,
          encodePktLine("symrefs\n"),
          encodePktLine("unborn\n"),
          FLUSH_PKT,
        ]);
        const unbornResp = yield* git.uploadPack("empty", unbornReq, { protocolVersion: 2 });
        const unbornParsed = yield* parsePktLines(unbornResp.body);

        // Populated repo with branch + annotated tag
        yield* git.initRepo("repo", "main");
        const c1 = yield* git.createCommit("repo", {
          ref: "refs/heads/main",
          files: { "a.txt": "hello\n" },
          author,
          message: "first\n",
        });
        yield* git.updateRef("repo", "refs/heads/dev", ZERO_OID, c1);

        const tagPayload = new TextEncoder().encode(
          `object ${c1}\ntype commit\ntag v1.0.0\ntagger Ben <ben@example.com> 1733260800 +0000\n\nRelease v1.0.0\n`,
        );
        const tagOid = yield* git.putObject("repo", "tag", tagPayload);
        yield* git.updateRef("repo", "refs/tags/v1.0.0", ZERO_OID, tagOid);

        const fullReq = concatBytes([
          encodePktLine("command=ls-refs\n"),
          encodePktLine("agent=git/2.45.0\n"),
          DELIM_PKT,
          encodePktLine("peel\n"),
          encodePktLine("symrefs\n"),
          FLUSH_PKT,
        ]);
        const fullResp = yield* git.handleProtocolV2!("repo", "git-upload-pack", fullReq);
        const fullParsed = yield* parsePktLines(fullResp.body);

        const prefixReq = concatBytes([
          encodePktLine("command=ls-refs\n"),
          DELIM_PKT,
          encodePktLine("ref-prefix refs/tags/\n"),
          FLUSH_PKT,
        ]);
        const prefixResp = yield* git.uploadPack("repo", prefixReq, { protocolVersion: 2 });
        const prefixParsed = yield* parsePktLines(prefixResp.body);

        return { c1, tagOid, unbornParsed, fullParsed, prefixParsed };
      }).pipe(Effect.provide(layer)),
    );

    const unbornTexts = res.unbornParsed.lines
      .filter((l) => l._tag === "Data")
      .map((l) => l.text.trim());
    expect(unbornTexts).toEqual(["unborn HEAD symref-target:refs/heads/main"]);

    const fullTexts = res.fullParsed.lines
      .filter((l) => l._tag === "Data")
      .map((l) => l.text.trim());
    expect(fullTexts).toContain(`${res.c1} HEAD symref-target:refs/heads/main`);
    expect(fullTexts).toContain(`${res.c1} refs/heads/main`);
    expect(fullTexts).toContain(`${res.c1} refs/heads/dev`);
    expect(fullTexts).toContain(`${res.tagOid} refs/tags/v1.0.0 peeled:${res.c1}`);

    const prefixTexts = res.prefixParsed.lines
      .filter((l) => l._tag === "Data")
      .map((l) => l.text.trim());
    expect(prefixTexts).toEqual([`${res.tagOid} refs/tags/v1.0.0`]);
  });

  it("handles fetch with done, multi-round negotiation (NAK and ACK+ready), and unknown commands", async () => {
    const layer = makeTestLayer();
    const res = await Effect.runPromise(
      Effect.gen(function* () {
        const git = yield* GitBackend;
        yield* git.initRepo("r1", "main");
        const c1 = yield* git.createCommit("r1", {
          ref: "refs/heads/main",
          files: { "a.txt": "v1\n" },
          author,
          message: "c1\n",
        });
        const c2 = yield* git.createCommit("r1", {
          ref: "refs/heads/main",
          files: { "a.txt": "v2\n", "b.txt": "added\n" },
          author,
          message: "c2\n",
        });

        // 1. Single-round fetch with `done`
        const doneReq = concatBytes([
          encodePktLine("command=fetch\n"),
          DELIM_PKT,
          encodePktLine(`want ${c2}\n`),
          encodePktLine("done\n"),
          FLUSH_PKT,
        ]);
        const doneResp = yield* git.uploadPack("r1", doneReq, { protocolVersion: 2 });
        const doneParsed = yield* parsePktLines(doneResp.body);
        const donePack = extractSidebandPack(doneParsed.lines);
        const doneObjects = yield* parsePack(donePack);

        // 2. Multi-round negotiation with unknown have -> NAK
        const nakReq = concatBytes([
          encodePktLine("command=fetch\n"),
          DELIM_PKT,
          encodePktLine(`want ${c2}\n`),
          encodePktLine(`have ${"a".repeat(40)}\n`),
          FLUSH_PKT,
        ]);
        const nakResp = yield* git.uploadPack("r1", nakReq, { protocolVersion: 2 });
        const nakParsed = yield* parsePktLines(nakResp.body);

        // 3. Multi-round negotiation with common have c1 -> ACK c1 + ready + packfile (without c1)
        const ackReq = concatBytes([
          encodePktLine("command=fetch\n"),
          DELIM_PKT,
          encodePktLine(`want ${c2}\n`),
          encodePktLine(`have ${c1}\n`),
          FLUSH_PKT,
        ]);
        const ackResp = yield* git.uploadPack("r1", ackReq, { protocolVersion: 2 });
        const ackParsed = yield* parsePktLines(ackResp.body);
        const ackPack = extractSidebandPack(ackParsed.lines);
        const ackObjects = yield* parsePack(ackPack);

        // 4. Unknown command -> GitProtocolError
        const badReq = concatBytes([encodePktLine("command=bogus\n"), FLUSH_PKT]);
        const badResult = yield* git
          .uploadPack("r1", badReq, { protocolVersion: 2 })
          .pipe(Effect.result);

        return { c1, c2, doneObjects, nakParsed, ackParsed, ackObjects, badResult };
      }).pipe(Effect.provide(layer)),
    );

    expect(res.doneObjects.some((o) => o.oid === res.c2)).toBe(true);
    expect(res.doneObjects.some((o) => o.oid === res.c1)).toBe(true);

    const nakTexts = res.nakParsed.lines.filter((l) => l._tag === "Data").map((l) => l.text.trim());
    expect(nakTexts).toEqual(["acknowledgments", "NAK"]);

    const ackHeaderTexts = res.ackParsed.lines
      .slice(0, 3)
      .filter((l) => l._tag === "Data")
      .map((l) => l.text.trim());
    expect(ackHeaderTexts).toEqual(["acknowledgments", `ACK ${res.c1}`, "ready"]);
    expect(res.ackObjects.some((o) => o.oid === res.c2)).toBe(true);
    expect(res.ackObjects.some((o) => o.oid === res.c1)).toBe(false);

    expect(res.badResult._tag).toBe("Failure");
    if (res.badResult._tag === "Failure") {
      expect(res.badResult.failure._tag).toBe("GitProtocolError");
    }
  });
});
