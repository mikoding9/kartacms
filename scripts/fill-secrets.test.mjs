// Run with `node --test scripts/fill-secrets.test.mjs`. Docker is a stub: no container runs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const root = join(import.meta.dirname, "..");
const example = readFileSync(join(root, ".env.example"), "utf8");
const made = [];
after(() => {
  for (const dir of made) rmSync(dir, { recursive: true });
});

/** A folder like an installation's, whose `docker` knows only these volumes. */
function installation(env, { volumes = [], docker = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "fill-secrets-"));
  made.push(dir);
  mkdirSync(join(dir, "scripts"));
  mkdirSync(join(dir, "bin"));
  copyFileSync(join(root, "scripts/fill-secrets.sh"), join(dir, "scripts/fill-secrets.sh"));
  if (env !== null) writeFileSync(join(dir, ".env"), env, { mode: 0o644 });
  const stub = docker
    ? `case "$1" in compose) echo "name: shop"; echo "services: {}" ;; volume) printf '%s\\n' ${volumes.join(" ")} ;; esac`
    : "exit 1";
  writeFileSync(join(dir, "bin/docker"), `#!/bin/sh\n${stub}\n`);
  chmodSync(join(dir, "bin/docker"), 0o755);
  return {
    read: () => readFileSync(join(dir, ".env"), "utf8"),
    mode: () => statSync(join(dir, ".env")).mode & 0o777,
    run: (...args) => {
      const done = spawnSync("bash", [join(dir, "scripts/fill-secrets.sh"), ...args], {
        encoding: "utf8",
        env: { PATH: `${join(dir, "bin")}:${process.env.PATH}` },
      });
      return { status: done.status, said: done.stdout + done.stderr };
    },
  };
}

const values = (text) =>
  Object.fromEntries(
    text
      .split("\n")
      .map((line) => /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line))
      .filter(Boolean)
      .map((m) => [m[1], m[2]]),
  );
const examples = Object.entries(values(example))
  .filter(([, value]) => value.startsWith("change-me"))
  .map(([name]) => name);

test("fills in every example and nothing else, and says no value", () => {
  const it = installation(example);
  const { status, said } = it.run();
  assert.equal(status, 0, said);
  const [before, now] = [example.split("\n"), it.read().split("\n")];
  assert.equal(now.length, before.length);
  assert.ok(examples.length > 10);
  const filled = new Set();
  for (const [i, line] of before.entries()) {
    const name = line.split("=")[0];
    if (!examples.includes(name)) {
      assert.equal(now[i], line);
      continue;
    }
    const value = now[i].slice(name.length + 1);
    if (name === "KARTA_SECRETS_KEY") {
      // A key, not a password: karta-app wants 32 bytes in base64.
      assert.match(value, /^[A-Za-z0-9+/]{43}=$/);
      assert.equal(Buffer.from(value, "base64").length, 32);
    } else {
      assert.match(
        value,
        name === "HATCHET_ADMIN_PASSWORD" ? /^[0-9a-f]{48}Aa1$/ : /^[0-9a-f]{48}$/,
      );
    }
    assert.ok(!said.includes(value));
    assert.ok(said.includes(name));
    filled.add(value);
  }
  assert.equal(filled.size, examples.length);
  assert.ok(examples.includes("KARTA_SECRETS_KEY"));
  assert.equal(it.mode(), 0o600);
});

test("changes nothing the second time, also after the start made data", () => {
  const it = installation(example);
  it.run();
  const first = it.read();
  assert.equal(it.run().status, 0);
  assert.equal(it.read(), first);
  const later = installation(`${first}HATCHET_CLIENT_TOKEN=abc\n`, {
    volumes: ["shop_postgres-data"],
  });
  assert.equal(later.run().status, 0);
  assert.equal(later.read(), `${first}HATCHET_CLIENT_TOKEN=abc\n`);
});

test("leaves the operator's own values, and takes quotes and capitals for examples", () => {
  const it = installation(
    'KARTA_AUTH_SECRET=mine\nKARTA_TILE_TOKEN_SECRET="Change-Me-too"\n# KARTA_X=change-me\nA=b # change-me',
  );
  assert.equal(it.run().status, 0);
  assert.match(
    it.read(),
    /^KARTA_AUTH_SECRET=mine\nKARTA_TILE_TOKEN_SECRET=[0-9a-f]{48}\n# KARTA_X=change-me\nA=b # change-me\n$/,
  );
});

test("never changes the passwords of an installation with data", () => {
  for (const [env, options] of [
    [example, { volumes: ["other_x", "shop_postgres-data"] }],
    [example, { volumes: ["shop_rustfs-data"] }],
    [example, { volumes: ["shop_hatchet-config"] }],
    [example.replace("HATCHET_CLIENT_TOKEN=", "HATCHET_CLIENT_TOKEN=abc"), {}],
    // Docker can't say, so it might have data.
    [example, { docker: false }],
  ]) {
    const it = installation(env, options);
    const { status, said } = it.run();
    assert.equal(status, 1);
    assert.match(said, /nothing was changed/i);
    assert.equal(it.read(), env);
    assert.equal(it.mode(), 0o600);
  }
  // The data of another Compose project is not this one's.
  assert.equal(installation(example, { volumes: ["shop2_postgres-data"] }).run().status, 0);
});

test("leaves the passwords of services elsewhere, and names them", () => {
  const it = installation(
    `${example}KARTA_DATABASE_URL=postgresql://a:b@db/karta\nKARTA_STORAGE_ENDPOINT=https://s3.example.org\n`,
  );
  const { status, said } = it.run();
  assert.equal(status, 0);
  const now = values(it.read());
  assert.match(said, /elsewhere:\n( {2}KARTA_\w+\n){7,}/);
  assert.equal(now.KARTA_APP_DB_PASSWORD, "change-me-app");
  assert.equal(now.KARTA_WORKER_STORAGE_SECRET_KEY, "change-me-storage-worker");
  assert.match(now.HATCHET_DB_PASSWORD, /^[0-9a-f]{48}$/);
  assert.match(now.KARTA_AUTH_SECRET, /^[0-9a-f]{48}$/);
});

test("--check refuses examples on a public address only, and changes nothing", () => {
  const at = (url, env = example) =>
    installation(env.replace(/^KARTA_PUBLIC_APP_URL=.*$/m, `KARTA_PUBLIC_APP_URL=${url}`));
  for (const url of [
    "http://localhost:5173",
    "http://app.localhost",
    "http://127.0.0.1",
    "http://[::1]:80",
  ]) {
    assert.equal(at(url).run("--check").status, 0, url);
  }
  for (const url of [
    "https://maps.example.org",
    "http://localhost.example.org",
    "http://localhost:80@example.org",
    "",
  ]) {
    const it = at(url);
    const before = it.read();
    const { status, said } = it.run("--check");
    assert.equal(status, 1, url);
    assert.match(said, /KARTA_POSTGRES_SUPERUSER_PASSWORD/);
    assert.equal(it.read(), before);
    assert.equal(it.mode(), 0o644);
  }
  assert.equal(
    at("https://maps.example.org", example.replace(/change-me/g, "x")).run("--check").status,
    0,
  );
});

test("needs a .env", () => {
  assert.match(installation(null).run().said, /copy \.env\.example/);
});
