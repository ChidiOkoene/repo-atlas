const ordersUrl = process.env.ORDERS_URL ?? "http://orders:8081";
const paymentsUrl = process.env.PAYMENTS_URL ?? "http://payments:8082";

export async function checkout(payload: unknown): Promise<unknown> {
  const orderResponse = await fetch("http://orders:8081/v1/orders", {
    method: "POST",
    body: JSON.stringify(payload),
  });
  const order = (await orderResponse.json()) as { id: string; totalCents: number };
  await fetch(`${ordersUrl}/v1/orders/${order.id}`);
  const paymentResponse = await fetch("http://payments:8082/v1/charges", {
    method: "POST",
    body: JSON.stringify({ orderId: order.id, amountCents: order.totalCents }),
  });
  await fetch(`${paymentsUrl}/v1/charges`);
  return paymentResponse.json();
}
