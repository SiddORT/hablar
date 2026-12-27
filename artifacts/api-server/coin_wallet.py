"""Caller coins held as batches, each with its own remaining amount and expiry.

caller_wallets.balance is the sum of what is left. Expired coins are removed by
settle_expired(), which every reader of a balance calls first, so nothing depends
on a background process. Wallet history (caller_wallet_credits) is append-only.

Every function here must be called inside a transaction.
"""
from datetime import datetime
from uuid import UUID

from display_settings import DisplaySettings

EXPIRING_SOON_DAYS = 7


async def expires_after(conn, start: datetime, validity: int, unit: str = "days") -> datetime:
    """When coins granted at `start` expire, `unit` being "days" or "months".

    Months are calendar months in the system timezone. A day that the final month
    does not have becomes its last day: one month after 31 January is the end of February.
    """
    if unit == "days":
        return await conn.fetchval("SELECT $1::timestamptz + make_interval(days => $2)", start, validity)
    zone = await conn.fetchval("SELECT timezone FROM system_settings WHERE id=1")
    return await conn.fetchval(
        "SELECT (($1::timestamptz AT TIME ZONE $3) + make_interval(months => $2)) AT TIME ZONE $3",
        start, validity, zone or DisplaySettings().timezone)


async def grant_coins(conn, listener_id: UUID, kind: str, coins: int,
                      validity: int | None, unit: str = "days") -> None:
    """Record a credit as its own batch. Its expiry is fixed now; None means it never expires.

    The wallet must exist; its balance is increased by `coins`.
    """
    expires_at = None
    if coins and validity is not None:
        granted_at = await conn.fetchval("SELECT clock_timestamp()")
        expires_at = await expires_after(conn, granted_at, validity, unit)
    credit = await conn.fetchrow(
        "INSERT INTO caller_wallet_credits(listener_id,kind,coins,expires_at) VALUES($1,$2,$3,$4) "
        "RETURNING id,expires_at", listener_id, kind, coins, expires_at)
    if coins:
        await conn.execute(
            "INSERT INTO caller_coin_batches(credit_id,listener_id,remaining,expires_at) "
            "VALUES($1,$2,$3,$4)", credit["id"], listener_id, coins, credit["expires_at"])
        await conn.execute(
            "UPDATE caller_wallets SET balance=balance+$2 WHERE listener_id=$1", listener_id, coins)


async def settle_expired(conn, listener_id: UUID | None = None) -> None:
    """Remove expired coins and record each expiry once. Without an id, for every wallet.

    Safe to repeat and to run at the same time: the wallet rows are locked first,
    and a settled batch has nothing left to expire.
    """
    # Locked in one order, so simultaneous callers cannot deadlock.
    wallets = await conn.fetch(
        "SELECT listener_id FROM caller_wallets WHERE listener_id IN ("
        "SELECT listener_id FROM caller_coin_batches WHERE remaining > 0 "
        "AND expires_at <= clock_timestamp() AND ($1::uuid IS NULL OR listener_id=$1)) "
        "ORDER BY listener_id FOR UPDATE", listener_id)
    if not wallets:
        return
    # A new statement, so it sees anything settled while waiting for the locks.
    await conn.execute(
        """
        WITH due AS MATERIALIZED (
            SELECT credit_id, listener_id, remaining, expires_at FROM caller_coin_batches
            WHERE listener_id = ANY($1::uuid[]) AND remaining > 0 AND expires_at <= clock_timestamp()
        ), recorded AS (
            INSERT INTO caller_wallet_credits(listener_id,kind,coins,batch_id,expires_at,created_at)
            SELECT listener_id, 'expiry', remaining, credit_id, expires_at, expires_at FROM due
            ORDER BY expires_at, credit_id
        ), emptied AS (
            UPDATE caller_coin_batches SET remaining=0 WHERE credit_id IN (SELECT credit_id FROM due)
        )
        UPDATE caller_wallets w SET balance = w.balance - t.coins
        FROM (SELECT listener_id, sum(remaining)::int AS coins FROM due GROUP BY listener_id) t
        WHERE w.listener_id = t.listener_id
        """, [row["listener_id"] for row in wallets])


async def spend_coins(conn, listener_id: UUID, coins: int) -> list[tuple[int, int]]:
    """The one rule for using coins: soonest-expiring first, those without expiry last.

    Returns (credit_id, coins taken) for each batch used. Raises ValueError and
    takes nothing if the unexpired balance is too small. Nothing calls this yet:
    future call charging must also record the debit in the same transaction.
    """
    if coins <= 0:
        raise ValueError("Spend a positive number of coins.")
    await conn.execute("SELECT 1 FROM caller_wallets WHERE listener_id=$1 FOR UPDATE", listener_id)
    await settle_expired(conn, listener_id)
    balance = await conn.fetchval(
        "SELECT balance FROM caller_wallets WHERE listener_id=$1", listener_id)
    if balance is None or balance < coins:
        raise ValueError("Not enough coins.")
    batches = await conn.fetch(
        "SELECT credit_id,remaining FROM caller_coin_batches WHERE listener_id=$1 AND remaining > 0 "
        "ORDER BY expires_at ASC NULLS LAST, credit_id", listener_id)
    taken, left = [], coins
    for batch in batches:
        if not left:
            break
        amount = min(left, batch["remaining"])
        await conn.execute(
            "UPDATE caller_coin_batches SET remaining=remaining-$2 WHERE credit_id=$1",
            batch["credit_id"], amount)
        taken.append((batch["credit_id"], amount))
        left -= amount
    await conn.execute(
        "UPDATE caller_wallets SET balance=balance-$2 WHERE listener_id=$1", listener_id, coins)
    return taken


async def wallet_summary(conn, listener_id: UUID, display) -> dict:
    """What a caller sees: the unexpired balance, what expires when, and past expiries."""
    await settle_expired(conn, listener_id)
    balance = await conn.fetchval(
        "SELECT balance FROM caller_wallets WHERE listener_id=$1", listener_id) or 0
    rows = await conn.fetch(
        "SELECT expires_at, sum(remaining)::int AS coins, "
        "expires_at <= clock_timestamp() + make_interval(days => $2) AS soon "
        "FROM caller_coin_batches WHERE listener_id=$1 AND remaining > 0 "
        "GROUP BY expires_at ORDER BY expires_at ASC NULLS LAST", listener_id, EXPIRING_SOON_DAYS)
    batches = [{"coins": row["coins"],
                "expiresAt": row["expires_at"].isoformat() if row["expires_at"] else None,
                "expiresOn": display.format(row["expires_at"]) if row["expires_at"] else None,
                "expiringSoon": bool(row["soon"])} for row in rows]
    expired = await conn.fetch(
        "SELECT coins,expires_at FROM caller_wallet_credits WHERE listener_id=$1 AND kind='expiry' "
        "ORDER BY expires_at DESC, id DESC LIMIT 20", listener_id)
    return {"coins": balance, "batches": batches,
            "expired": [{"coins": row["coins"], "expiredAt": row["expires_at"].isoformat(),
                         "expiredOn": display.format(row["expires_at"])} for row in expired]}
