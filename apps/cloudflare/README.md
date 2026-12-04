# `@effect-forge/cloudflare-app`

Cloudflare Workers + Durable Objects + R2 + D1 deployment for **effect-forge**, provisioned with [Alchemy](https://alchemy.run).

## Architecture

| Binding         | Cloudflare Resource                              | Role                                                                                  |
| --------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------- |
| `FORGE_DB`      | D1 Database (`effect-forge-db-<stage>`)          | Users, repositories, issues, pull requests, comments, access tokens, and webhooks     |
| `FORGE_OBJECTS` | R2 Bucket (`effect-forge-objects-<stage>`)       | Content-addressed Git objects, packfiles, LFS blobs, and release assets               |
| `REPO_DO`       | SQLite Durable Object (`RepoDurableObject`)      | Single-writer per-repo SQLite ref store with linearizable Compare-And-Swap semantics  |
| Worker          | `effect-forge` (`prod`) / `effect-forge-<stage>` | Stateless HTTP router for Forgejo-compatible `/api/v1` REST routes and Git Smart HTTP |

## Environment Variables

Set these environment variables before deploying:

| Variable                | Required | Description                                                                                         |
| ----------------------- | -------- | --------------------------------------------------------------------------------------------------- |
| `CLOUDFLARE_API_TOKEN`  | Yes      | Cloudflare API token with Workers, D1, R2, and Durable Objects permissions                          |
| `CLOUDFLARE_ACCOUNT_ID` | Yes      | Your Cloudflare Account ID                                                                          |
| `STAGE`                 | No       | Deployment stage name (defaults to `dev`; use `prod` for the unprefixed `effect-forge` worker name) |

## Deploying with Alchemy

From the monorepo root:

```bash
# Install dependencies and build workspace packages
pnpm install --frozen-lockfile
pnpm build

# Typecheck the Cloudflare Worker app
pnpm --filter @effect-forge/cloudflare-app typecheck

# Deploy to the default "dev" stage
export CLOUDFLARE_API_TOKEN="your-api-token"
export CLOUDFLARE_ACCOUNT_ID="your-account-id"
pnpm --filter @effect-forge/cloudflare-app deploy

# Or deploy to a specific stage (e.g. prod)
STAGE=prod pnpm --filter @effect-forge/cloudflare-app deploy
```

Alchemy will provision the D1 database, R2 bucket, SQLite Durable Object namespace, and Worker, then print the deployed Worker URL:

```text
Deployed effect-forge (dev): https://effect-forge-dev.<your-subdomain>.workers.dev
```

## Smoke Testing

Replace `FORGE_URL` with the URL printed by Alchemy:

```bash
export FORGE_URL="https://effect-forge-dev.<your-subdomain>.workers.dev"
```

### 1. REST API (`curl`)

```bash
# Create a user
curl -sS -X POST "$FORGE_URL/api/v1/users" \
  -H "content-type: application/json" \
  -d '{"username":"alice","email":"alice@example.com","displayName":"Alice"}' | jq

# Create a repository
curl -sS -X POST "$FORGE_URL/api/v1/users/alice/repos" \
  -H "content-type: application/json" \
  -d '{"name":"demo","description":"Deployed on Cloudflare","default_branch":"main"}' | jq

# List repositories for alice
curl -sS "$FORGE_URL/api/v1/users/alice/repos" | jq

# Open an issue
curl -sS -X POST "$FORGE_URL/api/v1/repos/alice/demo/issues" \
  -H "content-type: application/json" \
  -d '{"title":"Verify Cloudflare deployment","body":"Testing D1 + R2 + DO","author":"alice"}' | jq
```

### 2. Git Smart HTTP (`git clone` / `git push`)

```bash
# Clone the new empty repository over Smart HTTP
git clone "$FORGE_URL/alice/demo.git" /tmp/demo-cf
cd /tmp/demo-cf

# Create an initial commit and push to the Worker -> RepoDurableObject -> R2
echo "# effect-forge on Cloudflare" > README.md
git add README.md
git commit -m "Initial commit"
git branch -M main
git push -u origin main

# Verify cloning into a second directory retrieves the pushed commit
git clone "$FORGE_URL/alice/demo.git" /tmp/demo-cf-verify
cat /tmp/demo-cf-verify/README.md
```
