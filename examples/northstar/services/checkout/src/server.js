const catalogUrl = process.env.CATALOG_URL ?? "http://catalog:8081";

export async function placeOrder(sku) {
  const response = await fetch("http://catalog:8081/v1/items/" + sku);
  return response.json();
}

export async function health() {
  return { ok: true, catalogUrl };
}
