"""The loops survive a lost stream, group or Redis, without log floods."""
import asyncio
import contextlib
import logging
import time
from urllib.parse import urlparse

from clamator_over_redis import RedisRpcClient, RedisRpcServer
from clamator_protocol import Contract, MethodEntry
from pydantic import BaseModel
from redis.asyncio import Redis

SERVER_LOGGER = "clamator_over_redis.server_transport"


class AddP(BaseModel):
    a: int
    b: int


class AddR(BaseModel):
    sum: int


arith = Contract(
    service="arith",
    methods={"add": MethodEntry(params_model=AddP, result_model=AddR, handler_attr="add")},
)


class Svc:
    async def add(self, p): return AddR(sum=p.a + p.b)


class Proxy:
    """TCP proxy in front of Redis that can be switched off and on."""

    def __init__(self, host: str, port: int) -> None:
        self.target = (host, port)
        self.server: asyncio.Server | None = None
        self.port = 0
        self.conns: list[asyncio.StreamWriter] = []

    async def _pipe(self, r, w):
        try:
            while data := await r.read(65536):
                w.write(data)
                await w.drain()
        except Exception:
            pass
        finally:
            w.close()

    async def _handle(self, cr, cw):
        try:
            ur, uw = await asyncio.open_connection(*self.target)
        except OSError:
            cw.close()
            return
        self.conns += [cw, uw]
        await asyncio.gather(self._pipe(cr, uw), self._pipe(ur, cw))

    async def up(self):
        self.server = await asyncio.start_server(self._handle, "127.0.0.1", self.port)
        self.port = self.server.sockets[0].getsockname()[1]

    async def down(self):
        assert self.server is not None
        self.server.close()
        for w in self.conns:
            w.close()
        self.conns.clear()
        await asyncio.sleep(0.05)
        self.server = None


def _records(caplog, min_level=logging.WARNING):
    return [r for r in caplog.records if r.name == SERVER_LOGGER and r.levelno >= min_level]


async def test_stream_deleted_while_running_recovers_with_one_warning(
    redis_url, key_prefix, cleanup, caplog,
):
    caplog.set_level(logging.INFO, logger=SERVER_LOGGER)
    rs, rc, rd = (Redis.from_url(redis_url) for _ in range(3))
    server = RedisRpcServer(redis=rs, key_prefix=key_prefix)
    server.register_service(arith, Svc())
    await server.start()
    client = RedisRpcClient(redis=rc, key_prefix=key_prefix, default_timeout_ms=8000)
    await client.start()
    try:
        assert (await client.call("arith", "add", {"a": 1, "b": 2}))["sum"] == 3
        await rd.delete(f"{key_prefix}:cmds:arith")
        await asyncio.sleep(1.5)
        t0 = time.monotonic()
        assert (await client.call("arith", "add", {"a": 2, "b": 3}))["sum"] == 5
        assert time.monotonic() - t0 < 5
        await asyncio.sleep(1.5)
        recs = _records(caplog)
        assert len(recs) == 1, [r.getMessage() for r in recs]
        assert recs[0].levelno == logging.WARNING
        assert "service=arith" in recs[0].getMessage()
        assert "made again" in recs[0].getMessage()
    finally:
        await client.stop()
        await server.stop()
        await rd.aclose()
        await rs.aclose()
        await rc.aclose()


async def test_unreachable_redis_gives_bounded_log_and_recovers(
    redis_url, key_prefix, cleanup, caplog,
):
    caplog.set_level(logging.INFO, logger=SERVER_LOGGER)
    u = urlparse(redis_url)
    proxy = Proxy(u.hostname, u.port)
    await proxy.up()
    rs = Redis.from_url(f"redis://127.0.0.1:{proxy.port}")
    rc = Redis.from_url(redis_url)
    server = RedisRpcServer(redis=rs, key_prefix=key_prefix, consumer_claim_idle_ms=1000)
    server.register_service(arith, Svc())
    await server.start()
    client = RedisRpcClient(redis=rc, key_prefix=key_prefix, default_timeout_ms=15000)
    await client.start()
    try:
        assert (await client.call("arith", "add", {"a": 1, "b": 1}))["sum"] == 2
        await proxy.down()
        await asyncio.sleep(5)
        down_recs = _records(caplog)
        # one run of errors per loop (consumer, reclaim): the first error each, nothing more
        assert 1 <= len(down_recs) <= 4, [r.getMessage() for r in down_recs]
        assert any(r.exc_info for r in down_recs)
        await proxy.up()
        assert (await client.call("arith", "add", {"a": 4, "b": 4}))["sum"] == 8
        await asyncio.sleep(1)
        infos = [r for r in _records(caplog, logging.INFO) if r.levelno == logging.INFO]
        assert any("service=arith" in r.getMessage() and "errors" in r.getMessage() for r in infos)
        assert len(_records(caplog)) <= 4
    finally:
        await client.stop()
        await server.stop()
        await proxy.down() if proxy.server else None
        await rs.aclose()
        await rc.aclose()


async def test_cancel_during_backoff_ends_promptly(redis_url, key_prefix, cleanup):
    u = urlparse(redis_url)
    proxy = Proxy(u.hostname, u.port)
    await proxy.up()
    rs = Redis.from_url(f"redis://127.0.0.1:{proxy.port}")
    server = RedisRpcServer(redis=rs, key_prefix=key_prefix)
    server.register_service(arith, Svc())
    await server.start()
    try:
        await proxy.down()
        await asyncio.sleep(6)  # backoff has grown past a second by now
        t0 = time.monotonic()
        await server.stop()
        assert time.monotonic() - t0 < 1.0
    finally:
        with contextlib.suppress(Exception):
            await rs.aclose()


class AlwaysNoGroupRedis:
    """Redis stub whose group is gone again on every read."""

    def __init__(self) -> None:
        self.creates = 0

    async def xgroup_create(self, *args, **kwargs):
        self.creates += 1

    async def xreadgroup(self, *args, **kwargs):
        await asyncio.sleep(0)  # let timers run, as a real read would
        raise RuntimeError("NOGROUP No such key or consumer group")

    async def xautoclaim(self, *args, **kwargs):
        await asyncio.sleep(0)
        raise RuntimeError("NOGROUP No such key or consumer group")

    async def aclose(self):
        pass


async def test_nogroup_on_every_read_backs_off():
    stub = AlwaysNoGroupRedis()
    server = RedisRpcServer(redis=stub, key_prefix="kp")
    server.register_service(arith, Svc())
    await server.start()
    creates_at_start = stub.creates
    await asyncio.sleep(1.5)
    await server.stop()
    # 0.1 + 0.2 + 0.4 + 0.8 s of backoff: at most about 5 remakes for the consumer loop
    assert stub.creates - creates_at_start <= 8
