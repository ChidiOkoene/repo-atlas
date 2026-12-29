import path from "node:path";
import type {
  DataLayer,
  EdgeKind,
  EdgeOverrideAdd,
  EdgeOverrideRef,
  EdgeOverrideRelabel,
  WorkspaceOverrides,
} from "../domain/types.js";
import { warning, type IngestWarning } from "../domain/warnings.js";
import { pathExists, readText } from "../util/fs.js";
import { asNumber, asRecord, asString, tryParseJson, tryParseYamlDocument } from "./yaml.js";

const OVERRIDE_FILES = ["repo-atlas.yaml", "repo-atlas.yml", "repo-atlas.json"] as const;
const LAYERS = new Set<DataLayer>(["ingestion", "storage", "processing", "serving"]);

export async function readWorkspaceOverrides(
  workspace: string,
  warnings: IngestWarning[],
): Promise<WorkspaceOverrides | undefined> {
  for (const name of OVERRIDE_FILES) {
    const abs = path.join(workspace, name);
    if (!(await pathExists(abs))) {
      continue;
    }
    try {
      const raw = await readText(abs);
      const parsed = name.endsWith(".json") ? tryParseJson(raw) : tryParseYamlDocument(raw);
      if (parsed.error) {
        warnings.push(warning("overrides-parse", `Could not parse ${name}: ${parsed.error}`, name));
        return undefined;
      }
      return parseWorkspaceOverrides(parsed.value, name, warnings);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      warnings.push(warning("overrides-parse", `Could not read ${name}: ${message}`, name));
      return undefined;
    }
  }
  return undefined;
}

export async function readWorkspaceAliases(
  workspace: string,
  warnings: IngestWarning[],
): Promise<Record<string, string> | undefined> {
  for (const name of OVERRIDE_FILES) {
    const abs = path.join(workspace, name);
    if (!(await pathExists(abs))) {
      continue;
    }
    try {
      const raw = await readText(abs);
      const parsed = name.endsWith(".json") ? tryParseJson(raw) : tryParseYamlDocument(raw);
      if (parsed.error) {
        warnings.push(warning("aliases-parse", `Could not parse ${name}: ${parsed.error}`, name));
        return undefined;
      }
      return parseWorkspaceAliases(parsed.value, name, warnings);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      warnings.push(warning("aliases-parse", `Could not read ${name}: ${message}`, name));
      return undefined;
    }
  }
  return undefined;
}

export function parseWorkspaceAliases(
  value: unknown,
  label: string,
  warnings: IngestWarning[],
): Record<string, string> | undefined {
  const rec = asRecord(value);
  if (!rec || rec.aliases === undefined) {
    return undefined;
  }
  const aliasesRec = asRecord(rec.aliases);
  if (!aliasesRec) {
    warnings.push(warning("aliases-parse", `${label} aliases must be a map of hostname to service`, label));
    return undefined;
  }
  const aliases: Record<string, string> = {};
  for (const [host, service] of Object.entries(aliasesRec)) {
    const target = asString(service);
    if (!host.trim() || !target) {
      warnings.push(warning("aliases-parse", `Ignoring invalid alias "${host}" in ${label}`, label));
      continue;
    }
    aliases[host.trim().toLowerCase()] = target;
  }
  return aliases;
}

export function parseWorkspaceOverrides(
  value: unknown,
  label: string,
  warnings: IngestWarning[],
): WorkspaceOverrides | undefined {
  const rec = asRecord(value);
  if (!rec || rec.overrides === undefined) {
    return undefined;
  }
  const overridesRec = asRecord(rec.overrides);
  if (!overridesRec) {
    warnings.push(warning("overrides-parse", `${label} overrides must be an object`, label));
    return undefined;
  }

  const overrides: WorkspaceOverrides = {};
  if (overridesRec.edges !== undefined) {
    const edgesRec = asRecord(overridesRec.edges);
    if (!edgesRec) {
      warnings.push(warning("overrides-parse", `${label} overrides.edges must be an object`, label));
    } else {
      overrides.edges = {
        add: parseAddList(edgesRec.add, label, warnings),
        remove: parseRefList(edgesRec.remove, label, warnings),
        relabel: parseRelabelList(edgesRec.relabel, label, warnings),
      };
    }
  }
  if (overridesRec.layers !== undefined) {
    const layersRec = asRecord(overridesRec.layers);
    if (!layersRec) {
      warnings.push(warning("overrides-parse", `${label} overrides.layers must be a map of node name to layer`, label));
    } else {
      const layers: Record<string, DataLayer> = {};
      for (const [name, layerValue] of Object.entries(layersRec)) {
        const layer = asString(layerValue);
        if (!layer || !LAYERS.has(layer as DataLayer)) {
          warnings.push(
            warning("overrides-parse", `Ignoring invalid layer "${String(layerValue)}" for ${name} in ${label}`, label),
          );
          continue;
        }
        layers[name] = layer as DataLayer;
      }
      overrides.layers = layers;
    }
  }
  return overrides;
}

function parseAddList(value: unknown, label: string, warnings: IngestWarning[]): EdgeOverrideAdd[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    warnings.push(warning("overrides-parse", `${label} overrides.edges.add must be an array`, label));
    return [];
  }
  const result: EdgeOverrideAdd[] = [];
  for (const [index, item] of value.entries()) {
    const rec = asRecord(item);
    const from = rec ? asString(rec.from) : undefined;
    const to = rec ? asString(rec.to) : undefined;
    const kind = rec ? asString(rec.kind) : undefined;
    if (!from || !to || !kind) {
      warnings.push(warning("overrides-parse", `overrides.edges.add[${index}] needs from, to, and kind`, label));
      continue;
    }
    const add: EdgeOverrideAdd = { from, to, kind: kind as EdgeKind };
    const contract = rec ? asString(rec.contract) : undefined;
    const resource = rec ? asString(rec.resource) : undefined;
    const confidence = rec ? asNumber(rec.confidence) : undefined;
    if (contract) {
      add.contract = contract;
    }
    if (resource) {
      add.resource = resource;
    }
    if (confidence !== undefined) {
      add.confidence = confidence;
    }
    result.push(add);
  }
  return result;
}

function parseRefList(value: unknown, label: string, warnings: IngestWarning[]): EdgeOverrideRef[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    warnings.push(warning("overrides-parse", `${label} overrides.edges.remove must be an array`, label));
    return [];
  }
  const result: EdgeOverrideRef[] = [];
  for (const [index, item] of value.entries()) {
    const rec = asRecord(item);
    const from = rec ? asString(rec.from) : undefined;
    const to = rec ? asString(rec.to) : undefined;
    if (!from || !to) {
      warnings.push(warning("overrides-parse", `overrides.edges.remove[${index}] needs from and to`, label));
      continue;
    }
    const ref: EdgeOverrideRef = { from, to };
    const kind = rec ? asString(rec.kind) : undefined;
    const contract = rec ? asString(rec.contract) : undefined;
    if (kind) {
      ref.kind = kind as EdgeKind;
    }
    if (contract) {
      ref.contract = contract;
    }
    result.push(ref);
  }
  return result;
}

function parseRelabelList(value: unknown, label: string, warnings: IngestWarning[]): EdgeOverrideRelabel[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    warnings.push(warning("overrides-parse", `${label} overrides.edges.relabel must be an array`, label));
    return [];
  }
  const result: EdgeOverrideRelabel[] = [];
  for (const [index, item] of value.entries()) {
    const rec = asRecord(item);
    const from = rec ? asString(rec.from) : undefined;
    const to = rec ? asString(rec.to) : undefined;
    if (!from || !to) {
      warnings.push(warning("overrides-parse", `overrides.edges.relabel[${index}] needs from and to`, label));
      continue;
    }
    const relabel: EdgeOverrideRelabel = { from, to };
    const kind = rec ? asString(rec.kind) : undefined;
    const contract = rec ? asString(rec.contract) : undefined;
    const newKind = rec ? asString(rec.newKind) : undefined;
    const newFrom = rec ? asString(rec.newFrom) : undefined;
    const newTo = rec ? asString(rec.newTo) : undefined;
    const resource = rec ? asString(rec.resource) : undefined;
    if (kind) {
      relabel.kind = kind as EdgeKind;
    }
    if (contract) {
      relabel.contract = contract;
    }
    if (newKind) {
      relabel.newKind = newKind as EdgeKind;
    }
    if (newFrom) {
      relabel.newFrom = newFrom;
    }
    if (newTo) {
      relabel.newTo = newTo;
    }
    if (resource) {
      relabel.resource = resource;
    }
    result.push(relabel);
  }
  return result;
}
