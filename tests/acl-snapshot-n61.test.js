import assert from "node:assert/strict";
import { test } from "node:test";

import { checkAccess } from "../lib/acl-middleware.js";

const ctx = (workspaceAliases) => ({ agentId: "eva", workspaceIdentity: "workspace:v1:home", workspaceAliases });
const row = (workspaceId) => ({ id: "m", scope: "workspace", agentId: "bernd", workspaceId, workspaceKey: workspaceId });

test("N61-F-3: checking a row does not resolve the configured directories again", () => {
  let reads = 0;
  const snapshot = {
    paths: [{ get path() { reads += 1; return "/"; }, workspaceKey: "home" }],
    aliases: [{ alias: "zuhause", workspaceKey: "home" }],
  };
  for (const id of ["workspace:v1:home", "home", "zuhause"]) assert.deepEqual(checkAccess(ctx(snapshot), row(id)), { allowed: true }, id);
  assert.equal(checkAccess(ctx(snapshot), row("work")).reason, "acl.workspace.mismatch");
  assert.equal(reads, 0);
});

test("a broken alias snapshot still denies every bound row", () => {
  const alias = (workspaceKey) => ({ alias: "zuhause", workspaceKey });
  for (const broken of [undefined, {}, { paths: [], aliases: null }, { paths: null, aliases: [] }, { paths: [], aliases: [alias("home"), alias("work")] }]) {
    assert.equal(checkAccess(ctx(broken), row("home")).allowed, false, JSON.stringify(broken));
  }
});
