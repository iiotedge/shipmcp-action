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

## Usage — Live Remote Endpoint Probe (`--probe`)

```yaml
      - uses: iiotedge/shipmcp-action@v1
        with:
          probe-url: 'https://your-mcp-server.fly.dev/mcp'
          min-score: '90'
```

## Inputs & Outputs

| Input | Default | Description |
| :--- | :--- | :--- |
| `target` | `.` | Local directory to audit |
| `config` | `""` | Optional client MCP config JSON path |
| `probe-url` | `""` | Live remote `https://` MCP URL to probe |
| `min-score` | `80` | Minimum `0–100` score required |
| `fail-on-fail` | `true` | Fail if any `FAIL` finding is present |
| `comment-pr` | `false` | Post/update a PR scorecard comment |
| `github-token` | `""` | Token used when `comment-pr: true` |

Outputs: `score`, `status`, `pass-count`, `warn-count`, `fail-count`, `markdown-summary`.
