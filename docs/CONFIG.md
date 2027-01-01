# Config reference

RepoAtlas reads two optional files from a workspace.

## `repo-atlas.yaml`

Used by `repo-atlas sync` and written by `repo-atlas init`.

```yaml
version: 1
workspace: .repo-atlas/workspace   # clone destination for sync / GitHub scans
vault: .repo-atlas/vault           # ingest output
html: .repo-atlas/vault/atlas.html
repos:
  - name: orders
    url: https://github.com/acme/orders.git
    ref: main          # optional branch, tag, or SHA
    depth: 1           # optional; 0 means a full clone
aliases:
  api.example.com: orders
overrides:
  edges:
    add: []
```

| Key | Meaning |
| --- | --- |
| `version` | Must be `1` when present |
| `workspace` | Directory that holds cloned repositories. Defaults to `workspace` |
| `vault` | Ingest output directory |
| `html` | HTML explorer path |
| `repos` | Remotes to clone. May be empty for a local-only workspace |
| `repos[].name` | Folder name under `workspace`. Derived from the URL when omitted |
| `repos[].url` | `https://`, `ssh://`, `git@`, `file://`, or a local git path |
| `repos[].ref` | Optional checkout ref |
| `repos[].depth` | Clone depth. Default `1` |
| `aliases` | Map public hostnames to service names |
| `overrides` | Manual edge add/remove/relabel. See [OVERRIDES.md](OVERRIDES.md) |

`repo-atlas.yml` and `repo-atlas.json` are also accepted.

Local first-run does not require this file. `init` writes a commented copy after detecting the layout.

## `atlas.config.json`

Ingest-time options for a workspace:

```json
{
  "firm": "Harbor Market",
  "testEvidence": "downweight",
  "maxFileBytes": 2097152,
  "dbt": { "includeGenerated": false },
  "includeTooling": false
}
```

| Key | Meaning |
| --- | --- |
| `firm` | Display name in the vault and explorer |
| `testEvidence` | `exclude`, `downweight`, or `include` |
| `maxFileBytes` | Skip source files larger than this |
| `dbt.includeGenerated` | Include generated dbt catalogs |
| `includeTooling` | Include Compose mail catchers, test runners, DB admin UIs, `dev`/`test` profiles, and override-only services. Default `false`. CLI: `--include-tooling` |

## Environment

| Variable | Used for |
| --- | --- |
| `GITHUB_TOKEN` / `GH_TOKEN` / `REPO_ATLAS_GITHUB_TOKEN` | Listing and cloning GitHub repositories |
| `--token` | Same token, passed on the CLI |

Tokens are redacted in logs. Do not commit them to `repo-atlas.yaml`.
