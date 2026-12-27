import { Pool } from "pg";

const databaseUrl = process.env.DATABASE_URL ?? "postgres://payments:payments@postgres:5432/payments";
const redisUrl = process.env.REDIS_URL ?? "redis://redis:6379";
const pool = new Pool({ connectionString: databaseUrl });

export async function createCharge(orderId: string, amountCents: number): Promise<void> {
  await pool.query("insert into charges(order_id, amount_cents) values ($1, $2)", [orderId, amountCents]);
  await fetch("https://api.stripe.example/v1/charges", {
    method: "POST",
    body: JSON.stringify({ orderId, amountCents }),
  });
  producer.send({ topic: "payment.completed", orderId });
}

declare const producer: { send(message: { topic: string; orderId: string }): void };
void redisUrl;
