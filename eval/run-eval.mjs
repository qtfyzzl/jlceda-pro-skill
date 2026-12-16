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
import { resolveDraftIr } from '../scripts/ir-resolve.mjs';
import { compileIrPlan } from '../scripts/ir-apply-sch.mjs';
import { evaluateCriticRound } from '../scripts/ir-critic-loop.mjs';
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

// --- Phase-2 Library & Symbol Geometry Resolver Tests ---

const MOCK_CATALOG = {
  U1: {
    source: 'lcsc',
    deviceUuid: 'dev-rt9013',
    libraryUuid: 'lib-sys',
    mpn: 'RT9013-33GB',
    lcsc: 'C47773',
    footprint: 'SOT-23-5',
    footprintUuid: 'fp-sot23-5',
    symbolUuid: 'sym-rt9013',
    geom: {
      bodyBBox: { minX: -25, minY: -30, maxX: 25, maxY: 30 },
      fullBBox: { minX: -45, minY: -30, maxX: 45, maxY: 30 },
      pins: [
        { pinNumber: '1', pinName: 'VIN', x: -45, y: 20, side: 'left', length: 20 },
        { pinNumber: '2', pinName: 'GND', x: -45, y: 0, side: 'left', length: 20 },
        { pinNumber: '3', pinName: 'EN', x: -45, y: -20, side: 'left', length: 20 },
        { pinNumber: '4', pinName: 'NC', x: 45, y: -10, side: 'right', length: 20 },
        { pinNumber: '5', pinName: 'VOUT', x: 45, y: 10, side: 'right', length: 20 },
        { pinNumber: '6', pinName: 'GND', x: 0, y: -30, side: 'bottom', length: 10 },
      ],
    },
  },
  D1: {
    source: 'project',
    deviceUuid: 'dev-tvs',
    libraryUuid: 'project',
    mpn: 'SMBJ16A',
    lcsc: 'C12345',
    footprint: 'DO-214AA',
    footprintUuid: 'fp-smb',
    symbolUuid: 'sym-tvs',
    geom: {
      bodyBBox: { minX: -15, minY: -10, maxX: 15, maxY: 10 },
      fullBBox: { minX: -20, minY: -10, maxX: 20, maxY: 10 },
      pins: [
        { pinNumber: '1', pinName: 'A', x: -20, y: 0, side: 'left', length: 15 },
        { pinNumber: '2', pinName: 'K', x: 20, y: 0, side: 'right', length: 15 },
      ],
    },
  },
  C1: {
    source: 'lcsc',
    deviceUuid: 'dev-c0603',
    libraryUuid: 'lib-sys',
    mpn: 'CL10B104KB8NNNC',
    lcsc: 'C1591',
    footprint: 'C0603',
    footprintUuid: 'fp-c0603',
    symbolUuid: 'sym-cap',
    partClass: 'Basic Part',
    geom: {
      bodyBBox: { minX: -10, minY: -15, maxX: 10, maxY: 15 },
      fullBBox: { minX: -10, minY: -20, maxX: 10, maxY: 20 },
      pins: [
        { pinNumber: '1', pinName: '1', x: 0, y: 20, side: 'top', length: 10 },
        { pinNumber: '2', pinName: '2', x: 0, y: -20, side: 'bottom', length: 10 },
      ],
    },
  },
};

function makeSampleDraftIr() {
  return {
    irVersion: '1.0',
    stage: 'draft',
    ssot: { primary: 'ir', driftPolicy: 'abort-unless-synced' },
    meta: { projectName: 'DraftResolveTest', sheet: 'A4' },
    pinGroups: { mergePowerPins: ['GND', 'PGND'], neverMergePins: ['NC', 'DNC'] },
    criticPolicy: { maxIterations: 3, haltOnCycle: true },
    blocks: [{ id: 'pwr', title: '3.3V LDO', role: 'ldo_linear', signalClass: 'general' }],
    components: [
      {
        designator: 'U1',
        blockId: 'pwr',
        tier: 'T0',
        role: 'regulator',
        signalClass: 'general',
        device: { mpn: 'RT9013-33GB' },
        orient: { primary: { pin: 'VIN', side: 'left' } },
      },
      {
        designator: 'D1',
        blockId: 'pwr',
        tier: 'T0',
        role: 'protection_tvs',
        signalClass: 'power_high_di_dt',
        device: { mpn: 'SMBJ16A' },
        orient: { primary: { pin: 'K', side: 'top' } },
      },
      {
        designator: 'C1',
        blockId: 'pwr',
        value: '100nF',
        tier: 'T0',
        role: 'decoupling_local',
        signalClass: 'general',
        device: { query: '100nF 50V X7R 0603' },
        placementHint: { near: 'U1.VIN', maxDistGrid: 30 },
      },
    ],
    nets: [
      { name: '+5V', pins: ['D1.K', 'U1.VIN', 'U1.EN', 'C1.1'] },
      { name: '+3V3', pins: ['U1.VOUT'] },
      { name: 'GND', pins: ['D1.A', 'U1.GND', 'C1.2'] },
    ],
    unconnectedPins: [],
  };
}

// IR-8: Draft -> Canonical resolution upgrades single-keys, merges GND#2+#6, auto-registers NC#4, and rotates D1 90° CCW
{
  const { ir, warnings } = resolveDraftIr(makeSampleDraftIr(), MOCK_CATALOG);
  const d1 = ir.components.find((c) => c.designator === 'D1');
  const c1 = ir.components.find((c) => c.designator === 'C1');
  const gndNet = ir.nets.find((n) => n.name === 'GND');
  const kPlaced = d1.geometry.placedPins.find((p) => p.pinName === 'K');
  check(
    'ir:resolve-draft-to-canonical',
    ir.stage === 'canonical' &&
      warnings.length === 0 &&
      d1.geometry.solvedRotation === 90 &&
      kPlaced.dx === 0 &&
      kPlaced.dy === 20 &&
      kPlaced.side === 'top' &&
      c1.placementHint.near === 'U1.VIN#1' &&
      gndNet.pins.includes('U1.GND#2') &&
      gndNet.pins.includes('U1.GND#6') &&
      ir.unconnectedPins.includes('U1.NC#4'),
  );
}

// IR-9: Resolver rejects bare symbols without footprint
{
  const badCat = structuredClone(MOCK_CATALOG);
  delete badCat.U1.footprint;
  delete badCat.U1.footprintUuid;
  let caught = false;
  try {
    resolveDraftIr(makeSampleDraftIr(), badCat);
  } catch (e) {
    caught = e.message.includes('ERR_BARE_SYMBOL_NO_FOOTPRINT');
  }
  check('ir:resolve-rejects-bare-symbol', caught);
}

// IR-10: Resolver rejects ambiguous multi-channel pins in draft net
{
  const draft = makeSampleDraftIr();
  const cat = structuredClone(MOCK_CATALOG);
  cat.U1.geom.pins.push({ pinNumber: '7', pinName: 'VOUT', x: 45, y: 20, side: 'right', length: 20 });
  let caught = false;
  try {
    resolveDraftIr(draft, cat);
  } catch (e) {
    caught = e.message.includes('ERR_AMBIGUOUS_PIN');
  }
  check('ir:resolve-rejects-ambiguous-draft-net', caught);
}

// IR-11: Resolver warns when non-NC pin (e.g. EN#3) is left undeclared
{
  const draft = makeSampleDraftIr();
  draft.nets[0].pins = ['D1.K', 'U1.VIN', 'C1.1']; // drop U1.EN
  const { warnings } = resolveDraftIr(draft, MOCK_CATALOG);
  check('ir:resolve-warns-undeclared-open-pin', warnings.some((w) => w.includes('WARN_UNDECLARED_OPEN_PINS') && w.includes('U1.EN#3')));
}

// --- Phase-3 Block-Scoped Incremental Compiler Tests ---

// IR-12: Zero-diff idempotency when canonical IR matches live canvas
{
  const snap = suite.auditCases[0].snapshot;
  const ir = snapshotToIr(snap);
  const lock = computeBlockDigests(ir);
  const plan = compileIrPlan(ir, snap, lock);
  check(
    'ir:compile-zero-diff-when-clean',
    plan.dirtyBlocks.length === 0 &&
      plan.unchangedBlocks.length === ir.blocks.length &&
      plan.opsCounts.addParts === 0 &&
      plan.opsCounts.updateParts === 0 &&
      plan.opsCounts.addWires === 0,
  );
}

// IR-13: Block-scoped diff isolates dirty block & updates existing part in-place (preserving PCB uniqueId)
{
  const snap2Block = structuredClone(suite.auditCases[0].snapshot);
  // Split into 2 disjoint partition rectangles: block_1 (left: 40..320) and block_2 (right: 360..520)
  snap2Block.rects = [
    { topLeftX: 40, topLeftY: 600, width: 280, height: 240 },
    { topLeftX: 360, topLeftY: 600, width: 160, height: 240 },
  ];
  const ir2 = snapshotToIr(snap2Block);
  const lock2 = computeBlockDigests(ir2);
  // Modify only C1 value inside block_1
  const c1 = ir2.components.find((c) => c.designator === 'C1');
  c1.value = '22uF';
  const plan = compileIrPlan(ir2, snap2Block, lock2);
  check(
    'ir:compile-block-scoped-inplace-update',
    plan.dirtyBlocks.length === 1 &&
      plan.dirtyBlocks[0] === c1.blockId &&
      plan.unchangedBlocks.length === 1 &&
      plan.opsCounts.addParts === 0 &&
      plan.opsCounts.updateParts >= 1 &&
      plan.ops.updateParts.some((u) => u.designator === 'C1' && u.primitiveId === 'p4'),
  );
}

// IR-14: Pre-compile SSOT drift guard blocks unsynced manual canvas edits unless --force-ir
{
  const snap = suite.auditCases[0].snapshot;
  const ir = snapshotToIr(snap);
  const staleLock = computeBlockDigests(ir);
  const firstBlock = Object.keys(staleLock.blockDigests)[0];
  staleLock.blockDigests[firstBlock] = 'deadbeef00000000';
  let driftBlocked = false;
  try {
    compileIrPlan(ir, snap, staleLock, { forceIr: false });
  } catch (e) {
    driftBlocked = e.message.includes('ERR_CANVAS_DRIFT');
  }
  const forcedPlan = compileIrPlan(ir, snap, staleLock, { forceIr: true });
  check('ir:compile-blocks-canvas-drift', driftBlocked && forcedPlan.dirtyBlocks.length === 0);
}

// IR-15: Empty-canvas greenfield compile generates 100% orthogonal wires, upright NetFlags, and NoConnects
{
  const { ir } = resolveDraftIr(makeSampleDraftIr(), MOCK_CATALOG);
  const emptySnap = { proj: { uuid: 'proj-1' }, components: [], wires: [], rects: [], texts: [], pinGeoms: {} };
  const plan = compileIrPlan(ir, emptySnap, null);
  const allOrthogonal = plan.ops.addWires.every((w) => {
    const [x1, y1, x2, y2] = w.line;
    const nonZero = x1 !== x2 || y1 !== y2;
    const ortho = x1 === x2 || y1 === y2;
    return nonZero && ortho;
  });
  const allFlagsUpright = plan.ops.addNetFlags.every((nf) => (nf.rotation || 0) === 0);
  // Ensure no two NetFlags of DIFFERENT nets ever share the same (x, y) coordinate (e.g. SOT-23-5 adjacent GND#2 and EN#3)
  const flagCoordOwners = new Map();
  let noCrossNetFlagCollision = true;
  for (const nf of plan.ops.addNetFlags) {
    const k = `${nf.x},${nf.y}`;
    if (flagCoordOwners.has(k) && flagCoordOwners.get(k) !== nf.net) {
      noCrossNetFlagCollision = false;
    }
    flagCoordOwners.set(k, nf.net);
  }
  check(
    'ir:compile-new-board-orthogonal-wires',
    plan.opsCounts.addParts === 3 &&
      plan.opsCounts.addWires > 0 &&
      plan.opsCounts.addNetFlags > 0 &&
      plan.opsCounts.setNoConnects === 1 &&
      allOrthogonal &&
      allFlagsUpright &&
      noCrossNetFlagCollision,
  );
}

// IR-16: Stable title-hash block IDs survive adding/removing other partition rectangles
{
  const snapA = structuredClone(suite.auditCases[0].snapshot);
  snapA.rects = [
    { topLeftX: 40, topLeftY: 600, width: 300, height: 240 },
  ];
  snapA.texts = [{ x: 260, y: 380, content: '电源模块' }];
  const irA = snapshotToIr(snapA);

  const snapB = structuredClone(snapA);
  snapB.rects.unshift({ topLeftX: 600, topLeftY: 900, width: 300, height: 240 });
  snapB.texts.push({ x: 820, y: 680, content: '传感器总线' });
  const irB = snapshotToIr(snapB);

  const blkA = irA.blocks.find((b) => b.title === '电源模块');
  const blkB = irB.blocks.find((b) => b.title === '电源模块');
  check('ir:stable-title-hash-block-ids', Boolean(blkA && blkB && blkA.id === blkB.id && blkA.id.startsWith('blk_')));
}

// IR-17: Cross-block wire cleanup + orphan component pruning in dirty blocks
{
  const snap = structuredClone(suite.auditCases[0].snapshot);
  snap.rects = [
    { topLeftX: 40, topLeftY: 600, width: 300, height: 240 },
    { topLeftX: 360, topLeftY: 600, width: 200, height: 240 },
  ];
  snap.texts = [
    { x: 200, y: 380, content: '电源模块' },
    { x: 460, y: 380, content: '采样模块' },
  ];
  // Add a cross-block wire starting inside block 1 (200,520) and ending inside block 2 (400,520)
  snap.wires.push({ primitiveId: 'w_cross', net: '+5V', line: [200, 520, 400, 520] });
  const ir = snapshotToIr(snap);
  const lock = computeBlockDigests(ir);
  // Remove C1 (in block 1) from IR -> triggers dirty block 1, should prune C1 AND remove cross-block wire w_cross
  ir.components = ir.components.filter((c) => c.designator !== 'C1');
  for (const n of ir.nets) n.pins = n.pins.filter((p) => !p.startsWith('C1.'));
  const plan = compileIrPlan(ir, snap, lock);
  check(
    'ir:compile-cross-block-wires-and-orphan-prune',
    plan.ops.removeParts.some((rp) => rp.designator === 'C1' && rp.primitiveId === 'p4') &&
      plan.ops.removeWires.includes('w_cross'),
  );
}

// IR-18: Parameterized E11 (2S 8.4V VBAT + generic P-MOS + placementHint.maxDistGrid check)
{
  const snap = structuredClone(suite.auditCases[2].snapshot);
  // Replace AOD4185/XT60/CR3525 with generic names & add 2S battery spec via IR meta
  const irMeta = {
    meta: { powerSpecs: { vbatMaxV: 8.4, iActuatorMaxA: 12, keyedInput: true } },
    components: [
      { designator: 'Q1', placementHint: { near: 'J1.+#1', maxDistGrid: 30 } },
    ],
  };
  const report = auditSnapshot(snap, { ir: irMeta });
  check(
    'ir:parameterized-e11-and-placement-hint',
    report.findings.some((f) => f.code === 'E11' && f.message.includes('12A')) &&
      report.findings.some((f) => f.code === 'E10' && f.message.includes('maxDistGrid=30')),
  );
}

// IR-19: Critic Loop Driver (`ir-critic-loop.mjs`) halts on oscillation cycle across rounds
{
  const badSnap = suite.auditCases[4].snapshot;
  const r1 = evaluateCriticRound({ snapshot: badSnap });
  const r2 = evaluateCriticRound({ snapshot: badSnap, state: r1.state });
  check(
    'ir:critic-loop-driver-cycle-halt',
    r1.decision.allowContinue === true &&
      r2.decision.allowContinue === false &&
      r2.decision.status === 'oscillation_cycle_detected',
  );
}

console.log(`\nSummary: ${passed} passed, ${failed} failed (total ${passed + failed})`);
if (failed > 0) process.exit(1);
