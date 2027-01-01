# Quickstart

RepoAtlas is a local architecture compiler. Point it at a repository, a monorepo, a folder of repositories, or a GitHub organization, and it writes a vault plus an offline HTML explorer.

## Requirements

- Node.js 20+
- Git, when scanning a GitHub organization or using `repo-atlas sync`
- A GitHub token for `--github` scans (`GITHUB_TOKEN`, `GH_TOKEN`, or `REPO_ATLAS_GITHUB_TOKEN`)

The package is not published to the public npm registry yet. From a clone:

```bash
git clone https://github.com/ChidiOkoene/repo-atlas.git
cd repo-atlas
npm ci
npm run build
```

## Three commands

From the repository, monorepo, or folder of repositories you want to map:

```bash
npx --yes /path/to/repo-atlas
```

That is equivalent to `node /path/to/repo-atlas/dist/cli.js` with no arguments. RepoAtlas will:

1. Detect the layout
2. Ingest services, datastores, and edges
3. Write `.repo-atlas/vault/` and `.repo-atlas/vault/atlas.html`
4. Print a summary with service, datastore, and edge counts

Write a commented config for later syncs:

```bash
node /path/to/repo-atlas/dist/cli.js init
```

Scan a GitHub organization or user:

```bash
export GITHUB_TOKEN=ghp_...
node /path/to/repo-atlas/dist/cli.js --github your-org
```

Open `.repo-atlas/vault/atlas.html` in a browser via `file://`.

## Screenshot

![Harbor Market Atlas Explorer placeholder for the first-run HTML output](assets/explorer-graph-light.png)

The screenshot above is the current Harbor Market fixture render. First-run writes the same explorer for your workspace.

## What first-run detects

| Layout | How it is recognized |
| --- | --- |
| Single repo | One Git repository, or a directory with a single service manifest |
| Monorepo | npm/pnpm/turbo workspaces, or a Git repo whose `src/`, `apps/`, `services/`, or sibling folders each contain a service manifest |
| Folder of many repos | Child directories that are themselves Git repositories |
| GitHub org/user | `--github <name>` plus a token; repositories are cloned into `.repo-atlas/workspace` |

See [CONFIG.md](CONFIG.md), [STACKS.md](STACKS.md), [LIMITATIONS.md](LIMITATIONS.md), and [TROUBLESHOOTING.md](TROUBLESHOOTING.md).
