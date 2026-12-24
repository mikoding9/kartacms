import assert from "node:assert/strict";
import { test } from "node:test";
import { run, SENTENCE } from "./cla.mjs";

const OWNER = { id: 1, login: "owner", type: "User" };
const ANN = { id: 2, login: "ann", type: "User" };
const BEN = { id: 3, login: "ben", type: "User" };
const DEPENDABOT = { id: 4, login: "dependabot[bot]", type: "Bot" };
const US = { id: 5, login: "github-actions[bot]", type: "Bot" };

/** A stand-in for GitHub that keeps the state the check reads and writes. */
function world({ opener = ANN, authors = [opener], signed = [], comments = [], ...options } = {}) {
  const state = { statuses: [], comments: [...comments], signed: [...signed], version: 0 };
  let conflicts = options.conflicts ?? 0;
  const commits = authors.map((author, i) => ({ sha: `${i}`.repeat(40), author }));
  const rest = {
    pulls: {
      get: async () => ({
        data: {
          user: opener,
          head: { sha: "head" },
          commits: options.count ?? commits.length,
        },
      }),
      listCommits: async () => commits,
    },
    issues: {
      listComments: async () => state.comments,
      createComment: async ({ body }) => state.comments.push({ id: 100, user: US, body }),
      updateComment: async ({ comment_id, body }) => {
        state.comments.find((c) => c.id === comment_id).body = body;
      },
    },
    repos: {
      createCommitStatus: async ({ sha, state: value }) => {
        assert.equal(sha, "head");
        state.statuses.push(value);
      },
      getContent: async ({ ref }) => {
        assert.equal(ref, "cla-signatures");
        if (options.unreadable) throw new Error("unreadable");
        const json = JSON.stringify({ signedContributors: state.signed });
        return {
          data: { content: Buffer.from(json).toString("base64"), sha: `${state.version}` },
        };
      },
      createOrUpdateFileContents: async ({ branch, sha, content }) => {
        assert.equal(branch, "cla-signatures");
        if (conflicts-- > 0) {
          // Someone else's signature got in first.
          state.signed.push({ id: 900 + conflicts });
          state.version++;
        }
        if (sha !== `${state.version}`) throw Object.assign(new Error("conflict"), { status: 409 });
        state.signed = JSON.parse(Buffer.from(content, "base64")).signedContributors;
        state.version++;
      },
    },
  };
  const github = { rest, paginate: (method, args) => method(args) };
  const repository = { id: 7, html_url: "https://github.com/o/r", owner: OWNER };
  const go = (payload) =>
    run({
      github,
      core: { info() {} },
      context: { repo: { owner: "o", repo: "r" }, payload: { repository, ...payload } },
    });
  return {
    state,
    push: () => go({ pull_request: { number: 9 } }),
    say: (user, body) =>
      go({ issue: { number: 9 }, comment: { id: 50, user, body, created_at: "2026-12-24" } }),
  };
}
const last = (w) => w.state.statuses.at(-1);

test("the owner and the known bots need no signature, and get no comment", async () => {
  for (const opener of [OWNER, DEPENDABOT]) {
    const w = world({ opener });
    await w.push();
    assert.equal(last(w), "success");
    assert.equal(w.state.comments.length, 0);
  }
});

test("a new contributor is asked, signs, and passes, with one comment throughout", async () => {
  const w = world();
  await w.push();
  await w.push();
  assert.equal(last(w), "failure");
  assert.equal(w.state.comments.length, 1);
  assert.match(w.state.comments[0].body, /@ann/);

  await w.say(ANN, `${SENTENCE}\r\n`);
  assert.equal(last(w), "success");
  assert.equal(w.state.comments.length, 1);
  assert.match(w.state.comments[0].body, /has signed/);
  assert.deepEqual(w.state.signed, [
    {
      name: "ann",
      id: 2,
      comment_id: 50,
      created_at: "2026-12-24",
      repoId: 7,
      pullRequestNo: 9,
    },
  ]);
});

test("a signature is by account id, so it outlives a renamed account", async () => {
  const w = world({ signed: [{ id: 2, name: "old-name" }] });
  await w.push();
  assert.equal(last(w), "success");
  const taken = world({ signed: [{ id: 99, name: "ann" }] });
  await taken.push();
  assert.equal(last(taken), "failure");
});

test("nobody can sign for someone else", async () => {
  const w = world();
  await w.say(BEN, SENTENCE);
  assert.equal(last(w), "failure");
  assert.deepEqual(w.state.signed, []);
});

test("every commit author must sign", async () => {
  const w = world({ authors: [ANN, BEN] });
  await w.say(ANN, SENTENCE);
  assert.equal(last(w), "failure");
  await w.say(BEN, SENTENCE);
  assert.equal(last(w), "success");
});

test("commits under the owner's or a bot's name don't exempt whoever opened it", async () => {
  const w = world({ opener: ANN, authors: [OWNER, DEPENDABOT] });
  await w.push();
  assert.equal(last(w), "failure");
});

test("a user is not exempt for having a bot's name", async () => {
  const w = world({ opener: { ...DEPENDABOT, type: "User" } });
  await w.push();
  assert.equal(last(w), "failure");
});

test("a commit without an account fails, even if the opener signed", async () => {
  // GitHub gives null, or an empty object for some malformed authors.
  for (const author of [null, {}]) {
    const w = world({ authors: [ANN, author], signed: [{ id: 2 }] });
    await w.push();
    assert.equal(last(w), "failure");
    assert.match(w.state.comments[0].body, /1111111/);
  }
});

test("a deleted opener and too many commits fail", async () => {
  const ghost = world({ opener: null, authors: [OWNER] });
  await ghost.push();
  assert.equal(last(ghost), "failure");
  assert.match(ghost.state.comments[0].body, /no longer exists/);
  const big = world({ opener: OWNER, count: 251 });
  await big.push();
  assert.equal(last(big), "failure");
});

test("any other comment does nothing; recheck checks without signing", async () => {
  const w = world();
  await w.say(ANN, `> ${SENTENCE}\n\nWhat does this mean?`);
  assert.deepEqual(w.state.statuses, []);
  await w.say(ANN, "recheck");
  assert.equal(last(w), "failure");
  assert.deepEqual(w.state.signed, []);
});

test("someone else's comment with our marker is left alone", async () => {
  const w = world({ comments: [{ id: 60, user: ANN, body: "<!-- kartacms-cla --> hello" }] });
  await w.push();
  assert.equal(w.state.comments.length, 2);
  assert.match(w.state.comments[0].body, /hello/);
});

test("two people signing at once both count", async () => {
  const w = world({ conflicts: 2 });
  await w.say(ANN, SENTENCE);
  assert.equal(last(w), "success");
  assert.equal(w.state.signed.length, 3);
});

test("if the signatures can't be read, the run fails and the status stays pending", async () => {
  const w = world({ opener: OWNER, unreadable: true });
  await assert.rejects(w.push());
  assert.equal(last(w), "pending");
});
