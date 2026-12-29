import { describe, expect, it } from "vitest";
import { edgeId } from "../src/domain/ids.js";
import { classifyImage } from "../src/util/classify.js";
import {
  getDatastoreDetector,
  getEdgeType,
  listDatastoreDetectors,
  listEdgeTypes,
  matchDatastoreDetectors,
  registerDatastoreDetector,
  registerEdgeType,
  resetDatastoreDetectorsForTests,
  resetEdgeTypesForTests,
  unregisterDatastoreDetector,
  unregisterEdgeType,
} from "../src/registry/index.js";

describe("open datastore detector registry", () => {
  it("ports the original closed kinds and keeps image classification", () => {
    resetDatastoreDetectorsForTests();
    const kinds = listDatastoreDetectors().map((detector) => detector.kind);
    expect(kinds).toEqual(
      expect.arrayContaining([
        "postgres",
        "mysql",
        "mongodb",
        "redis",
        "sqlite",
        "dynamodb",
        "mssql",
        "qdrant",
        "bigquery",
        "gcs",
        "s3",
        "object-store",
      ]),
    );
    expect(classifyImage("postgres:16")).toMatchObject({ role: "datastore", datastoreKind: "postgres" });
    expect(classifyImage("mysql:8")).toMatchObject({ role: "datastore", datastoreKind: "mysql" });
    expect(classifyImage("mongo:7")).toMatchObject({ role: "datastore", datastoreKind: "mongodb" });
    expect(classifyImage("redis:7")).toMatchObject({ role: "datastore", datastoreKind: "redis" });
    expect(classifyImage("nouchka/sqlite3")).toMatchObject({ role: "datastore", datastoreKind: "sqlite" });
    expect(classifyImage("amazon/dynamodb-local")).toMatchObject({ role: "datastore", datastoreKind: "dynamodb" });
    expect(classifyImage("mcr.microsoft.com/mssql/server")).toMatchObject({ role: "datastore", datastoreKind: "mssql" });
    expect(getDatastoreDetector("postgres")?.layer).toBe("storage");
  });

  it("lets third parties register and unregister a detector", () => {
    resetDatastoreDetectorsForTests();
    registerDatastoreDetector({
      kind: "clickhouse",
      name: "ClickHouse",
      canonicalName: "clickhouse",
      layer: "storage",
      regexMatchers: [/clickhouse:\/\/[^\s"'`]+/gi],
      astMatchers: [{ type: "construct", name: "ClickHouseClient" }],
      envVarPatterns: [/^CLICKHOUSE_URL$/],
      imagePatterns: [/clickhouse/i],
      scanSourceEnv: true,
    });
    expect(classifyImage("clickhouse/clickhouse-server:24")).toMatchObject({
      role: "datastore",
      datastoreKind: "clickhouse",
    });
    expect(matchDatastoreDetectors("const db = new ClickHouseClient()").some((match) => match.detector.kind === "clickhouse")).toBe(
      true,
    );
    expect(unregisterDatastoreDetector("clickhouse")).toBe(true);
    expect(getDatastoreDetector("clickhouse")).toBeUndefined();
    resetDatastoreDetectorsForTests();
  });

  it("detects Qdrant clients, env vars, and images", () => {
    resetDatastoreDetectorsForTests();
    expect(classifyImage("qdrant/qdrant:v1.12.4")).toMatchObject({ role: "datastore", datastoreKind: "qdrant" });
    const python = matchDatastoreDetectors("from qdrant_client import QdrantClient\nclient = QdrantClient(url=os.environ['QDRANT_URL'])");
    expect(python.some((match) => match.detector.kind === "qdrant")).toBe(true);
    const llama = matchDatastoreDetectors("store = QdrantVectorStore(client=client, collection_name='docs')");
    expect(llama.some((match) => match.detector.kind === "qdrant")).toBe(true);
    const asyncClient = matchDatastoreDetectors("client = AsyncQdrantClient(host=os.getenv('QDRANT_HOST'))");
    expect(asyncClient.some((match) => match.detector.kind === "qdrant")).toBe(true);
  });

  it("detects BigQuery clients and dataset-qualified project env vars", () => {
    resetDatastoreDetectorsForTests();
    expect(matchDatastoreDetectors("from google.cloud import bigquery\nclient = bigquery.Client()").some((m) => m.detector.kind === "bigquery")).toBe(
      true,
    );
    expect(matchDatastoreDetectors('import { BigQuery } from "@google-cloud/bigquery";\nconst bq = new BigQuery();').some((m) => m.detector.kind === "bigquery")).toBe(
      true,
    );
    expect(matchDatastoreDetectors('import "cloud.google.com/go/bigquery"\nclient, err := bigquery.NewClient(ctx, project)').some((m) => m.detector.kind === "bigquery")).toBe(
      true,
    );
    expect(matchDatastoreDetectors("project = os.environ['GOOGLE_CLOUD_PROJECT']").some((m) => m.detector.kind === "bigquery")).toBe(false);
    expect(
      matchDatastoreDetectors("project = os.environ['GOOGLE_CLOUD_PROJECT']\ndataset = os.environ['BIGQUERY_DATASET']").some(
        (m) => m.detector.kind === "bigquery",
      ),
    ).toBe(true);
  });
});

describe("open edge type registry", () => {
  it("registers built-in and requested data-flow edge types", () => {
    resetEdgeTypesForTests();
    const kinds = listEdgeTypes().map((item) => item.kind);
    expect(kinds).toEqual(
      expect.arrayContaining([
        "http",
        "http-call",
        "grpc",
        "db-access",
        "data-write",
        "data-read",
        "workflow-trigger",
        "manual-override",
      ]),
    );
    expect(getEdgeType("data-read")?.protocol).toBe("db");
    expect(getEdgeType("workflow-trigger")?.protocol).toBe("infra");
  });

  it("keeps aggregated data-read ids independent of resource names", () => {
    expect(edgeId("service:a", "datastore:postgres", "data-read", "events")).toBe(
      "edge:service:a->datastore:postgres:data-read",
    );
    expect(edgeId("service:a", "service:b", "http", "GET /orders")).toBe("edge:service:a->service:b:http:GET /orders");
  });

  it("lets third parties register an edge type", () => {
    resetEdgeTypesForTests();
    registerEdgeType({
      kind: "feature-flag",
      name: "Feature flag",
      protocol: "infra",
      description: "Synthetic third-party edge type",
    });
    expect(getEdgeType("feature-flag")?.name).toBe("Feature flag");
    expect(unregisterEdgeType("feature-flag")).toBe(true);
    expect(getEdgeType("feature-flag")).toBeUndefined();
    resetEdgeTypesForTests();
  });
});
