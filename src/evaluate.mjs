import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const SCORECARD_MARKER = '<!-- shipmcp-audit-scorecard -->';

export function buildCliArgs(env) {
  const args = ['doctor', '--json'];
  const probeUrl = (env.INPUT_PROBE_URL || '').trim();
  const configPath = (env.INPUT_CONFIG || '').trim();
  const target = (env.INPUT_TARGET || '.').trim() || '.';

  if (probeUrl) {
    args.push('--probe', probeUrl);
  } else {
    args.push(target);
    if (configPath) {
      args.push('--config', configPath);
    }
  }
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

export async function runAction(env = process.env, deps = {}) {
  const spawnFn = deps.spawnSyncFn ?? spawnSync;
  const fetchFn = deps.fetchFn ?? fetch;

  const args = buildCliArgs(env);
  const cliBin = (env.INPUT_CLI_BIN || '').trim();
  const cliVersion = (env.INPUT_CLI_VERSION || 'latest').trim() || 'latest';

  const command = cliBin ? process.execPath : 'npx';
  const commandArgs = cliBin
    ? [cliBin, ...args]
    : ['--yes', `shipmcp-cli@${cliVersion}`, ...args];

  const execResult = spawnFn(command, commandArgs, { encoding: 'utf8' });
  const stdout = (execResult.stdout || '').trim();
  if (!stdout) {
    throw new Error(
      `shipmcp-cli produced no JSON output (exit=${execResult.status}): ${execResult.stderr || ''}`,
    );
  }

  const report = JSON.parse(stdout);
  const minScore = Number.parseInt(env.INPUT_MIN_SCORE || '80', 10);
  const failOnFail = String(env.INPUT_FAIL_ON_FAIL ?? 'true').toLowerCase() !== 'false';
  const markdown = formatScorecardMarkdown(report, { minScore });

  writeGithubOutput(env.GITHUB_OUTPUT, 'score', report.score);
  writeGithubOutput(env.GITHUB_OUTPUT, 'status', report.status);
  writeGithubOutput(env.GITHUB_OUTPUT, 'pass-count', report.summary?.pass ?? 0);
  writeGithubOutput(env.GITHUB_OUTPUT, 'warn-count', report.summary?.warn ?? 0);
  writeGithubOutput(env.GITHUB_OUTPUT, 'fail-count', report.summary?.fail ?? 0);
  writeGithubOutput(env.GITHUB_OUTPUT, 'markdown-summary', markdown);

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
  process.stdout.write(`${markdown}\n`);

  if (!outcome.passed) {
    process.stderr.write(`ShipMCP audit gate failed: ${outcome.reason}\n`);
    return 1;
  }
  return 0;
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;

if (isEntrypoint) {
  process.exitCode = await runAction();
}
