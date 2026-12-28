export interface RepoAtlasRepoConfig {
  name: string;
  url: string;
  ref?: string;
  depth: number;
}

export interface RepoAtlasConfig {
  version: 1;
  workspace: string;
  vault?: string;
  html?: string;
  repos: RepoAtlasRepoConfig[];
  configPath: string;
  configDir: string;
}

export type SyncAction = "clone" | "update";

export interface SyncRepoPlan {
  name: string;
  url: string;
  dest: string;
  action: SyncAction;
  ref?: string;
  depth: number;
}

export interface SyncRepoResult {
  name: string;
  url: string;
  dest: string;
  action: SyncAction;
  status: "ok" | "error" | "planned";
  ref?: string;
  depth: number;
  error?: string;
}

export interface SyncReport {
  ok: boolean;
  dryRun: boolean;
  configPath: string;
  workspace: string;
  vault?: string;
  html?: string;
  repos: SyncRepoResult[];
  ingest?: {
    ok: boolean;
    vault: string;
    services?: number;
    edges?: number;
    error?: string;
  };
  exportHtml?: {
    ok: boolean;
    html: string;
    error?: string;
  };
}

export const DEFAULT_CLONE_DEPTH = 1;
export const DEFAULT_SYNC_CONCURRENCY = 4;
export const MAX_SYNC_CONCURRENCY = 16;
export const CONFIG_FILENAMES = ["repo-atlas.yaml", "repo-atlas.yml", "repo-atlas.json"] as const;
