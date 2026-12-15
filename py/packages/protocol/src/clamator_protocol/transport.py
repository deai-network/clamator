from __future__ import annotations

from collections.abc import Awaitable, Callable
from typing import Any, Protocol, runtime_checkable

from .envelope import Envelope

Dispatcher = Callable[[Envelope], Awaitable[dict[str, Any] | None]]


@runtime_checkable
class Transport(Protocol):
    async def register_service(
        self, name: str, dispatch: Dispatcher, *, secret_methods: frozenset[str] = frozenset(),
        known_methods: frozenset[str] = frozenset(),
    ) -> None:
        """Register a dispatcher.

        `secret_methods` (wire names) must not outlive handling in a persistent transport.
        `known_methods` lists every method of the contract (passed with `secret_methods`): a
        command for any other method on this service may hold a secret too, so delete it as well.
        """
        ...
    async def send(self, env: dict[str, Any], *, timeout: float) -> dict[str, Any]: ...
    async def notify(self, env: dict[str, Any]) -> None: ...
    async def start(self) -> None: ...
    async def stop(self) -> None: ...
