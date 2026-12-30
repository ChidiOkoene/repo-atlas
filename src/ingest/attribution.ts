import path from "node:path";
import { pathExists, readText, walkFiles } from "../util/fs.js";
import { asRecord, asString, tryParseYamlDocument } from "./yaml.js";

const PRISMA_PROVIDER_MAP: Record<string, string> = {
  postgresql: "postgres",
  postgres: "postgres",
  mysql: "mysql",
  sqlite: "sqlite",
  sqlserver: "mssql",
  mssql: "mssql",
  mongodb: "mongodb",
  mongo: "mongodb",
  cockroachdb: "postgres",
};

const DBT_ADAPTER_MAP: Record<string, string> = {
  postgres: "postgres",
  postgresql: "postgres",
  bigquery: "bigquery",
  mysql: "mysql",
  sqlite: "sqlite",
  sqlserver: "mssql",
  redshift: "postgres",
  snowflake: "snowflake",
  duckdb: "duckdb",
  spark: "spark",
  databricks: "databricks",
};

export function mapPrismaProvider(provider: string): string {
  const key = provider.trim().toLowerCase();
  return PRISMA_PROVIDER_MAP[key] ?? key;
}

export function mapDbtAdapter(adapter: string): string {
  const key = adapter.trim().toLowerCase();
  return DBT_ADAPTER_MAP[key] ?? key;
}

export function parsePrismaProvider(schemaText: string): string | undefined {
  const block = schemaText.match(/datasource\s+\w+\s*\{([\s\S]*?)\}/);
  const body = block?.[1] ?? schemaText;
  const match = body.match(/provider\s*=\s*["']([^"']+)["']/);
  const provider = match?.[1];
  return provider ? mapPrismaProvider(provider) : undefined;
}

export async function findPrismaProvider(repoAbsPath: string): Promise<string | undefined> {
  const candidates = [
    path.join(repoAbsPath, "prisma", "schema.prisma"),
    path.join(repoAbsPath, "schema.prisma"),
  ];
  for (const candidate of candidates) {
    if (await pathExists(candidate)) {
      return parsePrismaProvider(await readText(candidate));
    }
  }
  const files = await walkFiles(repoAbsPath);
  const schema = files.find((file) => path.basename(file) === "schema.prisma");
  if (!schema) {
    return undefined;
  }
  return parsePrismaProvider(await readText(schema));
}

export async function findDbtAdapter(repoAbsPath: string): Promise<string | undefined> {
  const files = await walkFiles(repoAbsPath);
  const projectFile = files.find((file) => {
    const base = path.basename(file).toLowerCase();
    return base === "dbt_project.yml" || base === "dbt_project.yaml";
  });
  let profileName: string | undefined;
  if (projectFile) {
    const parsed = tryParseYamlDocument(await readText(projectFile));
    const rec = asRecord(parsed.value);
    profileName = rec ? asString(rec.profile) : undefined;
    const projectAdapter = rec ? asString(rec.adapter) ?? asString(asRecord(rec.flags)?.adapter) : undefined;
    if (projectAdapter) {
      return mapDbtAdapter(projectAdapter);
    }
  }

  const profileFiles = files.filter((file) => {
    const base = path.basename(file).toLowerCase();
    return base === "profiles.yml" || base === "profiles.yaml";
  });
  for (const profileFile of profileFiles) {
    const adapter = adapterFromProfiles(await readText(profileFile), profileName);
    if (adapter) {
      return adapter;
    }
  }
  return undefined;
}

export function adapterFromProfiles(text: string, profileName?: string): string | undefined {
  const parsed = tryParseYamlDocument(text);
  const rec = asRecord(parsed.value);
  if (!rec) {
    return undefined;
  }
  const profile = (profileName ? asRecord(rec[profileName]) : undefined) ?? firstProfile(rec);
  if (!profile) {
    return undefined;
  }
  const target = asString(profile.target);
  const outputs = asRecord(profile.outputs);
  if (outputs) {
    const chosen = (target ? asRecord(outputs[target]) : undefined) ?? firstProfile(outputs);
    const type = chosen ? asString(chosen.type) : undefined;
    if (type) {
      return mapDbtAdapter(type);
    }
  }
  const type = asString(profile.type);
  return type ? mapDbtAdapter(type) : undefined;
}

function firstProfile(rec: Record<string, unknown>): Record<string, unknown> | undefined {
  for (const value of Object.values(rec)) {
    const nested = asRecord(value);
    if (nested) {
      return nested;
    }
  }
  return undefined;
}
