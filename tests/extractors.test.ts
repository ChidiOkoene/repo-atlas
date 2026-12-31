import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { extractGraphqlContracts, parseGraphqlText } from "../src/extractors/graphql.js";
import { parseProtoText } from "../src/extractors/protobuf.js";
import { extractTerraform, parseTerraformText } from "../src/extractors/terraform.js";
import { maskComments } from "../src/extractors/text.js";
import { buildGraph } from "../src/graph/build.js";
import { ingestWorkspace } from "../src/ingest/pipeline.js";
import { clearWalkCache, MAX_EXTRACT_BYTES } from "../src/util/fs.js";
import { writeVault } from "../src/vault/render.js";
import { repoRoot } from "./helpers.js";

const cedarRelay = path.join(repoRoot, "examples", "cedar-relay");

async function tempDir(prefix: string): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), prefix));
}

async function writeTree(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, contents] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, contents, "utf8");
  }
}

describe("protobuf extractor", () => {
  it("extracts package, services, stream modifiers, and multiline RPCs with line evidence", () => {
    const text = `syntax = "proto3";
package cedar.catalog;

service CatalogService {
  rpc GetItem (GetItemRequest) returns (GetItemResponse);
  rpc WatchItems (WatchItemsRequest) returns (stream ItemEvent);
  rpc UploadItems (stream ItemChunk)
      returns (UploadItemsResponse);
}
`;
    const parsed = parseProtoText(text, "catalog/proto/catalog.proto", "catalog");
    expect(parsed.services[0]?.protoService).toBe("CatalogService");
    expect(parsed.services[0]?.packageName).toBe("cedar.catalog");
    expect(parsed.endpoints.map((endpoint) => endpoint.path)).toEqual([
      "CatalogService/GetItem",
      "CatalogService/WatchItems",
      "CatalogService/UploadItems",
    ]);
    expect(parsed.endpoints[1]?.summary).toContain("stream ItemEvent");
    expect(parsed.endpoints[2]?.summary).toContain("stream ItemChunk");
    expect(parsed.endpoints[0]?.evidence[0]?.line).toBe(5);
    expect(parsed.endpoints[2]?.evidence[0]?.line).toBe(7);
  });

  it("ignores comments and skips duplicate RPCs", () => {
    const text = `syntax = "proto3";
/* service Hidden { rpc Nope (A) returns (B); } */
service CatalogService {
  // rpc Commented (A) returns (B);
  rpc GetItem (GetItemRequest) returns (GetItemResponse);
  rpc GetItem (GetItemRequest) returns (GetItemResponse);
}
`;
    const parsed = parseProtoText(text, "catalog.proto", "catalog");
    expect(parsed.endpoints).toHaveLength(1);
    expect(parsed.warnings.some((item) => item.code === "protobuf-duplicate")).toBe(true);
  });

  it("warns on duplicate RPCs even when the first declaration omits a semicolon", () => {
    const parsed = parseProtoText(
      `service CatalogService {\n  rpc GetItem (A) returns (B)\n  rpc GetItem (A) returns (B);\n}\n`,
      "catalog.proto",
      "catalog",
    );
    expect(parsed.endpoints).toHaveLength(1);
    expect(parsed.warnings.some((item) => item.code === "protobuf-duplicate")).toBe(true);

    const withOptions = parseProtoText(
      `service CatalogService {\n  rpc GetItem (A) returns (B) {}\n  rpc GetItem (A) returns (B);\n}\n`,
      "catalog.proto",
      "catalog",
    );
    expect(withOptions.endpoints).toHaveLength(1);
    expect(withOptions.warnings.some((item) => item.code === "protobuf-duplicate")).toBe(true);
  });

  it("warns on empty, malformed, and unclosed protobuf files", () => {
    expect(parseProtoText("", "empty.proto", "catalog").endpoints).toHaveLength(0);
    const malformed = parseProtoText("service CatalogService\n  rpc GetItem (A) returns (B);\n", "bad.proto", "catalog");
    expect(malformed.endpoints).toHaveLength(0);
    expect(malformed.warnings.length).toBeGreaterThan(0);
    const unclosed = parseProtoText("service CatalogService {\n  rpc GetItem (A) returns (B);\n", "open.proto", "catalog");
    expect(unclosed.warnings.some((item) => item.message.includes("Unclosed"))).toBe(true);
  });

  it("parses a large protobuf file in linear time", () => {
    const rpcs = Array.from({ length: 1500 }, (_, index) => `  rpc Method${index} (Req) returns (Res);`).join("\n");
    const text = `syntax = "proto3";\nservice Bulk {\n${rpcs}\n}\n`;
    const parsed = parseProtoText(text, "bulk.proto", "catalog");
    expect(parsed.endpoints).toHaveLength(1500);
  });
});

describe("graphql extractor", () => {
  it("extracts Query, Mutation, Subscription, extend type, and multiline fields", () => {
    const text = `type Query {
  item(id: ID!): Item
  items(
    limit: Int
  ): [Item!]!
}

extend type Query {
  featured: [Item!]!
}

type Mutation {
  publishItem(id: ID!): Item
}

type Subscription {
  itemPublished: Item
}
`;
    const parsed = parseGraphqlText(text, "catalog.graphql", "catalog");
    expect(parsed.endpoints.map((endpoint) => `${endpoint.method} ${endpoint.path}`)).toEqual([
      "QUERY item",
      "QUERY items",
      "QUERY featured",
      "MUTATION publishItem",
      "SUBSCRIPTION itemPublished",
    ]);
    expect(parsed.endpoints[0]?.evidence[0]?.line).toBe(2);
    expect(parsed.endpoints[1]?.evidence[0]?.line).toBe(3);
  });

  it("ignores comments, empty files, duplicates, and malformed roots", () => {
    expect(parseGraphqlText("", "empty.gql", "catalog").endpoints).toHaveLength(0);
    const commented = parseGraphqlText(
      `# type Query { hidden: Item }\ntype Query {\n  item: Item\n  item: Item\n}\n`,
      "catalog.gql",
      "catalog",
    );
    expect(commented.endpoints).toHaveLength(1);
    expect(commented.warnings.some((item) => item.code === "graphql-duplicate")).toBe(true);
    const malformed = parseGraphqlText("type Query\n  item: Item\n", "bad.graphql", "catalog");
    expect(malformed.endpoints).toHaveLength(0);
    expect(malformed.warnings.length).toBeGreaterThan(0);
  });

  it("ignores block-string descriptions, quoted strings, and field directives", () => {
    const parsed = parseGraphqlText(
      `"""
type Query { fakeDoc: String }
"""
type Query {
  """
  type Mutation { z: Int }
  """
  item: Item @auth @deprecated(reason: "old")
  "type Query { quoted: String }"
  real: String
}
`,
      "catalog.graphql",
      "catalog",
    );
    expect(parsed.endpoints.map((endpoint) => endpoint.path)).toEqual(["item", "real"]);
    expect(parsed.endpoints.some((endpoint) => endpoint.path === "fakeDoc" || endpoint.path === "z")).toBe(false);
    expect(parsed.endpoints.some((endpoint) => endpoint.path === "auth" || endpoint.path === "deprecated")).toBe(false);
  });
});

describe("terraform extractor", () => {
  const repos = [
    {
      id: "catalog",
      name: "catalog",
      absPath: "/tmp/catalog",
      relPath: "catalog",
      language: "javascript" as const,
    },
  ];

  it("maps datastore, queue, and service resources with sanitized names", () => {
    const text = `resource "aws_db_instance" "catalog" {
  identifier = "catalog-postgres"
  engine     = "postgres"
  tags = {
    Service = "catalog"
  }
}

resource "aws_sqs_queue" "events" {
  name = "catalog.events"
}

resource "aws_sns_topic" "published" {
  name = "item.published"
}

resource "google_sql_database_instance" "reports" {
  name = "reports-sql"
  database_version = "POSTGRES_15"
}

resource "kubernetes_deployment" "catalog" {}
`;
    const parsed = parseTerraformText(text, "infra/main.tf", undefined, repos);
    expect(parsed.hints.some((hint) => hint.role === "datastore" && hint.name === "catalog-postgres")).toBe(true);
    expect(parsed.hints.some((hint) => hint.role === "queue" && hint.queueKind === "sqs")).toBe(true);
    expect(parsed.hints.some((hint) => hint.role === "queue" && hint.queueKind === "sns")).toBe(true);
    expect(parsed.dependsOn.some((edge) => edge.from === "catalog" && edge.to === "catalog-postgres")).toBe(true);
    expect(parsed.hints.find((hint) => hint.evidence.line === 1)?.evidence.file).toBe("infra/main.tf");
  });

  it("sanitizes unsafe names and warns on duplicates, empty, and malformed files", () => {
    const unsafe = parseTerraformText(
      `resource "aws_sqs_queue" "bad" {\n  name = "../../etc/passwd"\n}\n`,
      "infra/bad.tf",
      "catalog",
      repos,
    );
    expect(unsafe.hints[0]?.name.includes("..")).toBe(false);
    expect(unsafe.hints[0]?.name.includes("/")).toBe(false);
    expect(unsafe.warnings.some((item) => item.code === "sanitized-name")).toBe(true);

    const duplicate = parseTerraformText(
      `resource "aws_sqs_queue" "a" { name = "jobs" }\nresource "aws_sqs_queue" "b" { name = "jobs" }\n`,
      "infra/dup.tf",
      "catalog",
      repos,
    );
    expect(duplicate.warnings.some((item) => item.code === "terraform-duplicate")).toBe(true);

    expect(parseTerraformText("", "empty.tf", undefined, repos).hints).toHaveLength(0);
    const malformed = parseTerraformText(`resource "aws_db_instance" "x" {\n  engine = "postgres"\n`, "open.tf", undefined, repos);
    expect(malformed.warnings.some((item) => item.message.includes("Unclosed"))).toBe(true);
  });

  it("ignores heredocs outside resource blocks and reads cluster name attributes", () => {
    const parsed = parseTerraformText(
      `locals {
  script = <<EOF
resource "aws_sqs_queue" "fake" {
  name = "fake-from-heredoc"
}
EOF
  indented = <<-EOT
    resource "aws_sns_topic" "alsofake" {
      name = "fake-indented"
    }
  EOT
}

output "doc" {
  value = <<DOC
resource "aws_db_instance" "ghost" {
  identifier = "ghost-db"
}
DOC
}

module "docs" {
  source = "./docs"
  script = <<SCRIPT
resource "aws_sqs_queue" "modulefake" {
  name = "fake-from-module"
}
SCRIPT
}

resource "aws_rds_cluster" "orders" {
  cluster_identifier = "orders-aurora"
  engine             = "aurora-postgresql"
}

resource "aws_elasticache_cluster" "cache" {
  cluster_id = "catalog-cache"
}

resource "aws_msk_cluster" "events" {
  cluster_name = "events-msk"
}

resource "azurerm_mssql_server" "sql" {
  name = "azure-sql"
}

resource "aws_db_instance" "legacy" {
  identifier = "legacy-sql"
  engine     = "sqlserver-ex"
}
`,
      "infra/main.tf",
      undefined,
      repos,
    );
    expect(parsed.hints.some((hint) => hint.name === "fake-from-heredoc" || hint.name === "fake-indented")).toBe(false);
    expect(parsed.hints.some((hint) => hint.name === "ghost-db" || hint.name === "fake-from-module")).toBe(false);
    expect(parsed.hints.some((hint) => hint.name === "orders-aurora" && hint.datastoreKind === "postgres")).toBe(true);
    expect(parsed.hints.some((hint) => hint.name === "catalog-cache" && hint.datastoreKind === "redis")).toBe(true);
    expect(parsed.hints.some((hint) => hint.name === "events-msk" && hint.queueKind === "kafka")).toBe(true);
    expect(parsed.hints.some((hint) => hint.name === "azure-sql" && hint.datastoreKind === "mssql")).toBe(true);
    expect(parsed.hints.some((hint) => hint.name === "legacy-sql" && hint.datastoreKind === "mssql")).toBe(true);
  });
});

describe("comment masking", () => {
  it("preserves newlines while hiding comments", () => {
    const masked = maskComments("a # hide\nb // hide\nc /* hide\nstill */ d\n", "hcl");
    expect(masked.split("\n")).toHaveLength(5);
    expect(masked).toContain("a ");
    expect(masked).toContain(" d");
    expect(masked.includes("hide")).toBe(false);
  });
});

describe("Cedar Relay ingest", () => {
  it("records gRPC, GraphQL, Terraform nodes, client edges, and vault contracts", async () => {
    const inventory = await ingestWorkspace(cedarRelay);
    const graph = buildGraph(inventory);

    expect(graph.firm).toBe("Cedar Relay");
    expect(graph.services.map((service) => service.name).sort()).toEqual(["catalog", "storefront"]);

    const catalog = graph.services.find((service) => service.name === "catalog");
    expect(catalog?.endpoints.some((endpoint) => endpoint.protocol === "grpc" && endpoint.path === "CatalogService/GetItem")).toBe(
      true,
    );
    expect(catalog?.endpoints.some((endpoint) => endpoint.protocol === "graphql" && endpoint.path === "featured")).toBe(true);
    expect(catalog?.endpoints.find((endpoint) => endpoint.path === "CatalogService/GetItem")?.evidence[0]?.file).toContain(
      "catalog/proto/catalog.proto",
    );

    const grpcEdge = graph.edges.find(
      (edge) => edge.from === "service:storefront" && edge.to === "service:catalog" && edge.kind === "grpc",
    );
    expect(grpcEdge).toBeDefined();
    expect(grpcEdge?.evidence.some((item) => item.file.includes("storefront/src/client.js") && item.line > 0)).toBe(true);

    expect(graph.datastores.some((node) => node.name === "catalog-postgres" && node.datastoreKind === "postgres")).toBe(true);
    expect(graph.queues.some((node) => node.name === "catalog.events" && node.queueKind === "sqs")).toBe(true);
    expect(graph.queues.some((node) => node.queueKind === "sns" || node.queueKind === "pubsub")).toBe(true);

    const dbEdge = graph.edges.find(
      (edge) => edge.from === "service:catalog" && edge.to === "datastore:catalog-postgres" && edge.kind === "db-access",
    );
    expect(dbEdge?.evidence.some((item) => item.file.includes("infra/main.tf"))).toBe(true);

    const vaultDir = await tempDir("atlas-cedar-");
    await writeVault(graph, vaultDir);
    const contracts = await readFile(path.join(vaultDir, "CONTRACTS.md"), "utf8");
    const ard = await readFile(path.join(vaultDir, "ARD.md"), "utf8");
    const overview = await readFile(path.join(vaultDir, "services/catalog/README.md"), "utf8");
    const guide = await readFile(path.join(vaultDir, "services/catalog/FIRST-WEEK-GUIDE.md"), "utf8");
    expect(contracts).toContain("GraphQL QUERY item");
    expect(contracts).toContain("gRPC CatalogService/GetItem");
    expect(ard).toContain("Protobuf/gRPC, GraphQL, Terraform");
    expect(overview).toContain("gRPC CatalogService/GetItem");
    expect(guide).toContain("GraphQL QUERY item");
  });

  it("skips oversized proto files and ignores unknown Client names", async () => {
    const workspace = await tempDir("atlas-extract-caps-");
    await writeTree(workspace, {
      "catalog/package.json": JSON.stringify({ name: "catalog" }),
      "catalog/schema.graphql": "type Query { ping: String }\n",
      "storefront/package.json": JSON.stringify({ name: "storefront" }),
      "storefront/src/client.js": "const client = new MysteryServiceClient('nope');\n",
    });
    await writeFile(path.join(workspace, "catalog", "huge.proto"), Buffer.alloc(MAX_EXTRACT_BYTES + 1, 0x61));
    const inventory = await ingestWorkspace(workspace);
    const graph = buildGraph(inventory);
    expect(inventory.warnings.some((item) => item.code === "file-too-large")).toBe(true);
    expect(graph.services.find((service) => service.name === "catalog")?.endpoints.some((endpoint) => endpoint.path === "ping")).toBe(
      true,
    );
    expect(graph.edges.some((edge) => edge.kind === "grpc")).toBe(false);

    await writeFile(path.join(workspace, "catalog", "huge.graphql"), Buffer.alloc(MAX_EXTRACT_BYTES + 1, 0x62));
    clearWalkCache();
    const graphql = await extractGraphqlContracts(workspace, "catalog", path.join(workspace, "catalog"));
    expect(graphql.warnings.some((item) => item.code === "file-too-large")).toBe(true);

    await mkdir(path.join(workspace, "infra"), { recursive: true });
    await writeFile(path.join(workspace, "infra", "huge.tf"), Buffer.alloc(MAX_EXTRACT_BYTES + 1, 0x63));
    clearWalkCache();
    const terraform = await extractTerraform(workspace, inventory.repos);
    expect(terraform.warnings.some((item) => item.code === "file-too-large")).toBe(true);
  });

  it("detects Python and Go gRPC clients against known protobuf services", async () => {
    const workspace = await tempDir("atlas-grpc-langs-");
    await writeTree(workspace, {
      "catalog/package.json": JSON.stringify({ name: "catalog" }),
      "catalog/catalog.proto": `syntax = "proto3";\nservice CatalogService {\n  rpc GetItem (GetItemRequest) returns (GetItemResponse);\n}\n`,
      "checkout/pyproject.toml": "[project]\nname = \"checkout\"\n",
      "checkout/client.py": "import grpc\nfrom catalog_pb2_grpc import CatalogServiceStub\nchannel = grpc.insecure_channel('catalog:50051')\nstub = CatalogServiceStub(channel)\n",
      "billing/go.mod": "module example.invalid/billing\n\ngo 1.22\n",
      "billing/client.go": "package billing\nimport \"google.golang.org/grpc\"\nfunc dial() { conn, _ := grpc.Dial(\"catalog:50051\", grpc.WithInsecure()); _ = NewCatalogServiceClient(conn) }\n",
    });
    const graph = buildGraph(await ingestWorkspace(workspace));
    expect(
      graph.edges.some((edge) => edge.from === "service:checkout" && edge.to === "service:catalog" && edge.kind === "grpc"),
    ).toBe(true);
    expect(
      graph.edges.some((edge) => edge.from === "service:billing" && edge.to === "service:catalog" && edge.kind === "grpc"),
    ).toBe(true);
  });

  it("does not treat commented or quoted gRPC stub names as client usage", async () => {
    const workspace = await tempDir("atlas-grpc-mask-");
    await writeTree(workspace, {
      "catalog/package.json": JSON.stringify({ name: "catalog" }),
      "catalog/catalog.proto": `syntax = "proto3";\nservice CatalogService {\n  rpc GetItem (GetItemRequest) returns (GetItemResponse);\n}\n`,
      "storefront/package.json": JSON.stringify({ name: "storefront" }),
      "storefront/src/client.js":
        'const DOC = "grpc client CatalogServiceClient is not used here";\n// const client = new CatalogServiceClient("catalog:50051");\n/* new CatalogServiceClient("catalog:50051") */\n',
      "checkout/pyproject.toml": "[project]\nname = \"checkout\"\n",
      "checkout/client.py":
        'DOC = "grpc client CatalogServiceStub is not used here"\n# stub = CatalogServiceStub(channel)\n\"\"\"\nCatalogServiceStub\ngrpc.insecure_channel(\'catalog:50051\')\n\"\"\"\n',
    });
    const graph = buildGraph(await ingestWorkspace(workspace));
    expect(graph.edges.some((edge) => edge.kind === "grpc")).toBe(false);
  });

  it("keeps Azure SQL Server distinct from Postgres during datastore merge", async () => {
    const workspace = await tempDir("atlas-mssql-");
    await writeTree(workspace, {
      "catalog/package.json": JSON.stringify({ name: "catalog" }),
      "infra/main.tf": `resource "aws_db_instance" "pg" {\n  identifier = "catalog-postgres"\n  engine = "postgres"\n}\n\nresource "azurerm_mssql_server" "sql" {\n  name = "azure-sql"\n}\n`,
    });
    const graph = buildGraph(await ingestWorkspace(workspace));
    expect(graph.datastores.some((node) => node.name === "catalog-postgres" && node.datastoreKind === "postgres")).toBe(true);
    expect(graph.datastores.some((node) => node.name === "azure-sql" && node.datastoreKind === "mssql")).toBe(true);
  });
});
