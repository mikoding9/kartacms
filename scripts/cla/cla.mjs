// The CLA check (CLA.md, D-003, D-057), run by .github/workflows/cla.yml.
//
// It runs with a write token, on pull requests from anyone. It must never check
// out, import or run anything from the pull request, and what it posts must hold
// no text a contributor chose (a commit's author name, a branch name).

export const SENTENCE = "I have read the CLA Document and I hereby sign the CLA";
const RECHECK = "recheck";
const STATUS = "CLA signed";
const MARKER = "<!-- kartacms-cla -->";
const BRANCH = "cla-signatures";
const FILE = "signatures/cla.json";
const BOTS = new Set(["dependabot[bot]", "renovate[bot]", "github-actions[bot]"]);
// GitHub lists no more commits of a pull request than this.
const MAX_COMMITS = 250;

/**
 * Who must have signed: whoever opened the pull request, and the author of each
 * commit. The opener always counts, because anyone can write another person's
 * email address into a commit. `unlinked` are commits whose author GitHub cannot
 * match to an account, so nobody can sign for them.
 */
export function contributors(pull, commits, ownerId) {
  const people = new Map();
  const unlinked = [];
  const add = (user) => {
    const exempt = user.id === ownerId || (user.type === "Bot" && BOTS.has(user.login));
    if (!exempt) people.set(user.id, { id: user.id, login: user.login });
  };
  if (pull.user) add(pull.user);
  for (const commit of commits) {
    if (commit.author?.id) add(commit.author);
    else unlinked.push(commit.sha);
  }
  return { people: [...people.values()], unlinked };
}

export function commentBody({ passed, unsigned, unlinked, tooMany, noOpener, documentUrl }) {
  const parts = [MARKER];
  if (passed) {
    parts.push("Everyone who contributed to this pull request has signed the CLA. Thank you!");
    return parts.join("\n\n");
  }
  if (unsigned.length) {
    parts.push(
      `Thank you for contributing! Before this can be merged, please read the [Contributor License Agreement](${documentUrl}) and sign it by posting this sentence as a comment of its own:`,
      `> ${SENTENCE}`,
      `Still to sign: ${unsigned.map((p) => `@${p.login}`).join(", ")}. You sign once, for all your contributions.`,
    );
  }
  if (unlinked.length) {
    parts.push(
      `The author of these commits has no GitHub account that we can see: ${unlinked.map((sha) => sha.slice(0, 7)).join(", ")}. Add the commits' email address to your GitHub account, or change their author, then comment \`${RECHECK}\`.`,
    );
  }
  if (tooMany) {
    parts.push(
      `This pull request has more than ${MAX_COMMITS} commits, too many to check. Please squash or split it.`,
    );
  }
  if (noOpener) {
    parts.push(
      "The account that opened this pull request no longer exists, so nobody can sign for it.",
    );
  }
  return parts.join("\n\n");
}

async function readSignatures(github, repo) {
  const { data } = await github.rest.repos.getContent({ ...repo, path: FILE, ref: BRANCH });
  const content = JSON.parse(Buffer.from(data.content, "base64").toString("utf8"));
  if (!Array.isArray(content.signedContributors)) throw new Error(`${FILE} is not as expected`);
  return { content, sha: data.sha };
}

/** Adds one signature. Two people can sign at once, so a conflict reads the file again. */
async function sign(github, repo, signature) {
  for (let attempt = 1; ; attempt++) {
    const { content, sha } = await readSignatures(github, repo);
    if (content.signedContributors.some((s) => s.id === signature.id)) return;
    content.signedContributors.push(signature);
    try {
      await github.rest.repos.createOrUpdateFileContents({
        ...repo,
        path: FILE,
        branch: BRANCH,
        sha,
        message: `CLA signed by @${signature.name} in #${signature.pullRequestNo}`,
        content: Buffer.from(`${JSON.stringify(content, null, 2)}\n`).toString("base64"),
      });
      return;
    } catch (error) {
      if (error.status !== 409 || attempt === 5) throw error;
    }
  }
}

export async function run({ github, context, core }) {
  const { payload, repo } = context;
  const comment = payload.comment;
  const said = comment?.body.trim();
  if (comment && said !== SENTENCE && said !== RECHECK) return;

  const number = (payload.pull_request ?? payload.issue).number;
  const documentUrl = `${payload.repository.html_url}/blob/main/CLA.md`;
  const { data: pull } = await github.rest.pulls.get({ ...repo, pull_number: number });
  const setStatus = (state, description) =>
    github.rest.repos.createCommitStatus({
      ...repo,
      sha: pull.head.sha,
      context: STATUS,
      state,
      description,
      target_url: documentUrl,
    });
  // If anything below fails, the status stays pending and never reads as signed.
  await setStatus("pending", "Checking who has signed");

  const commits = await github.paginate(github.rest.pulls.listCommits, {
    ...repo,
    pull_number: number,
    per_page: 100,
  });
  const { people, unlinked } = contributors(pull, commits, payload.repository.owner.id);
  const tooMany = pull.commits > MAX_COMMITS;

  if (said === SENTENCE && people.some((p) => p.id === comment.user.id)) {
    await sign(github, repo, {
      name: comment.user.login,
      id: comment.user.id,
      comment_id: comment.id,
      created_at: comment.created_at,
      repoId: payload.repository.id,
      pullRequestNo: number,
    });
  }

  const { content } = await readSignatures(github, repo);
  const signed = new Set(content.signedContributors.map((s) => s.id));
  const unsigned = people.filter((p) => !signed.has(p.id));
  const noOpener = !pull.user;
  const passed = !unsigned.length && !unlinked.length && !tooMany && !noOpener;

  const comments = await github.paginate(github.rest.issues.listComments, {
    ...repo,
    issue_number: number,
    per_page: 100,
  });
  const ours = comments.find(
    (c) => c.user?.login === "github-actions[bot]" && c.body?.startsWith(MARKER),
  );
  const body = commentBody({ passed, unsigned, unlinked, tooMany, noOpener, documentUrl });
  if (ours && ours.body !== body) {
    await github.rest.issues.updateComment({ ...repo, comment_id: ours.id, body });
  } else if (!ours && !passed) {
    await github.rest.issues.createComment({ ...repo, issue_number: number, body });
  }

  await setStatus(
    passed ? "success" : "failure",
    passed ? "Everyone has signed the CLA" : "Not everyone has signed: see the comment",
  );
  core.info(
    `#${number}: ${people.length} to sign, ${unsigned.length} unsigned, ${unlinked.length} unlinked commits`,
  );
}
