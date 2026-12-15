# Secret commands: do not leave pasted secrets in Redis

Date: 2026-12-15. Status: implemented on branch `optiochief/secret-commands`, not released.

## Problem

`ClientRedisTransport` `XADD`s every command to `<prefix>:cmds:<service>` with no `MAXLEN`. `ServerRedisTransport` only `XACK`s a handled entry. An acknowledged entry stays in the stream, so a secret passed as a param (a pasted session key, an API key) sits in Redis in plain text until someone trims the stream by hand. Also, a pydantic validation error replies `-32602` with `data.errors[].input`, which echoes the value; zod's `ZodError.message` and issue `received` do the same on the TS side. That reply lands in the reply stream and in logs.

## Decision

The owner chose to fix this in clamator itself (not by encrypting values in optio, not by accepting it).

1. **Per-method `secret` flag, server side.** Set where the server registers a service: `registerService(contract, handlers, { secretMethods })` (TS), `register_service(contract, instance, secret_methods=...)` (Py). Names are wire method names; an unknown name is an error. The contract and the wire envelope are unchanged, so codegen and clients are untouched.
2. **Delete after handling.** `RpcServerCore` passes the set to `Transport.registerService(name, dispatch, opts)`, only when it is non-empty. A transport that predates the argument then keeps working for services without secrets, and fails loudly for services with them (Py: `TypeError` from `start()`). `ServerRedisTransport` `XACK`+`XDEL`s the entry in one `MULTI`, before it sends the reply, so the value is gone as soon as it was handled, whatever the outcome. Cost: if the reply `XADD` then fails, the call is not redelivered (for other methods it is). The core also passes `knownMethods` / `known_methods` (every method of the contract) with the secret set, so a command for a method that is not in the contract (version skew, a typo) is deleted too on such a service. Entries that cannot be classified (no `envelope` field, not JSON, not an envelope) are dropped anyway; on a service with secret methods they are also deleted, and their parse error is not logged with its message, since a JSON syntax error can quote the payload. Over-memory keeps nothing and accepts and ignores the options (TS and Py alike).
3. **No echo.** For a secret method the core:
   - params and result validation errors: reply data and log carry issue location and type only (TS: `code`, `path`; Py: `loc`, `type`). No `input`, `received`, `ctx`, `msg`, url.
   - handler exceptions: reply data is `{ name }` only, the log has no error object or traceback (TS: `errorName` field; Py: type name in the message).
   - `RpcError` raised by the handler passes through unchanged (its author chose its content).
4. **Client length cap, backstop.** `commandStreamMaxLen` (TS) / `command_stream_maxlen` (Py), default off, adds `MAXLEN ~ N` to command `XADD`s. It trims handled and unhandled entries alike, so it is no substitute for 2; it bounds what a non-secret method or a crash leaves behind. Approximate trimming removes whole macro nodes (about 100 entries), so it only bites above that.

## Not covered

- A secret in the reply (the handler's result). Do not return it.
- Redis persistence (RDB/AOF) and replicas may still hold a deleted entry until rewritten.
- The `path` / `loc` kept in redacted error data: for a dict-keyed field it can hold a caller-chosen key. Accepted as a known limit.
- Logs written by the application's own handler code.
- A crash between handling and `XDEL` leaves the entry until the next claim cycle handles it again (then it is deleted).

## Tests

- Unit (over-memory-free): `ts/packages/protocol/tests/secret-methods.test.ts`, `py/packages/protocol/tests/test_secret_methods.py` (redaction, option plumbing).
- Redis (need `REDIS_URL`): `ts/packages/over-redis/tests/secret-methods.test.ts`, `py/packages/over-redis/tests/test_secret_methods.py` (stream holds no entry after ok, validation failure, handler error, notification; control without the option; cap trims, default does not).
- Interop: `tests/interop/scenarios/secret-method.yaml`, both directions.

## Release notes

Needs a lockstep version bump (new public options in both languages) and the CHANGELOG entry under Unreleased. Publishing needs the owner's explicit word (AGENTS.md section 9).
