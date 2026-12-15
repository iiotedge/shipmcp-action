import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildCliArgs,
  buildInventoryArgs,
  evaluateAuditOutcome,
  extractPrNumber,
  formatScorecardMarkdown,
  postOrUpdatePrComment,
  runAction,
} from '../src/evaluate.mjs';

const SAMPLE_PASS_REPORT = {
  targetDir: '/repo',
  score: 100,
  status: 'PASS',
  summary: { pass: 8, warn: 0, fail: 0, total: 8 },
  findings: [
    {
      id: 'transport',
      severity: 'PASS',
      title: 'Transport & Healthcheck',
      message: 'Supports dual transport (Stdio + Streamable HTTP) with /healthz.',
    },
  ],
};

const SAMPLE_FAIL_REPORT = {
  targetDir: '/repo',
  score: 50,
  status: 'FAIL',
  summary: { pass: 3, warn: 1, fail: 2, total: 6 },
  findings: [
    {
      id: 'secrets',
      severity: 'FAIL',
      title: 'Hardcoded Secret Detected',
      message: 'Found sk_test_... in src/index.ts | line 3',
    },
  ],
};

describe('ShipMCP GitHub Action', () => {
  it('builds CLI args cleanly for local target vs remote probe URL plus verify-lock and auth-token', () => {
    assert.deepEqual(buildCliArgs({ INPUT_TARGET: './server', INPUT_CONFIG: '.mcp.json' }), [
      'doctor',
      '--format',
      'json',
      './server',
      '--config',
      '.mcp.json',
    ]);
    assert.deepEqual(
      buildCliArgs({
        INPUT_TARGET: './server',
        INPUT_PROBE_URL: 'https://mcp.example.com/mcp',
        INPUT_AUTH_TOKEN: 'tok_live_123',
        INPUT_VERIFY_LOCK: './shipmcp-lock.json',
      }),
      [
        'doctor',
        '--format',
        'json',
        '--probe',
        'https://mcp.example.com/mcp',
        '--auth-token',
        'tok_live_123',
        '--verify-lock',
        './shipmcp-lock.json',
      ],
    );
    assert.deepEqual(
      buildCliArgs({ INPUT_TARGET: '.', INPUT_VERIFY_LOCK: 'true' }, { format: 'sarif' }),
      ['doctor', '--format', 'sarif', '.', '--verify-lock'],
    );
    assert.deepEqual(
      buildInventoryArgs({ INPUT_TARGET: './server', INPUT_CONFIG: '.mcp.json' }),
      ['inventory', './server', '--config', '.mcp.json', '--no-system', '--strict', '--json'],
    );
  });

  it('formats Markdown scorecard escaping table pipes cleanly', () => {
    const md = formatScorecardMarkdown(SAMPLE_FAIL_REPORT, { minScore: 80 });
    assert.ok(md.includes('<!-- shipmcp-audit-scorecard -->'));
    assert.ok(md.includes('50/100 (FAIL)'));
    assert.ok(md.includes('src/index.ts \\| line 3'));
  });

  it('enforces min-score and fail-on-fail policies accurately', () => {
    assert.deepEqual(evaluateAuditOutcome(SAMPLE_PASS_REPORT, { minScore: 90, failOnFail: true }), {
      passed: true,
      reason: '',
    });

    const lowScore = evaluateAuditOutcome(
      { ...SAMPLE_PASS_REPORT, score: 75 },
      { minScore: 85, failOnFail: true },
    );
    assert.equal(lowScore.passed, false);
    assert.ok(lowScore.reason.includes('75/100'));

    const failFinding = evaluateAuditOutcome(SAMPLE_FAIL_REPORT, { minScore: 40, failOnFail: true });
    assert.equal(failFinding.passed, false);
    assert.ok(failFinding.reason.includes('2 FAIL finding(s)'));
  });

  it('updates existing PR scorecard comment instead of duplicating comments', async () => {
    const requests = [];
    const fetchFn = async (url, init = {}) => {
      requests.push({ url, method: init.method ?? 'GET', body: init.body });
      if ((init.method ?? 'GET') === 'GET') {
        return new Response(
          JSON.stringify([{ id: 77, body: '<!-- shipmcp-audit-scorecard --> old report' }]),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ id: 77 }), { status: 200 });
    };

    const res = await postOrUpdatePrComment({
      repo: 'iiotedge/shipmcp-cli',
      prNumber: extractPrNumber({ pull_request: { number: 12 } }),
      token: 'ghs_test_token',
      markdown: 'updated scorecard',
      fetchFn,
    });
    assert.equal(res.posted, true);
    assert.equal(res.updated, true);
    assert.equal(requests[1].method, 'PATCH');
    assert.ok(requests[1].url.endsWith('/issues/comments/77'));
  });

  it('runs end-to-end writing GITHUB_OUTPUT, GITHUB_STEP_SUMMARY, and returning exit code', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipmcp-action-'));
    const outputFile = path.join(tmpDir, 'github_output.txt');
    const summaryFile = path.join(tmpDir, 'step_summary.md');

    try {
      const code = await runAction(
        {
          INPUT_TARGET: '.',
          INPUT_MIN_SCORE: '85',
          INPUT_FAIL_ON_FAIL: 'true',
          INPUT_CLI_BIN: '/fake/bin.js',
          GITHUB_OUTPUT: outputFile,
          GITHUB_STEP_SUMMARY: summaryFile,
        },
        {
          spawnSyncFn: () => ({
            status: 0,
            stdout: JSON.stringify(SAMPLE_PASS_REPORT),
            stderr: '',
          }),
        },
      );
      assert.equal(code, 0);
      assert.ok(fs.readFileSync(outputFile, 'utf8').includes('score<<'));
      assert.ok(fs.readFileSync(outputFile, 'utf8').includes('100'));
      assert.ok(fs.readFileSync(summaryFile, 'utf8').includes('ShipMCP Security Scorecard'));

      const failCode = await runAction(
        {
          INPUT_TARGET: '.',
          INPUT_MIN_SCORE: '85',
          INPUT_FAIL_ON_FAIL: 'true',
          INPUT_CLI_BIN: '/fake/bin.js',
        },
        {
          spawnSyncFn: () => ({
            status: 1,
            stdout: JSON.stringify(SAMPLE_FAIL_REPORT),
            stderr: '',
          }),
        },
      );
      assert.equal(failCode, 1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('writes SARIF 2.1.0 artifact, blocks path traversal on sarif-file, and enforces inventory-strict', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipmcp-action-sarif-'));
    const outputFile = path.join(tmpDir, 'github_output.txt');

    try {
      const code = await runAction(
        {
          INPUT_TARGET: '.',
          INPUT_MIN_SCORE: '80',
          INPUT_VERIFY_LOCK: 'true',
          INPUT_SARIF_FILE: 'reports/shipmcp.sarif',
          INPUT_INVENTORY_STRICT: 'true',
          INPUT_CLI_BIN: '/fake/bin.js',
          GITHUB_WORKSPACE: tmpDir,
          GITHUB_OUTPUT: outputFile,
        },
        {
          spawnSyncFn: (_cmd, args) => {
            if (args.includes('inventory')) {
              return {
                status: 0,
                stdout: JSON.stringify({ summary: { totalServers: 2, fail: 0 } }),
                stderr: '',
              };
            }
            if (args.includes('sarif')) {
              return {
                status: 0,
                stdout: JSON.stringify({ version: '2.1.0', runs: [] }),
                stderr: '',
              };
            }
            return { status: 0, stdout: JSON.stringify(SAMPLE_PASS_REPORT), stderr: '' };
          },
        },
      );
      assert.equal(code, 0);
      const writtenSarif = path.join(tmpDir, 'reports/shipmcp.sarif');
      assert.equal(JSON.parse(fs.readFileSync(writtenSarif, 'utf8')).version, '2.1.0');
      const ghOut = fs.readFileSync(outputFile, 'utf8');
      assert.ok(ghOut.includes('inventory-status<<'));
      assert.ok(ghOut.includes('PASS'));

      // Inventory strict failure fails CI even when doctor passes
      const invFailCode = await runAction(
        {
          INPUT_TARGET: '.',
          INPUT_INVENTORY_STRICT: 'true',
          INPUT_CLI_BIN: '/fake/bin.js',
          GITHUB_WORKSPACE: tmpDir,
        },
        {
          spawnSyncFn: (_cmd, args) => {
            if (args.includes('inventory')) {
              return {
                status: 1,
                stdout: JSON.stringify({ summary: { totalServers: 3, fail: 2 } }),
                stderr: '',
              };
            }
            return { status: 0, stdout: JSON.stringify(SAMPLE_PASS_REPORT), stderr: '' };
          },
        },
      );
      assert.equal(invFailCode, 1);

      // Path traversal rejection on sarif-file
      await assert.rejects(
        () =>
          runAction(
            {
              INPUT_TARGET: '.',
              INPUT_SARIF_FILE: '../../outside.sarif',
              INPUT_CLI_BIN: '/fake/bin.js',
              GITHUB_WORKSPACE: tmpDir,
            },
            {
              spawnSyncFn: () => ({ status: 0, stdout: JSON.stringify(SAMPLE_PASS_REPORT), stderr: '' }),
            },
          ),
        /within workspace root/,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
