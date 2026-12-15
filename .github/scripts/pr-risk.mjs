// Shared by pr-risk.yml. GitHub calls go through an injected client so this
// file can be exercised with plain node (node .github/scripts/pr-risk.test.mjs).

// Maintainers whose changes take the lighter review path. Everyone else needs
// a maintainer approval regardless of tier.
export const TRUSTED_AUTHORS = ["smakosh", "steebchen"];

export const LABELS = {
	high: {
		name: "risk: high",
		color: "d73a4a",
		description: "High-risk change; needs a maintainer approval",
	},
	medium: {
		name: "risk: medium",
		color: "fbca04",
		description: "Moderate-risk change",
	},
	low: { name: "risk: low", color: "0e8a16", description: "Low-risk change" },
};

export const RANK = { low: 0, medium: 1, high: 2 };

// Paths where a mistake costs money, data or access, regardless of size.
export const HIGH_PATHS = [
	/^packages\/db\/migrations\//,
	/^packages\/db\/src\/schema\.ts$/,
	/^apps\/api\/src\/auth\//,
	/^apps\/api\/src\/routes\/(payments|platform-webhooks|stripe)/,
	/^apps\/api\/src\/stripe\.ts$/,
	/^\.github\/workflows\//,
	/^\.github\/scripts\//,
];

export const MEDIUM_PATHS = [
	/^apps\/gateway\/src\//,
	/^apps\/api\/src\//,
	/^apps\/worker\/src\//,
	/^packages\/actions\/src\//,
	/^ee\/guardrails\/src\//,
];

export const GENERATED =
	/(^|\/)(pnpm-lock\.yaml|snapshot\.json)$|\.(png|jpe?g|webp|svg|csv)$/;

export const STATUS_CONTEXT = "risk-gate";

export const CODERABBIT_LOGIN = "coderabbitai[bot]";

export function isTrusted(login) {
	return TRUSTED_AUTHORS.includes(String(login ?? "").toLowerCase());
}

// CodeRabbit's walkthrough ends with "**Merge Risk:** **⚪ Minimal**",
// "🔵 Low", "🟡 Moderate", or a higher level.
export function parseCodeRabbitLevel(body) {
	const match = String(body ?? "").match(
		/\*\*Merge Risk:\*\*\s*\*\*[^A-Za-z]*([A-Za-z]+)/,
	);
	const level = match?.[1]?.toLowerCase() ?? "";
	if (!level) {
		return undefined;
	}
	if (["minimal", "low"].includes(level)) {
		return "low";
	}
	if (["moderate", "medium"].includes(level)) {
		return "medium";
	}
	return "high";
}

// files: [{ filename, previous_filename?, additions, deletions }]
export function classifyRisk({ files, codeRabbitLevel, author }) {
	// A rename out of a high-risk path still counts as touching it.
	const paths = files.flatMap((f) =>
		f.previous_filename ? [f.filename, f.previous_filename] : [f.filename],
	);
	const changedLines = files
		.filter((f) => !GENERATED.test(f.filename))
		.reduce((sum, f) => sum + f.additions + f.deletions, 0);

	let fromPaths = "low";
	if (paths.some((p) => HIGH_PATHS.some((re) => re.test(p)))) {
		fromPaths = "high";
	} else if (
		paths.some((p) => MEDIUM_PATHS.some((re) => re.test(p))) ||
		changedLines > 1000
	) {
		fromPaths = "medium";
	}

	// Outside authors never get the low tier: a docs-only PR from a fork still
	// gets a maintainer's eyes.
	const floor = isTrusted(author) ? "low" : "medium";
	const candidates = [fromPaths, codeRabbitLevel ?? "low", floor];
	const risk = candidates.reduce((a, b) => (RANK[a] >= RANK[b] ? a : b));

	return {
		risk,
		fromPaths,
		fromCodeRabbit: codeRabbitLevel,
		changedLines,
		paths,
	};
}

// Picks the maintainer to ask, rotating by PR number and never the author.
export function pickReviewer(number, author) {
	const candidates = TRUSTED_AUTHORS.filter(
		(r) => r !== String(author ?? "").toLowerCase(),
	);
	return candidates.length ? candidates[number % candidates.length] : undefined;
}

// Tier a label carries, if any. Labels are advisory: the gate recomputes risk
// from the files and CodeRabbit's rating and lets a label only raise the
// tier, so a missing, stale or removed label never lowers it.
export function labelRisk(labels) {
	return Object.entries(LABELS).find(([, l]) => labels.includes(l.name))?.[0];
}

// reviews: GitHub pull review objects in submission order. An approval counts
// only when it is a maintainer's latest review and it covers the current head
// commit; a push after approval needs a fresh look. Any maintainer's open
// "changes requested" blocks regardless of other approvals.
export function gateDecision({ risk, author, reviews, headSha }) {
	const high = risk === "high";
	const trusted = isTrusted(author);
	if (!high && trusted) {
		return {
			state: "success",
			description: `risk: ${risk}; no maintainer approval required`,
		};
	}

	const latest = new Map();
	for (const review of reviews) {
		const login = review.user?.login?.toLowerCase();
		if (!login || login === String(author).toLowerCase() || !isTrusted(login)) {
			continue;
		}
		if (
			!["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state)
		) {
			continue;
		}
		latest.set(login, review);
	}
	const why = high ? "risk: high" : "external author";
	const blocker = [...latest.values()].find(
		(r) => r.state === "CHANGES_REQUESTED",
	);
	if (blocker) {
		return {
			state: "failure",
			description: `${why}: ${blocker.user.login} requested changes`,
		};
	}
	const approver = [...latest.values()].find(
		(r) => r.state === "APPROVED" && r.commit_id === headSha,
	);
	if (approver) {
		return {
			state: "success",
			description: `${why}: approved at ${headSha.slice(0, 7)} by ${approver.user.login}`,
		};
	}
	return {
		state: "failure",
		description: `${why}: needs a maintainer approval of the latest commit`,
	};
}

// CodeRabbit's newest Merge Risk rating among the PR's comments. The gate
// reads it itself so that removing a risk label cannot lower the tier.
export function latestCodeRabbitLevel(comments) {
	const rated = comments
		.filter(
			(c) => c.user?.login === CODERABBIT_LOGIN && parseCodeRabbitLevel(c.body),
		)
		.sort(
			(a, b) =>
				Date.parse(a.updated_at ?? a.created_at ?? 0) -
				Date.parse(b.updated_at ?? b.created_at ?? 0),
		);
	return parseCodeRabbitLevel(rated.at(-1)?.body);
}

// Tier the gate enforces: files, author and CodeRabbit's rating set it, and a
// label can only raise it.
export function gateRisk({ files, author, codeRabbitLevel, labels }) {
	const computed = classifyRisk({ files, codeRabbitLevel, author }).risk;
	const fromLabel = labelRisk(labels);
	const risk =
		fromLabel && RANK[fromLabel] > RANK[computed] ? fromLabel : computed;
	return { risk, computed, fromLabel };
}

export function postGateStatus({
	github,
	owner,
	repo,
	sha,
	state,
	description,
	targetUrl,
}) {
	return github.rest.repos.createCommitStatus({
		owner,
		repo,
		sha,
		state,
		context: STATUS_CONTEXT,
		description: description.slice(0, 140),
		target_url: targetUrl,
	});
}

// Recomputes risk-gate for a PR and posts it on the head commit. Posts
// pending first, so a failure part-way never leaves an earlier success.
// github: an Octokit client (actions/github-script's `github`).
export async function publishGate({
	github,
	owner,
	repo,
	number,
	targetUrl,
	log = () => {},
}) {
	const { data: pr } = await github.rest.pulls.get({
		owner,
		repo,
		pull_number: number,
	});
	const sha = pr.head.sha;
	const post = (state, description) =>
		postGateStatus({
			github,
			owner,
			repo,
			sha,
			state,
			description,
			targetUrl,
		});
	await post("pending", "computing the risk tier");

	const list = (method, params) =>
		github.paginate(method, { owner, repo, per_page: 100, ...params });
	const [files, reviews, comments] = await Promise.all([
		list(github.rest.pulls.listFiles, { pull_number: number }),
		list(github.rest.pulls.listReviews, { pull_number: number }),
		list(github.rest.issues.listComments, { issue_number: number }),
	]);
	const author = pr.user.login;
	const codeRabbitLevel = latestCodeRabbitLevel(comments);
	const { risk, computed, fromLabel } = gateRisk({
		files,
		author,
		codeRabbitLevel,
		labels: pr.labels.map((l) => l.name),
	});
	const decision = gateDecision({ risk, author, reviews, headSha: sha });
	log(
		`${STATUS_CONTEXT} ${decision.state} @ ${sha} (computed: ${computed}, CodeRabbit: ${codeRabbitLevel ?? "none"}, label: ${fromLabel ?? "none"}): ${decision.description}`,
	);
	await post(decision.state, decision.description);
	return decision;
}
