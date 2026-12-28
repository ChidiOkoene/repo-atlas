import grpc from "@grpc/grpc-js";
import { CatalogServiceClient } from "./catalog_grpc_pb.js";

const client = new CatalogServiceClient("catalog:50051", grpc.credentials.createInsecure());

export function loadItem(id) {
  return client.GetItem({ id });
}
