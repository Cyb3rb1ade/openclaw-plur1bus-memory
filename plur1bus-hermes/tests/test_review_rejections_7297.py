"""A private rejection survives automatic scans, restarts and real writer changes."""
from __future__ import annotations

from dataclasses import replace
import sqlite3
from unittest.mock import patch

import pytest

from plur1bus_hermes import generation, obsidian_sync, reembed_staged as stage
from test_morning_review_7297 import OWNER, button, cmd, workspace
from test_reembed_recovery_7297 import Backend


def reject(c):
    source = c.note()
    c.prepare()
    card, = c.cards()
    page = c.click(button(card, "individually"))
    decision = c.click(button(page, "Reject"))
    assert "1 rejected" in decision["text"]
    assert not c.rows()
    return source


def switch_writer(c):
    assert c.runtime._remember("Other independent note.", "sample", "user")
    old = c.runtime._writer_route.path
    c.runtime.shutdown()
    cfg = {**c.config, "embedding": {"provider": "test", "model": "fixture", "dimensions": 2}}
    plan = stage.plan_staged_reembed(c.root, "writer", cfg)
    stage.apply_staged_reembed(plan, c.root, "writer", cfg, backend_factory=Backend)
    generation.activate_staged_generation(plan, c.root, "writer", cfg, approved_plan_id=plan["planId"])
    c.config = cfg
    c.restart()
    assert c.runtime._writer_route.path != old


@pytest.mark.parametrize("new_generation", [False, True])
@pytest.mark.parametrize("path", ["watch", "morning"])
def test_exact_rejection_survives_a_restart_or_new_generation_and_changed_content_is_eligible(
        workspace, path, new_generation):
    c = workspace
    source = reject(c)
    if new_generation:
        switch_writer(c)
    else:
        c.restart()
    c.bridge.update(watch=True, autoApplyLowRisk=True)
    c.now[0] += 20 * 86_400_000  # Expiry of review tickets never expires a rejection.

    def process():
        if path == "watch":
            return obsidian_sync.watch_obsidian(c.runtime)
        return c.prepare()

    before = c.rows()
    result = process()
    assert c.rows() == before and not c.cards()
    assert not [e for e in c.audit() if e["event"] == "obsidian.auto-approved"]
    if path == "watch":
        assert not result["autoApproved"] and not result["autoApplied"] and not result["requiresReview"]
    source.write_text("Updated staffing plan for spring.", encoding="utf-8")
    process()
    assert len(c.rows()) == len(before) + 1
    assert "Updated staffing plan for spring." in [row["content"] for row in c.rows()]


def test_rejection_does_not_cover_a_different_relative_path_or_profile(workspace):
    c = workspace
    source = reject(c)
    c.note("different", source.read_text(encoding="utf-8"))
    c.bridge.update(watch=True, autoApplyLowRisk=True)
    result = obsidian_sync.watch_obsidian(c.runtime)
    assert result["autoApplied"] == 1 and len(c.rows()) == 1 and not result["requiresReview"]
    c.config["_hermesProfile"] = "other"
    c.restart(replace(OWNER, profile="other"))
    assert obsidian_sync.watch_obsidian(c.runtime)["autoApplied"] == 1


def test_the_watcher_cannot_approve_a_pending_or_explicitly_approved_review(workspace):
    c = workspace
    c.note("a", "One pending note.")
    c.note("b", "Another pending note.")
    c.prepare()
    approval = cmd(c.command(cmd(c.command("review show"), "view")), "approve")
    apply = cmd(c.command(approval), "apply")
    c.bridge.update(watch=True, autoApplyLowRisk=True)
    result = obsidian_sync.watch_obsidian(c.runtime)
    assert not result["autoApproved"] and not c.rows()
    c.command(apply)
    assert len(c.rows()) == 1


def test_watcher_never_retries_a_failed_or_uncertain_review(workspace):
    c = workspace
    c.note()
    c.prepare()
    card, = c.cards()
    with patch.object(c.runtime, "_remember", side_effect=OSError("unavailable")):
        assert "failed" in c.click(button(card, "low risk"))["text"]
    c.bridge.update(watch=True, autoApplyLowRisk=True)
    assert not obsidian_sync.watch_obsidian(c.runtime)["autoApproved"]
    assert not c.rows()


def test_positive_review_does_not_follow_a_rejection_across_writer_generations(workspace):
    c = workspace
    reject(c)
    c.note("b", "A second document for approval.")
    c.prepare()
    apply = cmd(c.command(cmd(c.command(cmd(c.command("review show"), "view")), "approve")), "apply")
    switch_writer(c)
    assert "unavailable" in c.command(apply)
    c.prepare()
    summary, = c.cards()
    assert "1 open" in summary["text"]
    assert "A second document" in c.click(button(summary, "individually"))["text"]
    assert len(c.rows()) == 1


def test_watcher_fails_closed_if_the_decision_store_is_unreadable(workspace):
    c = workspace
    reject(c)
    c.db.write_bytes(b"damaged")
    c.bridge.update(watch=True, autoApplyLowRisk=True)
    report = obsidian_sync.watch_obsidian(c.runtime)
    assert report["complete"] is False and not report["imported"]
    assert not c.rows() and "Project staffing" not in str(report)


def test_rejected_digest_is_kept_separately_from_owner_tickets_and_source_text(workspace):
    c = workspace
    reject(c)
    with sqlite3.connect(c.db) as db:
        values = db.execute("SELECT * FROM morning_rejections").fetchall()
        assert len(values) == 1
        assert "a.md" not in str(values) and "Project staffing" not in str(values)
        db.execute("DELETE FROM morning_bundles")
    c.restart()
    c.bridge.update(watch=True, autoApplyLowRisk=True)
    c.prepare()
    obsidian_sync.watch_obsidian(c.runtime)
    assert not c.rows()


def test_one_hundred_rejections_cannot_displace_new_notes_from_the_next_scan(workspace):
    from plur1bus_hermes.morning_store import BundleQueue
    from plur1bus_hermes.review_store import open_reviews
    from types import SimpleNamespace

    c = workspace
    for i in range(100):
        c.note(f"a-{i:03}", f"Rejected {i}.")
    c.prepare()
    with open_reviews(c.runtime._domain) as store:
        queue = BundleQueue(store, c.runtime)
        bundle = queue.get()
        for item in bundle["items"]:
            queue.decide(bundle, item, SimpleNamespace(actor="owner"), reject=True)
    c.note("z", "Newly added note.")
    c.prepare()
    card, = c.cards()
    assert "1 open" in card["text"]
    c.click(button(card, "low risk"))
    assert [row["content"] for row in c.rows()] == ["Newly added note."]


def test_explicit_plan_remains_separate_from_automation_after_review_is_disabled(workspace):
    c = workspace
    reject(c)
    c.bridge["morningReview"]["enabled"] = False
    c.bridge.update(watch=True, autoApplyLowRisk=True)
    assert not obsidian_sync.watch_obsidian(c.runtime)["imported"]
    plan = obsidian_sync.plan_obsidian_sync(c.runtime)
    assert len(plan["files"]) == 1
    assert obsidian_sync.apply_obsidian_sync(c.runtime, approved_revision=plan["revision"])["imported"]


@pytest.mark.parametrize("profile", ["correct", "legacy", "wrong", "ambiguous"])
def test_scheduled_unbound_watcher_must_prove_a_configured_profile(workspace, monkeypatch, profile):
    from plur1bus_hermes import jobs
    from plur1bus_hermes.runtime import Plur1busRuntime

    c = workspace
    if profile != "legacy":
        reject(c)
    c.note("fresh", "Another source note.")
    assert c.runtime._remember("A separate reminder.", "s", "user")
    c.bridge.update(watch=True, autoApplyLowRisk=True)
    c.config["agentAliases"] = {"pilot": "writer"}
    if profile == "wrong":
        c.config["_hermesProfile"] = "other"
    elif profile == "ambiguous":
        monkeypatch.setattr(jobs, "_agent_profile_config", lambda *args: None)
    elif profile == "legacy":
        c.config.pop("_hermesProfile")
    c.runtime.shutdown()

    def factory(*args):
        runtime = Plur1busRuntime(*args)
        runtime._embedding.embed = lambda *_args, **_kwargs: [1., 0.]
        runtime._domain.on_memory = lambda *_args, **_kwargs: None
        return runtime

    result = jobs.run_jobs(c.root, c.config, "writer", "hourly", runtime_factory=factory)
    c.restart()
    report = result["results"]["obsidianWatch"]
    if profile in ("wrong", "ambiguous"):
        assert report["skipped"] and not report["imported"]
        assert len(c.rows()) == 1
    else:
        assert "Project staffing review every Thursday." not in [row["content"] for row in c.rows()]
        assert len(c.rows()) == 2
        assert (report["autoApplied"] == 1 if profile == "legacy"
                else result["results"]["scheduledReviews"]["morning"]["applied"] == 1)


def test_zero_length_receipt_store_cannot_be_recreated_as_a_new_approval(workspace):
    c = workspace
    reject(c)
    c.db.write_bytes(b"")
    c.bridge.update(watch=True, autoApplyLowRisk=True)
    assert "unavailable" in c.prepare()
    assert obsidian_sync.watch_obsidian(c.runtime)["complete"] is False
    assert not c.rows() and c.db.stat().st_size == 0


def test_restored_receipt_cancels_positive_tickets_but_preserves_negative_decisions(workspace):
    c = workspace
    reject(c)
    c.note("b", "A second document for approval.")
    c.prepare()
    card, = c.cards()
    approve = button(card, "low risk")
    old = c.db.with_suffix(".old")
    c.db.rename(old)
    c.db.write_bytes(old.read_bytes())
    assert "unavailable" in c.click(approve)["text"]
    c.bridge.update(watch=True, autoApplyLowRisk=True)
    report = obsidian_sync.watch_obsidian(c.runtime)
    assert report["autoApplied"] == 1
    assert [row["content"] for row in c.rows()] == ["A second document for approval."]
