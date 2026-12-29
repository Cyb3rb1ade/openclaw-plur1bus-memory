"""Scheduled maintenance runner for the Hermes PLUR1BUS provider."""

from __future__ import annotations

import argparse
import hashlib
import json
import logging
import os
import re
import sys
from collections import deque
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from .runtime import Plur1busRuntime
from .generation import _atomic_json
from .feature_profiles import parity_feature_enabled
from .experience import ExperienceGate
from .fts_index_maintenance import (
    conversation_indexes_enabled,
    lexical_fts_enabled,
    maintain_conversation_indexes,
    maintain_lexical_fts_index,
    maintain_shared_lexical_fts_indexes,
)
from .namespaces import binding_from_scope
from .validation import safe_agent_id
from .rate_gate import JobRateGate
from . import credentials, file_lock
from .validation import resolve_inside


def _utcnow() -> str:
    return datetime.now(timezone.utc).isoformat()


def _owner_state_dir(
    data_dir: Path,
    agent_id: str,
    acl_bindings: Any,
    scope_key: str | None,
) -> tuple[Path, str, str]:
    """Resolve an owner-bound job state directory without path-using raw input."""
    if acl_bindings is None and scope_key is None:
        binding = binding_from_scope(agent_id)
        return Path(data_dir) / "state" / agent_id, binding.scope_key, binding.scope_type
    if acl_bindings is not None:
        binding = binding_from_scope(agent_id, acl_bindings)
        if scope_key is not None and str(scope_key) != binding.scope_key:
            raise ValueError("scopeKey does not match ACL binding")
        resolved_key = binding.scope_key
        scope_type = binding.scope_type
    else:
        resolved_key = str(scope_key or "").strip()
        if not resolved_key:
            raise ValueError("scopeKey is required")
        scope_type = "opaque"
    storage_key = (
        resolved_key
        if len(resolved_key) == 64
        and all(character in "0123456789abcdef" for character in resolved_key)
        else hashlib.sha256(f"{scope_type}:{resolved_key}".encode("utf-8")).hexdigest()
    )
    return (
        Path(data_dir) / "state" / agent_id / "scopes" / storage_key,
        resolved_key,
        scope_type,
    )


def _routes_to(config, agent_id):
    """Whether the config's own profile writes to this agent."""
    profile, aliases = config.get("_hermesProfile") or agent_id, config.get("agentAliases", {})
    return isinstance(aliases, dict) and aliases.get(profile, profile) == agent_id


def _scheduled_telegram_owner(config, agent_id):
    """Authorize the profile's own private Telegram partition, never a destination from a row."""
    controls, security = config.get("controls", {}), config.get("security", {})
    if not isinstance(controls, dict) or not isinstance(security, dict) or not _routes_to(config, agent_id):
        return None

    def allowed(key, *sources):
        for source in sources:
            values = source.get(key, [])
            if (not isinstance(values, (list, tuple, set))
                    or any(type(v) not in (int, str) or not str(v).strip() for v in values)):
                raise ValueError("invalid admission list")
            if values:
                return {str(v) for v in values}
        return set()

    try:
        users = allowed("allowedUserIds", controls, config)
        chats = allowed("allowedChatIds", controls, config)
        policies = ((users, chats), (allowed("allowedUserIds", security), allowed("allowedChatIds", security)))
        home = config.get("hermesHome")
        owner = credentials.profile_secret("TELEGRAM_HOME_CHANNEL", home) if home else ""
        if not owner and len(users) == 1:
            owner = next(iter(users))
        if not isinstance(owner, str) or not re.fullmatch(r"[1-9][0-9]{0,19}", owner):
            return None
        for permitted_users, permitted_chats in policies:
            if (permitted_users or permitted_chats) and (
                    owner not in permitted_users or permitted_chats and owner not in permitted_chats):
                return None
        return owner
    except Exception as error:
        logging.getLogger(__name__).warning("No verified maintenance owner (%s)", type(error).__name__)
        return None


def _agent_profiles(config, agent_id, data_dir):
    """Every profile of this Hermes home that writes to this agent's store, by name.

    Raises when a profile cannot be read: it could be another writer of the store.
    """
    from .generation import effective_generation_config
    from .namespaces import resolve_namespace_routes
    from .provider import _PROFILE_NAME

    own_home = Path(config["hermesHome"])
    home = own_home.parent.parent if own_home.parent.name == "profiles" else own_home
    own_name = config.get("_hermesProfile") or "default"

    def writer(bound):
        route, _ = resolve_namespace_routes(
            Path(data_dir), agent_id, effective_generation_config(Path(data_dir), agent_id, bound))
        return route.path.resolve()

    def routed(bound, name):
        aliases = bound.get("agentAliases", {})
        if not isinstance(aliases, dict) or aliases.get(name, name) != agent_id:
            return False
        store = Path(str(bound.get("dataDir", "plur1bus"))).expanduser()
        # One gateway for all profiles resolves a relative directory from the root home.
        stores = [store] if store.is_absolute() else [home / store, Path(bound["hermesHome"]) / store]
        return (Path(data_dir).resolve() in [path.resolve() for path in stores]
                and writer(bound) == writer(config))

    def load(path):
        own = json.loads(path.read_text(encoding="utf-8")) if path.is_file() else {}
        return _bind_profile_home(own, path)

    candidates = {"default": config if own_name == "default" else load(
        resolve_inside(str(home), "plugins", "plur1bus", "config.json"))}
    root = home / "profiles"
    for entry in sorted(root.iterdir()) if root.is_dir() else ():
        # The provider never serves any other directory, for example a backup.
        if entry.is_dir() and _PROFILE_NAME.fullmatch(entry.name):
            candidates[entry.name] = config if entry.name == own_name else load(
                resolve_inside(str(root), entry.name, "plugins", "plur1bus", "config.json"))
    return {name: bound for name, bound in candidates.items() if routed(bound, name)}


def _agent_profile_config(config, agent_id, data_dir):
    """Resolve the one profile that routes to this agent when a job carries the root config.

    The installer passes a single root config for all agents, while each profile
    keeps its alias in its own config. The root profile's home channel may belong
    to somebody else, so every profile is resolved and exactly one must match.
    """
    if config.get("_hermesProfile") != "default" or not config.get("hermesHome"):
        return config
    try:
        matches = list(_agent_profiles(config, agent_id, data_dir).values())
        return matches[0] if len(matches) == 1 else None
    except Exception as error:
        # An unreadable profile could be a second match. Never guess around it.
        logging.getLogger(__name__).warning("No agent profile for maintenance (%s)", type(error).__name__)
        return None


def _shares_store(config, agent_id, data_dir):
    """Whether another profile writes to the same store. Cards do not name their profile."""
    if not config.get("hermesHome"):
        return True  # Without a home nobody can look for the other profiles.
    try:
        name = config.get("_hermesProfile") or "default"
        return bool(_agent_profiles(config, agent_id, data_dir).keys() - {name})
    except Exception as error:
        logging.getLogger(__name__).warning("Cannot rule out a shared store (%s)", type(error).__name__)
        return True


def _local_account():
    """The label Hermes stamps on desktop turns after the kernel confirmed the peer's account.

    A scheduled job runs under the same account, so an equal label is the same person's
    login. Hosts without system account numbers have no such proof.
    """
    return f"uid:{os.getuid()}" if hasattr(os, "getuid") else None


def _owner_binding(domain, row, owner, *, config=None, account=None):
    """Return the card's complete binding if it is stamped for the profile's verified owner.

    Without ``config`` only the Telegram owner's direct chat counts. The scheduled
    encoding passes the owner's profile config. It also accepts that owner's group
    chats, and desktop chats of ``account``, the system account that runs the job.
    """
    acl = row.get("aclBindings")
    if not isinstance(acl, dict):
        return None
    try:
        binding = binding_from_scope(domain.agent_id, acl)
    except ValueError:
        return None
    if binding.platform == "telegram":
        own = bool(owner) and binding.user_id == owner and (binding.chat_id == owner or (
            config is not None and re.fullmatch(r"-[1-9][0-9]{0,19}", binding.chat_id) is not None))
    else:
        own = (config is not None and binding.platform == "desktop" and bool(binding.chat_id)
               and account is not None and binding.user_id == account)
    profile = domain.config if config is None else config
    if (binding.scope_type != "agent-private" or not own
            or binding.workspace_identity not in ("", "hermes", profile.get("workspaceId"),
                                                   profile.get("workspaceIdentity"))
            # Empty bot account is a real legacy partition, never a wildcard.
            or binding.account == "*" or not domain._critical_acl_matches(
                row, domain._scope_selector(acl_bindings=binding))):
        return None
    return binding


def _owner_partitions(domain, table, owner, *, consolidation):
    """Discover complete owner stamps. A shared private scope key is not an actor proof."""
    from .critical import can_use_for_automation
    from .domain import _normalized_text
    from .namespaces import scope_where_clause
    from .validation import safe_memory_id

    schema = set(table.schema.names)
    if not {"id", "agentId", "scopeKey", "aclBindings", "status"} <= schema:
        return {}
    fields = schema & {
        "id", "agentId", "scopeType", "scopeKey", "ownerKey", "workspaceIdentity", "ownerPlatform",
        "ownerUser", "chatScope", "account", "aclBindings", "visibility", "origin", "status", "type",
        "epistemicStatus", "confirmed", "hardDeleted", "workspaceId", "workspaceKey",
    }
    if consolidation and "content" in schema:
        fields.add("content")
    base = binding_from_scope(domain.agent_id)
    clause = scope_where_clause(base, include_legacy_private=False) + " AND status = 'active'"
    for key, value in (("ownerUser", owner), ("chatScope", owner), ("ownerPlatform", "telegram")):
        if key in schema:
            clause += f" AND {key} = '{value}'"
    partitions = {}
    offset = 0
    while True:
        rows = table.search().where(clause).select(sorted(fields)).offset(offset).limit(500).to_list()
        for row in rows:
            binding = _owner_binding(domain, row, owner)
            try:
                key = safe_memory_id(row.get("id"))
            except ValueError:
                continue
            if binding is None:
                continue
            batch = partitions.setdefault(binding, {"groups": {}, "recent": deque(maxlen=50), "scanned": 0})
            batch["scanned"] += 1
            if consolidation and row.get("content") and can_use_for_automation(row):
                digest = hashlib.sha256(_normalized_text(row["content"]).encode()).digest()
                batch["groups"].setdefault(digest, []).append(key)
                batch["recent"].append(key)
        if len(rows) < 500:
            return partitions
        offset += len(rows)


def _stage_owner_partitions(domain, table, partitions, result):
    """Stage through the normal canonical rechecks; never rerun agent-wide jobs or share cursors."""
    from .owner_review import stage_consolidation_reviews
    from .review_compaction import stage_compatible

    for binding, batch in partitions.items():
        selector = domain._scope_selector(acl_bindings=binding)
        duplicates = [ids for ids in batch["groups"].values() if len(ids) > 1]
        added = stage_consolidation_reviews(domain, table, selector, duplicates)
        compatible, hints = stage_compatible(domain, selector, list(batch["recent"]))
        result["cardsScanned"] += batch["scanned"]
        result["pendingMergeReviews"] += added + compatible
        result["semanticHints"] += hints
    return result


def _run_review_jobs(runtime, mode, config, agent_id, data_dir):
    """Apply the two private schedules independently of the vault watcher and vector table."""
    if not config.get("_hermesProfile") or not _routes_to(config, agent_id):
        return {}
    if _agent_profile_config(config, agent_id, data_dir) is not config:
        return {}
    from .morning_review import expire_bundles, run_scheduled_reviews

    results = {}
    for name, cadence, run in (("reviewExpiry", "daily", expire_bundles),
                               ("scheduledReviews", "hourly", run_scheduled_reviews)):
        if mode not in {cadence, "all"}:
            continue
        try:
            results[name] = run(runtime)
        except Exception as error:
            logging.getLogger(__name__).warning("Review maintenance %s failed (%s)", name, type(error).__name__)
            results[name] = {"complete": False, "reason": "review-maintenance-failed"}
    return results


def _run_turn_jobs(runtime, config, agent_id, state_dir, *, scope, scope_type, scheduled_private, journal_only=False):
    """Run only opted-in conversation work, even before the first memory card."""
    from .dream_calendar import scoped_calendar_jobs
    from .dream_records import route
    from .generation import _reject_symlink_components

    domain = getattr(runtime, "_domain", None)
    episodes, light = config.get("episodes"), config.get("lightDream")
    enabled = (isinstance(episodes, dict) and episodes.get("llmNarrative") is True
               or isinstance(light, dict) and light.get("enabled") is True)
    if journal_only and not (scheduled_private and enabled and getattr(domain, "agent_id", None) == agent_id):
        return {}
    experience = getattr(runtime, "experience", None) or ExperienceGate(config, agent_id)
    if not experience.at_least("active"):
        return {} if journal_only else {"lightDream": {"skipped": True, "reason": "experience-level"}}

    owners = {}
    if scheduled_private and enabled and getattr(domain, "agent_id", None) == agent_id:
        if (not _routes_to(config, agent_id)
                or _agent_profile_config(config, agent_id, domain.data_dir) is not config):
            return {}
        path = domain.neo_dir / "turn-journal.jsonl"
        try:
            _reject_symlink_components(domain.data_dir, path, message="unsafe episode journal")
            if journal_only and not path.is_file():
                return {}
            owner = _scheduled_telegram_owner(config, agent_id)
            if owner:
                # A chat with only short turns has no card from which to
                # rediscover its route. Require the same proof as a card,
                # plus the profile and topic stamped at capture.
                for row in domain._read_jsonl(path):
                    cognition = row.get("cognition")
                    if (row.get("role") == "user" and isinstance(cognition, dict)
                            and cognition.get("route") == route(config)):
                        binding = _owner_binding(domain, row, owner)
                        if binding:
                            owners[binding] = None
        except Exception as error:
            logging.getLogger(__name__).warning("Turn job discovery failed (%s)", type(error).__name__)
            return {"turnJobs": {"complete": False, "reason": "journal-unavailable"}}

    gate = JobRateGate(state_dir / "job-rate-limits.json")
    options = {"config": config, "scope": scope, "owners": owners.keys}
    result = {}
    if callable(getattr(domain, "run_episode_narratives", None)):
        result["episodeNarratives"] = scoped_calendar_jobs(
            gate, "episode-narratives", domain.run_episode_narratives, **options,
        )
    result["lightDream"] = (
        scoped_calendar_jobs(gate, "light-dream", domain.run_light_dream, **options)
        if scope_type in {"agent-private", "user"} and callable(getattr(domain, "run_light_dream", None))
        else {"skipped": True, "reason": "agent-private-only-or-unavailable"}
    )
    return result


def run_jobs(
    data_dir: Path,
    config: dict[str, Any],
    agent_id: str,
    mode: str,
    *,
    runtime_factory: Callable[..., Any] = Plur1busRuntime,
    acl_bindings: Any = None,
    scope_key: str | None = None,
    scope: Any = None,
    aclBindings: Any = None,
    scopeKey: str | None = None,
) -> dict[str, Any]:
    """Run one agent's maintenance jobs under a non-overlapping file lock."""
    acl_bindings = aclBindings if aclBindings is not None else acl_bindings
    scope_key = scopeKey if scopeKey is not None else scope_key
    if acl_bindings is None and scope is not None:
        acl_bindings = scope
    scheduled_private = (acl_bindings is None and scope_key is None
                         and config.get("scopeType", "agent-private") == "agent-private"
                         and not any(config.get(k) for k in ("userId", "ownerUserId", "chatId", "platform", "account")))
    aliases = config.get("agentAliases")
    if scheduled_private and isinstance(aliases, dict) and agent_id == config.get("_hermesProfile"):
        agent_id = aliases.get(agent_id, agent_id)
    if acl_bindings is None and config.get("scopeType"):
        acl_bindings = {
            "scopeType": config.get("scopeType"),
            "workspaceIdentity": config.get("workspaceId")
            or config.get("workspaceIdentity"),
            "platform": config.get("platform"),
            "userId": config.get("userId") or config.get("ownerUserId"),
            "chatId": config.get("chatId"),
            "account": config.get("account"),
        }
    agent_id = safe_agent_id(agent_id)
    if mode not in {"hourly", "daily", "all"}:
        raise ValueError("mode must be hourly, daily, or all")
    state_dir, resolved_scope_key, scope_type = _owner_state_dir(
        Path(data_dir), agent_id, acl_bindings, scope_key
    )
    state_dir = resolve_inside(str(data_dir), str(state_dir.relative_to(Path(data_dir))))
    state_dir.mkdir(parents=True, exist_ok=True)
    lock_path = state_dir / "maintenance.lock"
    lock_fd = file_lock.open_lock(lock_path)
    try:
        file_lock.flock(lock_fd, file_lock.LOCK_EX | file_lock.LOCK_NB)
    except BlockingIOError:
        os.close(lock_fd)
        return {"status": "skipped", "reason": "job-already-running", "agentId": agent_id}
    except BaseException:
        os.close(lock_fd)
        raise
    if os.fstat(lock_fd).st_size:
        # Pre-OS-lease versions wrote a PID then removed this file at exit.
        # Do not guess that an old owner is dead (PID reuse, Windows os.kill).
        os.close(lock_fd)
        return {"status": "partial", "reason": "legacy-maintenance-lock-needs-review", "agentId": agent_id}
    runtime = None
    try:
        runtime_scope = acl_bindings if acl_bindings is not None else scope
        runtime = runtime_factory(
            Path(data_dir),
            config,
            agent_id,
            runtime_scope,
        )
        reviews = _run_review_jobs(runtime, mode, config, agent_id, data_dir) if scheduled_private else {}
        table, _ = runtime._table(create=False)
        if table is None and mode in {"daily", "all"}:
            reviews.update(_run_turn_jobs(
                runtime, config, agent_id, state_dir, scope={}, scope_type=scope_type,
                scheduled_private=scheduled_private, journal_only=True,
            ))
            if scheduled_private:
                from .table_maintenance import scheduled_compaction
                reviews.update(scheduled_compaction(runtime, JobRateGate(state_dir / "job-rate-limits.json")))
        if table is None and reviews:
            failed = any(isinstance(v, dict) and v.get("complete") is False for v in reviews.values())
            report = {"status": "partial" if failed else "completed", "agentId": agent_id, "mode": mode,
                      "completedAt": _utcnow(), "results": {**reviews, "memory": {
                          "skipped": True, "reason": "memory-table-unavailable"}}}
        elif table is None:
            report = {
                "status": "skipped",
                "reason": "memory-table-unavailable",
                "agentId": agent_id,
                "mode": mode,
                "completedAt": _utcnow(),
            }
        else:
            domain = runtime._domain
            experience = getattr(runtime, "experience", None) or ExperienceGate(config, agent_id)
            gate = JobRateGate(state_dir / "job-rate-limits.json")
            results: dict[str, Any] = dict(reviews)

            scope_kwargs = {}
            if acl_bindings is not None:
                scope_kwargs["acl_bindings"] = acl_bindings
            if scope_key is not None:
                scope_kwargs["scope_key"] = scope_key
            elif acl_bindings is not None:
                scope_kwargs["scope_key"] = resolved_scope_key

            def scoped_call(method: Callable[..., Any], *args: Any) -> Any:
                return method(*args, **scope_kwargs) if scope_kwargs else method(*args)

            partitions = None
            profile = owner = account = None
            if scheduled_private and getattr(domain, "agent_id", None) == agent_id:
                profile = _agent_profile_config(config, agent_id, data_dir)
                if profile is not None and not _routes_to(profile, agent_id):
                    profile = None
                # Without the host's credential service a process-wide home channel
                # would answer for every profile. That proves nothing about this one.
                if profile is not None and (profile is config or credentials.host_scopes_profiles()):
                    owner = _scheduled_telegram_owner(profile, agent_id)
                # Two profiles of one account can share a store. Then the account names no profile.
                if profile is not None and not _shares_store(profile, agent_id, data_dir):
                    account = _local_account()

            def own_binding(row):
                if profile is None:
                    return None
                return _owner_binding(domain, row, owner, config=profile, account=account)

            # Decay, expiry and ratings treat every card on its own and write nothing for
            # a chat. Jobs that combine cards keep the exact scope, so chats never mix.
            # Without a proved profile only local cards match, under the same strict checks.
            own_cards = (domain.own_cards_selector(own_binding)
                         if scheduled_private and callable(getattr(domain, "own_cards_selector", None)) else None)
            own_scope = {} if own_cards is None else {"own_scope": own_cards}

            def card_call(method, *args):
                return scoped_call(method, *args) if own_cards is None else method(*args, acl_bindings=own_cards)

            def expire_cards():
                if own_cards is None:
                    return scoped_call(domain.run_gc, table)
                if profile is not None and not parity_feature_enabled(profile, "gc"):
                    return {"skipped": True, "reason": "disabled-in-profile"}
                from .own_expiry import expire_own_cards
                return expire_own_cards(domain, table, own_cards)

            def owner_partitions():
                """Prepare direct chat cards for delivery, only under the owner's own config.

                A review carries the profile and settings it was staged with. Staged under
                the root config, the owner's gateway would never show it.
                """
                nonlocal partitions
                if partitions is None:
                    partitions = (_owner_partitions(domain, table, owner, consolidation=mode in {"daily", "all"})
                                  if owner and profile is config else {})
                return partitions

            def critical_pass(method, *args):
                result = scoped_call(method, *args)
                for binding in owner_partitions():
                    extra = method(*args, acl_bindings=binding.as_dict(), scope_key=binding.scope_key)
                    # Keep each owner's IDs out of the shared scheduler report.
                    for key in ("processed", "skippedChunks", "skippedCap", "count"):
                        if key in extra:
                            result[key] = result.get(key, 0) + extra[key]
                    if extra.get("complete") is False:
                        result["complete"] = False
                return result

            def consolidate():
                result = (scoped_call(domain.run_consolidation, table) if own_cards is None
                          else domain.run_consolidation(table, decay_scope=own_cards, **scope_kwargs))
                if result.get("complete") and owner_partitions():
                    return _stage_owner_partitions(domain, table, owner_partitions(), result)
                return result

            def encoding_pass():
                """Judge each card on its own, against the exact chat it was captured in."""
                from .encoding_job import run_encoding
                if not scheduled_private:
                    return run_encoding(domain, table, **scope_kwargs)
                if profile is not None and profile is not config \
                        and not ExperienceGate(profile, agent_id).at_least("active"):
                    return {"skipped": True, "reason": "experience-level"}

                def own_selector(card):
                    binding = own_binding(card)
                    return domain._scope_selector(acl_bindings=binding) if binding else None

                result = run_encoding(domain, table, **scope_kwargs, own_selector=own_selector)
                return {**result, "ownerVerified": owner is not None}

            # A timeout is never an approval. Cleanup runs even when delivery,
            # classification or other optional features are disabled.
            expire = getattr(domain, "auto_accept_stale_criticals", None)
            if callable(expire):
                results["criticalAutoAccept"] = gate.run(
                    "critical-expiry", 3_600, lambda: critical_pass(expire)
                )
            sweep = getattr(domain, "expire_owner_reviews", None)
            if callable(sweep):
                results["ownerReviewExpiry"] = gate.run("owner-review-expiry", 3_600, sweep)

            # Retain the native one-hour cadence while sharing one gate across
            # hourly, daily and all entry points.  "all" must never decay twice.
            partition = getattr(domain, "_dynamics_partition", None)
            suffix = partition(own_cards or domain._scope_selector(**scope_kwargs)) if callable(partition) else ""
            # The default scheduled owner already has a dedicated state directory.
            key = "dynamics" if suffix == "-own" else "dynamics" + suffix
            results["dynamics"] = gate.run(key, 3_600, lambda: card_call(domain.run_dynamics))
            if mode in {"hourly", "all"}:
                repair = getattr(domain, "classify_recent_criticals", None)
                if callable(repair):
                    results["criticalClassification"] = gate.run(
                        "classify-recent", 3600, lambda: critical_pass(repair, table)
                    )
                results["encoding"] = (
                    gate.run("encoding", 3_600, encoding_pass)
                    if experience.at_least("active")
                    else {"skipped": True, "reason": "experience-level"}
                )
                bridge = config.get("obsidianBridge") or {}
                if bridge.get("watch") is True:
                    from .obsidian_sync import watch_obsidian
                    # An installer may run one root config for several agents.
                    # It cannot grant another profile's automatic review policy.
                    if (scheduled_private and bridge.get("autoApplyLowRisk") is True
                            and config.get("_hermesProfile") and profile is not config):
                        results["obsidianWatch"] = {"skipped": True, "imported": 0, "reason": "profile-mismatch"}
                    else:
                        results["obsidianWatch"] = gate.run("obsidian-watch", 3600, lambda: watch_obsidian(runtime))
                results["proactiveCheck"] = (
                    gate.run("proactive-check", 1_800, domain.proactive_check)
                    if scope_type == "agent-private"
                    else {"skipped": True, "reason": "agent-private-only"}
                )
                # Deliberate divergence from upstream 7.1.9 (a130015): upstream
                # raised this cadence to 3 h to save model-carrier tokens. The
                # port's afterthought is LLM-free and deterministic
                # (proactive.py), so the token rationale does not apply, and the
                # hourly launchd cadence lands inside the 30-180 min proactive
                # window far better than a 3 h spacing.
                results["afterthought"] = (
                    gate.run("afterthought", 1_800, domain.run_afterthought)
                    if scope_type == "agent-private" and experience.enabled("afterthought")
                    else {"skipped": True, "reason": "scope-or-experience"}
                )
                reminders = scoped_call(domain.due_reminders)
                results["reminders"] = {"due": len(reminders)}
                _atomic_json(state_dir / "pending-reminders.json", {
                    "generatedAt": _utcnow(),
                    "agentId": agent_id,
                    "scopeKey": resolved_scope_key,
                    "reminders": reminders,
                })
            if mode in {"daily", "all"}:
                from .dream_calendar import scoped_calendar_jobs
                dream_scope = {"config": config, "scope": scope_kwargs, "owners": owner_partitions}
                if callable(getattr(domain, "workspace_review", None)):
                    results["workspaceReview"] = scoped_call(domain.workspace_review)
                results.update(_run_turn_jobs(
                    runtime, config, agent_id, state_dir, scope=scope_kwargs, scope_type=scope_type,
                    scheduled_private=scheduled_private,
                ))
                results["metaReflection"] = (
                    gate.run("meta-reflection", 604_800, lambda: domain.run_meta_reflection(**own_scope))
                    if scope_type == "agent-private"
                    else {"skipped": True, "reason": "agent-private-only"}
                )
                # These optional LLM features are deliberately job-bound, not
                # prompt-path work.  Each implementation validates its own
                # configured opt-in and returns a clear skipped reason.
                results["llmMetaReflection"] = (
                    gate.run("llm-meta-reflection", 604_800,
                             lambda: domain.run_llm_meta_reflection(**own_scope))
                    if scope_type == "agent-private" and experience.enabled("metaCognition")
                    and callable(getattr(domain, "run_llm_meta_reflection", None))
                    else {"skipped": True, "reason": "agent-private-only-or-unavailable"}
                )
                results["knowledgeProposals"] = (
                    gate.run("knowledge-promotions", 86_400, lambda: scoped_call(domain.propose_knowledge_promotions))
                    if scope_type == "agent-private" and experience.enabled("schicht15")
                    and callable(getattr(domain, "propose_knowledge_promotions", None))
                    else {"skipped": True, "reason": "agent-private-only-or-unavailable"}
                )
                results["personaSeed"] = (
                    gate.run("persona-seed", 86_400, lambda: scoped_call(domain.ensure_persona_voice_seed))
                    if scope_type == "agent-private" and callable(getattr(domain, "ensure_persona_voice_seed", None))
                    else {"skipped": True, "reason": "agent-private-only-or-unavailable"}
                )
                results["consolidation"] = gate.run(
                    "consolidation", 43_200, consolidate
                )
                if parity_feature_enabled(config, "gc"):
                    results["gc"] = gate.run(
                        "gc", 86_400, expire_cards
                    )
                results["dreaming"] = (
                    scoped_calendar_jobs(
                        gate, "rem-dream", getattr(domain, "run_scheduled_dreaming", None) or domain.run_dreaming,
                        table, weekly=True, **dream_scope,
                    )
                    if experience.at_least("active")
                    else {"skipped": True, "reason": "experience-level"}
                )
                results["indexes"] = gate.run(
                    "indexes", 86_400, lambda: scoped_call(domain.rebuild_indexes, table)
                )
                if scope_type == "agent-private" and conversation_indexes_enabled(runtime.config):
                    results["conversationIndexes"] = maintain_conversation_indexes(runtime)
                if scope_type == "agent-private" and lexical_fts_enabled(runtime.config):
                    results["lexicalFtsIndex"] = maintain_lexical_fts_index(runtime)
                    results["sharedFtsIndex"] = maintain_shared_lexical_fts_indexes(runtime)
                results["obsidian"] = gate.run(
                    "obsidian", 86_400, lambda: scoped_call(domain.maintain_obsidian)
                )
                results["codeIndex"] = (
                    gate.run("code-index", 86_400, domain.rebuild_code_index)
                    if scope_type == "agent-private"
                    else {"skipped": True, "reason": "agent-private-only"}
                )
                # Run after native maintenance, with enough tolerance that a
                # nightly run finishing late never blocks tomorrow's slot.
                if experience.enabled("skillWorkshop", parity_feature_enabled(config, "skillWorkshop"), promote=False):
                    from .skill_workshop import SkillWorkshop
                    home = config.get("hermesHome")
                    results["skillMiner"] = (
                        gate.run("skill-miner", 72_000, lambda: SkillWorkshop(runtime).mine(
                            hermes_home=Path(home) if home else None))
                        if scope_type == "agent-private"
                        else {"skipped": True, "reason": "agent-private-only"}
                    )
            if mode in {"daily", "all"} and scheduled_private:
                # Last, so writes from this very pass count toward the physical thresholds.
                from .table_maintenance import scheduled_compaction
                results.update(scheduled_compaction(runtime, gate))
            incomplete = any(
                isinstance(result, dict) and result.get("complete") is False
                for result in results.values()
            )
            report = {
                "status": "partial" if incomplete else "completed",
                "agentId": agent_id,
                "scopeKey": resolved_scope_key,
                "mode": mode,
                "completedAt": _utcnow(),
                "results": results,
            }
        _atomic_json(state_dir / f"maintenance-{mode}.json", report)
        return report
    finally:
        try:
            if runtime is not None:
                runtime.shutdown(timeout_seconds=30)
        finally:
            # Never unlink an OS lock: another process may already have the
            # same inode open. Descriptor close also releases locks on crashes.
            os.close(lock_fd)


def main(argv: list[str] | None = None) -> int:
    """CLI entrypoint for launchd, cron, or manual maintenance."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", type=Path, required=True)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--hermes-home", type=Path, help="profile home for native skill publication with a nonstandard config path")
    parser.add_argument("--agent", required=True)
    parser.add_argument("--mode", choices=("hourly", "daily", "all"), default="all")
    arguments = parser.parse_args(argv)
    _expose_host_modules()
    config = json.loads(arguments.config.read_text(encoding="utf-8"))
    config = _bind_profile_home(config, arguments.config, arguments.hermes_home)
    result = run_jobs(arguments.data_dir, config, arguments.agent, arguments.mode)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["status"] in {"completed", "skipped"} else 1


def _expose_host_modules() -> None:
    """Let the host's credential service find its own top-level modules.

    An editable Hermes install can expose the ``agent`` package but not newer
    sibling modules it imports lazily. Appending keeps every installed package first.
    """
    try:
        import agent
        root = Path(next(iter(agent.__path__))).resolve().parent
    except (ImportError, AttributeError, StopIteration):
        return
    if (root / "hermes_constants.py").is_file() and str(root) not in sys.path:
        sys.path.append(str(root))


def _bind_profile_home(config: dict[str, Any], config_path: Path, explicit: Path | None = None) -> dict[str, Any]:
    """Bind scheduled publication to its config's profile, not the process home."""
    bound = dict(config)
    path = Path(config_path).expanduser().resolve()
    canonical_home = path.parents[2] if path.name == "config.json" and path.parent.name == "plur1bus" and path.parent.parent.name == "plugins" else None
    selected = explicit or config.get("hermesHome") or canonical_home
    if selected is not None:
        home = Path(selected).expanduser().resolve()
        if canonical_home is not None and home != canonical_home:
            raise ValueError("scheduled Hermes home does not match the provider config profile")
        # Scheduled callers must see the same reviewed profile overrides as
        # the gateway; an agent ID is not a profile identity.
        from .provider import Plur1busMemoryProvider
        profile = home.name if home.parent.name == "profiles" else "default"
        if canonical_home is not None and home.parent.name == "profiles":
            root_path = resolve_inside(str(home.parent.parent), "plugins", "plur1bus", "config.json")
            inherited = Plur1busMemoryProvider._read_json(root_path)
            bound = {**inherited, **bound}
        bound = Plur1busMemoryProvider.resolve_profile_snapshot(home, profile, bound)
        bound["_hermesProfile"] = profile
        bound["hermesHome"] = str(home)
    elif bound.get("profileSettings"):
        raise ValueError("reviewed settings require an explicit scheduled Hermes profile home")
    return bound


if __name__ == "__main__":
    raise SystemExit(main())
