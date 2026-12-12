import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { LOCAL_DECISION_MODELS, runtimeArtifact } from "../lib/local-decision/artifacts.js";
import { DEPLOY_FILES } from "../scripts/lib/deploy-integrity.mjs";

const read = name => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");

test("the security page names every pinned hash, both download hosts and says that no embedding model is pinned", () => {
  const text = read("docs/security-local-inference.md");
  for (const model of Object.values(LOCAL_DECISION_MODELS)) {
    assert.ok(text.includes(model.sha256), model.id);
    assert.ok(text.includes(model.revision), `${model.id} commit`);
  }
  const artifact = runtimeArtifact();
  assert.ok(text.includes(artifact.sha256), "the runtime of this platform");
  assert.match(text, /github\.com\/ggml-org\/llama\.cpp/);
  assert.match(text, /huggingface\.co/);
  assert.match(text, /Für Embedding-Modelle ist nichts festgelegt/);
});

test("the I4 runtime files are in DEPLOY_FILES and exist; the docs are linked from the configuration page", () => {
  for (const file of ["adapter/openclaw/register-instance-api.js", "lib/local-inference/view.js"]) {
    assert.ok(DEPLOY_FILES.includes(file), file);
    assert.ok(existsSync(new URL(`../${file}`, import.meta.url)), file);
  }
  const configuration = read("docs/configuration.md");
  assert.match(configuration, /docs\/local-inference\.md/);
  assert.match(read("docs/reembedding.md"), /instance-<profil-id>/);
  const changelog = read("CHANGELOG.md");
  assert.match(changelog.slice(changelog.indexOf("## [7.27.0]"), changelog.indexOf("\n## [7.26.2]")), /CLI, Gateway-Methoden und Dashboard/);
});
