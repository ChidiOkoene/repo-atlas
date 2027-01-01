import type { IngestWarning } from "./warnings.js";

export type { IngestWarning };

export type NodeKind = "service" | "datastore" | "queue" | "external";

/** Open datastore kind. Built-in detectors register well-known values such as `postgres`. */
export type DatastoreKind = string;

export type DataLayer = "ingestion" | "storage" | "processing" | "serving";

export type QueueKind = "kafka" | "redis" | "rabbitmq" | "sqs" | "sns" | "pubsub" | "unknown";

export type Protocol = "http" | "grpc" | "graphql" | "queue" | "db" | "infra";

export type BuiltinEdgeKind =
  | "http"
  | "grpc"
  | "queue-publish"
  | "queue-subscribe"
  | "db-access"
  | "depends-on"
  | "http-call"
  | "data-write"
  | "data-read"
  | "workflow-trigger"
  | "manual-override";

/** Open edge kind. Built-in kinds stay stable; third parties may register more. */
export type EdgeKind = BuiltinEdgeKind | (string & {});

export type Language = "typescript" | "javascript" | "python" | "go" | "java" | "rust" | "dart" | "unknown";

export type TestEvidenceMode = "exclude" | "downweight" | "include";

export type PackageManager = "npm" | "pnpm" | "yarn" | "bun";

export type PythonInstall = "editable" | "requirements";

export interface Evidence {
  file: string;
  line: number;
  snippet: string;
  extractor: string;
}

export interface Endpoint {
  id: string;
  serviceId: string;
  protocol: Protocol;
  method?: string;
  path?: string;
  operationId?: string;
  summary?: string;
  evidence: Evidence[];
}

export interface ServiceNode {
  id: string;
  kind: "service";
  name: string;
  folderName: string;
  repoPath: string;
  language: Language;
  description?: string;
  packageManager?: PackageManager;
  scripts?: Record<string, string>;
  pythonInstall?: PythonInstall;
  ports: number[];
  endpoints: Endpoint[];
  layer?: DataLayer;
  evidence: Evidence[];
}

export interface DatastoreNode {
  id: string;
  kind: "datastore";
  name: string;
  datastoreKind: DatastoreKind;
  layer?: DataLayer;
  evidence: Evidence[];
}

export interface QueueNode {
  id: string;
  kind: "queue";
  name: string;
  queueKind: QueueKind;
  broker?: string;
  layer?: DataLayer;
  evidence: Evidence[];
}

export interface ExternalNode {
  id: string;
  kind: "external";
  name: string;
  evidence: Evidence[];
}

export type GraphNode = ServiceNode | DatastoreNode | QueueNode | ExternalNode;

export interface Edge {
  id: string;
  from: string;
  to: string;
  kind: EdgeKind;
  contract?: string;
  resource?: string;
  resources?: string[];
  resourceCount?: number;
  evidenceCount?: number;
  confidence?: number;
  inferred?: boolean;
  reason?: string;
  evidence: Evidence[];
}

export type DriftKind = "added" | "removed" | "changed";

export interface DriftEvent {
  id: string;
  kind: DriftKind;
  targetId: string;
  summary: string;
  evidence: Evidence[];
}

export interface DriftNodeRef {
  id: string;
  name: string;
  kind: NodeKind;
}

export interface DriftEdgeRef {
  id: string;
  from: string;
  to: string;
  kind: EdgeKind;
  contract?: string;
  evidencePaths: string[];
}

export interface DriftEndpointRef {
  id: string;
  serviceId: string;
  serviceName: string;
  protocol: Protocol;
  method?: string;
  path?: string;
}

export interface BlastRadiusDrift {
  serviceId: string;
  serviceName: string;
  previousUpstreamCount: number;
  nextUpstreamCount: number;
  previousDownstreamCount: number;
  nextDownstreamCount: number;
}

export interface DriftSummary {
  addedServices: number;
  removedServices: number;
  addedDatastores: number;
  removedDatastores: number;
  addedQueues: number;
  removedQueues: number;
  addedExternals: number;
  removedExternals: number;
  addedEdges: number;
  removedEdges: number;
  endpointsAdded: number;
  endpointsRemoved: number;
  blastRadiusChanges: number;
}

export interface DriftReport {
  hasDrift: boolean;
  baseline: boolean;
  previousGraphUnreadable: boolean;
  summary: DriftSummary;
  addedServices: DriftNodeRef[];
  removedServices: DriftNodeRef[];
  addedDatastores: DriftNodeRef[];
  removedDatastores: DriftNodeRef[];
  addedQueues: DriftNodeRef[];
  removedQueues: DriftNodeRef[];
  addedExternals: DriftNodeRef[];
  removedExternals: DriftNodeRef[];
  addedEdges: DriftEdgeRef[];
  removedEdges: DriftEdgeRef[];
  endpointsAdded: DriftEndpointRef[];
  endpointsRemoved: DriftEndpointRef[];
  blastRadiusChanges: BlastRadiusDrift[];
}

export interface AtlasGraph {
  version: "1";
  generatedAt: string;
  workspace: string;
  firm: string;
  services: ServiceNode[];
  datastores: DatastoreNode[];
  queues: QueueNode[];
  externals: ExternalNode[];
  edges: Edge[];
  warnings: IngestWarning[];
}

export interface BlastRadiusReport {
  serviceId: string;
  serviceName: string;
  upstreamServices: string[];
  downstreamServices: string[];
  transitiveDownstreamServices: string[];
  datastores: string[];
  queues: string[];
  externals: string[];
  exposedContracts: Endpoint[];
  consumedContracts: string[];
  impactedFiles: string[];
  edges: Edge[];
  fileFilterMatched: boolean;
}

export interface EdgeOverrideRef {
  from: string;
  to: string;
  kind?: EdgeKind;
  contract?: string;
}

export interface EdgeOverrideAdd extends EdgeOverrideRef {
  kind: EdgeKind;
  resource?: string;
  confidence?: number;
}

export interface EdgeOverrideRelabel extends EdgeOverrideRef {
  newKind?: EdgeKind;
  newFrom?: string;
  newTo?: string;
  resource?: string;
}

export interface WorkspaceOverrides {
  edges?: {
    add?: EdgeOverrideAdd[];
    remove?: EdgeOverrideRef[];
    relabel?: EdgeOverrideRelabel[];
  };
  layers?: Record<string, DataLayer>;
}

export interface DbtWorkspaceConfig {
  includeGenerated?: boolean;
}

export interface WorkspaceConfig {
  firm?: string;
  overrides?: WorkspaceOverrides;
  aliases?: Record<string, string>;
  testEvidence?: TestEvidenceMode;
  maxFileBytes?: number;
  dbt?: DbtWorkspaceConfig;
  includeTooling?: boolean;
}

export interface DiscoveredRepo {
  id: string;
  name: string;
  absPath: string;
  relPath: string;
  language: Language;
  packageManager?: PackageManager;
  scripts?: Record<string, string>;
  pythonInstall?: PythonInstall;
  mobile?: boolean;
}

export interface InfraNodeHint {
  id: string;
  name: string;
  role: "service" | "datastore" | "queue" | "external";
  datastoreKind?: DatastoreKind;
  queueKind?: QueueKind;
  layer?: DataLayer;
  evidence: Evidence;
}

export interface RawCall {
  fromServiceId: string;
  protocol: Protocol;
  targetHint: string;
  method?: string;
  path?: string;
  port?: number;
  contract?: string;
  access?: "read" | "write";
  resource?: string;
  confidence?: number;
  reason?: string;
  evidence: Evidence;
}

export interface IngestInventory {
  workspace: string;
  firm: string;
  repos: DiscoveredRepo[];
  infraHints: InfraNodeHint[];
  endpoints: Endpoint[];
  calls: RawCall[];
  envByService: Record<string, Record<string, string>>;
  dependsOn: Array<{ from: string; to: string; evidence: Evidence }>;
  portsByService: Record<string, number[]>;
  overrides?: WorkspaceOverrides;
  aliases?: Record<string, string>;
  warnings: IngestWarning[];
}
