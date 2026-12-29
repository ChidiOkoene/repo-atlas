import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildGraph } from "../src/graph/build.js";
import { ingestWorkspace } from "../src/ingest/pipeline.js";
import { matchDatastoreDetectors } from "../src/registry/datastores.js";
import { ingestFixture } from "./helpers.js";

async function writeTree(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, contents] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, contents, "utf8");
  }
}

describe("object store detectors", () => {
  it("matches GCS clients, gs:// URIs, and GCS_BUCKET env names", () => {
    expect(matchDatastoreDetectors("from google.cloud import storage\nclient = storage.Client()").some((m) => m.detector.kind === "gcs")).toBe(
      true,
    );
    expect(matchDatastoreDetectors('uri = "gs://raw-lake/events/part-1.json"').some((m) => m.detector.kind === "gcs")).toBe(true);
    expect(matchDatastoreDetectors("bucket = os.environ['GCS_BUCKET']").some((m) => m.detector.kind === "gcs")).toBe(true);
  });

  it("matches S3 clients, s3:// URIs, and boto3", () => {
    expect(matchDatastoreDetectors('client = boto3.client("s3")').some((m) => m.detector.kind === "s3")).toBe(true);
    expect(matchDatastoreDetectors('uri = "s3://raw-lake/events/part-1.json"').some((m) => m.detector.kind === "s3")).toBe(true);
  });

  it("matches shared raw-store and manifest config names", () => {
    expect(matchDatastoreDetectors("root = os.environ['RAW_STORE_ROOT']").some((m) => m.detector.kind === "object-store")).toBe(true);
    expect(matchDatastoreDetectors("backend = os.getenv('RAW_STORE_BACKEND', 'gcs')").some((m) => m.detector.kind === "object-store")).toBe(
      true,
    );
    expect(matchDatastoreDetectors("manifest = os.environ['MANIFEST_ROOT']").some((m) => m.detector.kind === "object-store")).toBe(true);
  });

  it("keeps Harbor Market free of object-store datastores", async () => {
    const { graph } = await ingestFixture();
    expect(graph.datastores.some((node) => node.datastoreKind === "gcs" || node.datastoreKind === "s3" || node.datastoreKind === "object-store")).toBe(
      false,
    );
  });

  it("detects a GCS producer and infers a flow edge to the consumer", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-gcs-"));
    await writeTree(workspace, {
      "ingest/requirements.txt": "google-cloud-storage\n",
      "ingest/main.py": `from google.cloud import storage
client = storage.Client()
bucket = client.bucket("raw-lake")
blob = bucket.blob("events/part-1.json")
blob.upload_from_filename("events.json")
uri = "gs://raw-lake/events/part-1.json"
`,
      "loader/requirements.txt": "google-cloud-storage\n",
      "loader/main.py": `from google.cloud import storage
client = storage.Client()
bucket = client.bucket("raw-lake")
blob = bucket.blob("events/part-1.json")
blob.download_to_filename("events.json")
uri = "gs://raw-lake/events/part-1.json"
`,
    });

    const graph = buildGraph(await ingestWorkspace(workspace));
    expect(graph.datastores.some((node) => node.datastoreKind === "gcs")).toBe(true);
    expect(
      graph.edges.some(
        (edge) => edge.from === "service:ingest" && edge.kind === "data-write" && (edge.resource ?? "").includes("raw-lake"),
      ),
    ).toBe(true);
    expect(
      graph.edges.some(
        (edge) => edge.from === "service:loader" && edge.kind === "data-read" && !edge.inferred && (edge.resource ?? "").includes("raw-lake"),
      ),
    ).toBe(true);
    const inferred = graph.edges.find(
      (edge) => edge.from === "service:ingest" && edge.to === "service:loader" && edge.inferred === true,
    );
    expect(inferred).toBeDefined();
    expect(inferred?.confidence).toBeGreaterThan(0);
    expect(inferred?.reason).toMatch(/object-store|raw-lake|bucket|prefix/i);
    expect(inferred?.evidence.length).toBeGreaterThan(0);
  });

  it("detects S3 writes and reads from boto3", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-s3-"));
    await writeTree(workspace, {
      "writer/requirements.txt": "boto3\n",
      "writer/main.py": `import boto3
s3 = boto3.client("s3")
s3.upload_file("events.json", "raw-lake", "events/part-1.json")
uri = "s3://raw-lake/events/part-1.json"
`,
      "reader/requirements.txt": "boto3\n",
      "reader/main.py": `import boto3
s3 = boto3.client("s3")
s3.download_file("raw-lake", "events/part-1.json", "events.json")
uri = "s3://raw-lake/events/part-1.json"
`,
    });

    const graph = buildGraph(await ingestWorkspace(workspace));
    expect(graph.datastores.some((node) => node.datastoreKind === "s3")).toBe(true);
    const inferred = graph.edges.find(
      (edge) => edge.from === "service:writer" && edge.to === "service:reader" && edge.inferred === true,
    );
    expect(inferred).toBeDefined();
    expect(inferred?.reason).toBeTruthy();
  });

  it("infers a producer-to-consumer edge when services share RAW_STORE_ROOT", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-raw-"));
    await writeTree(workspace, {
      "producer/requirements.txt": "google-cloud-storage\n",
      "producer/main.py": `import os
from google.cloud import storage
RAW_STORE_ROOT = os.environ["RAW_STORE_ROOT"]
RAW_STORE_BACKEND = os.getenv("RAW_STORE_BACKEND", "gcs")
client = storage.Client()
blob = client.bucket("raw-lake").blob("incoming/data.json")
blob.upload_from_filename("data.json")
`,
      "consumer/requirements.txt": "google-cloud-storage\n",
      "consumer/main.py": `import os
from google.cloud import storage
RAW_STORE_ROOT = os.environ["RAW_STORE_ROOT"]
MANIFEST_ROOT = os.environ["MANIFEST_ROOT"]
client = storage.Client()
blob = client.bucket("raw-lake").blob("incoming/data.json")
blob.download_to_filename("data.json")
`,
    });

    const graph = buildGraph(await ingestWorkspace(workspace));
    expect(graph.datastores.some((node) => node.datastoreKind === "object-store" || node.datastoreKind === "gcs")).toBe(true);
    const inferred = graph.edges.find(
      (edge) => edge.from === "service:producer" && edge.to === "service:consumer" && edge.inferred === true,
    );
    expect(inferred).toBeDefined();
    expect(inferred?.confidence).toBeGreaterThan(0);
    expect(inferred?.reason).toBeTruthy();
  });
});
