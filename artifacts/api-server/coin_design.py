"""Which HABLAR coin design is shown. Anyone may read it; only the superadmin changes it."""
import logging
from typing import Literal

from fastapi import APIRouter, Request
from pydantic import BaseModel, ConfigDict

from admin_auth import locked_session, require_intent, unauthorized

router = APIRouter(prefix="/api/auth/settings/coin-design", tags=["auth"])
public_router = APIRouter(prefix="/api/coin-design", tags=["coin"])
logger = logging.getLogger("hablar.settings")
DEFAULT_DESIGN = "gold"
Design = Literal["gold", "rainbow-ring", "petals", "glass", "rainbow-arrow"]


class CoinDesignInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    design: Design


async def load_coin_design(conn) -> str:
    return await conn.fetchval("SELECT design FROM coin_design WHERE id=1") or DEFAULT_DESIGN


@public_router.get("")
async def read_public_coin_design(request: Request):
    """Fall back to gold while letting callers preserve a previously shown design."""
    try:
        async with request.app.state.db_pool.acquire() as conn:
            return {"design": await load_coin_design(conn), "available": True}
    except Exception:
        logger.warning("Coin design unavailable; using the default.")
        return {"design": DEFAULT_DESIGN, "available": False}


@router.get("")
async def read_coin_design(request: Request):
    # No fallback: Settings must not mark a design as in use without knowing it is.
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        current, _ = await locked_session(conn, request)
        if not current:
            return unauthorized()
        return {"design": await load_coin_design(conn)}


@router.put("")
async def update_coin_design(request: Request, payload: CoinDesignInput):
    require_intent(request)
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        current, _ = await locked_session(conn, request)
        if not current:
            return unauthorized()
        await conn.execute("INSERT INTO coin_design(id) VALUES(1) ON CONFLICT (id) DO NOTHING")
        # The row lock makes a simultaneous save wait, then compare with this one.
        previous = await conn.fetchval("SELECT design FROM coin_design WHERE id=1 FOR UPDATE")
        changed = previous != payload.design
        if changed:
            await conn.execute("UPDATE coin_design SET design=$1,updated_at=now() WHERE id=1", payload.design)
    return {"design": payload.design, "changed": changed}
