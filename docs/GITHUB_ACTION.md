# GitHub Action

RepoAtlas ships a reusable composite GitHub Action at the repository root (`action.yml`). Drop it into any repository to comment every pull request with a sticky blast-radius report, optional architecture drift, and machine-readable outputs.

The action builds and runs with Node.js 20+. It does not install extra runtime packages beyond the RepoAtlas dependency already declared in this repository.

## Quick start

Copy [`examples/workflows/repo-atlas-pr-impact.yml`](../examples/workflows/repo-atlas-pr-impact.yml) into `.github/workflows/`.

```yaml
name: RepoAtlas PR impact

on:
  pull_request:

permissions:
  contents: read
  pull-requests: write

jobs:
  blast-radius:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - name: RepoAtlas blast radius
        uses: ChidiOkoene/repo-atlas@main
        with:
          workspace: .
          comment-mode: sticky
```

`fetch-depth: 0` is required so the action can diff the pull request base and head. Pin `uses:` to a release tag or commit SHA when you adopt this in production.

Use `workspace` to ingest on the fly, or `graph` to point at a committed `atlas-graph.json`:

```yaml
- uses: ChidiOkoene/repo-atlas@main
  with:
    graph: vault/atlas-graph.json
    previous-graph: vault-previous/atlas-graph.json
    fail-on-risk: medium
```

`graph` is required unless `workspace` is provided.

## Inputs

| Input | Default | Purpose |
| --- | --- | --- |
| `graph` | `""` | Path to `atlas-graph.json`. Required unless `workspace` is set. |
| `workspace` | `""` | Workspace directory to ingest before analyzing. |
| `base-ref` | pull request base SHA | Git ref for the diff base. Falls back to `GITHUB_BASE_REF` or `HEAD~1`. |
| `head-ref` | pull request head SHA | Git ref for the diff head. Falls back to `GITHUB_SHA` or `HEAD`. |
| `previous-graph` | `""` | Previous `atlas-graph.json` used to add a drift summary to the same comment. |
| `fail-on-risk` | `""` | `high` or `medium`. Empty disables the check failure. |
| `comment-mode` | `sticky` | `sticky`, `new`, or `none`. |
| `github-token` | `${{ github.token }}` | Token for GitHub REST comment APIs. |

`fail-on-risk: high` fails when risk is `high`. `fail-on-risk: medium` fails when risk is `medium` or `high`. The process exit code is `2` in that case.

## Outputs

| Output | Purpose |
| --- | --- |
| `risk` | `low`, `medium`, or `high` |
| `touched-services` | Comma-separated services mapped from the changed files |
| `downstream-services` | Comma-separated direct and transitive downstream services |
| `comment-id` | Created or updated comment ID, or empty when no comment was written |
| `report-path` | Markdown report path |

The action also writes the same Markdown to the job summary.

## Sticky comments

Default `comment-mode` is `sticky`. The action searches existing pull request comments for the hidden marker `<!-- repo-atlas:pr-impact -->` and updates that comment in place. Later pushes replace the same comment instead of stacking new ones.

- `new` always creates a comment.
- `none` skips commenting and still writes the report, job summary, and outputs.

Comment bodies stay under GitHub's 65,536-character limit. Large pull requests truncate long file, contract, and service lists and keep the sticky marker.

## Permissions and events

Least privilege:

```yaml
permissions:
  contents: read
  pull-requests: write
```

The action talks to the GitHub REST API with native `fetch`:

- `GET /repos/{owner}/{repo}/issues/{pull}/comments?per_page=100`
- `POST /repos/{owner}/{repo}/issues/{pull}/comments`
- `PATCH /repos/{owner}/{repo}/issues/comments/{id}`

Requests send a `User-Agent` and paginate comment lists. Tokens are never written to logs or error text.

Non-pull-request events skip commenting and print an actionable message. Missing comment permissions, including read-only fork tokens, also skip the comment after a clear warning and still publish outputs.

## Local CLI

After `npm run build`:

```bash
node dist/cli.js pr-comment --graph ./vault/atlas-graph.json --base-ref origin/main --head-ref HEAD --comment-mode none --out ./pr-impact.md
node dist/cli.js pr-comment --workspace ./examples/harbor-market --previous-graph ./vault-old/atlas-graph.json --comment-mode none
```

`pr-comment` defaults to `comment-mode: none` so local runs do not call GitHub. Set `GITHUB_TOKEN` in the environment if you pass `--comment-mode sticky` or `--comment-mode new`. `--out` and `REPO_ATLAS_REPORT_PATH` refuse to overwrite `--graph` or `--previous-graph`, including symlink and hard-link aliases. Unknown flags and missing flag values exit 1. Sticky matching requires the marker at the start of the comment body.

## Security notes

Action inputs are passed through environment variables. Pull request titles, branch names, and file names are never interpolated into shell commands. Git refs are validated before `git diff --name-only` runs through `execFile`.
