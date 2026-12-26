import assert from "node:assert/strict";
import { resolve } from "node:path";
import { describe, it } from "node:test";

import { selectSemanticDiscoveryWorkspaces } from "../index.js";

describe("semantic discovery cron scope", () => {
  it("selects only workspaces assigned to the triggering agent", () => {
    const workspaces = selectSemanticDiscoveryWorkspaces({
      workspaces: [
        { workspace_id: "alpha-primary", agent_id: "alpha", path: "/tmp/alpha-primary" },
        { workspace_id: "beta-primary", agent_id: "beta", path: "/tmp/beta-primary" },
        { workspace_id: "alpha-secondary", agent_id: "alpha", path: "/tmp/alpha-secondary" },
      ],
    }, "alpha");

    assert.deepEqual(
      workspaces.map(({ workspaceId, agentId, path }) => ({ workspaceId, agentId, path })),
      [
        // resolve(): workspace paths come back absolute in the platform's form.
        { workspaceId: "alpha-primary", agentId: "alpha", path: resolve("/tmp/alpha-primary") },
        { workspaceId: "alpha-secondary", agentId: "alpha", path: resolve("/tmp/alpha-secondary") },
      ],
    );
  });

  it("N27-3-1 ignores foreign workspaces whose workspace_id or label collides with the agent id", () => {
    const workspaces = selectSemanticDiscoveryWorkspaces({
      workspaces: [
        { workspace_id: "alpha-owned", agent_id: "alpha", path: "/tmp/alpha-owned" },
        { workspace_id: "alpha", agent_id: "beta", label: "alpha", path: "/tmp/beta-colliding" },
      ],
    }, "alpha");
    assert.deepEqual(
      workspaces.map(({ workspaceId, agentId }) => ({ workspaceId, agentId })),
      [{ workspaceId: "alpha-owned", agentId: "alpha" }],
    );
  });
});
