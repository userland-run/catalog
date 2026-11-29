// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// The recipe pull-request client, against a recorded-shape fake of the GitHub
// Git Data API. No network.

import { test } from "node:test";
import assert from "node:assert/strict";
import { proposeRecipePr } from "../src/github.mjs";

const ENV = { CATALOG_REPO: "userland-run/catalog", CATALOG_BASE_BRANCH: "main", GITHUB_PR_TOKEN: "pr-token" };

function fakeGithub({ branchExists = false, openPr = null } = {}) {
  const calls = [];
  let blob = 0;
  const fetchFn = async (url, init) => {
    const path = url.replace("https://api.github.com/repos/userland-run/catalog", "");
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ method: init.method, path, body, auth: init.headers.authorization });
    const ok = (data, status = 200) => new Response(JSON.stringify(data), { status });
    if (init.method === "GET" && path === "/git/ref/heads/main") return ok({ object: { sha: "base-sha" } });
    if (init.method === "GET" && path === "/git/commits/base-sha") return ok({ tree: { sha: "base-tree" } });
    if (init.method === "POST" && path === "/git/blobs") return ok({ sha: `blob-${++blob}` }, 201);
    if (init.method === "POST" && path === "/git/trees") return ok({ sha: "new-tree" }, 201);
    if (init.method === "POST" && path === "/git/commits") return ok({ sha: "new-commit" }, 201);
    if (init.method === "POST" && path === "/git/refs") return branchExists ? ok({ message: "Reference already exists" }, 422) : ok({ ref: body.ref }, 201);
    if (init.method === "PATCH" && path.startsWith("/git/refs/heads/")) return ok({ object: { sha: body.sha } });
    if (init.method === "GET" && path.startsWith("/pulls?")) return ok(openPr ? [{ html_url: openPr }] : []);
    if (init.method === "POST" && path === "/pulls") return ok({ html_url: "https://github.com/userland-run/catalog/pull/42" }, 201);
    return ok({ message: "unexpected" }, 500);
  };
  return { calls, fetchFn };
}

const FILES = {
  "recipes/fd/recipe.toml": 'name = "fd"\n',
  "recipes/fd/build.sh": { content: "#!/usr/bin/env bash\n", mode: "100755" },
  "recipes/fd/test/fixtures/a.bin": { bytes: new Uint8Array([0, 255, 10]) },
};
const PR = { importId: "0123456789abcdef", files: FILES, title: "recipes: add fd 10.2.0 (wasm32-wasip1)", body: "# Import report" };

test("opens one PR from a single commit on factory/<importId>", async () => {
  const gh = fakeGithub();
  const url = await proposeRecipePr(ENV, PR, { fetchFn: gh.fetchFn });
  assert.equal(url, "https://github.com/userland-run/catalog/pull/42");
  assert.ok(gh.calls.every((c) => c.auth === "Bearer pr-token"));
  const tree = gh.calls.find((c) => c.path === "/git/trees").body;
  assert.equal(tree.base_tree, "base-tree");
  assert.deepEqual(tree.tree.map((t) => [t.path, t.mode]), [["recipes/fd/recipe.toml", "100644"], ["recipes/fd/build.sh", "100755"], ["recipes/fd/test/fixtures/a.bin", "100644"]]);
  const blobs = gh.calls.filter((c) => c.path === "/git/blobs").map((c) => c.body);
  assert.equal(blobs[0].encoding, "utf-8");
  assert.deepEqual(blobs[2], { content: Buffer.from([0, 255, 10]).toString("base64"), encoding: "base64" });   // binary fixture is byte-exact
  const commit = gh.calls.find((c) => c.path === "/git/commits" && c.method === "POST").body;
  assert.deepEqual(commit.parents, ["base-sha"]);
  assert.equal(gh.calls.find((c) => c.path === "/git/refs").body.ref, "refs/heads/factory/0123456789abcdef");
  const pr = gh.calls.find((c) => c.path === "/pulls" && c.method === "POST").body;
  assert.equal(pr.head, "factory/0123456789abcdef");
  assert.equal(pr.base, "main");
});

test("is idempotent: an existing branch is updated and an open PR is reused", async () => {
  const gh = fakeGithub({ branchExists: true, openPr: "https://github.com/userland-run/catalog/pull/7" });
  const url = await proposeRecipePr(ENV, PR, { fetchFn: gh.fetchFn });
  assert.equal(url, "https://github.com/userland-run/catalog/pull/7");
  assert.ok(gh.calls.some((c) => c.method === "PATCH" && c.path === "/git/refs/heads/factory/0123456789abcdef" && c.body.force === true));
  assert.ok(!gh.calls.some((c) => c.method === "POST" && c.path === "/pulls"));
});

test("refuses to write anything outside recipes/", async () => {
  for (const path of [".github/workflows/publish.yml", "tools/package.mjs", "keys/catalog.pub", "recipes/../keys/catalog.pub", "recipes/fd/../../tools/x", "/etc/passwd", "recipes/FD/x"]) {
    const gh = fakeGithub();
    await assert.rejects(proposeRecipePr(ENV, { ...PR, files: { [path]: "x" } }, { fetchFn: gh.fetchFn }), /outside recipes\//, path);
    assert.ok(!gh.calls.some((c) => c.path === "/git/blobs" || c.path === "/git/refs"), `${path}: nothing must be written`);
  }
});

test("needs its token and repository configured; a GitHub error is surfaced, not swallowed", async () => {
  await assert.rejects(proposeRecipePr({ ...ENV, GITHUB_PR_TOKEN: "" }, PR, { fetchFn: fakeGithub().fetchFn }), /GITHUB_PR_TOKEN/);
  await assert.rejects(proposeRecipePr({ ...ENV, CATALOG_REPO: "not a repo" }, PR, { fetchFn: fakeGithub().fetchFn }), /CATALOG_REPO/);
  const failing = async () => new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 });
  await assert.rejects(proposeRecipePr(ENV, PR, { fetchFn: failing }), /HTTP 401 Bad credentials/);
});

test("an oversized report body is truncated to fit GitHub's limit", async () => {
  const gh = fakeGithub();
  await proposeRecipePr(ENV, { ...PR, body: "x".repeat(100_000) }, { fetchFn: gh.fetchFn });
  const pr = gh.calls.find((c) => c.path === "/pulls" && c.method === "POST").body;
  assert.ok(pr.body.length < 65_536 && pr.body.endsWith("_(report truncated)_"));
});
