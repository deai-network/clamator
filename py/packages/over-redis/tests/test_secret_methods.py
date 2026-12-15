import asyncio
import json

import pytest
from clamator_over_redis import RedisRpcClient, RedisRpcServer
from clamator_protocol import Contract, MethodEntry, RpcError
from pydantic import BaseModel
from redis.asyncio import Redis

SECRET = "sk-ant-SECRET-VALUE-123"


class StoreP(BaseModel):
    key: str
    n: int = 0


class Ok(BaseModel):
    ok: bool


class ListP(BaseModel):
    q: str


class ListR(BaseModel):
    q: str


vault = Contract(
    service="vault",
    methods={
        "store": MethodEntry(params_model=StoreP, result_model=Ok, handler_attr="store"),
        "list": MethodEntry(params_model=ListP, result_model=ListR, handler_attr="list_"),
        "fire": MethodEntry(params_model=StoreP, result_model=None, handler_attr="fire"),
    },
)


class Svc:
    def __init__(self, throws=False):
        self.throws = throws

    async def store(self, p):
        if self.throws:
            raise ValueError(f"boom {p.key}")
        return Ok(ok=True)

    async def list_(self, p): return ListR(q=p.q)
    async def fire(self, p): pass


async def _setup(redis_url, key_prefix, *, secret=True, throws=False):
    rs, rc, probe = (Redis.from_url(redis_url) for _ in range(3))
    server = RedisRpcServer(redis=rs, key_prefix=key_prefix)
    server.register_service(
        vault, Svc(throws), secret_methods=["store", "fire"] if secret else [],
    )
    await server.start()
    client = RedisRpcClient(redis=rc, key_prefix=key_prefix, default_timeout_ms=3000)
    await client.start()
    return server, client, probe, f"{key_prefix}:cmds:vault", (rs, rc)


async def _close(server, client, probe, conns):
    await client.stop()
    await server.stop()
    for c in (probe, *conns):
        await c.aclose()


async def test_handled_secret_entry_deleted_others_kept(redis_url, key_prefix, cleanup):
    server, client, probe, stream, conns = await _setup(redis_url, key_prefix)
    assert await client.call("vault", "store", {"key": SECRET}) == {"ok": True}
    await client.call("vault", "list", {"q": "visible"})
    dump = json.dumps([[i.decode(), {k.decode(): v.decode() for k, v in f.items()}]
                       for i, f in await probe.xrange(stream)])
    assert SECRET not in dump
    assert "visible" in dump
    assert await probe.xlen(stream) == 1
    assert (await probe.xpending(stream, "vault"))["pending"] == 0
    await _close(server, client, probe, conns)


async def test_validation_failure_deletes_entry_and_echoes_nothing(redis_url, key_prefix, cleanup):
    server, client, probe, stream, conns = await _setup(redis_url, key_prefix)
    with pytest.raises(RpcError) as ei:
        await client.call("vault", "store", {"key": SECRET, "n": SECRET})
    assert ei.value.code == -32602
    assert SECRET not in json.dumps(ei.value.data)
    assert await probe.xlen(stream) == 0
    await _close(server, client, probe, conns)


async def test_handler_exception_deletes_entry(redis_url, key_prefix, cleanup):
    server, client, probe, stream, conns = await _setup(redis_url, key_prefix, throws=True)
    with pytest.raises(RpcError) as ei:
        await client.call("vault", "store", {"key": SECRET})
    assert SECRET not in json.dumps(ei.value.data)
    assert await probe.xlen(stream) == 0
    await _close(server, client, probe, conns)


async def test_secret_notification_deleted(redis_url, key_prefix, cleanup):
    server, client, probe, stream, conns = await _setup(redis_url, key_prefix)
    await client.notify("vault", "fire", {"key": SECRET})
    await asyncio.sleep(0.3)
    assert await probe.xlen(stream) == 0
    await _close(server, client, probe, conns)


async def test_without_option_value_stays(redis_url, key_prefix, cleanup):
    server, client, probe, stream, conns = await _setup(redis_url, key_prefix, secret=False)
    await client.call("vault", "store", {"key": SECRET})
    assert SECRET in json.dumps([f[b"envelope"].decode() for _, f in await probe.xrange(stream)])
    await _close(server, client, probe, conns)


async def test_command_stream_maxlen_trims_and_is_off_by_default(redis_url, key_prefix, cleanup):
    probe = Redis.from_url(redis_url)
    stream = f"{key_prefix}:cmds:vault"
    capped = RedisRpcClient(
        redis=Redis.from_url(redis_url), key_prefix=key_prefix, command_stream_maxlen=10,
    )
    await capped.start()
    for i in range(400):
        await capped.notify("vault", "fire", {"key": f"k{i}"})
    assert await probe.xlen(stream) < 150
    await capped.stop()
    await probe.delete(stream)
    plain = RedisRpcClient(redis=Redis.from_url(redis_url), key_prefix=key_prefix)
    await plain.start()
    for i in range(400):
        await plain.notify("vault", "fire", {"key": f"k{i}"})
    assert await probe.xlen(stream) == 400
    await plain.stop()
    await probe.aclose()
