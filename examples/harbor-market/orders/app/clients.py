import os
import httpx

PAYMENTS_URL = os.environ.get("PAYMENTS_URL", "http://payments:8082")
DATABASE_URL = os.environ.get("DATABASE_URL", "postgres://orders:orders@postgres:5432/orders")


async def charge_order(order_id: str, amount_cents: int) -> dict:
    response = await httpx.post(
        "http://payments:8082/v1/charges",
        json={"orderId": order_id, "amountCents": amount_cents},
    )
    return response.json()


async def fetch_charge(charge_id: str) -> dict:
    response = await httpx.get(f"{PAYMENTS_URL}/v1/charges/{charge_id}")
    return response.json()
