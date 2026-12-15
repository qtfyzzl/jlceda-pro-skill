#!/usr/bin/env node
/**
 * Offline Regression Evaluation Suite for jlceda-pro-skill
 * Validates E01–E11 audit rules, scoring/gates, fix fields, and all 7 analog calculators.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditSnapshot, runCalc } from '../scripts/sch-electrical-audit.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const casesPath = path.join(__dirname, 'cases.json');
const suite = JSON.parse(fs.readFileSync(casesPath, 'utf8'));

let passed = 0;
let failed = 0;

function check(label, ok, detail = '') {
  if (ok) {
    passed++;
    console.log(`[PASS] ${label}`);
  } else {
    failed++;
    console.error(`[FAIL] ${label}${detail ? ` -> ${detail}` : ''}`);
  }
}

console.log(`=== jlceda-pro-skill Regression Eval (v${suite.version}) ===`);

for (const c of suite.auditCases) {
  const report = auditSnapshot(c.snapshot, c.gate || {});
  const errs = [];

  if (c.expect.passed !== undefined && report.gate.passed !== c.expect.passed) {
    errs.push(`gate.passed=${report.gate.passed}, expected=${c.expect.passed}`);
  }
  if (c.expect.minScore !== undefined && report.score < c.expect.minScore) {
    errs.push(`score=${report.score} < ${c.expect.minScore}`);
  }
  if (c.expect.errorCount !== undefined && report.counts.ERROR !== c.expect.errorCount) {
    errs.push(`ERROR=${report.counts.ERROR}, expected=${c.expect.errorCount}`);
  }
  if (c.expect.warnCount !== undefined && report.counts.WARN !== c.expect.warnCount) {
    errs.push(`WARN=${report.counts.WARN}, expected=${c.expect.warnCount}`);
  }
  for (const req of c.expect.mustInclude || []) {
    const hit = report.findings.find(
      (f) => f.code === req.code && f.severity === req.severity && f.message.includes(req.match),
    );
    if (!hit) {
      errs.push(`missing [${req.code}/${req.severity}] matching "${req.match}"`);
    } else if (!hit.fix || typeof hit.fix !== 'string') {
      errs.push(`finding [${req.code}] missing fix field`);
    }
  }
  if (!report.verificationBoundary?.verifiedLocally?.length || !report.verificationBoundary?.mustVerifyInClient?.length) {
    errs.push('missing verificationBoundary metadata');
  }

  check(`audit:${c.id} (score=${report.score}, E=${report.counts.ERROR}, W=${report.counts.WARN})`, errs.length === 0, errs.join('; '));
}

for (const c of suite.calcCases) {
  const res = runCalc(c.subcmd, c.opts);
  const errs = [];
  for (const [k, v] of Object.entries(c.expect)) {
    if (res[k] !== v) {
      errs.push(`${k}=${res[k]}, expected=${v}`);
    }
  }
  check(`calc:${c.id}`, errs.length === 0, errs.join('; '));
}

console.log(`\nSummary: ${passed} passed, ${failed} failed (total ${passed + failed})`);
if (failed > 0) process.exit(1);
