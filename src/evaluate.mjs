import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const SCORECARD_MARKER = '<!-- shipmcp-audit-scorecard -->';

export function buildCliArgs(env, options = {}) {
  const format = options.format || 'json';
  const args = ['doctor', '--format', format];
  const probeUrl = (env.INPUT_PROBE_URL || '').trim();
  const configPath = (env.INPUT_CONFIG || '').trim();
  const target = (env.INPUT_TARGET || '.').trim() || '.';
  const authToken = (env.INPUT_AUTH_TOKEN || '').trim();
  const verifyLockRaw = (env.INPUT_VERIFY_LOCK || '').trim();

  if (probeUrl) {
    args.push('--probe', probeUrl);
    if (authToken) {
      args.push('--auth-token', authToken);
    }
  } else {
    args.push(target);
    if (configPath) {
      args.push('--config', configPath);
    }
  }

  if (verifyLockRaw && verifyLockRaw.toLowerCase() !== 'false') {
    if (verifyLockRaw.toLowerCase() === 'true') {
      args.push('--verify-lock');
    } else {
      args.push('--verify-lock', verifyLockRaw);
    }
  }

  return args;
}

export function buildInventoryArgs(env) {
  const args = ['inventory'];
  const target = (env.INPUT_TARGET || '.').trim() || '.';
  const configPath = (env.INPUT_CONFIG || '').trim();
  args.push(target);
  if (configPath) {
    args.push('--config', configPath);
  }
  args.push('--no-system', '--strict', '--json');
  return args;
}

export function formatScorecardMarkdown(report, options = {}) {
  const minScore = Number.isFinite(options.minScore) ? options.minScore : 80;
  const target = report.targetDir || report.target || '.';
  const summary = report.summary || { pass: 0, warn: 0, fail: 0, total: 0 };
  const statusIcon =
    report.status === 'PASS' ? '✅' : report.status === 'WARN' ? '⚠️' : '❌';

  const lines = [
    SCORECARD_MARKER,
    `### ${statusIcon} ShipMCP Security Scorecard — **${report.score}/100 (${report.status})**`,
    '',
    `- **Target:** \`${target}\``,
    `- **Minimum Required Score:** \`${minScore}/100\``,
    `- **Summary:** \`${summary.pass} PASS\` · \`${summary.warn} WARN\` · \`${summary.fail} FAIL\``,
    '',
    '| Severity | Check | Details |',
    '| :---: | :--- | :--- |',
  ];

  const findings = Array.isArray(report.findings) ? report.findings : [];
  for (const item of findings) {
    const sev = item.severity || 'WARN';
    const title = String(item.title || item.id || 'Check').replace(/\|/g, '\\|');
    const msg = String(item.message || '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
    lines.push(`| **${sev}** | ${title} | ${msg} |`);
  }

  lines.push('');
  if (options.inventoryReport) {
    const inv = options.inventoryReport;
    const invIcon = inv.passed ? '✅' : '❌';
    lines.push(
      `- **Shadow MCP Inventory (\`--strict\`):** ${invIcon} ${inv.serversScanned ?? 0} server(s) scanned · ${inv.highRiskCount ?? 0} high-risk/fail issue(s)`,
    );
    lines.push('');
  }
  lines.push(
    '_Audited with [`shipmcp-cli`](https://shipmcp.org/docs.html) · Scan remote servers free at [shipmcp.org/audit.html](https://shipmcp.org/audit.html)_',
  );
  return lines.join('\n');
}

export function evaluateAuditOutcome(report, options = {}) {
  const minScore = Number.isFinite(options.minScore) ? options.minScore : 80;
  const failOnFail = options.failOnFail !== false;
  const failCount = Number(report?.summary?.fail ?? 0);
  const score = Number(report?.score ?? 0);

  const reasons = [];
  if (score < minScore) {
    reasons.push(`score ${score}/100 is below minimum threshold ${minScore}/100`);
  }
  if (failOnFail && failCount > 0) {
    reasons.push(`${failCount} FAIL finding(s) detected`);
  }

  return {
    passed: reasons.length === 0,
    reason: reasons.join('; '),
  };
}

export function extractPrNumber(eventPayload) {
  if (!eventPayload || typeof eventPayload !== 'object') return null;
  const direct = eventPayload.pull_request?.number ?? eventPayload.number;
  return typeof direct === 'number' && Number.isInteger(direct) && direct > 0 ? direct : null;
}

export async function postOrUpdatePrComment({
  repo,
  prNumber,
  token,
  markdown,
  fetchFn = fetch,
}) {
  const [owner, name] = (repo || '').split('/');
  if (!owner || !name || !prNumber || !token) return { posted: false, reason: 'missing_context' };

  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'ShipMCP-Action/1.0',
    'Content-Type': 'application/json',
  };
  const baseUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;

  const listRes = await fetchFn(`${baseUrl}/issues/${prNumber}/comments?per_page=50`, {
    headers,
    signal: AbortSignal.timeout(8000),
  });
  let existingCommentId = null;
  if (listRes.ok) {
    const comments = await listRes.json();
    if (Array.isArray(comments)) {
      const match = comments.find(
        (c) => typeof c?.body === 'string' && c.body.includes(SCORECARD_MARKER),
      );
      if (match?.id) existingCommentId = match.id;
    }
  }

  const targetUrl = existingCommentId
    ? `${baseUrl}/issues/comments/${existingCommentId}`
    : `${baseUrl}/issues/${prNumber}/comments`;
  const method = existingCommentId ? 'PATCH' : 'POST';

  const res = await fetchFn(targetUrl, {
    method,
    headers,
    body: JSON.stringify({ body: markdown }),
    signal: AbortSignal.timeout(8000),
  });
  return { posted: res.ok, updated: Boolean(existingCommentId), status: res.status };
}

function writeGithubOutput(outputPath, key, value) {
  if (!outputPath) return;
  const text = String(value);
  const delimiter = `SHIPMCP_EOF_${Math.random().toString(16).slice(2)}`;
  fs.appendFileSync(outputPath, `${key}<<${delimiter}\n${text}\n${delimiter}\n`, 'utf8');
}

function resolveWorkspaceSafePath(rawPath, env) {
  if (typeof rawPath !== 'string' || rawPath.includes('\0')) {
    throw new Error('Invalid sarif-file path.');
  }
  const workspaceRoot = fs.realpathSync(
    path.resolve(env.GITHUB_WORKSPACE || process.cwd()),
  );
  const candidate = path.resolve(workspaceRoot, rawPath.trim());
  const rel = path.relative(workspaceRoot, candidate);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(
      `sarif-file path "${rawPath}" must stay within workspace root "${workspaceRoot}".`,
    );
  }
  return candidate;
}

function invokeShipMcpCli(cliArgs, env, spawnFn) {
  const cliBin = (env.INPUT_CLI_BIN || '').trim();
  const cliVersion = (env.INPUT_CLI_VERSION || 'latest').trim() || 'latest';
  const command = cliBin ? process.execPath : 'npx';
  const commandArgs = cliBin
    ? [cliBin, ...cliArgs]
    : ['--yes', `shipmcp-cli@${cliVersion}`, ...cliArgs];

  return spawnFn(command, commandArgs, { encoding: 'utf8' });
}

export async function runAction(env = process.env, deps = {}) {
  const spawnFn = deps.spawnSyncFn ?? spawnSync;
  const fetchFn = deps.fetchFn ?? fetch;

  const args = buildCliArgs(env, { format: 'json' });
  const execResult = invokeShipMcpCli(args, env, spawnFn);
  const stdout = (execResult.stdout || '').trim();
  if (!stdout) {
    throw new Error(
      `shipmcp-cli produced no JSON output (exit=${execResult.status}): ${execResult.stderr || ''}`,
    );
  }

  const report = JSON.parse(stdout);
  const minScore = Number.parseInt(env.INPUT_MIN_SCORE || '80', 10);
  const failOnFail = String(env.INPUT_FAIL_ON_FAIL ?? 'true').toLowerCase() !== 'false';

  let writtenSarifPath = '';
  const sarifRaw = (env.INPUT_SARIF_FILE || '').trim();
  if (sarifRaw) {
    const safeSarifPath = resolveWorkspaceSafePath(sarifRaw, env);
    const sarifArgs = buildCliArgs(env, { format: 'sarif' });
    const sarifExec = invokeShipMcpCli(sarifArgs, env, spawnFn);
    const sarifText = (sarifExec.stdout || '').trim();
    if (!sarifText) {
      throw new Error(
        `shipmcp-cli produced no SARIF output (exit=${sarifExec.status}): ${sarifExec.stderr || ''}`,
      );
    }
    JSON.parse(sarifText);
    fs.mkdirSync(path.dirname(safeSarifPath), { recursive: true });
    fs.writeFileSync(safeSarifPath, `${sarifText}\n`, 'utf8');
    writtenSarifPath = safeSarifPath;
  }

  const inventoryStrict = String(env.INPUT_INVENTORY_STRICT || 'false').toLowerCase() === 'true';
  let inventoryStatus = 'SKIPPED';
  let inventorySummary = null;
  if (inventoryStrict) {
    const invArgs = buildInventoryArgs(env);
    const invExec = invokeShipMcpCli(invArgs, env, spawnFn);
    const invStdout = (invExec.stdout || '').trim();
    let invJson = null;
    if (invStdout) {
      try {
        invJson = JSON.parse(invStdout);
      } catch {
        invJson = null;
      }
    }
    const highRiskCount = Number(invJson?.summary?.fail ?? invJson?.highRiskCount ?? 0);
    const serversScanned = Number(invJson?.summary?.totalServers ?? invJson?.servers?.length ?? 0);
    const invPassed = invExec.status === 0 && highRiskCount === 0;
    inventoryStatus = invPassed ? 'PASS' : 'FAIL';
    inventorySummary = { passed: invPassed, serversScanned, highRiskCount };
  }

  const markdown = formatScorecardMarkdown(report, {
    minScore,
    ...(inventorySummary ? { inventoryReport: inventorySummary } : {}),
  });

  writeGithubOutput(env.GITHUB_OUTPUT, 'score', report.score);
  writeGithubOutput(env.GITHUB_OUTPUT, 'status', report.status);
  writeGithubOutput(env.GITHUB_OUTPUT, 'pass-count', report.summary?.pass ?? 0);
  writeGithubOutput(env.GITHUB_OUTPUT, 'warn-count', report.summary?.warn ?? 0);
  writeGithubOutput(env.GITHUB_OUTPUT, 'fail-count', report.summary?.fail ?? 0);
  writeGithubOutput(env.GITHUB_OUTPUT, 'markdown-summary', markdown);
  writeGithubOutput(env.GITHUB_OUTPUT, 'sarif-file', writtenSarifPath);
  writeGithubOutput(env.GITHUB_OUTPUT, 'inventory-status', inventoryStatus);

  if (env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${markdown}\n`, 'utf8');
  }

  const shouldCommentPr = String(env.INPUT_COMMENT_PR || 'false').toLowerCase() === 'true';
  if (shouldCommentPr && env.GITHUB_EVENT_PATH && env.INPUT_GITHUB_TOKEN) {
    try {
      const eventPayload = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
      const prNumber = extractPrNumber(eventPayload);
      if (prNumber) {
        await postOrUpdatePrComment({
          repo: env.GITHUB_REPOSITORY,
          prNumber,
          token: env.INPUT_GITHUB_TOKEN,
          markdown,
          fetchFn,
        });
      }
    } catch {
      // Non-blocking PR comment failure should not mask actual audit status
    }
  }

  const outcome = evaluateAuditOutcome(report, { minScore, failOnFail });
  const inventoryFailed = inventorySummary && !inventorySummary.passed;
  process.stdout.write(`${markdown}\n`);

  if (!outcome.passed || inventoryFailed) {
    const reasons = [
      ...(outcome.reason ? [outcome.reason] : []),
      ...(inventoryFailed
        ? [`inventory --strict reported ${inventorySummary.highRiskCount} high-risk/fail issue(s)`]
        : []),
    ];
    process.stderr.write(`ShipMCP audit gate failed: ${reasons.join('; ')}\n`);
    return 1;
  }
  return 0;
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;

if (isEntrypoint) {
  process.exitCode = await runAction();
}
