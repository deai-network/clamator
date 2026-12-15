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


async def _until(fn, seconds=3.0):
    loop = asyncio.get_running_loop()
    end = loop.time() + seconds
    while loop.time() < end:
        if await fn():
            return True
        await asyncio.sleep(0.05)
    return await fn()


def _raw(method, params):
    return json.dumps({"jsonrpc": "2.0", "method": method, "params": params, "id": "raw-1"})


async def test_unknown_method_entry_deleted(redis_url, key_prefix, cleanup):
    server, client, probe, stream, conns = await _setup(redis_url, key_prefix)
    await probe.xadd(stream, {"type": "rpc", "envelope": _raw("vault.nope", {"key": SECRET}),
                              "reply-to": f"{key_prefix}:rp"})

    async def empty():
        return await probe.xlen(stream) == 0
    assert await _until(empty)
    await _close(server, client, probe, conns)


async def test_unknown_method_kept_without_secret_methods(redis_url, key_prefix, cleanup):
    server, client, probe, stream, conns = await _setup(redis_url, key_prefix, secret=False)
    await probe.xadd(stream, {"type": "rpc", "envelope": _raw("vault.nope", {"key": SECRET}),
                              "reply-to": f"{key_prefix}:rp"})
    await asyncio.sleep(0.5)
    assert await probe.xlen(stream) == 1
    await _close(server, client, probe, conns)


async def test_poison_and_envelope_less_entries_deleted(redis_url, key_prefix, cleanup):
    server, client, probe, stream, conns = await _setup(redis_url, key_prefix)
    await probe.xadd(stream, {"type": "rpc", "envelope": f"{{not json {SECRET}"})
    await probe.xadd(stream, {"type": "rpc", "envelope": json.dumps({"key": SECRET})})
    await probe.xadd(stream, {"type": "rpc", "other": SECRET})

    async def empty():
        return await probe.xlen(stream) == 0
    assert await _until(empty)
    await _close(server, client, probe, conns)


async def test_entry_deleted_when_reply_xadd_fails(redis_url, key_prefix, cleanup):
    server, client, probe, stream, conns = await _setup(redis_url, key_prefix)
    await probe.set(f"{key_prefix}:notastream", "x")
    await probe.xadd(stream, {"type": "rpc", "envelope": _raw("vault.store", {"key": SECRET}),
                              "reply-to": f"{key_prefix}:notastream"})

    async def empty():
        return await probe.xlen(stream) == 0
    assert await _until(empty)
    await _close(server, client, probe, conns)


async def test_reclaimed_secret_entry_deleted(redis_url, key_prefix, cleanup):
    class Hang(Svc):
        async def store(self, p):
            await asyncio.Event().wait()

    rs1, rs2, rc, probe = (Redis.from_url(redis_url) for _ in range(4))
    s1 = RedisRpcServer(redis=rs1, key_prefix=key_prefix, instance_id="srv-die",
                        consumer_claim_idle_ms=200, shutdown_grace_ms=0)
    s1.register_service(vault, Hang(), secret_methods=["store"])
    await s1.start()
    client = RedisRpcClient(redis=rc, key_prefix=key_prefix, default_timeout_ms=5000)
    await client.start()
    call = asyncio.create_task(client.call("vault", "store", {"key": SECRET}))
    await asyncio.sleep(0.2)
    stream = f"{key_prefix}:cmds:vault"
    assert await probe.xlen(stream) == 1
    await s1.stop(grace_ms=0)
    s2 = RedisRpcServer(redis=rs2, key_prefix=key_prefix, instance_id="srv-recover",
                        consumer_claim_idle_ms=200)
    s2.register_service(vault, Svc(), secret_methods=["store"])
    await s2.start()
    assert await call == {"ok": True}
    assert await probe.xlen(stream) == 0
    await client.stop()
    await s2.stop()
    for c in (rs1, rs2, rc, probe):
        await c.aclose()
