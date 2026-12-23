import re

from ctx_report.codes import (
    ClaudeCompaction,
    CostComparison,
    Price,
    Request,
    Ttl,
)
from ctx_report.records import AfterRecord, ForkRecord


class CostModel:
    """The three costs of a compaction, by the rules of the mod's hooks/cost.ts."""

    OPUS_5_5 = Price(input=400, cache_read=20, write_5m=500, write_1h=800, output=2000)
    SONNET_5_5 = Price(
        input=200, cache_read=10, write_5m=250, write_1h=400, output=1000
    )
    OPUS_5 = Price(input=500, cache_read=50, write_5m=625, write_1h=1000, output=2500)
    PRICES = {
        "opus-5-6": OPUS_5_5,
        "opus-5-5": OPUS_5_5,
        "sonnet-5-6": SONNET_5_5,
        "sonnet-5-5": SONNET_5_5,
        "fable-5-2": Price(
            input=800, cache_read=20, write_5m=1000, write_1h=1600, output=4000
        ),
        "fable-5-1": Price(
            input=1000, cache_read=25, write_5m=1250, write_1h=2000, output=5000
        ),
        "opus-5": OPUS_5,
        "opus-4-8": OPUS_5,
        "opus-4-7": OPUS_5,
        "opus-4-6": OPUS_5,
    }
    MODEL_PATTERN = re.compile(r"claude-([a-z]+-\d(?:-\d{1,2}(?!\d))?)")
    UNITS_PER_DOLLAR = 100 * 1_000_000
    # A lost cache as hooks/usage.ts finds it: read under this share of what the last
    # request had cached, and this share of it written again.
    MISS_SHARE = 0.7
    REWRITTEN_SHARE = 0.1
    CHARS_PER_TOKEN = 4

    @classmethod
    def get_price(cls, model: str) -> Price | None:
        match = cls.MODEL_PATTERN.search(model)

        return cls.PRICES.get(match.group(1)) if match else None

    @classmethod
    def get_costs(
        cls,
        *,
        previous: Request,
        requests: list[Request],
        forks: list[ForkRecord],
        saved_chars: int,
        idle_seconds: int,
        first_request: AfterRecord | None,
    ) -> CostComparison | None:
        """None when the model of the fork or of the first request has no price."""
        fork_price = cls.get_price(previous.model)
        if fork_price is None:
            return None
        if requests and cls.get_price(requests[0].model) is None:
            return None
        size_before = previous.read + previous.write
        # What the compaction left: the size of the first request after it.
        history = size_before
        if requests:
            history = min(size_before, requests[0].read + requests[0].write)
        mod = 0
        for fork in forks:
            mod += cls._get_fork_units(fork_price, fork, previous.ttl)
        claude = cls._get_size_units(
            fork_price,
            size_before,
            read=forks[0].cache_read,
            ttl=previous.ttl,
            is_cold=idle_seconds > previous.ttl.seconds,
        )
        claude += ClaudeCompaction.SUMMARY_INPUT * fork_price.input
        claude += ClaudeCompaction.SUMMARY_OUTPUT * fork_price.output
        none = 0
        last = previous
        for index, request in enumerate(requests):
            is_cold = cls._is_cold(
                request,
                last,
                is_first=index == 0,
                condensed=(saved_chars + 2) // cls.CHARS_PER_TOKEN,
            )
            # What the mod recorded of the first request goes before this judgement.
            if index == 0 and first_request is not None:
                is_cold = first_request.is_cold
            last = request
            price = cls.get_price(request.model)
            # A request of a model without a price is left out of all three.
            if price is None:
                continue
            cold = {"read": request.read, "ttl": request.ttl, "is_cold": is_cold}
            mod += cls._get_history_units(
                price, request, size_before if index == 0 else history
            )
            none += cls._get_size_units(price, size_before, **cold)
            if index == 0:
                claude += ClaudeCompaction.FIRST_READ * price.cache_read
                claude += ClaudeCompaction.FIRST_WRITE * price.get_write_rate(
                    request.ttl
                )
            else:
                claude += cls._get_size_units(price, ClaudeCompaction.HISTORY, **cold)

        return CostComparison(
            mod=mod / cls.UNITS_PER_DOLLAR,
            claude=claude / cls.UNITS_PER_DOLLAR,
            none=none / cls.UNITS_PER_DOLLAR,
        )

    @classmethod
    def _get_fork_units(cls, price: Price, fork: ForkRecord, ttl: Ttl) -> int:
        return (
            fork.input * price.input
            + fork.cache_read * price.cache_read
            + fork.cache_write * price.get_write_rate(ttl)
            + fork.output * price.output
        )

    @classmethod
    def _get_size_units(
        cls, price: Price, size: int, *, read: int, ttl: Ttl, is_cold: bool
    ) -> int:
        """A history of this size for one request. A cold one still reads the system
        prefix: that part is read, the rest written. A larger read came from a cache
        only the fork kept warm."""
        if not is_cold:
            return size * price.cache_read
        kept = min(read, ClaudeCompaction.FIRST_READ, size)

        return kept * price.cache_read + (size - kept) * price.get_write_rate(ttl)

    @classmethod
    def _is_cold(
        cls, request: Request, last: Request, *, is_first: bool, condensed: int
    ) -> bool:
        """Whether the history would have been written again without the compaction,
        by the rule of hooks/usage.ts: a model switch counts only when the cache
        read fell and history was written again."""
        if (request.time - last.time).total_seconds() > last.ttl.seconds:
            return True
        cached = last.read + last.write
        kept = cached - condensed if is_first else cached
        rewritten = min(request.write, max(0, kept - request.read))
        if request.read >= cached * cls.MISS_SHARE:
            return False
        if rewritten < cached * cls.REWRITTEN_SHARE:
            return False

        # The first request loses the cache to the compaction itself.
        return not is_first or request.model != last.model

    @classmethod
    def _get_history_units(cls, price: Price, request: Request, history: int) -> int:
        """What a request paid for a history of this size, the read first."""
        read = min(request.read, history)
        write = min(request.write, history - read)
        write_1h = min(write, request.write_1h)

        return (
            read * price.cache_read
            + write_1h * price.write_1h
            + (write - write_1h) * price.write_5m
        )
