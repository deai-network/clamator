from __future__ import annotations

import logging
import time

BACKOFF_INITIAL_S = 0.1
BACKOFF_MAX_S = 30.0
LOG_INTERVAL_S = 60.0


class ErrorRun:
    """Back-off and log throttling for one loop, over a run of consecutive errors.

    The first error of a run is logged with its traceback; while the run goes on at most one
    short line a minute follows; one INFO line says when reads work again.
    """

    def __init__(self, logger: logging.Logger, what: str, service: str) -> None:
        self._logger = logger
        self._what = what
        self._service = service
        self._extra = {"clamator": {"service": service}}
        self.errors = 0
        self._delay = BACKOFF_INITIAL_S
        self._last_logged = 0.0

    def failed(self, exc: BaseException) -> float:
        """Record an error; return the seconds to sleep before the next try."""
        self.errors += 1
        now = time.monotonic()
        if self.errors == 1:
            self._logger.error(
                "redis %s loop error: service=%s", self._what, self._service,
                exc_info=exc, extra=self._extra,
            )
            self._last_logged = now
        elif now - self._last_logged >= LOG_INTERVAL_S:
            self._logger.error(
                "redis %s loop still failing: service=%s errors=%d last=%r",
                self._what, self._service, self.errors, exc, extra=self._extra,
            )
            self._last_logged = now
        delay = self._delay
        self._delay = min(BACKOFF_MAX_S, self._delay * 2)
        return delay

    def counted(self) -> float:
        """Count an error that is already logged by its own line (lost group): back off, no log."""
        self.errors += 1
        delay = self._delay
        self._delay = min(BACKOFF_MAX_S, self._delay * 2)
        return delay

    def ok(self) -> None:
        """A read worked: end the run, if there is one."""
        if self.errors:
            self._logger.info(
                "redis %s loop works again: service=%s after %d errors",
                self._what, self._service, self.errors, extra=self._extra,
            )
        self.errors = 0
        self._delay = BACKOFF_INITIAL_S
