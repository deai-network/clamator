from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import Iterable
from dataclasses import dataclass
from typing import Any

from pydantic import ValidationError

from .contract import Contract
from .envelope import (
    Envelope,
    NotificationEnvelope,
    RequestEnvelope,
    build_error_response,
    build_success_response,
)
from .error import RpcError, exception_to_error_data
from .transport import Dispatcher, Transport

logger = logging.getLogger(__name__)


@dataclass
class _ServiceEntry:
    contract: Contract
    handler_instance: Any
    secret_methods: frozenset[str] = frozenset()


def _redacted_errors(e: ValidationError) -> list[dict[str, Any]]:
    """Issue locations and types only; input, context, message and url can echo the value."""
    return [{"loc": list(err["loc"]), "type": err["type"]} for err in e.errors(
        include_url=False, include_context=False, include_input=False,
    )]


class RpcServerCore:
    def __init__(self, transport: Transport) -> None:
        self._transport = transport
        self._services: dict[str, _ServiceEntry] = {}
        self._state: str = "idle"
        self._inflight: set[asyncio.Task[Any]] = set()

    def register_service(
        self, contract: Contract, instance: Any, *, secret_methods: Iterable[str] = (),
    ) -> None:
        """Register a service.

        `secret_methods` lists wire method names whose params carry secrets. For
        those, the transport deletes the command entry once handled, and the
        server never echoes params in error replies or log records.
        """
        if contract.service in self._services:
            raise ValueError(f'service "{contract.service}" already registered on this server')
        secrets = frozenset(secret_methods)
        for m in sorted(secrets):
            if m not in contract.methods:
                raise ValueError(f'secret method "{m}" is not in contract "{contract.service}"')
        self._services[contract.service] = _ServiceEntry(
            contract=contract, handler_instance=instance, secret_methods=secrets,
        )

    def _dispatcher(self, service_name: str) -> Dispatcher:
        async def dispatch(env: Envelope) -> dict[str, Any] | None:  # noqa: PLR0911,PLR0912  # dispatcher has many error-response branches
            entry = self._services.get(service_name)
            if not isinstance(env, (RequestEnvelope, NotificationEnvelope)):
                return None
            is_notification = isinstance(env, NotificationEnvelope)
            rpc_id = None if is_notification else env.id
            if entry is None:
                return None if is_notification else build_error_response(
                    rpc_id, -32601, "Method not found"
                )
            method_entry = entry.contract.methods.get(env.method)
            if method_entry is None:
                return None if is_notification else build_error_response(
                    rpc_id, -32601, "Method not found"
                )
            secret = env.method in entry.secret_methods
            try:
                params = method_entry.params_model.model_validate(env.params)
            except ValidationError as e:
                errors = _redacted_errors(e) if secret else e.errors()
                logger.warning(
                    "RPC params validation failed: %s.%s id=%s",
                    service_name, env.method, rpc_id,
                    extra={"clamator": {
                        "service": service_name, "method": env.method,
                        "rpc_id": rpc_id, "errors": errors,
                    }},
                )
                if is_notification:
                    return None
                return build_error_response(
                    rpc_id, -32602, "Invalid params", {"errors": errors}
                )
            handler = getattr(entry.handler_instance, method_entry.handler_attr, None)
            if handler is None:
                return None if is_notification else build_error_response(
                    rpc_id, -32601, "Method not found"
                )

            task = asyncio.create_task(handler(params))
            self._inflight.add(task)
            try:
                result = await task
            except RpcError as e:
                if is_notification:
                    return None
                return build_error_response(rpc_id, e.code, e.message, e.data)
            except Exception as e:  # noqa: BLE001
                if secret:
                    # The exception text may echo the params: log the type only.
                    logger.error(
                        "RPC handler raised: %s.%s id=%s (%s)",
                        service_name, env.method, rpc_id, type(e).__name__,
                        extra={"clamator": {
                            "service": service_name, "method": env.method, "rpc_id": rpc_id,
                        }},
                    )
                else:
                    logger.exception(
                        "RPC handler raised: %s.%s id=%s",
                        service_name, env.method, rpc_id,
                        extra={"clamator": {
                            "service": service_name, "method": env.method, "rpc_id": rpc_id,
                        }},
                    )
                if is_notification:
                    return None
                return build_error_response(
                    rpc_id, -32603, "Internal error",
                    {"name": type(e).__name__} if secret else exception_to_error_data(e),
                )
            finally:
                self._inflight.discard(task)

            if is_notification or method_entry.result_model is None:
                return None
            try:
                validated = method_entry.result_model.model_validate(result)
            except ValidationError as e:
                errors = _redacted_errors(e) if secret else e.errors()
                logger.error(
                    "RPC result validation failed: %s.%s id=%s errors=%s",
                    service_name, env.method, rpc_id, errors,
                    extra={"clamator": {
                        "service": service_name, "method": env.method,
                        "rpc_id": rpc_id, "errors": errors,
                    }},
                )
                return build_error_response(
                    rpc_id, -32603, "Result validation failed", {"errors": errors}
                )
            return build_success_response(rpc_id, validated.model_dump(mode='json', by_alias=True))
        return dispatch

    async def start(self) -> None:
        if self._state == "started":
            return
        if self._state == "stopped":
            raise RuntimeError("server has been stopped")
        for name, entry in self._services.items():
            # Only pass the option when used, so transports that predate it keep working;
            # one that ignores it would keep secrets, so it must fail loudly instead.
            if entry.secret_methods:
                await self._transport.register_service(
                    name, self._dispatcher(name), secret_methods=entry.secret_methods,
                    known_methods=frozenset(entry.contract.methods),
                )
            else:
                await self._transport.register_service(name, self._dispatcher(name))
        await self._transport.start()
        self._state = "started"

    async def stop(self, *, grace_ms: int = 5000) -> None:
        if self._state != "started":
            self._state = "stopped"
            return
        deadline = time.monotonic() + grace_ms / 1000
        while self._inflight and time.monotonic() < deadline:
            await asyncio.wait(self._inflight, timeout=0.05, return_when=asyncio.ALL_COMPLETED)
        await self._transport.stop()
        self._state = "stopped"
