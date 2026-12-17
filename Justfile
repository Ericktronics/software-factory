# Software factory. `just` lists every recipe.
# The repository to work on: `just target=~/Repos/my-project run request.txt`, or export FACTORY_TARGET.
target := env("FACTORY_TARGET", "")
export FACTORY_TARGET := target
demo_dir := env("HOME") / "factory-demo"
compose := "docker compose"

default:
    @just --list

# --- setup

# Install dependencies and build the agent image (Node 24+ and Docker needed)
setup:
    node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' || { echo "Node 24+ needed"; exit 1; }
    docker info > /dev/null
    npm ci
    node factory.ts build
    test -f .env || cp .env.example .env
    @echo "Set ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN in .env, then: just demo && just fake examples/demo.txt"

# Rebuild the agent image (after changing lib/ or agent/)
build:
    node factory.ts build

# Make a throwaway target repo in ~/factory-demo, with .factory/config.json committed
demo:
    test -d {{demo_dir}}/.git || { mkdir -p {{demo_dir}}/.factory && cd {{demo_dir}} && git init -q -b main \
      && echo "# Demo" > README.md && echo "Keep it simple." > CLAUDE.md \
      && echo '{"gates":["test -f README.md"]}' > .factory/config.json \
      && git add -A && git commit -qm base; }
    @echo "target: {{demo_dir}}   use: just target={{demo_dir}} fake examples/demo.txt"

# --- runs (all need a target)

# Have Claude draft .factory/config.json for the target. You review and commit it. --try runs the gates once
init *flags:
    node factory.ts init {{flags}}

# Validate a request file against the target's settings; starts nothing
check file:
    node factory.ts check {{file}}

# Free rehearsal with a scripted stand-in for Claude. No credential, no network
fake +files:
    node factory.ts run {{files}} --fake

# Real run. Uses your plan limits
run +files:
    node factory.ts run {{files}}

# Terminal UI
start:
    node factory.ts start

# Run whatever is dropped into inbox/
watch:
    node factory.ts watch

# --- after a run

# Tasks, locks and messages of a run: just status 20261216135050
status id:
    node factory.ts status {{id}}

# Make local branch factory/<id> in the run's target
collect id:
    node factory.ts collect {{id}}

# Push factory/<id> and open a pull request (needs gh auth login)
pr id:
    node factory.ts pr {{id}}

# Remove old run volumes and purge old runs from the database (days default: config.json)
clean days="":
    node factory.ts clean {{ if days == "" { "" } else { "--days " + days } }}

# --- factory itself

# Format check, types and unit tests
test:
    npm test

# Apply formatting
format:
    npm run format

# --- database (optional, runs do not use it yet; needs FACTORY_DB_PASSWORD in .env)

# Start Postgres and apply migrations
db-up:
    {{compose}} up -d --wait db
    {{compose}} run --rm migrate up

# Migration status
db-status:
    {{compose}} run --rm migrate status

# SQL shell
db-psql:
    {{compose}} exec db psql -U factory -d factory

# Stop Postgres, keep its data
db-down:
    {{compose}} down

# Stop Postgres and DELETE its data
db-reset:
    {{compose}} down -v
