# ShipMCP GitHub Action

Run [`shipmcp-cli`](https://shipmcp.org/) security audits automatically on every Pull Request and deploy.

## Usage — Local MCP Repository Audit

```yaml
name: MCP Security Audit
on:
  pull_request:
  push:
    branches: [main]

permissions:
  contents: read
  pull-requests: write

jobs:
  shipmcp-audit:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: '24'
      - uses: iiotedge/shipmcp-action@v1
        with:
          target: '.'
          min-score: '85'
          fail-on-fail: 'true'
          comment-pr: 'true'
          github-token: ${{ secrets.GITHUB_TOKEN }}
```

## Usage — Live Probe, Manifest Lockfile (`--verify-lock`), Inventory & SARIF Code Scanning

```yaml
      - uses: iiotedge/shipmcp-action@v1
        with:
          probe-url: 'https://your-mcp-server.fly.dev/mcp'
          auth-token: ${{ secrets.MCP_PROBE_TOKEN }}
          verify-lock: './shipmcp-lock.json'
          inventory-strict: 'true'
          sarif-file: 'shipmcp-results.sarif'
          min-score: '90'
      - uses: github/codeql-action/upload-sarif@v3
        if: always()
        with:
          sarif_file: 'shipmcp-results.sarif'
```

## Inputs & Outputs

| Input | Default | Description |
| :--- | :--- | :--- |
| `target` | `.` | Local directory to audit |
| `config` | `""` | Optional client MCP config JSON path |
| `probe-url` | `""` | Live remote `https://` MCP URL to probe |
| `auth-token` | `""` | Optional Bearer/license token passed via `--auth-token` for live `tools/list` schema audit |
| `verify-lock` | `""` | Set to `'true'` or lockfile path (`./shipmcp-lock.json`) to detect tool drift (`--verify-lock`) |
| `sarif-file` | `""` | Output file path to write SARIF 2.1.0 JSON (`--format sarif`) for GitHub Code Scanning |
| `inventory-strict` | `false` | Run `shipmcp inventory --no-system --strict --json` to flag unpinned `npx`/`uvx` or plaintext secrets |
| `min-score` | `80` | Minimum `0–100` score required |
| `fail-on-fail` | `true` | Fail if any `FAIL` finding is present |
| `comment-pr` | `false` | Post/update a PR scorecard comment |
| `github-token` | `""` | Token used when `comment-pr: true` |

Outputs: `score`, `status`, `pass-count`, `warn-count`, `fail-count`, `markdown-summary`, `sarif-file`, `inventory-status`.
