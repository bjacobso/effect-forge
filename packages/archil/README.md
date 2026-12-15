# @effect-forge/archil

Archil persistent POSIX disk and microVM execution integration for **effect-forge**.

100% **Cloudflare Workers + Node** compatible — uses standard Web APIs and Effect v4 `effect/http` `HttpClient` with zero Node-only imports in `src/`.

## Features

- **`ArchilClient`** (`Context.Service`): Typed Effect service for Archil disks (`createDisk`, `getDisk`, `listDisks`, `deleteDisk`, `fork`, `exec`, `readFile`, `readTextFile`, `writeFile`, `listFiles`, `deleteFile`).
- **`makeArchilClientLayer(config)`**: Talks directly to Archil's Control Plane REST API (`/api/disks`, `/api/disks/{id}/branches`, `/api/disks/{id}/exec`) and S3-compatible object gateway (`s3.<region>.prod.archil.com`) using `Authorization: Bearer $ARCHIL_API_KEY`.
- **`makeMockArchilClientLayer(options?)`**: In-memory mock with true Copy-on-Write `fork()`, binary-safe file operations, a built-in POSIX-like shell interpreter, and a pluggable `execHandler` for zero-credential local runs and tests.
- **`makeArchilStepRunnerLayer(options?)`**: CI `StepRunner` for `@effect-forge/actions` with per-job CoW forked disks, `actions/checkout` hydration, and microVM `exec()`.
- **`makeArchilAgentRunner` / `makeArchilAgentRunnerLayer`**: Persistent Coding Agent runner maintaining one CoW-forked Archil disk per session across turns, with an Effect AI `Toolkit` (`list_files`, `read_file`, `write_file`, `exec`, `commit_changes`, `list_checks`, `open_change`) and instant CoW session disk forking.

## Environment Variables

- `ARCHIL_API_KEY`: Account API key from the Archil console.
- `ARCHIL_REGION`: Target region (`aws-us-east-1` default, `aws-us-west-2`, `aws-eu-west-1`, `gcp-us-central1`).
- `ARCHIL_MOCK=1`: Opt into the in-memory CoW mock client when no `ARCHIL_API_KEY` is configured.
