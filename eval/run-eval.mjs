#!/usr/bin/env node
/**
 * Offline Regression Evaluation Suite for jlceda-pro-skill
 * Validates:
 *  - E01–E11 electrical & power-strategy audit rules, scoring/gates, fix fields
 *  - All 7 analog/power deterministic calculators
 *  - Circuit IR v1 6 core invariants (NAME#NUM dual-key, orient solver, SSOT drift, critic loop guard, sch2ir)
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditSnapshot, runCalc } from '../scripts/sch-electrical-audit.mjs';
import {
  checkCanvasDrift,
  computeBlockDigests,
  createCriticLoopGuard,
  resolvePinRef,
  solveOrientation,
  validateCircuitIr,
} from '../scripts/ir-core.mjs';
import { snapshotToIr } from '../scripts/sch-to-ir.mjs';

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

// --- Circuit IR v1 Core Invariant Tests ---

// IR-1: Dual-key disambiguation (unique upgrade + GND power merge + ambiguous IN+/NC hard error)
{
  const mcuPins = [
    { pinNumber: '1', pinName: 'GND' },
    { pinNumber: '2', pinName: 'VIN' },
    { pinNumber: '14', pinName: 'GND' },
    { pinNumber: '20', pinName: 'NC' },
    { pinNumber: '21', pinName: 'NC' },
    { pinNumber: '3', pinName: 'IN+' },
    { pinNumber: '5', pinName: 'IN+' },
  ];
  const rUnique = resolvePinRef('U1.VIN', mcuPins);
  const rMerge = resolvePinRef('U1.GND', mcuPins);
  let blockedNc = false;
  let blockedOpamp = false;
  try { resolvePinRef('U1.NC', mcuPins); } catch (e) { blockedNc = e.message.includes('ERR_AMBIGUOUS_PIN'); }
  try { resolvePinRef('U1.IN+', mcuPins); } catch (e) { blockedOpamp = e.message.includes('ERR_AMBIGUOUS_PIN'); }
  check(
    'ir:dual-key-and-pin-groups',
    rUnique.length === 1 && rUnique[0] === 'U1.VIN#2' && rMerge.join(',') === 'U1.GND#1,U1.GND#14' && blockedNc && blockedOpamp,
  );
}

// IR-2: Orientation solver (live-verified D2 rot0 K=right -> target top => 90°; D4 rot0 K=left -> target top => 270°)
{
  const s1 = solveOrientation({ primary: { pin: 'K#2', side: 'top' } }, [{ pinNumber: '2', pinName: 'K', side0: 'right' }]);
  const s2 = solveOrientation({ primary: { pin: 'K#1', side: 'top' } }, [{ pinNumber: '1', pinName: 'K', side0: 'left' }]);
  const sConflict = solveOrientation(
    { primary: { pin: 'VIN#1', side: 'left' }, secondary: { pin: 'PH#2', side: 'left' } },
    [{ pinNumber: '1', pinName: 'VIN', side0: 'left' }, { pinNumber: '2', pinName: 'PH', side0: 'right' }],
  );
  check(
    'ir:orient-solver-ccw',
    s1.ok && s1.rotation === 90 && s2.ok && s2.rotation === 270 && sConflict.ok && sConflict.secondarySatisfied === false,
  );
}

// IR-3: Canonical IR validation rejects bare pin names without #NUM
{
  const baseIr = snapshotToIr(suite.auditCases[0].snapshot);
  const brokenIr = structuredClone(baseIr);
  brokenIr.nets[0].pins[0] = 'U1.VIN';
  const vClean = validateCircuitIr(baseIr);
  const vBroken = validateCircuitIr(brokenIr);
  check('ir:canonical-schema-enforcement', vClean.ok && !vBroken.ok && vBroken.errors.some((e) => e.includes('NAME#NUM')));
}

// IR-4: sch2ir round-trip preserves components, blocks, and role/signalClass intent
{
  const ir = snapshotToIr(suite.auditCases[0].snapshot);
  check(
    'ir:sch2ir-roundtrip',
    ir.components.length === 7 &&
      ir.blocks.length >= 1 &&
      ir.components.every((c) => c.tier && c.role && c.signalClass && c.orient?.primary?.pin.includes('#')),
  );
}

// IR-5: Block-scoped SSOT drift detection (`ir.lock.json`)
{
  const ir = snapshotToIr(suite.auditCases[0].snapshot);
  const lockDigests = computeBlockDigests(ir);
  const noDrift = checkCanvasDrift(lockDigests, computeBlockDigests(ir));
  const mutatedIr = structuredClone(ir);
  mutatedIr.components[0].pos.x += 50;
  const withDrift = checkCanvasDrift(lockDigests, computeBlockDigests(mutatedIr));
  check('ir:ssot-block-drift-guard', !noDrift.drifted && withDrift.drifted && withDrift.driftedBlocks.length === 1);
}

// IR-6: Critic loop oscillation breaker
{
  const guard = createCriticLoopGuard({ maxIterations: 3, haltOnCycle: true });
  const fA = [{ code: 'E05', severity: 'WARN', target: 'C1' }];
  const fB = [{ code: 'E11', severity: 'WARN', target: 'U10' }];
  const r1 = guard.step(fA);
  const r2 = guard.step(fB);
  const r3 = guard.step(fA); // repeats round 1 -> oscillation!
  check('ir:critic-oscillation-breaker', r1.allowContinue && r2.allowContinue && !r3.allowContinue && r3.status === 'oscillation_cycle_detected');
}

// IR-7: Critic loop maxIterations <= 3 hard cap
{
  const guard = createCriticLoopGuard({ maxIterations: 3, haltOnCycle: true });
  const s1 = guard.step([{ code: 'E05', severity: 'WARN', target: 'C1' }]);
  const s2 = guard.step([{ code: 'E05', severity: 'WARN', target: 'C2' }]);
  const s3 = guard.step([{ code: 'E05', severity: 'WARN', target: 'C3' }]);
  const s4 = guard.step([{ code: 'E05', severity: 'WARN', target: 'C4' }]);
  check('ir:critic-max3-cap', s1.allowContinue && s2.allowContinue && s3.allowContinue && !s4.allowContinue && s4.status === 'max_iterations_exceeded');
}

console.log(`\nSummary: ${passed} passed, ${failed} failed (total ${passed + failed})`);
if (failed > 0) process.exit(1);
