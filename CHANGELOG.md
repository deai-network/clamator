# Changelog

All notable changes to this project will be documented in this file. Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow lockstep across all packages until 1.0.

## [Unreleased]

## [0.2.1] - 2026-12-15

0.2.0 was tagged but never published (its CI was red from uv drift).

### Added

- Secret methods. `RpcServerCore.registerService(contract, handlers, { secretMethods })` (TS) and `register_service(contract, instance, secret_methods=[...])` (Py) mark methods whose params carry secrets. `ServerRedisTransport` then `XACK`s and `XDEL`s each such command entry once handled (success, handler error, validation error, notification, reclaim path; unclassifiable entries on such a service too), and the core keeps params out of error replies and log records for them (`-32602` data has issue code + path only, no `input`/`received`/`msg`; `-32603` data has the error name only). New optional `Transport.registerService(name, dispatch, opts?)` / `register_service(..., secret_methods=)` argument, passed only when non-empty.
- Client option `commandStreamMaxLen` (TS) / `command_stream_maxlen` (Py): `XADD ... MAXLEN ~ N` on command streams. Off by default.
- Interop scenario `secret-method` and runner checks `secretMethods`, `expect.streamExcludes`, `error.dataExcludes`.
- TS: `Logger` interface (`error`, `warn`) and `consoleLogger` default, exported from `@clamator/protocol` and re-exported by `@clamator/over-memory` and `@clamator/over-redis`. Optional `logger?` constructor option on `RpcServerCore`, `MemoryTransport`, `MemoryRpcServer`, `MemoryRpcClient`, `ServerRedisTransport`, `ClientRedisTransport`, `RedisRpcServer`.

### Changed

- Server-side fault paths in protocol cores and transports now emit log records instead of swallowing silently. Levels: `ERROR` for handler exceptions, result-validation failures, and transport-loop exceptions (consumer / reclaim / reply); `WARNING` for params-validation, poison envelopes, reply-parse failures, and dispatcher-wrapper bridging.
- Py uses module-level `logging.getLogger(__name__)` on `clamator_protocol.server_core`, `clamator_over_memory.transport`, `clamator_over_redis.server_transport`, and `clamator_over_redis.client_transport`. No `basicConfig` added — configuration remains the application's job.
- Wire format unchanged. `RpcError` raised by a handler is the typed-failure path and is intentionally not logged.
