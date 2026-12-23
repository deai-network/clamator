from __future__ import annotations

import asyncio
import json
import logging
import os
import uuid
from typing import Any

from clamator_protocol import (
    ClamatorTransportError,
    Dispatcher,
    parse_envelope,
)
from redis.asyncio import Redis

from ._error_run import ErrorRun
from .keys import command_stream, consumer_group_name, consumer_name

logger = logging.getLogger(__name__)


class ServerRedisTransport:
    def __init__(
        self, *, redis: Redis | None = None, redis_url: str | None = None,
        key_prefix: str,
        instance_id: str | None = None,
        consumer_claim_idle_ms: int = 60_000,
        reply_stream_maxlen: int = 1024,
        shutdown_grace_ms: int = 5_000,
    ) -> None:
        if redis is not None and redis_url is not None:
            raise ClamatorTransportError("provide either `redis` or `redis_url`, not both")
        if redis is not None:
            self._redis = redis
            self._owns_redis = False
        else:
            url = redis_url or os.environ.get("REDIS_URL") or "redis://localhost:6379"
            self._redis = Redis.from_url(url)
            self._owns_redis = True
        self._key_prefix = key_prefix
        self.instance_id = instance_id or str(uuid.uuid4())
        self._claim_idle_ms = consumer_claim_idle_ms
        self._reply_stream_maxlen = reply_stream_maxlen
        self._shutdown_grace_ms = shutdown_grace_ms
        self._dispatchers: dict[str, Dispatcher] = {}
        self._secret_methods: dict[str, frozenset[str]] = {}
        self._known_methods: dict[str, frozenset[str]] = {}
        self._state = "idle"
        self._tasks: list[asyncio.Task[Any]] = []

    async def register_service(
        self, name: str, dispatch: Dispatcher, *, secret_methods: frozenset[str] = frozenset(),
        known_methods: frozenset[str] = frozenset(),
    ) -> None:
        self._dispatchers[name] = dispatch
        if secret_methods:
            self._secret_methods[name] = frozenset(secret_methods)
            self._known_methods[name] = frozenset(known_methods) | frozenset(secret_methods)
        else:
            self._secret_methods.pop(name, None)
            self._known_methods.pop(name, None)

    async def send(self, env: dict[str, Any], *, timeout: float) -> dict[str, Any]:
        raise NotImplementedError("server transport cannot send requests")

    async def notify(self, env: dict[str, Any]) -> None:
        raise NotImplementedError("server transport cannot send notifications")

    async def start(self) -> None:
        if self._state == "stopped":
            raise ClamatorTransportError("transport has been stopped")
        if self._state == "started":
            return
        self._state = "started"
        for service in self._dispatchers:
            stream = command_stream(self._key_prefix, service)
            group = consumer_group_name(service)
            await self._make_group(stream, group)
            self._tasks.append(asyncio.create_task(self._consumer_loop(service)))
            self._tasks.append(asyncio.create_task(self._reclaim_loop(service)))

    async def _make_group(self, stream: str, group: str) -> None:
        try:
            await self._redis.xgroup_create(stream, group, id="$", mkstream=True)
        except Exception as e:
            if "BUSYGROUP" not in str(e):
                raise

    async def _remake_group(self, service: str, stream: str, group: str) -> None:
        """The stream or group is gone (Redis lost its data): make them again."""
        await self._make_group(stream, group)
        logger.warning(
            "redis consumer group was missing and was made again: service=%s stream=%s group=%s",
            service, stream, group,
            extra={"clamator": {"service": service}},
        )

    async def stop(self) -> None:
        if self._state != "started":
            self._state = "stopped"
            return
        self._state = "stopped"
        for t in self._tasks:
            t.cancel()
        try:
            await asyncio.wait_for(
                asyncio.gather(*self._tasks, return_exceptions=True),
                timeout=self._shutdown_grace_ms / 1000,
            )
        except TimeoutError:
            pass
        self._tasks.clear()
        if self._owns_redis:
            try:
                await self._redis.aclose()
            except Exception:
                pass

    async def _consumer_loop(self, service: str) -> None:
        stream = command_stream(self._key_prefix, service)
        group = consumer_group_name(service)
        consumer = consumer_name(service, self.instance_id)
        run = ErrorRun(logger, "consumer", service)
        while self._state == "started":
            try:
                results = await self._redis.xreadgroup(
                    group, consumer, {stream: ">"}, block=1000, count=16,
                )
                run.ok()
                if not results:
                    continue
                for _, entries in results:
                    for entry_id, fields in entries:
                        await self._handle_entry(service, stream, group, entry_id, fields)
            except asyncio.CancelledError:
                return
            except Exception as e:
                try:
                    if "NOGROUP" in str(e):
                        await self._remake_group(service, stream, group)
                        # A group lost on every read must not spin: it counts as an error.
                        await asyncio.sleep(run.counted())
                        continue
                except asyncio.CancelledError:
                    return
                except Exception as e2:
                    e = e2
                await asyncio.sleep(run.failed(e))

    async def _reclaim_loop(self, service: str) -> None:
        stream = command_stream(self._key_prefix, service)
        group = consumer_group_name(service)
        consumer = consumer_name(service, self.instance_id)
        run = ErrorRun(logger, "reclaim", service)
        while self._state == "started":
            try:
                await asyncio.sleep(max(1.0, self._claim_idle_ms / 4000))
                claimed = await self._redis.xautoclaim(
                    stream, group, consumer, min_idle_time=self._claim_idle_ms, count=32,
                )
                run.ok()
                # claimed: (next_cursor, [(id, fields), ...], deleted_ids)
                _, entries, _ = claimed if len(claimed) == 3 else (claimed[0], claimed[1], [])  # noqa: PLR2004  # xautoclaim returns a 3-tuple in newer Redis; arity check
                for entry_id, fields in entries or []:
                    await self._handle_entry(service, stream, group, entry_id, fields)
            except asyncio.CancelledError:
                return
            except Exception as e:
                try:
                    if "NOGROUP" in str(e):
                        await self._remake_group(service, stream, group)
                        # A group lost on every read must not spin: it counts as an error.
                        await asyncio.sleep(run.counted())
                        continue
                except asyncio.CancelledError:
                    return
                except Exception as e2:
                    e = e2
                await asyncio.sleep(run.failed(e))

    async def _finish_entry(self, stream: str, group: str, entry_id: Any, secret: bool) -> None:
        """XACK the entry; for a secret one also XDEL it (atomically) so the params do not stay."""
        if secret:
            async with self._redis.pipeline(transaction=True) as pipe:
                pipe.xack(stream, group, entry_id)
                pipe.xdel(stream, entry_id)
                await pipe.execute()
        else:
            await self._redis.xack(stream, group, entry_id)

    async def _handle_entry(
        self, service: str, stream: str, group: str, entry_id: Any, fields: dict[Any, Any],
    ) -> None:
        secrets = self._secret_methods.get(service)
        # An entry that cannot be classified (no envelope, not JSON, not an envelope) is dropped;
        # on a service with secret methods it is deleted too, since it may hold one.
        unclassified = secrets is not None
        env_b = fields.get(b"envelope") or fields.get("envelope")
        if env_b is None:
            await self._finish_entry(stream, group, entry_id, unclassified)
            return
        if isinstance(env_b, bytes):
            env_b = env_b.decode()
        reply_to = fields.get(b"reply-to") or fields.get("reply-to")
        if isinstance(reply_to, bytes):
            reply_to = reply_to.decode()
        try:
            env_obj = json.loads(env_b)
            parsed = parse_envelope(env_obj)
        except Exception:
            logger.warning(
                "redis poison envelope: service=%s entry=%s",
                service, entry_id,
                # Without the traceback on a secret service: a parse error can quote the payload.
                exc_info=not unclassified,
                extra={"clamator": {"service": service, "entry_id": str(entry_id)}},
            )
            await self._finish_entry(stream, group, entry_id, unclassified)
            return
        # On a service with secret methods, a method that is not in the contract is deleted too.
        known = self._known_methods.get(service, frozenset())
        method = getattr(parsed, "method", None)
        secret = secrets is not None and method is not None and (
            method in secrets or method not in known
        )
        dispatcher = self._dispatchers.get(service)
        if dispatcher is None:
            await self._finish_entry(stream, group, entry_id, secret)
            return
        reply = await dispatcher(parsed)
        # A secret entry is deleted before the reply goes out: the value leaves Redis as soon
        # as it is handled. (If the reply XADD then fails, the call is not redelivered.)
        if secret:
            await self._finish_entry(stream, group, entry_id, True)
        if reply_to and reply is not None:
            await self._redis.xadd(
                reply_to, {"type": "rpc", "envelope": json.dumps(reply)},
                maxlen=self._reply_stream_maxlen, approximate=True,
            )
        if not secret:
            await self._finish_entry(stream, group, entry_id, False)
