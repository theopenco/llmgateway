# Where the isolated stack lives. Nothing here touches the default ports.
# In a checkout with this package only, PARITY_WORKTREE names the one with the built TypeScript.
export WT="${PARITY_WORKTREE:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)}"
export BENCH_ROOT="${PARITY_SCRATCH:-$WT/.context/blood}"
export PGPORT_BENCH=6332
export REDIS_HOST=127.0.0.1
export REDIS_PORT=15379
export STORAGE_REDIS_HOST=127.0.0.1
export STORAGE_REDIS_PORT=15479
export DATABASE_URL=postgres://postgres:pw@127.0.0.1:6332/${PARITY_DATABASE:-db}
export TEST_DATABASE_URL=postgres://postgres:pw@127.0.0.1:6332/test
export PATH="$HOME/.blood/bin:/opt/homebrew/opt/postgresql@15/bin:$PATH"
