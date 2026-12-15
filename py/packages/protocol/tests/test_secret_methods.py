import json
import logging

import pytest
from clamator_protocol.contract import Contract, MethodEntry
from clamator_protocol.envelope import NotificationEnvelope, RequestEnvelope
from clamator_protocol.error import RpcError
from clamator_protocol.server_core import RpcServerCore
from pydantic import BaseModel

SECRET = "sk-ant-SECRET-VALUE-123"
LOGGER_NAME = "clamator_protocol.server_core"


class AddP(BaseModel):
    api_key: int
    n: int


class Res(BaseModel):
    ok: bool


class FireP(BaseModel):
    api_key: str


keys = Contract(
    service="keys",
    methods={
        "add": MethodEntry(params_model=AddP, result_model=Res, handler_attr="add"),
        "list": MethodEntry(params_model=FireP, result_model=Res, handler_attr="list"),
        "fire": MethodEntry(params_model=FireP, result_model=None, handler_attr="fire"),
    },
)


class FakeTransport:
    def __init__(self):
        self.dispatchers = {}
        self.calls = []

    async def register_service(self, name, dispatch, **kwargs):
        self.dispatchers[name] = dispatch
        self.calls.append(kwargs)

    async def send(self, env, *, timeout): raise AssertionError

    async def notify(self, env): pass

    async def start(self): pass

    async def stop(self): pass


class OldTransport(FakeTransport):
    async def register_service(self, name, dispatch):
        self.dispatchers[name] = dispatch


def req(method, params):
    return RequestEnvelope(
        service="keys", method=method, full_method=f"keys.{method}",
        params=params, id="i1", raw={},
    )


def all_log_text(caplog):
    out = []
    for r in caplog.records:
        out.append(r.getMessage())
        out.append(repr(getattr(r, "clamator", None)))
        if r.exc_info:
            out.append(repr(r.exc_info[1]))
        out.append(r.exc_text or "")
    return "\n".join(out)


async def test_secret_set_passed_to_transport_only_when_used():
    class Svc: ...
    t = FakeTransport()
    s = RpcServerCore(t)
    s.register_service(keys, Svc(), secret_methods=["add", "fire"])
    await s.start()
    assert t.calls == [{
        "secret_methods": frozenset({"add", "fire"}),
        "known_methods": frozenset({"add", "list", "fire"}),
    }]

    t2 = FakeTransport()
    s2 = RpcServerCore(t2)
    s2.register_service(keys, Svc())
    await s2.start()
    assert t2.calls == [{}]


async def test_transport_without_support_fails_loudly():
    class Svc: ...
    t = OldTransport()
    s = RpcServerCore(t)
    s.register_service(keys, Svc(), secret_methods=["add"])
    with pytest.raises(TypeError):
        await s.start()


def test_unknown_secret_method_rejected():
    s = RpcServerCore(FakeTransport())
    with pytest.raises(ValueError, match="nope"):
        s.register_service(keys, object(), secret_methods=["nope"])


async def test_params_validation_error_echoes_no_input(caplog):
    class Svc:
        async def add(self, p): return Res(ok=True)

    caplog.set_level(logging.DEBUG, logger=LOGGER_NAME)
    t = FakeTransport()
    s = RpcServerCore(t)
    s.register_service(keys, Svc(), secret_methods=["add"])
    await s.start()
    reply = await t.dispatchers["keys"](req("add", {"api_key": SECRET, "n": SECRET}))
    assert reply["error"]["code"] == -32602
    assert SECRET not in json.dumps(reply)
    assert "input" not in json.dumps(reply)
    assert "api_key" in json.dumps(reply)  # still names the offending field
    assert caplog.records
    assert SECRET not in all_log_text(caplog)


async def test_non_secret_method_keeps_input():
    class Svc:
        async def list(self, p): return Res(ok=True)

    t = FakeTransport()
    s = RpcServerCore(t)
    s.register_service(keys, Svc(), secret_methods=["add"])
    await s.start()
    reply = await t.dispatchers["keys"](req("list", {"api_key": 5}))
    assert SECRET not in json.dumps(reply)
    reply = await t.dispatchers["keys"](req("list", {"api_key": {"x": SECRET}}))
    assert SECRET in json.dumps(reply)


async def test_handler_exception_and_result_validation_echo_nothing(caplog):
    mode = {"m": "throw"}

    class Svc:
        async def add(self, p):
            if mode["m"] == "throw":
                raise ValueError(f"bad key {SECRET}")
            if mode["m"] == "rpc":
                raise RpcError(-32001, "denied", {"why": "x"})
            return {"ok": SECRET}

    caplog.set_level(logging.DEBUG, logger=LOGGER_NAME)
    t = FakeTransport()
    s = RpcServerCore(t)
    s.register_service(keys, Svc(), secret_methods=["add"])
    await s.start()
    params = {"api_key": 1, "n": 1}
    r1 = await t.dispatchers["keys"](req("add", params))
    assert r1["error"]["code"] == -32603
    mode["m"] = "bad"
    r2 = await t.dispatchers["keys"](req("add", params))
    assert r2["error"]["code"] == -32603
    mode["m"] = "rpc"
    r3 = await t.dispatchers["keys"](req("add", params))
    assert r3["error"] == {"code": -32001, "message": "denied", "data": {"why": "x"}}
    assert SECRET not in json.dumps([r1, r2])
    assert len(caplog.records) >= 2
    assert SECRET not in all_log_text(caplog)


async def test_notification_validation_failure_logs_no_input(caplog):
    class Svc:
        async def fire(self, p): pass

    caplog.set_level(logging.DEBUG, logger=LOGGER_NAME)
    t = FakeTransport()
    s = RpcServerCore(t)
    s.register_service(keys, Svc(), secret_methods=["fire"])
    await s.start()
    env = NotificationEnvelope(
        service="keys", method="fire", full_method="keys.fire",
        params={"api_key": {"v": SECRET}}, raw={},
    )
    assert await t.dispatchers["keys"](env) is None
    assert caplog.records
    assert SECRET not in all_log_text(caplog)
