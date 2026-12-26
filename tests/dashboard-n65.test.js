/** N65-H-8: the live bar keeps saying that it is paused. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mountPlur1busApp } from "../dist/control-ui/jev-key/app.js";
import { createTranslator } from "../dist/control-ui/jev-key/i18n.js";
import { buildRichMockPayload, createFakeDom, createMockHost, flushMicrotasks } from "./helpers/native-spa-harness.js";

test("N65-H-8: the ticker of the live bar leaves the word for paused alone and goes on after it", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.parse("2026-12-24T09:00:00Z") });
  const mock = createMockHost({ statusPayload: () => buildRichMockPayload({ language: "de" }), locale: "de" });
  const { doc } = createFakeDom();
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const handle = mountPlur1busApp(container, { host: mock.host, props: { tab: "overview" } });
  try {
    await flushMicrotasks();
    const label = () => container.querySelector('[data-live-elapsed="true"]').textContent;
    const choose = (value) => {
      const select = container.querySelector('[data-live-cadence="true"]');
      select.value = value;
      select.dispatchEvent({ type: "change" });
    };
    const paused = createTranslator("de").t("liveStatusPaused");
    choose("paused");
    assert.equal(label(), paused);
    t.mock.timers.tick(5_000);
    assert.equal(label(), paused);
    choose("30000");
    const resumed = label();
    assert.notEqual(resumed, paused);
    t.mock.timers.tick(5_000);
    assert.notEqual(label(), resumed, "the seconds count again");
  } finally {
    handle.dispose();
  }
});
