# Troubleshooting

## `No service manifests found`

RepoAtlas looks for `package.json`, `pyproject.toml`, `go.mod`, `requirements.txt`, `Dockerfile`, `dbt_project.yml`, Compose files, and similar manifests. Run it from the repository root, a monorepo root, or a folder whose children are repositories. Airflow example folders are recognized when they contain DAG modules.

## GitHub token errors

`--github` requires a token:

```text
GitHub org/user scan requires a token.
Set GITHUB_TOKEN, GH_TOKEN, or REPO_ATLAS_GITHUB_TOKEN, or pass --token.
```

A 401 means the token is invalid. A 403/429 with remaining quota 0 is a rate limit; wait or use an authenticated token. `Repository not found` on clone usually means the repo is private or the token cannot see it.

## Private repository clone failed

Pass a token with `repo` read access. For GitHub HTTPS clones, RepoAtlas injects the token into the clone URL and redacts it in logs.

## Vault refused inside a service repo

`repo-atlas ingest` refuses to write the vault onto a discovered service unless `--force` is set. First-run writes `.repo-atlas/vault`, which is outside each service folder.

## Empty or tiny graph

- A Git monorepo with services under `src/<name>/` should list those services after discovery. If you still see one service, check that each service folder has a manifest or a nested Dockerfile.
- Compose override files (`compose.override.yml`) are read. Mail catchers, browser test runners, DB admin UIs, `dev`/`test` profiles, and services that appear only in override files stay out of the graph unless you pass `--include-tooling` or set `"includeTooling": true` in `atlas.config.json`. If a frontend URL lives only in `.env` as `localhost`, the target service must publish that port in Compose.
- Kubernetes files must live under a directory whose name starts with `k8s`, `kubernetes`, `manifests`, or `deploy`.

## Rate limits and large orgs

Org listing pages 100 repositories at a time and skips archived repos. Use `repo-atlas.yaml` plus `--only` to sync a subset.

## Need the old explicit pipeline

```bash
repo-atlas ingest <workspace> --out <vault>
repo-atlas export-html <vault>
```

`--help` still prints the full command list.
