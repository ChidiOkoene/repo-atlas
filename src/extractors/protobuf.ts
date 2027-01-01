import path from "node:path";
import type { DiscoveredRepo, Endpoint, RawCall } from "../domain/types.js";
import { endpointId, slug } from "../domain/ids.js";
import { warning, type IngestWarning } from "../domain/warnings.js";
import { appendAll } from "../util/append.js";
import { LineIndex, readExtractableText, relativePosix, walkFiles } from "../util/fs.js";
import {
  evidenceAt,
  findMatchingBrace,
  makeEvidence,
  maskComments,
  maskSourceComments,
  maskSourceForStubs,
  readIdent,
  skipWs,
  type SourceLanguage,
} from "./text.js";

const SOURCE_EXTENSIONS = new Set([".ts", ".js", ".mjs", ".cjs", ".py", ".go"]);

export interface ProtoServiceRef {
  protoService: string;
  ownerServiceId: string;
  packageName?: string;
}

export interface ProtobufParseResult {
  endpoints: Endpoint[];
  services: ProtoServiceRef[];
  warnings: IngestWarning[];
}

export interface GrpcClientExtractResult {
  calls: RawCall[];
  warnings: IngestWarning[];
}

export async function findProtoFiles(root: string): Promise<string[]> {
  const files = await walkFiles(root);
  return files.filter((file) => path.extname(file).toLowerCase() === ".proto");
}

export function parseProtoText(text: string, file: string, serviceId: string): ProtobufParseResult {
  const warnings: IngestWarning[] = [];
  const endpoints: Endpoint[] = [];
  const services: ProtoServiceRef[] = [];
  if (text.trim().length === 0) {
    return { endpoints, services, warnings };
  }

  const masked = maskComments(text, "proto");
  const lines = new LineIndex(text);
  const packageName = readPackageName(masked);
  const seen = new Set<string>();
  let i = 0;
  let foundService = false;

  while (i < masked.length) {
    i = skipWs(masked, i);
    if (i >= masked.length) {
      break;
    }
    const ident = readIdent(masked, i);
    if (!ident) {
      i += 1;
      continue;
    }
    if (ident.ident !== "service") {
      i = ident.next;
      continue;
    }
    const nameStart = skipWs(masked, ident.next);
    const name = readIdent(masked, nameStart);
    if (!name) {
      warnings.push(warning("protobuf-parse", "Malformed protobuf service declaration", file));
      i = ident.next;
      continue;
    }
    const braceAt = skipWs(masked, name.next);
    if ((masked[braceAt] ?? "") !== "{") {
      warnings.push(warning("protobuf-parse", `Protobuf service ${name.ident} is missing a body`, file));
      i = name.next;
      continue;
    }
    const closeAt = findMatchingBrace(masked, braceAt);
    if (closeAt < 0) {
      warnings.push(warning("protobuf-parse", `Unclosed protobuf service ${name.ident}`, file));
      i = braceAt + 1;
      continue;
    }

    foundService = true;
    const protoRef: ProtoServiceRef = { protoService: name.ident, ownerServiceId: serviceId };
    if (packageName) {
      protoRef.packageName = packageName;
    }
    services.push(protoRef);

    const body = masked.slice(braceAt + 1, closeAt);
    const rpcs = extractRpcs(body, braceAt + 1);
    if (rpcs.length === 0) {
      warnings.push(warning("protobuf-parse", `Protobuf service ${name.ident} declared no RPCs`, file));
    }
    for (const rpc of rpcs) {
      const key = `${name.ident}.${rpc.name}`;
      if (seen.has(key)) {
        warnings.push(warning("protobuf-duplicate", `Duplicate RPC ${key}`, file));
        continue;
      }
      seen.add(key);
      const evidence = evidenceAt(file, lines, rpc.index, "protobuf");
      const endpoint: Endpoint = {
        id: endpointId(serviceId, "grpc", rpc.name, `${name.ident}/${rpc.name}`),
        serviceId,
        protocol: "grpc",
        method: rpc.name,
        path: `${name.ident}/${rpc.name}`,
        operationId: `${name.ident}.${rpc.name}`,
        summary: rpcSummary(rpc),
        evidence: [evidence],
      };
      endpoints.push(endpoint);
    }
    i = closeAt + 1;
  }

  if (!foundService && /service\s+\w+/.test(masked) === false && masked.includes("rpc ")) {
    warnings.push(warning("protobuf-parse", "Protobuf file contains rpc declarations outside a service", file));
  }

  return { endpoints, services, warnings };
}

export async function extractProtobufContracts(
  workspace: string,
  serviceId: string,
  rootAbsPath: string,
): Promise<ProtobufParseResult> {
  const files = await findProtoFiles(rootAbsPath);
  const endpoints: Endpoint[] = [];
  const services: ProtoServiceRef[] = [];
  const warnings: IngestWarning[] = [];

  for (const file of files) {
    const rel = relativePosix(workspace, file);
    try {
      const loaded = await readExtractableText(file);
      if ("skip" in loaded) {
        warnings.push(
          warning(
            loaded.skip === "too-large" ? "file-too-large" : "binary-skip",
            loaded.skip === "too-large" ? "Skipped oversized protobuf file" : "Skipped binary protobuf file",
            rel,
          ),
        );
        continue;
      }
      const parsed = parseProtoText(loaded.text, rel, serviceId);
      appendAll(endpoints, parsed.endpoints);
      appendAll(services, parsed.services);
      appendAll(warnings, parsed.warnings);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      warnings.push(warning("protobuf-read", `Could not read protobuf file: ${message}`, rel));
    }
  }

  return { endpoints, services, warnings };
}

export async function extractGrpcClientCalls(
  workspace: string,
  fromServiceId: string,
  repoAbsPath: string,
  known: ProtoServiceRef[],
  repos: DiscoveredRepo[],
): Promise<GrpcClientExtractResult> {
  const files = await walkFiles(repoAbsPath);
  const calls: RawCall[] = [];
  const warnings: IngestWarning[] = [];
  const aliases = buildGrpcAliases(known, repos);
  const stubAliases = buildStubAliases(known, repos);

  for (const file of files) {
    const ext = path.extname(file).toLowerCase();
    if (!SOURCE_EXTENSIONS.has(ext)) {
      continue;
    }
    const rel = relativePosix(workspace, file);
    try {
      const loaded = await readExtractableText(file);
      if ("skip" in loaded) {
        continue;
      }
      if (isGeneratedGrpcFile(rel, loaded.text)) {
        continue;
      }
      appendAll(calls, scanGrpcClients(fromServiceId, rel, loaded.text, ext, aliases, stubAliases));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      warnings.push(warning("grpc-client-read", `Could not read source file: ${message}`, rel));
    }
  }

  return { calls: dedupeCalls(calls), warnings };
}

function scanGrpcClients(
  fromServiceId: string,
  file: string,
  text: string,
  ext: string,
  aliases: Map<string, string>,
  stubAliases: Map<string, string>,
): RawCall[] {
  const language: SourceLanguage = ext === ".py" ? "python" : "clike";
  const stubScan = maskSourceForStubs(text, language);
  const channelScan = maskSourceComments(text, language);
  const lines = new LineIndex(text);
  const calls: RawCall[] = [];
  const hasGrpcContext = looksLikeGrpcFile(stubScan) || looksLikeGrpcFile(channelScan);

  if (hasGrpcContext) {
    for (const [alias, target] of stubAliases) {
      if (target === fromServiceId) {
        continue;
      }
      let from = 0;
      while (from < stubScan.length) {
        const index = indexOfIdent(stubScan, alias, from);
        if (index < 0) {
          break;
        }
        from = index + alias.length;
        if (!isGrpcStubCall(stubScan, index, alias)) {
          continue;
        }
        const line = lines.lineAt(index);
        calls.push({
          fromServiceId,
          protocol: "grpc",
          targetHint: target,
          contract: alias,
          evidence: makeEvidence(file, line, lines.snippet(line), "source-grpc"),
        });
      }
    }
    appendAll(calls, scanGrpcChannels(fromServiceId, file, stubScan, channelScan, lines, aliases));
  }
  return calls;
}

function scanGrpcChannels(
  fromServiceId: string,
  file: string,
  stubScan: string,
  channelScan: string,
  lines: LineIndex,
  aliases: Map<string, string>,
): RawCall[] {
  const calls: RawCall[] = [];
  const markers = ["grpc.Dial(", "grpc.insecure_channel(", "grpc.secure_channel(", "credentials.createInsecure("];
  for (const marker of markers) {
    let from = 0;
    while (from < stubScan.length) {
      const index = stubScan.indexOf(marker, from);
      if (index < 0) {
        break;
      }
      from = index + marker.length;
      const window = channelScan.slice(index, Math.min(channelScan.length, index + 180));
      const host = hostFromChannelWindow(window);
      if (!host) {
        continue;
      }
      const target = aliases.get(host.toLowerCase()) ?? aliases.get(slug(host));
      if (!target || target === fromServiceId) {
        continue;
      }
      const line = lines.lineAt(index);
      calls.push({
        fromServiceId,
        protocol: "grpc",
        targetHint: target,
        evidence: makeEvidence(file, line, lines.snippet(line), "source-grpc"),
      });
    }
  }
  return calls;
}

function hostFromChannelWindow(window: string): string | undefined {
  const quoted = window.match(/["'`]([a-zA-Z0-9._-]+)(?::\d+)?["'`]/);
  return quoted?.[1];
}

function looksLikeGrpcFile(text: string): boolean {
  return (
    text.includes("grpc") ||
    text.includes("_pb") ||
    text.includes("pb2") ||
    text.includes("_grpc") ||
    /[A-Za-z0-9_]+(?:Client|Stub)\b/.test(text)
  );
}

function buildStubAliases(known: ProtoServiceRef[], repos: DiscoveredRepo[]): Map<string, string> {
  const aliases = new Map<string, string>();
  const byService = new Map<string, ProtoServiceRef[]>();
  for (const item of known) {
    const list = byService.get(item.protoService) ?? [];
    list.push(item);
    byService.set(item.protoService, list);
  }
  for (const [protoService, refs] of byService) {
    const owner = pickProtoOwner(protoService, refs, repos);
    addAlias(aliases, `${protoService}Client`, owner);
    addAlias(aliases, `${protoService}Stub`, owner);
    addAlias(aliases, `New${protoService}Client`, owner);
  }
  return aliases;
}

function pickProtoOwner(protoService: string, refs: ProtoServiceRef[], repos: DiscoveredRepo[]): string {
  const owners = [...new Set(refs.map((item) => item.ownerServiceId))];
  const fallback = owners[0] ?? refs[0]?.ownerServiceId ?? protoService;
  const want = compactName(protoService);
  const wantShort = want.replace(/service$/, "");
  const named = uniqueBestRepo(repos, want, wantShort);
  if (named) {
    return named;
  }
  if (owners.length <= 1) {
    return fallback;
  }
  const declaring = repos.filter((repo) => owners.includes(repo.id));
  return uniqueBestRepo(declaring, want, wantShort) ?? fallback;
}

function uniqueBestRepo(repos: DiscoveredRepo[], want: string, wantShort: string): string | undefined {
  let best: string | undefined;
  let bestScore = 0;
  let ties = 0;
  for (const repo of repos) {
    const names = [repo.id, repo.name, path.basename(repo.relPath)].map((value) => compactName(value));
    let score = 0;
    for (const name of names) {
      if (!name) {
        continue;
      }
      const short = name.replace(/service$/, "");
      if (name === want || name === wantShort || short === wantShort || short === want) {
        score = Math.max(score, 3);
      } else if (wantShort.length >= 3 && (name.endsWith(wantShort) || short.endsWith(wantShort))) {
        score = Math.max(score, 2);
      }
    }
    if (score > bestScore) {
      best = repo.id;
      bestScore = score;
      ties = 1;
    } else if (score === bestScore && score > 0) {
      ties += 1;
    }
  }
  return bestScore > 0 && ties === 1 ? best : undefined;
}

function compactName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function isGeneratedGrpcFile(file: string, text: string): boolean {
  const normalized = file.replace(/\\/g, "/").toLowerCase();
  const base = path.basename(normalized);
  if (
    normalized.includes("/genproto/") ||
    normalized.startsWith("genproto/") ||
    normalized.includes("/generated/") ||
    normalized.startsWith("generated/")
  ) {
    return true;
  }
  if (
    base.endsWith("_grpc.pb.go") ||
    base.endsWith(".pb.go") ||
    base.endsWith("_pb2_grpc.py") ||
    base.endsWith("_pb2.py") ||
    base.endsWith("_grpc_pb.js") ||
    base.endsWith("_pb.js")
  ) {
    return true;
  }
  return /code generated by/i.test(text.slice(0, 400));
}

function isGrpcStubCall(text: string, index: number, alias: string): boolean {
  const before = text.slice(Math.max(0, index - 16), index);
  if (/\b(?:func|class|type|interface)\s+$/.test(before)) {
    return false;
  }
  let cursor = index + alias.length;
  while (cursor < text.length && /\s/.test(text[cursor] ?? "")) {
    cursor += 1;
  }
  return text[cursor] === "(";
}

function buildGrpcAliases(known: ProtoServiceRef[], repos: DiscoveredRepo[]): Map<string, string> {
  const aliases = new Map<string, string>();
  const repoById = new Map(repos.map((repo) => [repo.id, repo]));
  for (const item of known) {
    const owner = item.ownerServiceId;
    const repo = repoById.get(owner);
    addAlias(aliases, owner, owner);
    if (repo) {
      addAlias(aliases, repo.name, owner);
      addAlias(aliases, path.basename(repo.relPath), owner);
    }
    if (item.packageName) {
      const last = item.packageName.split(".").pop();
      if (last) {
        addAlias(aliases, last, owner);
      }
    }
  }
  return aliases;
}

function addAlias(map: Map<string, string>, alias: string, owner: string): void {
  const key = alias.trim();
  if (key.length < 2) {
    return;
  }
  if (!map.has(key)) {
    map.set(key, owner);
  }
  const lower = key.toLowerCase();
  if (!map.has(lower)) {
    map.set(lower, owner);
  }
}

function indexOfIdent(text: string, ident: string, from: number): number {
  let i = from;
  while (i < text.length) {
    const index = text.indexOf(ident, i);
    if (index < 0) {
      return -1;
    }
    const before = index === 0 ? "" : (text[index - 1] ?? "");
    const after = text[index + ident.length] ?? "";
    if (!isIdentChar(before) && !isIdentChar(after)) {
      return index;
    }
    i = index + 1;
  }
  return -1;
}

function isIdentChar(ch: string): boolean {
  return (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9") || ch === "_";
}

function readPackageName(masked: string): string | undefined {
  let i = 0;
  while (i < masked.length) {
    i = skipWs(masked, i);
    const ident = readIdent(masked, i);
    if (!ident) {
      i += 1;
      continue;
    }
    if (ident.ident === "package") {
      let j = skipWs(masked, ident.next);
      const start = j;
      while (j < masked.length) {
        const ch = masked[j] ?? "";
        if (ch === ";" || ch === "\n") {
          break;
        }
        j += 1;
      }
      const value = masked.slice(start, j).trim();
      return value.length > 0 ? value : undefined;
    }
    i = ident.next;
  }
  return undefined;
}

interface RpcDecl {
  name: string;
  request: string;
  response: string;
  clientStream: boolean;
  serverStream: boolean;
  index: number;
}

function extractRpcs(body: string, bodyOffset: number): RpcDecl[] {
  const rpcs: RpcDecl[] = [];
  let i = 0;
  while (i < body.length) {
    i = skipWs(body, i);
    const ident = readIdent(body, i);
    if (!ident) {
      i += 1;
      continue;
    }
    if (ident.ident !== "rpc") {
      i = ident.next;
      continue;
    }
    const stmtStart = i;
    let j = ident.next;
    let depth = 0;
    while (j < body.length) {
      const ch = body[j] ?? "";
      if (ch === "(") {
        depth += 1;
      } else if (ch === ")") {
        depth = Math.max(0, depth - 1);
      } else if (ch === ";" && depth === 0) {
        break;
      } else if (ch === "{" && depth === 0) {
        const close = findMatchingBrace(body, j);
        j = close < 0 ? body.length : close;
      } else if (depth === 0 && startsWithRpcKeyword(body, j)) {
        break;
      }
      j += 1;
    }
    const statement = body.slice(ident.next, j);
    const parsed = parseRpcStatement(statement);
    if (parsed) {
      rpcs.push({ ...parsed, index: bodyOffset + stmtStart });
    }
    i = (body[j] ?? "") === ";" ? j + 1 : j;
  }
  return rpcs;
}

function parseRpcStatement(
  statement: string,
): Omit<RpcDecl, "index"> | undefined {
  let i = skipWs(statement, 0);
  const name = readIdent(statement, i);
  if (!name) {
    return undefined;
  }
  i = skipWs(statement, name.next);
  if ((statement[i] ?? "") !== "(") {
    return undefined;
  }
  const req = readParenGroup(statement, i);
  if (!req) {
    return undefined;
  }
  i = skipWs(statement, req.next);
  const returnsIdent = readIdent(statement, i);
  if (!returnsIdent || returnsIdent.ident !== "returns") {
    return undefined;
  }
  i = skipWs(statement, returnsIdent.next);
  if ((statement[i] ?? "") !== "(") {
    return undefined;
  }
  const res = readParenGroup(statement, i);
  if (!res) {
    return undefined;
  }
  const request = parseStreamType(req.inner);
  const response = parseStreamType(res.inner);
  if (!request.type || !response.type) {
    return undefined;
  }
  return {
    name: name.ident,
    request: request.type,
    response: response.type,
    clientStream: request.stream,
    serverStream: response.stream,
  };
}

function readParenGroup(text: string, openIndex: number): { inner: string; next: number } | undefined {
  let depth = 0;
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i] ?? "";
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        return { inner: text.slice(openIndex + 1, i), next: i + 1 };
      }
    }
  }
  return undefined;
}

function parseStreamType(inner: string): { stream: boolean; type: string } {
  let i = skipWs(inner, 0);
  let stream = false;
  const maybeStream = readIdent(inner, i);
  if (maybeStream?.ident === "stream") {
    stream = true;
    i = skipWs(inner, maybeStream.next);
  }
  const type = readQualifiedType(inner, i);
  return { stream, type };
}

function readQualifiedType(text: string, index: number): string {
  let i = index;
  const start = i;
  while (i < text.length) {
    const ch = text[i] ?? "";
    if (
      (ch >= "A" && ch <= "Z") ||
      (ch >= "a" && ch <= "z") ||
      (ch >= "0" && ch <= "9") ||
      ch === "_" ||
      ch === "."
    ) {
      i += 1;
      continue;
    }
    break;
  }
  return text.slice(start, i);
}

function startsWithRpcKeyword(text: string, index: number): boolean {
  if (index > 0 && isIdentChar(text[index - 1] ?? "")) {
    return false;
  }
  return text.startsWith("rpc", index) && !isIdentChar(text[index + 3] ?? "");
}

function rpcSummary(rpc: RpcDecl): string {
  const req = `${rpc.clientStream ? "stream " : ""}${rpc.request}`;
  const res = `${rpc.serverStream ? "stream " : ""}${rpc.response}`;
  return `${rpc.name}(${req}) returns (${res})`;
}

function dedupeCalls(calls: RawCall[]): RawCall[] {
  const seen = new Set<string>();
  const result: RawCall[] = [];
  for (const call of calls) {
    const key = [
      call.fromServiceId,
      call.targetHint,
      call.contract ?? "",
      call.evidence.file,
      String(call.evidence.line),
    ].join("|");
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(call);
  }
  return result;
}
