import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildGraph } from "../src/graph/build.js";
import { ingestWorkspace } from "../src/ingest/pipeline.js";

async function writeTree(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, contents] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, contents, "utf8");
  }
}

const SHARED_PROTO = `syntax = "proto3";
package demo;
service AdService {
  rpc GetAds (AdRequest) returns (AdResponse);
}
service CartService {
  rpc GetCart (GetCartRequest) returns (Cart);
}
service EmailService {
  rpc SendOrderConfirmation (SendOrderConfirmationRequest) returns (Empty);
}
`;

describe("benchmark precision", () => {
  it("resolves shared proto stubs to the matching service and ignores generated clients", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-grpc-shared-"));
    await writeTree(workspace, {
      "adservice/go.mod": "module example.invalid/adservice\n\ngo 1.22\n",
      "adservice/demo.proto": SHARED_PROTO,
      "adservice/genproto/demo_grpc.pb.go":
        "package genproto\nfunc NewAdServiceClient(cc Conn) AdServiceClient { return nil }\nfunc NewCartServiceClient(cc Conn) CartServiceClient { return nil }\n",
      "cartservice/go.mod": "module example.invalid/cartservice\n\ngo 1.22\n",
      "cartservice/demo.proto": SHARED_PROTO,
      "cartservice/client.go":
        'package cartservice\nimport "google.golang.org/grpc"\nfunc dial() { conn, _ := grpc.Dial("adservice:9555", grpc.WithInsecure()); _ = NewAdServiceClient(conn) }\n',
      "cartservice/genproto/demo_grpc.pb.go":
        "package genproto\nfunc NewAdServiceClient(cc Conn) AdServiceClient { return nil }\nfunc NewCartServiceClient(cc Conn) CartServiceClient { return nil }\n",
      "emailservice/pyproject.toml": '[project]\nname = "emailservice"\n',
      "emailservice/client.py":
        "import grpc\nfrom demo_pb2_grpc import EmailServiceStub\nchannel = grpc.insecure_channel('emailservice:8080')\nstub = EmailServiceStub(channel)\n",
      "emailservice/demo_pb2_grpc.py":
        "class AdServiceStub(object):\n    pass\nclass CartServiceStub(object):\n    pass\nclass EmailServiceStub(object):\n    pass\n",
    });

    const graph = buildGraph(await ingestWorkspace(workspace));
    expect(
      graph.edges.some((edge) => edge.from === "service:cartservice" && edge.to === "service:adservice" && edge.kind === "grpc"),
    ).toBe(true);
    expect(
      graph.edges.some((edge) => edge.from === "service:emailservice" && edge.to === "service:adservice" && edge.kind === "grpc"),
    ).toBe(false);
    expect(
      graph.edges.some((edge) => edge.from === "service:adservice" && edge.kind === "grpc"),
    ).toBe(false);
  });

  it("hides Compose tooling by default and includes it when requested", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-tooling-"));
    await writeTree(workspace, {
      "compose.yml": `services:
  db:
    image: postgres:16
  adminer:
    image: adminer
    depends_on:
      - db
  backend:
    image: backend
    environment:
      DATABASE_URL: postgresql://postgres:postgres@db:5432/app
  frontend:
    image: frontend
`,
      "compose.override.yml": `services:
  mailpit:
    image: axllent/mailpit
  playwright:
    image: playwright
    depends_on:
      - backend
      - mailpit
  backend:
    environment:
      SMTP_HOST: mailpit
`,
      "backend/package.json": JSON.stringify({ name: "backend" }),
      "frontend/package.json": JSON.stringify({ name: "frontend" }),
      "frontend/src/api.js": 'fetch("http://backend:8000/api")\n',
    });

    const hidden = buildGraph(await ingestWorkspace(workspace));
    expect(hidden.services.map((service) => service.name).sort()).toEqual(["backend", "frontend"]);
    expect(hidden.services.some((service) => ["adminer", "mailpit", "playwright"].includes(service.name))).toBe(false);
    expect(hidden.edges.some((edge) => edge.from === "service:frontend" && edge.to === "service:backend")).toBe(true);
    expect(hidden.edges.some((edge) => edge.to.includes("mailpit") || edge.from.includes("playwright"))).toBe(false);

    const included = buildGraph(await ingestWorkspace(workspace, { includeTooling: true }));
    expect(included.services.some((service) => service.name === "mailpit")).toBe(true);
    expect(included.services.some((service) => service.name === "playwright")).toBe(true);
    expect(included.services.some((service) => service.name === "adminer")).toBe(true);
  });

  it("does not create a datastore from placeholder object URIs or example HTTP hosts", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-placeholder-store-"));
    await writeTree(workspace, {
      "dags/pyproject.toml": '[project]\nname = "dags"\n',
      "dags/example_asset.py":
        'from airflow.sdk import Asset\nasset = Asset("s3://bucket/my-task")\n# see s3://bucket/my-task\n',
      "dags/tutorial.py": 'from airflow.sdk import ObjectStoragePath\nbase = ObjectStoragePath("s3://aws_default@airflow-tutorial-data/")\n',
      "dags/retry.py": 'import requests\nrequests.get("https://api.example.com/data")\n',
      "writer/requirements.txt": "boto3\n",
      "writer/main.py":
        'import boto3\nclient = boto3.client("s3")\nclient.put_object(Bucket="raw-lake", Key="events.json")\nuri = "s3://raw-lake/events.json"\n',
    });

    const graph = buildGraph(await ingestWorkspace(workspace));
    expect(graph.datastores.some((node) => node.datastoreKind === "s3" && node.name === "dags")).toBe(false);
    expect(graph.edges.some((edge) => edge.from === "service:dags" && edge.to.includes("s3"))).toBe(false);
    expect(graph.externals.some((node) => node.name.includes("example.com"))).toBe(false);
    expect(graph.datastores.some((node) => node.datastoreKind === "s3")).toBe(true);
    expect(graph.edges.some((edge) => edge.from === "service:writer" && edge.kind === "db-access")).toBe(true);
  });
});
