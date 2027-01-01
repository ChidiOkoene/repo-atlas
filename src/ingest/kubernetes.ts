import path from "node:path";
import type { Evidence, InfraNodeHint } from "../domain/types.js";
import { warning, type IngestWarning } from "../domain/warnings.js";
import { classifyImage, hostFromUrl } from "../util/classify.js";
import { LineIndex, readText, relativePosix, walkFiles } from "../util/fs.js";
import { asNumber, asRecord, asString, envMap, tryParseYamlDocuments } from "./yaml.js";

export interface KubernetesParseResult {
  hints: InfraNodeHint[];
  envByService: Record<string, Record<string, string>>;
  dependsOn: Array<{ from: string; to: string; evidence: Evidence }>;
  portsByService: Record<string, number[]>;
  warnings: IngestWarning[];
}

export async function findKubernetesFiles(workspace: string): Promise<string[]> {
  const files = await walkFiles(workspace);
  return files.filter((file) => {
    const rel = relativePosix(workspace, file);
    const base = path.basename(file).toLowerCase();
    const inK8sDir = /(^|\/)(k8s|kubernetes|manifests|deploy)([-_][^/]+)?(\/|$)/.test(rel);
    const isYaml = base.endsWith(".yml") || base.endsWith(".yaml");
    return isYaml && inK8sDir;
  });
}

export async function parseKubernetesFile(
  workspace: string,
  filePath: string,
): Promise<KubernetesParseResult> {
  const text = await readText(filePath);
  const rel = relativePosix(workspace, filePath);
  const parsed = tryParseYamlDocuments(text);
  const result: KubernetesParseResult = {
    hints: [],
    envByService: {},
    dependsOn: [],
    portsByService: {},
    warnings: parsed.errors.map((error) => warning("k8s-parse", `Malformed Kubernetes manifest: ${error}`, rel)),
  };
  const lines = new LineIndex(text);

  for (const doc of parsed.values) {
    const rec = asRecord(doc);
    if (!rec) {
      continue;
    }
    const kind = asString(rec.kind);
    const metadata = asRecord(rec.metadata);
    const name = metadata ? asString(metadata.name) : undefined;
    if (!kind || !name) {
      continue;
    }
    const line = findNameLine(text, name);
    const evidence: Evidence = {
      file: rel,
      line,
      snippet: lines.snippet(line) || `${kind} ${name}`,
      extractor: "kubernetes",
    };

    if (kind === "Deployment" || kind === "StatefulSet" || kind === "DaemonSet") {
      ingestWorkload(result, rec, name, evidence, text, lines);
    } else if (kind === "Service") {
      ingestK8sService(result, rec, name, evidence);
    }
  }

  return result;
}

function ingestWorkload(
  result: KubernetesParseResult,
  rec: Record<string, unknown>,
  name: string,
  evidence: Evidence,
  text: string,
  lines: LineIndex,
): void {
  const spec = asRecord(rec.spec);
  const template = spec ? asRecord(spec.template) : undefined;
  const podSpec = template ? asRecord(template.spec) : undefined;
  const containers = podSpec && Array.isArray(podSpec.containers) ? podSpec.containers : [];
  let image = "";
  const env: Record<string, string> = { ...(result.envByService[name] ?? {}) };
  const ports = [...(result.portsByService[name] ?? [])];

  for (const container of containers) {
    const c = asRecord(container);
    if (!c) {
      continue;
    }
    image = asString(c.image) ?? image;
    Object.assign(env, envMap(c.env));
    if (Array.isArray(c.ports)) {
      for (const port of c.ports) {
        const p = asRecord(port);
        const containerPort = p ? asNumber(p.containerPort) : undefined;
        if (containerPort !== undefined) {
          ports.push(containerPort);
        }
      }
    }
  }

  result.envByService[name] = env;
  result.portsByService[name] = uniqueNumbers(ports);

  const classified = classifyImage(image || name);
  if (classified.role === "datastore") {
    result.hints.push({
      id: name,
      name,
      role: "datastore",
      datastoreKind: classified.datastoreKind ?? "unknown",
      ...(classified.layer ? { layer: classified.layer } : {}),
      evidence,
    });
  } else if (classified.role === "queue") {
    result.hints.push({
      id: name,
      name,
      role: "queue",
      queueKind: classified.queueKind ?? "unknown",
      evidence,
    });
  } else {
    result.hints.push({
      id: name,
      name,
      role: "service",
      evidence,
    });
  }

  for (const value of Object.values(env)) {
    const host = hostFromUrl(value);
    if (!host) {
      continue;
    }
    const target = host.split(".")[0] ?? host;
    if (target === name) {
      continue;
    }
    const envLine = findValueLine(text, value) ?? evidence.line;
    result.dependsOn.push({
      from: name,
      to: target,
      evidence: {
        file: evidence.file,
        line: envLine,
        snippet: lines.snippet(envLine) || value,
        extractor: "kubernetes-env",
      },
    });
  }
}

function ingestK8sService(
  result: KubernetesParseResult,
  rec: Record<string, unknown>,
  name: string,
  evidence: Evidence,
): void {
  const spec = asRecord(rec.spec);
  const ports = [...(result.portsByService[name] ?? [])];
  if (spec && Array.isArray(spec.ports)) {
    for (const port of spec.ports) {
      const p = asRecord(port);
      const numeric = p ? asNumber(p.port) ?? asNumber(p.targetPort) : undefined;
      if (numeric !== undefined) {
        ports.push(numeric);
      }
    }
  }
  result.portsByService[name] = uniqueNumbers(ports);
  // Service objects publish ports for an existing workload. They should not
  // invent extra application nodes such as frontend-external.
  if (!result.hints.some((hint) => hint.id === name)) {
    const classified = classifyImage(name);
    if (classified.role === "datastore" || classified.role === "queue") {
      result.hints.push({
        id: name,
        name,
        role: classified.role,
        ...(classified.datastoreKind ? { datastoreKind: classified.datastoreKind } : {}),
        ...(classified.layer ? { layer: classified.layer } : {}),
        ...(classified.queueKind ? { queueKind: classified.queueKind } : {}),
        evidence,
      });
    }
  }
}

function uniqueNumbers(values: number[]): number[] {
  return [...new Set(values)].sort((a, b) => a - b);
}

function findNameLine(text: string, name: string): number {
  const lines = text.split(/\r?\n/);
  const index = lines.findIndex((line) => line.includes(`name: ${name}`) || line.includes(`name:${name}`));
  return index >= 0 ? index + 1 : 1;
}

function findValueLine(text: string, value: string): number | undefined {
  const lines = text.split(/\r?\n/);
  const index = lines.findIndex((line) => line.includes(value));
  return index >= 0 ? index + 1 : undefined;
}
