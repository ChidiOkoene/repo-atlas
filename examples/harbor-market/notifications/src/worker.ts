const redisUrl = process.env.REDIS_URL ?? "redis://redis:6379";

export async function startWorker(): Promise<void> {
  consumer.subscribe({ topic: "order.created" });
  consumer.subscribe({ topic: "payment.completed" });
}

declare const consumer: { subscribe(input: { topic: string }): void };
void redisUrl;
