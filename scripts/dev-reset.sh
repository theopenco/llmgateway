#!/usr/bin/env bash
set -euo pipefail

usage() {
	cat <<'EOF'
Stop this worktree's local stack: dev servers on its ports and its own compose
project. Never stashes, resets or cleans; never touches other worktrees'
servers or containers.

Usage: scripts/dev-reset.sh [--volumes] [--worktrees] [--main] [--default] [--dry-run]
  --volumes    also delete this project's volumes (down -v: local Postgres/Redis data)
  --worktrees  remove other worktrees whose PR is merged and whose tree is clean
  --main       check out main in the root checkout and pull --ff-only (root must be clean)
  --default    allow acting on the shared default stack when STACK_SUFFIX is unset
  --dry-run    print what would run
EOF
}

volumes=0
worktrees=0
main=0
allow_default=0
dry_run=0

for arg in "$@"; do
	case "$arg" in
	--volumes) volumes=1 ;;
	--worktrees) worktrees=1 ;;
	--main) main=1 ;;
	--default) allow_default=1 ;;
	--dry-run) dry_run=1 ;;
	-h | --help)
		usage
		exit 0
		;;
	*)
		echo "unknown flag: $arg" >&2
		exit 2
		;;
	esac
done

run() {
	if [ "$dry_run" -eq 1 ]; then
		printf '[dry-run]'
		printf ' %q' "$@"
		printf '\n'
	else
		"$@"
	fi
}

tree="$(git rev-parse --show-toplevel)"
root="$(cd "$(git rev-parse --git-common-dir)/.." && pwd -P)"
cd "$tree"

if [ -f .envrc ]; then
	set -a
	# shellcheck source=/dev/null
	. ./.envrc
	set +a
fi

suffix="${STACK_SUFFIX:-}"
if [ -z "$suffix" ] && [ "$allow_default" -ne 1 ]; then
	echo "STACK_SUFFIX is unset: this is the shared default stack. Pass --default to act on it." >&2
	exit 1
fi
project="llmgateway${suffix}"

ports=(
	"${GATEWAY_PORT:-4001}"
	"${METRICS_PORT:-9090}"
	"${API_PORT:-4002}"
	"${UI_PORT:-3002}"
	"${PLAYGROUND_PORT:-3003}"
	"${CODE_PORT:-3004}"
	"${DOCS_PORT:-3005}"
	"${ADMIN_PORT:-3006}"
	"${AIRSIDE_PORT:-3007}"
)

tree_real="$(pwd -P)"

real_path() {
	(cd "$1" 2>/dev/null && pwd -P) || printf '%s\n' "$1"
}

worktree_paths=()
while IFS= read -r line; do
	case "$line" in
	"worktree "*) worktree_paths+=("$(real_path "${line#worktree }")") ;;
	esac
done < <(git worktree list --porcelain)

owning_tree() {
	local best="" p
	for p in "${worktree_paths[@]}"; do
		case "$1" in
		"$p" | "$p"/*)
			if [ "${#p}" -gt "${#best}" ]; then
				best="$p"
			fi
			;;
		esac
	done
	printf '%s\n' "$best"
}

if ! command -v lsof >/dev/null 2>&1; then
	echo "lsof not found: cannot find this worktree's servers. Install lsof and rerun." >&2
	exit 1
fi

stopped=" "
for port in "${ports[@]}"; do
	for pid in $(lsof -nP -iTCP:"$port" -sTCP:LISTEN -t 2>/dev/null || true); do
		cwd="$(lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -n 1 || true)"
		if [ -n "$cwd" ] && [ "$(owning_tree "$cwd")" = "$tree_real" ]; then
			echo "stopping pid $pid on :$port ($cwd)"
			run kill "$pid" || echo "could not stop pid $pid"
			stopped+="$pid "
		else
			echo "skipping pid $pid on :$port: cwd ${cwd:-unknown} is outside this worktree"
		fi
	done
done

worker_dir="$tree_real/apps/worker"
pid=""
while IFS= read -r line; do
	case "$line" in
	p*) pid="${line#p}" ;;
	n*)
		if [ "${line#n}" = "$worker_dir" ] && [[ "$stopped" != *" $pid "* ]]; then
			echo "stopping worker pid $pid ($worker_dir)"
			run kill "$pid" || echo "could not stop pid $pid"
			stopped+="$pid "
		fi
		;;
	esac
done < <(lsof -a -c node -d cwd -Fpn 2>/dev/null || true)

if ! owners="$(docker ps -a --filter "label=com.docker.compose.project=$project" --format '{{.Label "com.docker.compose.project.working_dir"}}')"; then
	echo "docker ps failed: cannot tell which worktree owns $project; leaving it running" >&2
	exit 1
fi
while IFS= read -r dir; do
	if [ -n "$dir" ] && [ "$(real_path "$dir")" != "$tree_real" ]; then
		echo "compose project $project was started from $dir, not this worktree; leaving it running" >&2
		exit 1
	fi
done < <(printf '%s\n' "$owners" | sort -u)

down=(docker compose -p "$project" down)
if [ "$volumes" -eq 1 ]; then
	down+=(-v)
fi
echo "compose project: $project"
run "${down[@]}"

if [ "$worktrees" -eq 1 ]; then
	if ! command -v gh >/dev/null 2>&1; then
		echo "gh not found: cannot tell which worktree PRs are merged; skipping --worktrees" >&2
	else
		process_cwds="$(lsof -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' || true)"
		path=""
		branch=""
		while IFS= read -r line; do
			case "$line" in
			"worktree "*) path="$(real_path "${line#worktree }")" ;;
			"branch refs/heads/"*) branch="${line#branch refs/heads/}" ;;
			"")
				if [ -n "$path" ] && [ -n "$branch" ] && [ "$path" != "$root" ] && [ "$path" != "$tree_real" ]; then
					merged="$(gh pr list --head "$branch" --state merged --json number --jq 'length' 2>/dev/null || echo 0)"
					busy=0
					while IFS= read -r pcwd; do
						if [ -n "$pcwd" ] && [ "$(owning_tree "$pcwd")" = "$path" ]; then
							busy=1
							break
						fi
					done <<<"$process_cwds"
					if [ "$merged" = "0" ]; then
						echo "keeping $path ($branch): no merged PR"
					elif [ "$busy" -eq 1 ]; then
						echo "keeping $path ($branch): processes are running in it"
					elif [ -n "$(git -C "$path" status --porcelain)" ]; then
						echo "keeping $path ($branch): uncommitted changes"
					else
						echo "removing $path ($branch): PR merged, tree clean"
						run git worktree remove "$path" || echo "could not remove $path; left as is"
					fi
				fi
				path=""
				branch=""
				;;
			esac
		done < <(
			git worktree list --porcelain
			echo
		)
	fi
fi

if [ "$main" -eq 1 ]; then
	if [ -n "$(git -C "$root" status --porcelain)" ]; then
		echo "root checkout $root has uncommitted changes; not switching to main" >&2
		exit 1
	fi
	run git -C "$root" checkout main
	run git -C "$root" pull --ff-only
fi
