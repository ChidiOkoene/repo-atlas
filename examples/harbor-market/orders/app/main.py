import os
from fastapi import FastAPI

app = FastAPI(title="harbor-orders")
DATABASE_URL = os.environ["DATABASE_URL"]
KAFKA_BROKERS = os.environ.get("KAFKA_BROKERS", "kafka:9092")


class OrderProducer:
    def send(self, payload: dict) -> None:
        return None


producer = OrderProducer()


@app.post("/v1/orders")
async def create_order(payload: dict) -> dict:
    producer.send({"topic": "order.created", "order": payload})
    return {"id": "ord_123", "status": "created"}
