"""Hermes general-plugin control surface for PLUR1BUS."""

from __future__ import annotations

from copy import copy
import hashlib
import shlex
import asyncio
import json
import os
import logging
import weakref
from contextlib import nullcontext
from contextvars import ContextVar, copy_context
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from datetime import datetime, timezone
from types import SimpleNamespace
from typing import Any

from plur1bus_hermes.agent_options import option_row
from plur1bus_hermes.domain import Plur1busDomain
from plur1bus_hermes.provider import Plur1busMemoryProvider
from plur1bus_hermes.runtime import Plur1busRuntime
from plur1bus_hermes.skill_workshop import SkillWorkshop, review_projection
from plur1bus_hermes.service import PLUR1BUS_SERVICE
from plur1bus_hermes.critical_review import (
    bind_critical_ref,
    build_preview,
    translate_reason,
    translate_source_role,
    translate_type,
)
from plur1bus_hermes.critical_reply_intent import parse_critical_reply_intent
from plur1bus_hermes.critical_delivery import (
    critical_id, delivery_fields, delivery_outcome, host_field, host_route, pending_reply_ids, routed_entries,
)
from plur1bus_hermes.writer_lock import writer_lock

from .commands import CANONICAL_SUBCOMMANDS, build_command_table
from .hooks import HookCollector
from .service import PLUR1BUS_CONTROLS_CONTAINER
from .request_context import RequestIdentity, current_identity, is_mutation_authorized
from .command_parse import command_tokens
from .confirmations import ConfirmationStore
from .background_delivery import BackgroundDelivery
from .telegram_reviews import TelegramReviews

LOGGER = logging.getLogger(__name__)

# Finalization takes the same writer lock as background classification. Never
# occupy Hermes' event loop or its shared DNS / I/O executor while waiting.
_DELIVERY_IO = ThreadPoolExecutor(max_workers=2, thread_name_prefix="plur1bus-controls-io")
_RUNTIME_CLOSER = ThreadPoolExecutor(max_workers=1, thread_name_prefix="plur1bus-controls-close")


def _utcnow() -> str:
    return datetime.now(tz=timezone.utc).isoformat()


class Plur1busControlsPlugin(TelegramReviews):
    """Registers the single canonical ``/plur1bus`` command and passive hooks."""

    def __init__(self, config: dict[str, Any] | None = None) -> None:
        self.config = dict(config or {})
        self.commands = build_command_table()
        self._delivery_tasks: set[str] = set()
        self._dispatch_tasks: set[asyncio.Task] = set()
        self._confirmations = ConfirmationStore()
        self._background = BackgroundDelivery()
        self._review_actor = ContextVar("plur1bus_private_review", default=None)
        self._review_proof = ContextVar("plur1bus_review_command", default=None)

    @staticmethod
    def _shutdown_runtime(runtime: Any) -> None:
        shutdown = getattr(runtime, "shutdown", None)
        if not callable(shutdown):
            return

        def close() -> None:
            try:
                shutdown()
            except Exception as error:
                PLUR1BUS_CONTROLS_CONTAINER.put("last_delivery_error", type(error).__name__)
                LOGGER.warning("Controls runtime shutdown failed (%s)", type(error).__name__)

        try:
            asyncio.get_running_loop()
        except RuntimeError:
            close()  # Synchronous CLI callers retain their completion guarantee.
        else:
            # This work outlives the current dispatch, even if that task is cancelled.
            _RUNTIME_CLOSER.submit(close)

    @staticmethod
    def _background_enabled(runtime: Any) -> bool:
        config = getattr(runtime, "config", {})
        delivery = config.get("proactiveDelivery") if isinstance(config, dict) else None
        background = delivery.get("background") if isinstance(delivery, dict) else None
        return isinstance(background, dict) and background.get("enabled") is True

    @staticmethod
    def _source_snapshot(source: Any) -> Any:
        """Retain the typed session route and its transport pin, never the inbound event."""
        return copy(source)

    @staticmethod
    def _host_allows(gateway, source, identity):
        """The ingress hook precedes host authorization. Recheck the transport on a worker."""
        check = getattr(gateway, "_is_user_authorized_for_source", None)
        if not callable(check):
            check = getattr(gateway, "_is_user_authorized", None)
        if (not callable(check) or source is None or not identity.user_id
                or str(getattr(source, "user_id", "") or "") != identity.user_id
                or str(getattr(source, "chat_id", "") or "") != identity.chat_id
                or Plur1busControlsPlugin._host_platform(source) != identity.platform
                or str(getattr(source, "thread_id", "") or "") != identity.thread_id):
            return False
        try:
            return check(source) is True
        except Exception as exc:
            LOGGER.warning("Host declined proactive authorization (%s)", type(exc).__name__)
            return False

    def _is_control_event(self, event: Any) -> bool:
        """Konservativ Slash-/Control-Ereignisse erkennen.

        Pending-Reviews dürfen nicht wie eine Antwort auf einen Slash-Befehl,
        einen abgelehnten ``/learn``-Befehl oder einen Mid-Turn-Fehler wirken.
        Falls der Adapter keinen besseren Lifecycle-Hook anbietet, filtert diese
        Prüfung konservativ; fehlende Felder bedeuten „kein Control-Event“.
        """
        text = None
        for attr in ("text", "message", "content", "body"):
            raw = getattr(event, attr, None)
            if isinstance(raw, str):
                text = raw
                break
            if isinstance(raw, dict):
                text = str(raw.get("text") or raw.get("content") or raw.get("body") or "")
                break
        if text is not None and str(text).strip().startswith("/"):
            return True
        kind = str(
            getattr(event, "type", None)
            or getattr(event, "kind", None)
            or getattr(event, "event_type", None)
            or ""
        ).lower()
        if kind in {"command", "control", "slash", "learn", "system", "error", "internal"}:
            return True
        return False

    @staticmethod
    def _host_platform(source: Any) -> str:
        value = getattr(source, "platform", "")
        return str(getattr(value, "value", value) or "")

    def _record_critical_delivery(
        self, domain: Any, runtime: Any, criticals: list[dict[str, Any]],
        source: Any, message_id: str,
    ) -> None:
        """Bind delivered critical IDs to one host-issued outgoing message ID."""
        if not message_id or not criticals:
            return
        scope_kwargs = self._scope_kwargs(runtime)
        selector = domain._scope_selector(**scope_kwargs)
        state_dir = domain._scope_state_dir(selector)
        append = getattr(domain, "_append_jsonl", None)
        if not callable(append):
            return
        route = host_route(runtime, source, self._host_platform(source))
        ids = {critical_id(item.get("id")) for item in criticals}
        if "" in ids or len(ids) != len(criticals):
            return
        with writer_lock(domain.data_dir) if hasattr(domain, "data_dir") else nullcontext():
            try:
                entries = routed_entries(domain, runtime, state_dir)
            except (OSError, ValueError) as error:
                LOGGER.warning("Cannot read critical delivery ledger: %s", type(error).__name__)
                return
            latest = {critical_id(row["id"]): row for row in entries}
            for item in criticals:
                memory_id = critical_id(item["id"])
                prior = latest.get(memory_id, item)
                if prior.get("status") != "pending_review" or prior.get("deliveryMessageId"):
                    continue
                if item.get("deliveryAttempt") and item["deliveryAttempt"] != prior.get("deliveryAttempt"):
                    continue
                if hasattr(domain, "data_dir") and not prior.get("notifiedAt"):
                    continue
                append(state_dir / "critical-push.jsonl", {
                    **delivery_fields(prior), **route, "id": memory_id, "agentId": runtime.agent_id,
                    "scopeKey": runtime.scope_key, "aclBindings": runtime.scope_binding.as_dict(),
                    "deliveryMessageId": str(message_id), "deliveryAt": _utcnow(),
                    "deliveryCount": len(ids), "status": "pending_review",
                })

    def _apply_trusted_critical_reply(self, event: Any, runtime: Any, identity: RequestIdentity) -> None:
        """Apply only an explicit reply tied to this scope's recorded host message ID."""
        reply_to = str(getattr(event, "reply_to_message_id", "") or "").strip()
        source = getattr(event, "source", None)
        if not reply_to or source is None or getattr(event, "reply_to_is_own_message", False) is not True:
            return
        if not self._is_private_owner_route(source, runtime, identity):
            return
        text = getattr(event, "text", "")
        if parse_critical_reply_intent(text) is None:
            return
        domain = runtime._domain
        scope_kwargs = self._scope_kwargs(runtime)
        selector = domain._scope_selector(**scope_kwargs)
        state_dir = domain._scope_state_dir(selector)
        try:
            entries = routed_entries(domain, runtime, state_dir)
            route = host_route(runtime, source, self._host_platform(source))
            matches = pending_reply_ids(entries, reply_to, route, runtime.agent_id)
        except (OSError, ValueError) as error:
            LOGGER.warning("Cannot read critical reply ledger: %s", type(error).__name__)
            return
        intent = parse_critical_reply_intent(text, len(matches))
        if not matches or intent is None or (len(matches) > 1 and not intent["all"]):
            return
        feedback = "useful" if intent["action"] == "accept" else "incorrect"
        for memory_id in matches:
            try:
                result = domain.review_critical(
                    memory_id, intent["action"], **scope_kwargs
                )
            except Exception as error:
                LOGGER.warning("Critical reply review failed: %s", type(error).__name__)
                continue
            if result.get("updated") is True:
                # This is an authenticated explicit decision about the delivered
                # critical card—not a heuristic over unrelated assistant text.
                try:
                    domain.record_feedback(
                        memory_id, feedback,
                        query=f"trusted-critical-reply:{reply_to}",
                        **scope_kwargs,
                    )
                except Exception as error:
                    LOGGER.warning("Critical reply feedback write failed: %s", type(error).__name__)
                    continue

    @staticmethod
    async def _delivery_io(operation, *args, dispose=None):
        """Keep storage waits off the loop and finish owned work after cancellation."""
        future = _DELIVERY_IO.submit(copy_context().run, operation, *args)
        try:
            return await asyncio.wrap_future(future)
        except asyncio.CancelledError:
            if dispose is not None:
                def cleanup(done):
                    if done.cancelled() or done.exception() is not None:
                        return
                    result = done.result()
                    if result is not None:
                        dispose(result)
                future.add_done_callback(cleanup)
            raise

    def _on_gateway_dispatch(self, event: Any, gateway: Any, identity: Any):
        """Keep the gateway hook synchronous and non-blocking on every exit path."""
        self._review_actor.set(None)
        if event is None or gateway is None or identity is None:
            return None
        try:
            actor = self._observe_review(event, gateway, identity)
            if actor is not None:
                self._review_actor.set(actor)
        except Exception as exc:
            LOGGER.warning("Skipping unverified review route (%s)", type(exc).__name__)
        agent = identity.profile or self.config.get("defaultAgentId") or "default"
        route_key = f"{identity.platform}:{identity.chat_id}:{agent}"
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return None
        # Bound pending passes if a writer stalls. A later dispatch or timer
        # still observes all undelivered records in the persistent ledger.
        if len(self._dispatch_tasks) >= 32:
            LOGGER.warning("Controls delivery busy, skipping this pass")
            return None
        task = loop.create_task(self._dispatch_delivery(event, gateway, identity, agent, route_key))
        return self._track_dispatch(task)

    def _track_dispatch(self, task):
        self._dispatch_tasks.add(task)

        def completed(done):
            self._dispatch_tasks.discard(done)
            if not done.cancelled() and (error := done.exception()) is not None:
                PLUR1BUS_CONTROLS_CONTAINER.put("last_delivery_error", type(error).__name__)
                LOGGER.warning("Controls delivery failed (%s)", type(error).__name__)

        task.add_done_callback(completed)
        return task

    def _prepare_delivery(self, agent, identity, event, gateway, source):
        if not self._host_allows(gateway, source, identity):
            return None
        runtime = self._runtime(agent, identity, True)
        if runtime is None:
            return None
        try:
            if is_mutation_authorized(runtime.config, identity):
                if event is not None:
                    self._apply_trusted_critical_reply(event, runtime, identity)
                return runtime
        except BaseException:
            self._shutdown_runtime(runtime)
            raise
        self._shutdown_runtime(runtime)
        return None

    async def _dispatch_delivery(self, event, gateway, identity, agent, route_key):
        runtime = await self._delivery_io(
            self._prepare_delivery, agent, identity, event, gateway, getattr(event, "source", None),
            dispose=self._shutdown_runtime
        )
        if runtime is None:
            self._background.unregister(route_key)
            return
        try:
            source = getattr(event, "source", None)
            if self._background_enabled(runtime) and source is not None:
                source_snapshot = self._source_snapshot(source)
                pickup = self._morning_pickup(gateway, source, runtime)
                try:
                    gateway_ref = weakref.ref(gateway)
                except TypeError:
                    self._background.unregister(route_key)
                    return

                async def tick() -> None:
                    live_gateway = gateway_ref()
                    if live_gateway is None:
                        self._background.unregister(route_key)
                        return
                    current = await self._delivery_io(
                        self._prepare_delivery, agent, identity, None, live_gateway, source_snapshot,
                        dispose=self._shutdown_runtime
                    )
                    if current is None or not self._background_enabled(current):
                        if current is not None:
                            self._shutdown_runtime(current)
                        self._background.unregister(route_key)
                        return
                    await self._deliver_once(
                        route_key, SimpleNamespace(source=source_snapshot), live_gateway, current, identity
                    )
                    if pickup:
                        await pickup(live_gateway)

                self._background.register(route_key, tick)
            else:
                self._background.unregister(route_key)
            if self._is_control_event(event):
                return
            owned, runtime = runtime, None
            await self._deliver_once(route_key, event, gateway, owned, identity)
        finally:
            if runtime is not None:
                self._shutdown_runtime(runtime)

    async def _deliver_once(self, route_key, event, gateway, runtime, identity):
        if route_key in self._delivery_tasks:
            self._shutdown_runtime(runtime)
            return
        self._delivery_tasks.add(route_key)
        try:
            await self._deliver_proactive(event, gateway, runtime, identity)
        finally:
            self._delivery_tasks.discard(route_key)

    @staticmethod
    def _critical_hide_types(runtime: Any) -> Any:
        config = getattr(runtime, "config", {})
        critical_push = config.get("criticalPush") if isinstance(config, dict) else None
        return critical_push.get("hideTypes") if isinstance(critical_push, dict) else None

    @staticmethod
    def _is_private_owner_route(source: Any, runtime: Any, identity: RequestIdentity | None) -> bool:
        """Require the direct, identity-bound owner route before rendering content."""
        if identity is None or identity.chat_type.lower() not in {"dm", "private", "direct"}:
            return False
        if not is_mutation_authorized(getattr(runtime, "config", {}), identity):
            return False
        if source is None:
            return False
        try:
            route = host_route(runtime, source, Plur1busControlsPlugin._host_platform(source))
            profile = host_field(source, "profile", "agent_id", "agentId")
        except ValueError:
            return False
        if (not route["deliveryPlatform"] or not route["deliveryChatId"]
                or route["deliveryPlatform"] != str(identity.platform)
                or route["deliveryChatId"] != str(identity.chat_id)
                or route["deliveryThreadId"] != str(identity.thread_id or "")
                or route["deliveryAccount"] != str(identity.account or "")
                or route["deliveryUserId"] not in ("", str(identity.user_id))
                or profile not in ("", route["deliveryProfile"])):
            return False
        binding = getattr(runtime, "scope_binding", None)
        if (
            binding is None
            or getattr(binding, "scope_type", None) != "agent-private"
            or str(getattr(binding, "agent_id", "") or "") != str(getattr(runtime, "agent_id", "") or "")
            or any(getattr(binding, key, "") and getattr(binding, key) != getattr(identity, key)
                   for key in ("platform", "user_id", "chat_id", "account"))
            or getattr(binding, "workspace_identity", "") not in ("", identity.workspace_id)
        ):
            return False
        profile = runtime.config.get("_hermesProfile") or getattr(runtime, "agent_id", "")
        return str(profile) == str(identity.profile or profile)

    def _render_critical_message(self, item: dict[str, Any], ref: str, *, hide_types: Any = None) -> str:
        """Verständliche Critical-Review-Nachricht statt ``reason=...``-Rohwerten."""
        reason = translate_reason(
            str(item.get("reason") or ""),
            type_fallback=str(item.get("type") or ""),
            lang="de",
        )
        source = translate_source_role(str(item.get("sourceRole") or ""), "de")
        preview = build_preview(item, lang="de", hide_types=hide_types)
        timestamp = str(item.get("sourceTimestamp") or item.get("createdAt") or "").strip()[:64]
        lines = [
            "🧠 PLUR1BUS hat eine Erinnerung als möglicherweise besonders wichtig erkannt.",
            "",
        ]
        if preview["suppressed"]:
            lines.append(f"„{preview['reason']}“")
        elif preview["text"]:
            lines.append(f"„{preview['text']}“")
        lines.extend([
            f"Grund: {reason}",
            f"Quelle: {source}",
            f"Zeitpunkt: {timestamp or 'unbekannt'}",
            f"Referenz: {ref}",
            "",
            "Soll diese Erinnerung besonders hervorgehoben werden?",
            "",
            f"Bestätigen: /plur1bus critical accept {ref}",
            f"Nicht hervorheben: /plur1bus critical reject {ref}",
            f"Korrigieren: /plur1bus critical edit {ref}",
            "",
            "Hinweis: „Nicht hervorheben“ löscht die Erinnerung nicht, sondern verwirft nur die besondere Kennzeichnung.",
        ])
        return "\n".join(lines)

    @staticmethod
    def _scope_kwargs(runtime: Any) -> dict[str, Any]:
        binding = getattr(runtime, "scope_binding", None)
        as_dict = getattr(binding, "as_dict", None)
        return {"acl_bindings": as_dict()} if callable(as_dict) else {}

    @staticmethod
    def _public_critical_item(item: dict[str, Any], ref: str) -> dict[str, Any]:
        """Render metadata only: list output must never include card content."""
        return {
            "ref": ref,
            "type": translate_type(str(item.get("type") or ""), "de"),
            "reason": translate_reason(
                str(item.get("reason") or ""), str(item.get("type") or ""), "de"
            ),
            "source": translate_source_role(str(item.get("sourceRole") or ""), "de"),
            "time": str(item.get("sourceTimestamp") or item.get("createdAt") or "").strip()[:64] or "unbekannt",
            "actions": {
                "accept": f"/plur1bus critical accept {ref}",
                "reject": f"/plur1bus critical reject {ref}",
                "edit": f"/plur1bus critical edit {ref}",
            },
        }

    async def _deliver_proactive(
        self, event: Any, gateway: Any, runtime: Any, identity: RequestIdentity | None = None
    ) -> None:
        """Deliver due reminders and pending critical reviews through the live adapter."""
        try:
            source = getattr(event, "source", None)
            private_owner_route = self._is_private_owner_route(source, runtime, identity)
            resolve_adapter = getattr(gateway, "_adapter_for_source", None)
            adapter = resolve_adapter(source) if callable(resolve_adapter) else None
            if adapter is None or source is None:
                return
            delivery = await self._delivery_step(runtime, self._pending_delivery, runtime, private_owner_route)
            if delivery is None:
                return
            lines, reminders, criticals, proactive = delivery
            metadata = {}
            thread_id = getattr(source, "thread_id", None)
            if thread_id:
                metadata["thread_id"] = thread_id
            result = await adapter.send(str(source.chat_id), "\n\n".join(lines), metadata=metadata or None)
            message_id = result.get("message_id") if isinstance(result, dict) else getattr(result, "message_id", None)
            outcome = delivery_outcome(result)
            if outcome == "sent":
                await self._delivery_step(
                    runtime, self._mark_delivery, runtime, source, str(message_id or ""), reminders, criticals, proactive
                )
            else:
                await self._delivery_step(runtime, self._mark_undelivered, runtime, reminders, criticals, outcome)
        finally:
            self._shutdown_runtime(runtime)

    async def _delivery_step(self, runtime, operation, *args):
        # Never close a runtime under a worker that is still using it.
        work = asyncio.get_running_loop().run_in_executor(_DELIVERY_IO, copy_context().run, operation, *args)
        try:
            return await asyncio.shield(work)
        except asyncio.CancelledError:
            await asyncio.shield(work)
            raise

    def _pending_delivery(self, runtime, private_owner_route):
        domain = runtime._domain
        scope_kwargs = self._scope_kwargs(runtime)
        reminders = [item for item in domain.due_reminders(**scope_kwargs)
                     if private_owner_route or not item.get("private")]
        # Critical content is eligible for a preview only on the direct,
        # authenticated owner route. The same gate protects user-derived
        # proactive messages, independently of reminder policy.
        criticals = []
        if private_owner_route:
            try:
                reserve = getattr(domain, "reserve_critical_notifications", None)
                if callable(reserve):
                    criticals = reserve(**scope_kwargs)
                else:
                    # Older host shims expose a card projection only.
                    criticals = [item for item in domain.critical_items("pending_review", **scope_kwargs)
                                 if not item.get("notifiedAt")]
                    limiter = getattr(domain, "limit_critical_notifications", None)
                    if criticals and callable(limiter):
                        criticals = limiter(criticals, **scope_kwargs)
            except Exception as error:
                LOGGER.warning("Critical delivery unavailable (%s)", type(error).__name__)
                criticals = []
        binding = getattr(runtime, "scope_binding", None)
        proactive = (
            domain.proactive_messages()
            if private_owner_route and getattr(binding, "scope_type", None) == "agent-private"
            else []
        )
        reserve = getattr(domain, "reserve_reminder_delivery", None)
        if reminders and callable(reserve):
            claimed = []
            for item in reminders:
                ticket = reserve(str(item["id"]), item.get("reminderKey"), **scope_kwargs)
                if ticket.get("reserved"):
                    claimed.append({**item, "attemptId": ticket["attemptId"], "text": ticket["text"]})
            reminders = claimed
        if not reminders and not criticals and not proactive:
            return
        ref_map = (domain.critical_reference_map(**scope_kwargs)
                   if any(not item.get("shortRef") for item in criticals) else {})
        lines = []
        if reminders:
            lines.append("PLUR1BUS reminders:")
            lines.extend(
                f"- [{item['id']}] {str(item.get('text') or '')[:500]}"
                for item in reminders
            )
        if criticals:
            for item in criticals:
                ref = str(item.get("shortRef") or ref_map.get(str(item["id"]), ""))
                lines.append(self._render_critical_message(
                    item, bind_critical_ref(item["id"], ref), hide_types=self._critical_hide_types(runtime)
                ))
        if proactive:
            lines.extend(str(item.get("text") or "") for item in proactive)
        return lines, reminders, criticals, proactive

    def _mark_undelivered(self, runtime, reminders, criticals, outcome):
        """Only a known negative outcome authorizes a new delivery attempt."""
        domain = runtime._domain
        scope_kwargs = self._scope_kwargs(runtime)
        if outcome == "not_sent":
            for reminder in reminders:
                if reminder.get("attemptId"):
                    domain.release_reminder_delivery(
                        str(reminder["id"]), reminder["reminderKey"], reminder["attemptId"], **scope_kwargs
                    )
        if criticals and callable(getattr(domain, "settle_critical_attempt", None)):
            domain.settle_critical_attempt(criticals, outcome, **scope_kwargs)

    def _mark_delivery(self, runtime, source, result_id, reminders, criticals, proactive):
        domain = runtime._domain
        scope_kwargs = self._scope_kwargs(runtime)
        for reminder in reminders:
            receipt = ({"expected_key": reminder["reminderKey"], "attempt_id": reminder["attemptId"]}
                       if reminder.get("attemptId") else {})
            domain.update_reminder(str(reminder["id"]), "present", **receipt, **scope_kwargs)
        if criticals:
            attempt = criticals[0].get("deliveryAttempt")
            delivery_kwargs = {"attempt_id": attempt} if attempt else {}
            domain.mark_criticals_notified([str(item["id"]) for item in criticals], **delivery_kwargs, **scope_kwargs)
            if result_id:
                self._record_critical_delivery(domain, runtime, criticals, source, result_id)
        domain.mark_proactive_sent([str(item["id"]) for item in proactive])

    @staticmethod
    def _private_reminder_owner(runtime, identity: RequestIdentity | None) -> bool:
        """Only the same admitted direct route (or explicitly trusted CLI) may see suggestions."""
        if not is_mutation_authorized(runtime.config, identity):
            return False
        if identity is None:
            return True
        binding = getattr(runtime, "scope_binding", None)
        profile = str(runtime.config.get("_hermesProfile") or getattr(runtime, "agent_id", ""))
        return bool(
            binding and identity.chat_type.lower() in {"private", "direct", "dm"}
            and identity.user_id and identity.chat_id and identity.platform
            and getattr(binding, "scope_type", "") == "agent-private"
            and getattr(binding, "agent_id", "") == getattr(runtime, "agent_id", None)
            and getattr(binding, "platform", "") == identity.platform
            and getattr(binding, "user_id", "") == identity.user_id
            and getattr(binding, "chat_id", "") == identity.chat_id
            and getattr(binding, "account", "") == identity.account
            and identity.profile in ("", profile)
        )

    @staticmethod
    def _skill_denial(config):
        message = ("Die Skill-Werkstatt ist nur im autorisierten Privatchat verfügbar."
                   if config.get("language") == "de" else
                   "The Skill Workshop requires an authorized private chat.")
        return json.dumps({"status": "denied", "reason": "private-owner-required", "message": message},
                          ensure_ascii=False)

    @staticmethod
    def _private_skill_owner(runtime, identity, agent):
        """Bind all Skill Workshop reads and decisions to the admitted private route."""
        if not is_mutation_authorized(runtime.config, identity):
            return False
        if identity is None:
            return True
        binding = getattr(runtime, "scope_binding", None)
        if (not binding or identity.role_authorized is not True
                or identity.chat_type.lower() not in ("private", "dm", "direct")
                or not identity.chat_id or not identity.user_id or not identity.platform):
            return False
        config = runtime.config
        profile = config.get("_hermesProfile") or getattr(runtime, "agent_id", None) or agent
        aliases = config.get("agentAliases") or {}
        if not isinstance(aliases, dict) or profile != identity.profile:
            return False
        expected = aliases.get(profile, profile)
        if (getattr(runtime, "agent_id", expected) != expected
                or getattr(binding, "agent_id", expected) != expected):
            return False
        for settings in (config, config.get("controls") or {}, config.get("security") or {}):
            users, chats = settings.get("allowedUserIds") or [], settings.get("allowedChatIds") or []
            if ((users or chats) and (identity.user_id not in {str(v) for v in users}
                                     or chats and identity.chat_id not in {str(v) for v in chats})):
                return False
        return (all(not getattr(binding, key, "") or getattr(binding, key) == getattr(identity, key)
                    for key in ("platform", "chat_id", "user_id", "account"))
                and getattr(binding, "workspace_identity", "") in ("", identity.workspace_id))

    @staticmethod
    def _merge_session(identity: RequestIdentity | None) -> str:
        """Only a bound Hermes turn can supply a routed proposal's session."""
        try:
            from gateway.session_context import bound_session_env as read
        except ImportError:
            return ""
        if identity is None:
            # No messenger context can be inherited by a standalone command.
            if any(read("HERMES_SESSION_" + field) for field in ("CHAT_ID", "USER_ID", "ACTOR_ID")):
                return ""
        else:
            actor = read("HERMES_SESSION_ACTOR_ID")
            if (not identity.user_id or not identity.chat_id
                    or read("HERMES_SESSION_USER_ID") != identity.user_id
                    or (actor and actor != identity.user_id)
                    or read("HERMES_SESSION_CHAT_ID") != identity.chat_id
                    or read("HERMES_SESSION_THREAD_ID") != identity.thread_id
                    or read("HERMES_SESSION_PLATFORM") != identity.platform
                    or (identity.profile and read("HERMES_SESSION_PROFILE") != identity.profile)):
                return ""
        return read("HERMES_SESSION_ID") or ""

    def handle_command(self, raw_args: str = "") -> str:
        """Handle canonical PLUR1BUS operations through the Python domain runtime."""
        raw = raw_args.split(None, 1)
        if raw and raw[0].casefold() == "wiki":
            from .wiki_control import handle_wiki
            return handle_wiki(self, raw[1] if len(raw) > 1 else "")
        try:
            tokens = command_tokens(raw_args)
        except ValueError:
            return "PLUR1BUS: invalid command syntax."
        command = tokens[0].lower() if tokens else "status"
        if command == "wiki":
            # Quoted or escaped command names did not match the literal human command above.
            return json.dumps({"status": "denied"})
        confirmation_nonce = None
        if "--confirm" in tokens:
            index = tokens.index("--confirm")
            if index + 1 >= len(tokens):
                return "PLUR1BUS: --confirm requires a nonce."
            confirmation_nonce = tokens[index + 1]
            del tokens[index:index + 2]
        if command not in CANONICAL_SUBCOMMANDS:
            return "PLUR1BUS commands: " + ", ".join(CANONICAL_SUBCOMMANDS)
        private_workspace_review = (command == "obsidian" and len(tokens) >= 2
                                    and tokens[1] in {"morning-review", "evening-review"}
                                    and (self._review_actor.get() is not None or current_identity() is not None))
        if private_workspace_review or command in {"review-op", "curation", "yes", "no", "ja", "nein", "review", "evening"}:
            if confirmation_nonce is not None or "--agent" in tokens:
                return "PLUR1BUS: private review unavailable."
            return self._handle_review_command(command, tokens[1:])
        runtime = None
        try:
            agent, arguments = self._agent_and_arguments(tokens[1:])
            identity = current_identity()
            if command in {"memory", "forget", "correct"}:
                if tokens.count("--agent") > 1 or "--confirm" in tokens:
                    return json.dumps({"status": "invalid", "reason": "duplicate-selector"})
                if identity is not None:
                    if "--agent" in tokens and (not identity.profile or agent != identity.profile):
                        return json.dumps({"status": "denied", "reason": "foreign-agent"})
                    agent = identity.profile or agent
            if command == "skills":
                if identity is not None and "--agent" in tokens:
                    return self._skill_denial(self.config)
                if identity is not None and identity.profile:
                    agent = identity.profile
                if arguments:
                    arguments[0] = arguments[0].lower()
            runtime = (
                self._runtime(agent, identity)
                if identity is not None
                else self._runtime(agent)
            )
            if command == "skills" and not self._private_skill_owner(runtime, identity, agent):
                return self._skill_denial(runtime.config)
            domain = runtime._domain
            table, _ = runtime._table(create=False) if command != "skills" else (None, False)
            scope_kwargs = self._scope_kwargs(runtime)
            controls_config = runtime.config.get("controls") or {}
            mutating_command = command in {
                "forget", "correct", "feedback", "share", "enable", "disable"
            }
            mutating_command = mutating_command or (
                command == "setup" and bool(arguments)
            )
            mutating_command = mutating_command or (
                command == "temperament" and bool(arguments)
            )
            mutating_command = mutating_command or (
                command in {"dreams", "obsidian", "jobs", "critical", "reminders", "speakers", "temperament", "code", "knowledge", "persona", "merge"}
                and bool(arguments)
                and arguments[0] in {"run", "rebuild", "sync", "maintain", "map", "accept", "reject", "edit", "acknowledge", "cancel", "create", "propose", "confirm", "seed", "evolve", "apply", "repair"}
            )
            mutating_command = mutating_command or (
                command == "skills" and bool(arguments)
                and arguments[0] in {"mine", "approve", "publish", "reject", "withdraw", "benefit-backfill"}
            )
            if command == "reminders" and arguments and arguments[0] in {"confirm", "cancel-proposal"}:
                if not self._private_reminder_owner(runtime, identity):
                    return json.dumps({"status": "denied", "reason": "private-owner-required"})
                mutating_command = True
            if mutating_command and not is_mutation_authorized(
                runtime.config, current_identity()
            ):
                return json.dumps({
                    "status": "denied",
                    "reason": "PLUR1BUS mutation authorization failed",
                    "remediation": (
                        "Use an allowed user in a private chat, configure "
                        "controls.allowedUserIds, or opt in for trusted local CLI."
                    ),
                }, ensure_ascii=False)
            if command in {"correct", "forget"}:
                from .memory_edits import handle_edit
                return json.dumps(handle_edit(runtime, self._confirmations, identity, command,
                                              arguments, confirmation_nonce), ensure_ascii=False)
            confirmation_commands = {
                "share",
                "setup",
                "enable",
                "disable",
            }
            requires_confirmation = command in confirmation_commands or (
                command == "reminders" and bool(arguments) and arguments[0] == "create"
            )
            requires_confirmation = requires_confirmation or (
                command == "skills" and bool(arguments)
                and arguments[0] in {"approve", "publish", "reject", "withdraw"}
            )
            requires_confirmation = requires_confirmation or (
                command in {"knowledge", "persona", "merge"} and bool(arguments)
                and arguments[0] in {"confirm", "seed", "evolve", "apply", "repair"}
            ) or (
                command == "reminders" and bool(arguments) and arguments[0] in {"confirm", "cancel-proposal"}
            ) or (
                command == "obsidian" and len(arguments) == 2 and arguments[0] == "sync"
            )
            suggestion = None
            if (
                mutating_command
                and requires_confirmation
                and identity is not None
            ):
                confirmation_args = arguments
                if command == "skills":
                    confirmation_args = [agent, identity.platform, identity.profile, identity.account,
                                         identity.thread_id, json.dumps(scope_kwargs, sort_keys=True), *arguments]
                if command == "reminders":
                    if arguments[0] in {"confirm", "cancel-proposal"} and len(arguments) >= 2:
                        suggestion = next((item for item in domain.pending_reminder_proposals(**scope_kwargs)
                                           if item["proposalId"] == arguments[1]), None)
                        if suggestion is None:
                            return json.dumps({"status": "denied", "reason": "proposal-not-found"})
                    confirmation_args = [agent, identity.platform, identity.profile, identity.account,
                                         identity.thread_id, json.dumps(scope_kwargs, sort_keys=True),
                                         json.dumps(suggestion, sort_keys=True), *arguments]
                if not confirmation_nonce or not self._confirmations.consume(
                    confirmation_nonce,
                    command,
                    confirmation_args,
                    identity,
                ):
                    nonce = self._confirmations.issue(
                        command, confirmation_args, identity
                    )
                    confirmation = {
                        "status": "confirmation_required",
                        "nonce": nonce,
                        "confirmWith": (
                            f"/plur1bus {command} "
                            + " ".join(arguments)
                            + f" --confirm {nonce}"
                        ),
                        "expiresInSeconds": self._confirmations.ttl_seconds,
                    }
                    if command == "reminders":
                        confirmation["confirmWith"] = "/plur1bus " + shlex.join([*tokens, "--confirm", nonce])
                        if suggestion is not None:
                            confirmation["proposal"] = suggestion
                    if command == "skills":
                        german = runtime.config.get("language") == "de"
                        confirmation["message"] = (
                            "Bestätige den Skill-Befehl erst nach der Prüfung."
                            if german else "Confirm the skill command after reviewing it."
                        )
                        if arguments and arguments[0] == "publish":
                            confirmation["warning"] = (
                                "Alle Agenten in diesem Hermes-Profil können den veröffentlichten Skill lesen. "
                                "Die PLUR1BUS-Zugriffsregeln für einzelne Agenten gelten hier nicht."
                                if german else
                                "Published Hermes skills are profile-global. All agents in this profile can "
                                "read them regardless of the PLUR1BUS agent ACL."
                            )
                    return json.dumps(confirmation, ensure_ascii=False)
            if command in {"setup", "enable", "disable"} and (
                runtime.config.get("security") or {}
            ).get("allowChatConfigCommands", True) is False:
                return json.dumps({
                    "status": "denied",
                    "reason": "security.allowChatConfigCommands is false",
                })
            if command == "setup":
                from plur1bus_hermes.feature_profiles import (
                    apply_profile,
                    profile_choices,
                )
                if not arguments:
                    return json.dumps(
                        {"profiles": profile_choices(), "mutated": False},
                        ensure_ascii=False,
                        indent=2,
                    )
                if len(arguments) != 1 or arguments[0] not in {"safe", "recommended"}:
                    return "Usage: /plur1bus setup [safe|recommended]"
                config = apply_profile(self._config_path(), arguments[0])
                return json.dumps({
                    "applied": arguments[0],
                    "featuresConfirmedAt": config["featuresConfirmedAt"],
                    "restartRequired": True,
                }, ensure_ascii=False, indent=2)
            if command in {"enable", "disable"}:
                from plur1bus_hermes.feature_profiles import set_feature
                if len(arguments) != 1:
                    return (
                        f"Usage: /plur1bus {command} "
                        "vaultSync|kritischPush|dailyConsolidation|autoCapture|autoRecall|"
                        "conversationReactivationRecall|semanticLens|styleDirective|dreamEcho"
                    )
                return json.dumps(
                    set_feature(
                        self._config_path(),
                        arguments[0],
                        command == "enable",
                    ),
                    ensure_ascii=False,
                    indent=2,
                )
            if command in {"start", "status", "features"}:
                from plur1bus_hermes.parity import parity_report
                parity = parity_report()
                return json.dumps({
                    "status": (
                        "operational"
                        if PLUR1BUS_SERVICE.state().provider_ready
                        else "degraded"
                    ),
                    "provider": Plur1busMemoryProvider(runtime.config).name,
                    "providerReady": PLUR1BUS_SERVICE.state().provider_ready,
                    "coverageStatus": parity["coverageStatus"],
                    "features": domain.status(**scope_kwargs),
                }, ensure_ascii=False, indent=2)
            if command == "memory":
                if not arguments:
                    return "Usage: /plur1bus memory [--agent ID] QUERY"
                explain = "--explain" in arguments
                query_parts = [
                    argument for argument in arguments if argument != "--explain"
                ]
                if not query_parts:
                    return "Usage: /plur1bus memory [--agent ID] QUERY [--explain]"
                return runtime.recall(
                    " ".join(query_parts), explain=explain
                ) or "No matching PLUR1BUS memories."
            if command == "feedback":
                if len(arguments) < 2:
                    return "Usage: /plur1bus feedback [--agent ID] MEMORY_ID useful|irrelevant|incorrect"
                return json.dumps(
                    domain.record_feedback(
                        arguments[0], arguments[1], **scope_kwargs
                    ),
                    ensure_ascii=False,
                )
            if command == "share":
                if table is None:
                    return json.dumps({"shared": False, "error": "memory table unavailable"})
                from plur1bus_hermes.shared_pools import SharedPrincipal
                identity = current_identity()
                user_scope = "--user" in arguments
                ids = [argument for argument in arguments if argument != "--user"]
                if user_scope and (
                    identity is None or not identity.platform or not identity.user_id
                ):
                    return json.dumps({
                        "shared": False,
                        "error": "user sharing requires platform and user identity",
                    }, ensure_ascii=False)
                principal = SharedPrincipal(
                    workspace=str(
                        (identity.workspace_id if identity else "")
                        or runtime.config.get("workspaceId")
                        or agent
                    ),
                    platform=identity.platform if identity else "",
                    account=identity.account if identity else "",
                    user=identity.user_id if identity else "",
                )
                return self._require_id(
                    ids,
                    lambda memory_id: domain.share_memory(
                        table,
                        memory_id,
                        principal=principal,
                        user_scope=user_scope,
                        **scope_kwargs,
                    ),
                )
            if command == "graph":
                feature_status = domain.status(**scope_kwargs)
                return json.dumps({"graphEdges": feature_status["graphEdges"], "path": feature_status["graphPath"]}, indent=2)
            if command == "code":
                if not arguments:
                    return "Usage: /plur1bus code [--agent ID] rebuild|QUERY"
                if arguments[0] == "rebuild":
                    return json.dumps(
                        domain.rebuild_code_index(),
                        ensure_ascii=False,
                        indent=2,
                    )
                return json.dumps(
                    {"results": domain.query_code(" ".join(arguments))},
                    ensure_ascii=False,
                    indent=2,
                )
            if command == "critical":
                if not arguments:
                    pending = domain.critical_items(include_suppressed=True, **scope_kwargs)
                    items = [
                        self._public_critical_item(item, bind_critical_ref(item["id"], item["shortRef"]))
                        for item in pending
                    ]
                    return json.dumps({"pending": items}, ensure_ascii=False, indent=2)
                if not arguments or arguments[0] not in {"accept", "reject", "edit"}:
                    return "Usage: /plur1bus critical [--agent ID] accept|reject REFERENZ [REFERENZ ...]|all; edit REFERENZ"
                decision = arguments[0]
                references = arguments[1:]
                if not references:
                    return "Usage: /plur1bus critical [--agent ID] accept|reject REFERENZ [REFERENZ ...]|all; edit REFERENZ"
                if decision == "edit":
                    if len(references) != 1:
                        return "Usage: /plur1bus critical [--agent ID] edit REFERENZ"
                    reference = references[0]
                    resolved = domain.resolve_critical_reference(reference, **scope_kwargs)
                    if not resolved["ok"]:
                        return json.dumps(
                            {"updated": False, "reason": resolved["error"], "reference": reference},
                            ensure_ascii=False,
                        )
                    return json.dumps({
                        "editHint": (
                            f"✏️ Um diese Erinnerung zu korrigieren, verwende "
                            f"/plur1bus correct <Beschreibung> zu <korrigierter Text> "
                            f"(Referenz {reference} → {resolved['id']})."
                        ),
                    }, ensure_ascii=False, indent=2)
                all_pending = len(references) == 1 and references[0].lower() == "all"
                return json.dumps(
                    domain.review_critical_batch(
                        None if all_pending else references,
                        decision,
                        all_pending=all_pending,
                        **scope_kwargs,
                    ),
                    ensure_ascii=False,
                    indent=2,
                )
            if command == "speakers":
                if not arguments:
                    return json.dumps(
                        {"mappings": domain.speaker_mappings()},
                        ensure_ascii=False,
                        indent=2,
                    )
                if len(arguments) < 3 or arguments[0] != "map":
                    return "Usage: /plur1bus speakers [--agent ID] map ALIAS PERSON"
                return json.dumps(
                    {
                        "mappings": domain.set_speaker_mapping(
                            arguments[1], " ".join(arguments[2:])
                        )
                    },
                    ensure_ascii=False,
                    indent=2,
                )
            if command == "temperament":
                if not arguments:
                    return json.dumps(
                        domain.mood_state(), ensure_ascii=False, indent=2
                    )
                if len(arguments) != 1:
                    return "Usage: /plur1bus temperament [--agent ID] ausgewogen|warm|kühl|feurig|stoisch"
                return json.dumps(
                    domain.set_temperament(arguments[0]),
                    ensure_ascii=False,
                    indent=2,
                )
            if command == "dreams":
                if table is None:
                    return json.dumps({"error": "memory table unavailable"})
                feature_status = domain.status(**scope_kwargs)
                result = domain.run_dreaming(table, **scope_kwargs) if arguments and arguments[0] == "run" else {
                    "dreams": feature_status["dreams"],
                    "path": feature_status["dreamPath"],
                }
                return json.dumps(result, ensure_ascii=False, indent=2)
            if command == "obsidian":
                feature_status = domain.status(**scope_kwargs)
                scoped_workspace = Path(feature_status["workspace"])
                if arguments and arguments[0] in {"morning-review", "evening-review"}:
                    from plur1bus_hermes.workspace_review import collect_workspace_status
                    return json.dumps({"kind": arguments[0], "workspace": str(scoped_workspace),
                        "status": collect_workspace_status(scoped_workspace, timezone_name=runtime.config.get("timezone"))},
                        ensure_ascii=False, indent=2)
                result = {
                    "workspace": str(scoped_workspace),
                    "memoryMirror": feature_status["obsidianMirror"],
                    "exists": scoped_workspace.is_dir(),
                }
                if arguments and arguments[0] == "sync":
                    from plur1bus_hermes.obsidian_sync import plan_obsidian_sync, apply_obsidian_sync
                    if len(arguments) == 2:
                        result["sync"] = apply_obsidian_sync(runtime, approved_revision=arguments[1])
                    else:
                        result["sync"] = plan_obsidian_sync(runtime)
                        result["nextStep"] = "/plur1bus obsidian sync <reviewed revision>"
                if arguments and arguments[0] == "maintain":
                    result["maintenance"] = domain.maintain_obsidian(**scope_kwargs)
                return json.dumps(result, indent=2)
            if command == "reminders":
                if arguments:
                    if arguments[0] == "cancel-proposal":
                        if len(arguments) != 2:
                            return "Usage: /plur1bus reminders cancel-proposal PROPOSAL_ID"
                        return json.dumps(domain.cancel_reminder_proposal(arguments[1], expected=suggestion, **scope_kwargs))
                    if arguments[0] == "create":
                        if len(arguments) < 3:
                            return (
                                "Usage: /plur1bus reminders [--agent ID] create "
                                "MEMORY_ID ABSOLUTE_ISO_TIME [TEXT]"
                            )
                        return json.dumps(
                            domain.create_reminder(
                                arguments[1],
                                arguments[2],
                                text=" ".join(arguments[3:]) or None,
                                **scope_kwargs,
                            ),
                            ensure_ascii=False,
                            indent=2,
                        )
                    if arguments[0] == "confirm":
                        if len(arguments) != 3:
                            return (
                                "Usage: /plur1bus reminders [--agent ID] confirm "
                                "PROPOSAL_ID MEMORY_ID"
                            )
                        return json.dumps(
                            domain.confirm_reminder_proposal(
                                arguments[1], arguments[2], expected=suggestion, **scope_kwargs
                            ),
                            ensure_ascii=False,
                            indent=2,
                        )
                    if len(arguments) != 2 or arguments[0] not in {"acknowledge", "cancel"}:
                        return (
                            "Usage: /plur1bus reminders [--agent ID] "
                            "create MEMORY_ID ABSOLUTE_ISO_TIME [TEXT]|confirm PROPOSAL_ID MEMORY_ID|"
                            "cancel-proposal PROPOSAL_ID|acknowledge|cancel MEMORY_ID"
                        )
                    return json.dumps(
                        domain.update_reminder(
                            arguments[1], arguments[0], **scope_kwargs
                        ),
                        ensure_ascii=False,
                        indent=2,
                    )
                owner = self._private_reminder_owner(runtime, identity)
                result = {"due": [
                    {key: value for key, value in item.items() if key not in {"reminderKey", "private"}}
                    for item in domain.due_reminders(**scope_kwargs)
                    if owner or not item.get("private")
                ]}
                if owner and callable(getattr(domain, "pending_reminder_proposals", None)):
                    result["pending"] = domain.pending_reminder_proposals(**scope_kwargs)
                    result["deliveryUnknown"] = domain.uncertain_reminders(**scope_kwargs)
                return json.dumps(result, ensure_ascii=False, indent=2)
            if command == "knowledge":
                # A bare command must be observational. Proposal generation is
                # a persisted mutation and therefore requires the explicit
                # ``propose`` verb, which is authorization-gated above.
                if not arguments:
                    return "Usage: /plur1bus knowledge [--agent ID] propose|confirm PROPOSAL_ID"
                if arguments[0] == "propose":
                    if len(arguments) > 1:
                        return "Usage: /plur1bus knowledge [--agent ID] propose|confirm PROPOSAL_ID"
                    return json.dumps(
                        domain.propose_knowledge_promotions(**scope_kwargs),
                        ensure_ascii=False, indent=2,
                    )
                if arguments[0] == "confirm" and len(arguments) == 2:
                    return json.dumps(
                        domain.confirm_knowledge_promotion(arguments[1], **scope_kwargs),
                        ensure_ascii=False, indent=2,
                    )
                return "Usage: /plur1bus knowledge [--agent ID] propose|confirm PROPOSAL_ID"
            if command == "persona":
                if not arguments:
                    return "Usage: /plur1bus persona [--agent ID] seed|evolve"
                if arguments[0] == "seed" and len(arguments) == 1:
                    return json.dumps(
                        domain.ensure_persona_voice_seed(**scope_kwargs),
                        ensure_ascii=False, indent=2,
                    )
                if arguments[0] == "evolve" and len(arguments) == 1:
                    # The only accepted outcome source is the existing, scope-filtered
                    # feedback ledger; command arguments can never manufacture praise.
                    selector = domain._scope_selector(**scope_kwargs)
                    feedback = domain._scoped_jsonl(
                        domain.workspace_dir,
                        domain._scope_workspace_dir(selector),
                        ".adaptive-learning/feedback-log.jsonl",
                        selector,
                    )
                    return json.dumps(
                        domain.evolve_persona_voice(feedback, **scope_kwargs),
                        ensure_ascii=False, indent=2,
                    )
                return "Usage: /plur1bus persona [--agent ID] seed|evolve"
            if command == "merge":
                runtime._store_session_id = self._merge_session(identity)
                if not arguments or arguments[0] == "list":
                    if len(arguments) > 1:
                        return "Usage: /plur1bus merge [--agent ID] list|propose TEXT|repair PROPOSAL_ID REVISION|apply PROPOSAL_ID REVISION"
                    proposals = [
                        {
                            key: proposal.get(key)
                            for key in ("proposalId", "revision", "state", "candidateId", "replacementId")
                        }
                        for proposal in runtime.list_merge_proposals()
                    ]
                    return json.dumps({"proposals": proposals}, ensure_ascii=False, indent=2)
                if arguments[0] == "propose" and len(arguments) > 1:
                    if identity is not None and not runtime._store_session_id:
                        return json.dumps({"proposed": False, "reason": "no-bound-chat-session"})
                    proposal = runtime.create_merge_proposal(
                        " ".join(arguments[1:]), runtime._store_session_id
                    )
                    if proposal is None:
                        return json.dumps({"proposed": False, "reason": "no-safe-scoped-candidate"})
                    return json.dumps({
                        "proposed": True,
                        "proposalId": proposal["proposalId"],
                        "revision": proposal["revision"],
                        "state": proposal["state"],
                    }, ensure_ascii=False, indent=2)
                if arguments[0] == "repair" and len(arguments) == 3:
                    return json.dumps({
                        "repaired": runtime.repair_merge_proposal(arguments[1], approved_revision=arguments[2]),
                        "sourceRetired": False,
                        "mirrorLinksRequireRebuild": True,
                    }, ensure_ascii=False, indent=2)
                if arguments[0] == "apply" and len(arguments) == 3:
                    applied = runtime.apply_merge_proposal(
                        arguments[1], approved_revision=arguments[2]
                    )
                    return json.dumps({
                        "applied": applied,
                        "proposalId": arguments[1],
                        "revision": arguments[2],
                    }, ensure_ascii=False, indent=2)
                return "Usage: /plur1bus merge [--agent ID] list|propose TEXT|repair PROPOSAL_ID REVISION|apply PROPOSAL_ID REVISION"
            if command == "skills":
                workshop = SkillWorkshop(runtime)
                workshop.actor = "human" if identity is not None else "operator"
                if not arguments or len(arguments) == 1 and arguments[0] in ("list", "review"):
                    proposals = workshop.list(hermes_home=self._hermes_home())
                    if arguments and arguments[0] == "review":
                        proposals = [item for item in proposals if item.get("status") in ("pending_review", "approved")
                                     or item.get("activationPartial")]
                    return json.dumps({"proposals": proposals}, ensure_ascii=False, indent=2)
                action = arguments[0]
                if action == "mine" and arguments[1:] == ["--dry-run"]:
                    return json.dumps(workshop.mine(dry_run=True), ensure_ascii=False, indent=2)
                if action == "mine" and len(arguments) == 1:
                    return json.dumps(workshop.mine(hermes_home=self._hermes_home()), ensure_ascii=False, indent=2)
                if action == "benefit-backfill" and len(arguments) in {1, 2}:
                    limit = int(arguments[1]) if len(arguments) == 2 else 25
                    return json.dumps(workshop.backfill_benefits(limit=limit), ensure_ascii=False, indent=2)
                if action == "reject" and len(arguments) == 3:
                    return json.dumps(workshop.reject(arguments[1], arguments[2]), ensure_ascii=False, indent=2)
                if action == "withdraw" and len(arguments) == 3:
                    result = workshop.withdraw(arguments[1], arguments[2], self._hermes_home())
                    result.pop("archivePath", None)
                    return json.dumps(result, ensure_ascii=False, indent=2)
                if action in ("show", "review") and len(arguments) == 2:
                    item = workshop.inspect(arguments[1], hermes_home=self._hermes_home())
                    return json.dumps(review_projection(item), ensure_ascii=False, indent=2)
                if action == "approve" and len(arguments) == 3:
                    return json.dumps(
                        workshop.approve(arguments[1], arguments[2]),
                        ensure_ascii=False, indent=2,
                    )
                if action == "publish" and len(arguments) == 3:
                    return json.dumps(
                        workshop.publish(
                            arguments[1], arguments[2],
                            self._hermes_home(),
                        ),
                        ensure_ascii=False, indent=2,
                    )
                usage = "Verwendung" if runtime.config.get("language") == "de" else "Usage"
                return (
                    f"{usage}: /plur1bus skills list|review [PROPOSAL_ID]|mine [--dry-run]|show PROPOSAL_ID|"
                    "approve PROPOSAL_ID REVISION|publish PROPOSAL_ID REVISION|"
                    "reject PROPOSAL_ID REVISION|withdraw PROPOSAL_ID REVISION|benefit-backfill [LIMIT]"
                )
            if command == "jobs":
                if table is None:
                    return json.dumps({"error": "memory table unavailable"})
                if arguments and arguments[0] == "run":
                    return json.dumps({
                        "consolidation": domain.run_consolidation(table, **scope_kwargs),
                        "dreaming": domain.run_dreaming(table, **scope_kwargs),
                        "indexes": domain.rebuild_indexes(table, **scope_kwargs),
                    }, ensure_ascii=False, indent=2)
                return "Usage: /plur1bus jobs [--agent ID] run"
            if command == "doctor":
                return json.dumps(self._doctor(runtime, domain, table), ensure_ascii=False, indent=2)
            if command == "parity":
                from plur1bus_hermes.parity import parity_report
                return json.dumps(parity_report(), ensure_ascii=False, indent=2)
            if command == "migrate":
                return "Use plur1bus-hermes-workspace-migrate with a read-only snapshot; dry-run is the default."
            return f"PLUR1BUS `{command}` is not supported."
        except Exception as error:
            if command == "skills":
                config = getattr(runtime, "config", None) or self.config
                message = ("Der Skill-Befehl ist fehlgeschlagen. Prüfe den Vorschlag und die Freigabe."
                           if config.get("language") == "de" else
                           "The skill command failed. Check the proposal and its approval.")
                return json.dumps({"status": "error", "errorType": type(error).__name__, "error": message},
                                  ensure_ascii=False)
            return json.dumps({"status": "error", "errorType": type(error).__name__, "error": str(error)})
        finally:
            if runtime is not None:
                self._shutdown_runtime(runtime)

    def _handle_review_command(self, command, arguments):
        from plur1bus_hermes.owner_review import review_command
        from plur1bus_hermes.review_routes import verified_telegram_owner
        denied = "PLUR1BUS: private review unavailable."
        identity, source = self._review_actor.get(), current_identity()
        if (not identity or not source or (identity.platform, identity.user_id, identity.chat_id)
                != (source.platform, source.user_id, source.chat_id)):
            return denied
        self._review_actor.set(None)
        proof = self._review_proof.get()
        self._review_proof.set(None)
        if (identity.platform == "telegram"
                and proof != hashlib.sha256(" ".join([command, *arguments]).encode()).digest()):
            return denied
        runtime = None
        try:
            runtime = self._runtime(identity.profile, identity, True, review_only=True)
            if runtime is None:
                return denied
            who = self._review_scope(runtime, identity)
            if identity.platform != "telegram":
                return self._review_routes.command(runtime, who, command, arguments)
            return review_command(runtime, who, command, arguments,
                                  verified_owner=verified_telegram_owner(who, self._hermes_home()),
                                  on_ready=lambda: self._review_routes.morning_ready(runtime, who))
        except Exception as error:
            LOGGER.warning("Private review command unavailable (%s)", type(error).__name__)
            return denied
        finally:
            if runtime is not None:
                self._shutdown_runtime(runtime)

    def bootstrap(self, ctx: Any) -> None:
        register_command = getattr(ctx, "register_command", None)
        if callable(register_command):
            register_command("plur1bus", handler=self.handle_command, description="PLUR1BUS persistent-memory controls")
            # /memory belongs to Hermes' own memory approval gate.
            def alias_handler(name):
                def dispatch(raw_args=""):
                    return self.handle_command(name + " " + raw_args)
                return dispatch

            for alias in ("forget", "correct", "wiki"):
                register_command(alias, handler=alias_handler(alias),
                                 description="PLUR1BUS " + alias)
        HookCollector(self._on_gateway_dispatch, self.config).register(ctx)
        from plur1bus_hermes.scheduled_knowledge import register_scheduled_knowledge
        register_scheduled_knowledge(ctx)
        self._register_reviews(ctx)
        PLUR1BUS_CONTROLS_CONTAINER.put("last_bootstrap_at", _utcnow())
        PLUR1BUS_CONTROLS_CONTAINER.put("commands", self.commands)

    def _hermes_home(self) -> Path:
        """Resolve the request-local host profile, never cache a multiplexed home."""
        explicit = self.config.get("hermesHome")
        if explicit:
            return Path(str(explicit)).expanduser()
        try:
            from hermes_constants import get_hermes_home
        except ImportError:
            # Standalone commands and older hosts use the process profile.
            process_home = os.environ.get("HERMES_HOME")
            if process_home:
                return Path(process_home).expanduser()
            if os.name == "nt" and os.environ.get("LOCALAPPDATA"):
                return Path(os.environ["LOCALAPPDATA"]) / "hermes"
            return Path.home() / ".hermes"
        return Path(get_hermes_home()).expanduser()

    def _runtime(self, agent: str, identity: RequestIdentity | None = None,
                 delivery_only: bool = False, *, bound_home: Path | None = None,
                 review_only: bool = False) -> Plur1busRuntime | None:
        hermes_home = bound_home or self._hermes_home()
        config_path = hermes_home / "plugins" / "plur1bus" / "config.json"
        try:
            provider_config = json.loads(config_path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            provider_config = {}
        except (OSError, ValueError):
            if delivery_only:
                LOGGER.warning("Skipping delivery because the profile configuration is unreadable")
                return None
            raise
        if not isinstance(provider_config, dict):
            if delivery_only:
                return None
            raise ValueError("Invalid PLUR1BUS configuration")
        profile = (identity.profile if identity else None) or (
            hermes_home.name if hermes_home.parent.name == "profiles" else "default")
        settings = provider_config.get("profileSettings", {})
        if not isinstance(settings, dict) or not isinstance(settings.get(profile, {}), dict):
            if delivery_only:
                return None
            raise ValueError("Invalid PLUR1BUS profile settings")
        raw_config = provider_config
        provider_config = Plur1busMemoryProvider._deep_merge(provider_config, settings.get(profile, {}))
        aliases = provider_config.get("agentAliases", {})
        if isinstance(aliases, dict):
            agent = str(aliases.get(agent, agent))
        if review_only and (not identity or identity.platform != "telegram"):
            recall = provider_config.get("recall", {})
            weighting = recall.get("contextWeighting", {}) if isinstance(recall, dict) else {}
            owners = weighting.get("owners", {}) if isinstance(weighting, dict) else {}
            peers = option_row(owners, agent)
            if (not identity or identity.platform not in {"slack", "discord"} or not isinstance(peers, list)
                    or f"{identity.platform}:{identity.user_id}" not in peers):
                return None
        # Use the exact same policy snapshot for authorization and construction.
        # An unrelated group must not open a store, start workers or acquire a lease.
        if delivery_only and (not isinstance(provider_config, dict)
                              or not is_mutation_authorized(provider_config, identity)):
            return None
        provider_config = Plur1busMemoryProvider.resolve_profile_snapshot(hermes_home, profile, raw_config)
        provider_config.update(hermesHome=str(hermes_home), _hermesProfile=profile,
                               _hermesThreadId=identity.thread_id if identity else "",
                               _hermesChatType=identity.chat_type if identity else "")
        data_dir = Path(str(provider_config.get("dataDir") or "plur1bus")).expanduser()
        if not data_dir.is_absolute():
            data_dir = hermes_home / data_dir
        scope = identity.as_scope() if identity is not None else {}
        if (identity is None or not identity.scope_type) and provider_config.get("scopeType"):
            scope["scopeType"] = provider_config["scopeType"]
        return Plur1busRuntime(data_dir, provider_config, agent, scope)

    def _config_path(self) -> Path:
        """Return the one authoritative provider config path."""
        hermes_home = self._hermes_home()
        return hermes_home / "plugins" / "plur1bus" / "config.json"

    def _agent_and_arguments(self, tokens: list[str]) -> tuple[str, list[str]]:
        arguments = list(tokens)
        agent = str(self.config.get("agentId") or "")
        if "--agent" in arguments:
            index = arguments.index("--agent")
            if index + 1 >= len(arguments):
                raise ValueError("--agent requires an identifier")
            agent = arguments[index + 1]
            del arguments[index:index + 2]
        if not agent:
            hermes_home = self._hermes_home()
            try:
                provider_config = json.loads((hermes_home / "plugins" / "plur1bus" / "config.json").read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                provider_config = {}
            agent = str(provider_config.get("agentId") or "default")
        return agent, arguments

    @staticmethod
    def _require_id(arguments: list[str], operation) -> str:
        if not arguments:
            return "A memory UUID is required."
        return json.dumps(operation(arguments[0]), ensure_ascii=False, indent=2)

    @staticmethod
    def _doctor(runtime: Plur1busRuntime, domain: Plur1busDomain, table: Any) -> dict[str, Any]:
        return {
            "status": "healthy" if table is not None else "empty",
            "agentId": runtime.agent_id,
            "dataDir": str(runtime.data_dir),
            "memoryRows": table.count_rows() if table is not None else 0,
            "features": domain.status(
                **Plur1busControlsPlugin._scope_kwargs(runtime)
            ),
            "embeddingProvider": runtime.config.get("embedding", {}).get("provider"),
            "rerankerProvider": runtime.config.get("reranker", {}).get("provider"),
        }


def register(ctx: Any) -> None:
    """Hermes general-plugin entrypoint."""
    Plur1busControlsPlugin().bootstrap(ctx)
