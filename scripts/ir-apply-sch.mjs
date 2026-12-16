#!/usr/bin/env node
/**
 * JLCEDA Pro Circuit IR v1 Phase-3 Block-Scoped Incremental Schematic Compiler (`ir-apply-sch`)
 *
 * Safety & Architecture Guarantees:
 *  1. Defaults to `--dry-run` (100% read-only plan generation); mutates canvas ONLY when `--apply` is passed.
 *  2. Pre-apply SSOT Drift Gate: compares live canvas block digests against `--lock <project.ir.lock.json>`
 *     and aborts with `ERR_CANVAS_DRIFT` if manual canvas edits were not synced via `sch-to-ir.mjs`
 *     (override only with `--force-ir`).
 *  3. Hybrid Block-Scoped Diff:
 *     - Unchanged blocks (`blockDigest` match): 0 API calls, 100% untouched.
 *     - Dirty blocks: existing `part` components are updated/replaced IN PLACE via `SCH_SourcePrimitiveComponent.update`
 *       / `replace` (preserving `Unique ID` `gge<N>` so PCB footprint links and copper tracks are NEVER broken!),
 *       while only wires & netflags inside the dirty block's `bbox` are wiped and cleanly redrawn.
 *  4. Deterministic Orthogonal Wiring:
 *     - Upright `Power` (`rot=0` up) and `Ground` (`rot=0` down) netflags via short orthogonal stubs;
 *     - Local 2-pin short nets (`<= 140` units, `wireStyle: "direct" | "auto"`) routed with orthogonal L/Z segments;
 *     - Cross-block / bus signals routed with clean `30`-unit outward stubs + net names (zero `NetPort` clutter);
 *     - Collinear/T-junction segments emitted as separate `SCH_SourcePrimitiveWire.add` calls so JLCEDA renders junctions.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkCanvasDrift,
  computeBlockDigests,
  parsePinRef,
  solveOrientation,
  validateCircuitIr,
} from './ir-core.mjs';
import {
  collectLiveSnapshot,
  findCliExecutable,
  parseCliArgs,
  pickCliSession,
  readJsonFile,
  runCli,
  SNAPSHOT_COLLECTOR_JS,
} from './lib/cli.mjs';
import { auditSnapshot } from './sch-electrical-audit.mjs';
import { snapshotToIr } from './sch-to-ir.mjs';

const RESERVED_SOURCE_PROP_KEYS = new Set([
  'Symbol',
  'SymbolName',
  'Device',
  'DeviceName',
  'Devices',
  'Footprint',
  'FootprintName',
  'Footprints',
  'Unique ID',
]);

// 1. Wipe old wires, netflags & orphan parts strictly scoped to dirty blocks
// 2. Add / Replace / Update parts in place (preserving Unique ID gge<N> for PCB!)
// 3. Read LIVE pin geometry for dirty-block parts so wire endpoints match 100%
const APPLY_PARTS_JS = `
const plan = __CLI__.args.plan;
const id = plan.identity;
const results = {
  removedWires: 0,
  removedNetFlags: 0,
  removedParts: [],
  addedParts: [],
  replacedParts: [],
  updatedParts: [],
  livePinGeoms: {},
  desToPrimId: { ...(plan.existingDesToPrimId || {}) },
  errors: [],
};

const checkRes = (tag, res) => {
  if (!res || res.ok === false) {
    const msg = res?.error ? JSON.stringify(res.error) : 'null response';
    results.errors.push(tag + ': ' + msg);
    return false;
  }
  return true;
};

for (const wid of plan.ops.removeWires) {
  const r = await eda.sch_SourcePrimitiveWire.remove({ ...id, primitiveId: wid });
  if (checkRes('removeWire:' + wid, r)) results.removedWires++;
}
for (const fid of plan.ops.removeNetFlags) {
  const r = await eda.sch_SourcePrimitiveComponent.removeNetFlag({ ...id, primitiveId: fid });
  if (checkRes('removeNetFlag:' + fid, r)) results.removedNetFlags++;
}
for (const op of plan.ops.removeParts) {
  const r = await eda.sch_SourcePrimitiveComponent.remove({ ...id, primitiveId: op.primitiveId });
  if (checkRes('removePart:' + op.designator, r)) results.removedParts.push(op.designator);
}

for (const op of plan.ops.replaceParts) {
  const r = await eda.sch_SourcePrimitiveComponent.replace({
    ...id,
    primitiveId: op.primitiveId,
    libraryUuid: op.libraryUuid,
    name: op.name,
  });
  if (checkRes('replacePart:' + op.designator, r)) results.replacedParts.push(op.designator);
}

for (const op of plan.ops.updateParts) {
  const payload = {
    ...id,
    primitiveId: op.primitiveId,
    designator: op.designator,
    x: op.x,
    y: op.y,
    rotation: op.rotation,
    mirror: Boolean(op.mirror),
  };
  if (op.properties) payload.properties = op.properties;
  const r = await eda.sch_SourcePrimitiveComponent.update(payload);
  if (checkRes('updatePart:' + op.designator, r)) results.updatedParts.push(op.designator);
}

for (const op of plan.ops.addParts) {
  const r = await eda.sch_SourcePrimitiveComponent.add({
    ...id,
    libraryUuid: op.libraryUuid,
    name: op.name,
    designator: op.designator,
    x: op.x,
    y: op.y,
    rotation: op.rotation,
    mirror: Boolean(op.mirror),
    ...(op.properties ? { properties: op.properties } : {}),
  });
  if (checkRes('addPart:' + op.designator, r)) {
    results.addedParts.push(op.designator);
    if (r.value?.primitiveId) results.desToPrimId[op.designator] = r.value.primitiveId;
  }
}

for (const des of plan.dirtyPartDesignators || []) {
  const primId = results.desToPrimId[des];
  if (!primId) continue;
  const g = await eda.sch_SourcePin.getGeometry({ ...id, primitiveId: primId }).catch(() => null);
  if (g && g.ok && Array.isArray(g.value)) {
    results.livePinGeoms[des] = g.value;
  }
}

return results;
`;

const APPLY_WIRES_JS = `
const args = __CLI__.args;
const id = args.identity;
const desToPrimId = args.desToPrimId || {};
const results = {
  addedWires: 0,
  addedNetFlags: 0,
  setNoConnects: 0,
  errors: [],
};

const checkRes = (tag, res) => {
  if (!res || res.ok === false) {
    const msg = res?.error ? JSON.stringify(res.error) : 'null response';
    results.errors.push(tag + ': ' + msg);
    return false;
  }
  return true;
};

for (const w of args.addWires || []) {
  const r = await eda.sch_SourcePrimitiveWire.add({
    ...id,
    line: w.line,
    ...(w.net ? { net: w.net } : {}),
  });
  if (checkRes('addWire:' + (w.net || 'seg'), r)) results.addedWires++;
}

for (const nf of args.addNetFlags || []) {
  const r = await eda.sch_SourcePrimitiveComponent.addNetFlag({
    ...id,
    type: nf.type,
    net: nf.net,
    x: nf.x,
    y: nf.y,
    rotation: nf.rotation || 0,
    mirror: false,
  });
  if (checkRes('addNetFlag:' + nf.net, r)) results.addedNetFlags++;
}

for (const nc of args.setNoConnects || []) {
  const primId = nc.primitiveId || desToPrimId[nc.designator];
  if (!primId) continue;
  const g = await eda.sch_SourcePin.getGeometry({ ...id, primitiveId: primId }).catch(() => null);
  const pinHit = g?.ok && Array.isArray(g.value)
    ? g.value.find((p) => String(p.pinNumber) === String(nc.pinNumber))
    : null;
  if (pinHit?.pinId) {
    const r = await eda.sch_SourcePin.setNoConnect({
      ...id,
      primitiveId: primId,
      pinId: pinHit.pinId,
      noConnect: true,
    });
    if (checkRes('setNoConnect:' + nc.designator + '#' + nc.pinNumber, r)) results.setNoConnects++;
  }
}

if (typeof eda.sch_SourceDocument?.waitForPersistReady === 'function') {
  await eda.sch_SourceDocument.waitForPersistReady({ projectId: id.projectId, timeoutMs: 60000 }).catch(() => null);
}
if (typeof eda.sch_Document?.waitForAllDocsConsistent === 'function') {
  await eda.sch_Document.waitForAllDocsConsistent({ timeoutMs: 60000 }).catch(() => null);
}

return results;
`;

// ============================================================================
// Geometry & Block Routing Helpers
// ============================================================================

function snap10(v) {
  return Math.round(v / 10) * 10;
}

function isPtInBBox(x, y, bbox, pad = 15) {
  if (!bbox || bbox.length < 4) return false;
  const [minX, minY, maxX, maxY] = bbox;
  return x >= minX - pad && x <= maxX + pad && y >= minY - pad && y <= maxY + pad;
}

function doesSegIntersectBBox(x1, y1, x2, y2, bbox, pad = 15) {
  if (!bbox || bbox.length < 4) return false;
  const [minX, minY, maxX, maxY] = bbox;
  const sMinX = Math.min(x1, x2);
  const sMaxX = Math.max(x1, x2);
  const sMinY = Math.min(y1, y2);
  const sMaxY = Math.max(y1, y2);
  return sMaxX >= minX - pad && sMinX <= maxX + pad && sMaxY >= minY - pad && sMinY <= maxY + pad;
}

function sanitizeSourceProps(existingProps, newValue) {
  const out = {};
  for (const [k, v] of Object.entries(existingProps || {})) {
    if (RESERVED_SOURCE_PROP_KEYS.has(k)) continue;
    if (k.startsWith('"') && k.endsWith('"')) continue;
    if (v !== undefined && v !== null) out[k] = String(v);
  }
  if (newValue !== undefined && newValue !== '') {
    out.Value = String(newValue);
  }
  return Object.keys(out).length > 0 ? out : null;
}

function stepOutward(px, py, side, len) {
  switch (side) {
    case 'left':
      return { x: px - len, y: py };
    case 'right':
      return { x: px + len, y: py };
    case 'top':
      return { x: px, y: py + len };
    case 'bottom':
      return { x: px, y: py - len };
    default:
      return { x: px + len, y: py };
  }
}

function isGroundNet(netName, netClass) {
  return netClass === 'ground' || /^(A|D|P)?GND$/i.test(netName);
}

function isPowerNet(netName, netClass) {
  if (isGroundNet(netName, netClass)) return false;
  return netClass === 'power' || /^(VBAT|VIN|VBUS|V_SERVO|\+?\d+V\d*|\+\d+\.\d+V)$/i.test(netName);
}

function groundFlagType(netName) {
  if (/^AGND$/i.test(netName)) return 'AnalogGround';
  if (/^PGND$/i.test(netName)) return 'ProtectGround';
  return 'Ground';
}

/**
 * Synthesize collision-free orthogonal wires & upright NetFlags for one pin connected to Power or Ground.
 * Automatically staggers horizontal stub length if adjacent IC pins (e.g. 20-unit pitch SOT-23-5 GND & EN)
 * would otherwise land two different nets at the same flag coordinate.
 */
function synthesizePowerOrGroundStub(pinAbs, netName, isGnd, occupiedNetByPt) {
  const { x: px, y: py, side } = pinAbs;
  const ptKey = (x, y) => `${x},${y}`;
  const sampleLinePts = (x1, y1, x2, y2, skipStart = false) => {
    const out = [];
    const dx = Math.sign(x2 - x1) * 5;
    const dy = Math.sign(y2 - y1) * 5;
    const steps = Math.max(Math.abs(x2 - x1), Math.abs(y2 - y1)) / 5;
    for (let i = skipStart ? 1 : 0; i <= steps; i++) {
      out.push([x1 + (dx ? i * dx : 0), y1 + (dy ? i * dy : 0)]);
    }
    return out;
  };
  const hasConflict = (pts) =>
    pts.some(([x, y]) => {
      const owner = occupiedNetByPt.get(ptKey(x, y));
      return owner !== undefined;
    });
  const claim = (pts) => {
    for (const [x, y] of pts) occupiedNetByPt.set(ptKey(x, y), netName);
  };

  for (let slot = 0; slot < 12; slot++) {
    const reach = 20 + slot * 20;
    const wires = [];
    const flags = [];
    let checkPts = [];

    if (isGnd) {
      const fType = groundFlagType(netName);
      if (side === 'bottom') {
        const fy = py - reach;
        checkPts = sampleLinePts(px, py, px, fy, true);
        if (hasConflict(checkPts)) continue;
        wires.push({ line: [px, py, px, fy] });
        flags.push({ type: fType, net: netName, x: px, y: fy, rotation: 0 });
      } else if (side === 'left' || side === 'right') {
        // Pure horizontal stub avoids invading adjacent 10-unit pitch pins at py +/- 10
        const sx = side === 'left' ? px - (reach + 10) : px + (reach + 10);
        checkPts = sampleLinePts(px, py, sx, py, true);
        if (hasConflict(checkPts)) continue;
        wires.push({ line: [px, py, sx, py], net: netName });
        flags.push({ type: fType, net: netName, x: sx, y: py, rotation: 0 });
      } else {
        const sy = py + 15 + slot * 10;
        const sx = px + reach;
        const fy = sy - 10;
        checkPts = [
          ...sampleLinePts(px, py, px, sy, true),
          ...sampleLinePts(px, sy, sx, sy, false),
          ...sampleLinePts(sx, sy, sx, fy, false),
        ];
        if (hasConflict(checkPts)) continue;
        wires.push({ line: [px, py, px, sy], net: netName });
        wires.push({ line: [px, sy, sx, sy], net: netName });
        wires.push({ line: [sx, sy, sx, fy], net: netName });
        flags.push({ type: fType, net: netName, x: sx, y: fy, rotation: 0 });
      }
    } else {
      if (side === 'top') {
        const fy = py + reach;
        checkPts = sampleLinePts(px, py, px, fy, true);
        if (hasConflict(checkPts)) continue;
        wires.push({ line: [px, py, px, fy] });
        flags.push({ type: 'Power', net: netName, x: px, y: fy, rotation: 0 });
      } else if (side === 'left' || side === 'right') {
        // Pure horizontal stub avoids invading adjacent 10-unit pitch pins at py +/- 10
        const sx = side === 'left' ? px - (reach + 10) : px + (reach + 10);
        checkPts = sampleLinePts(px, py, sx, py, true);
        if (hasConflict(checkPts)) continue;
        wires.push({ line: [px, py, sx, py], net: netName });
        flags.push({ type: 'Power', net: netName, x: sx, y: py, rotation: 0 });
      } else {
        const sy = py - 15 - slot * 10;
        const sx = px + reach;
        const fy = sy + 10;
        checkPts = [
          ...sampleLinePts(px, py, px, sy, true),
          ...sampleLinePts(px, sy, sx, sy, false),
          ...sampleLinePts(sx, sy, sx, fy, false),
        ];
        if (hasConflict(checkPts)) continue;
        wires.push({ line: [px, py, px, sy], net: netName });
        wires.push({ line: [px, sy, sx, sy], net: netName });
        wires.push({ line: [sx, sy, sx, fy], net: netName });
        flags.push({ type: 'Power', net: netName, x: sx, y: fy, rotation: 0 });
      }
    }

    claim(checkPts);
    return { wires, flags };
  }

  // Fallback unreachable in normal IC pin densities
  return { wires: [], flags: [] };
}

/**
 * Synthesize orthogonal L/Z connection between 2 nearby intra-block pins (emitting distinct segments).
 */
function synthesizeDirectTwoPinNet(pA, pB, netName) {
  const segs = [];
  const tA = stepOutward(pA.x, pA.y, pA.side, 20);
  const tB = stepOutward(pB.x, pB.y, pB.side, 20);

  if (pA.x === pB.x || pA.y === pB.y) {
    segs.push({ line: [pA.x, pA.y, pB.x, pB.y], net: netName });
    return segs;
  }

  segs.push({ line: [pA.x, pA.y, tA.x, tA.y], net: netName });
  if (tA.x === tB.x || tA.y === tB.y) {
    if (tA.x !== tB.x || tA.y !== tB.y) segs.push({ line: [tA.x, tA.y, tB.x, tB.y] });
  } else {
    segs.push({ line: [tA.x, tA.y, tB.x, tA.y] });
    segs.push({ line: [tB.x, tA.y, tB.x, tB.y] });
  }
  segs.push({ line: [tB.x, tB.y, pB.x, pB.y] });
  return segs.filter((s) => s.line[0] !== s.line[2] || s.line[1] !== s.line[3]);
}

// ============================================================================
// Pure Deterministic Incremental Compiler (`compileIrPlan`)
// ============================================================================

export function compileIrPlan(canonicalIr, liveSnapshot, lockData = null, options = {}) {
  const validation = validateCircuitIr(canonicalIr);
  if (!validation.ok) {
    throw new Error(`ERR_INVALID_IR: ${validation.errors.join('; ')}`);
  }
  if (canonicalIr.stage !== 'canonical') {
    throw new Error(`ERR_IR_NOT_CANONICAL: run ir-resolve.mjs first to upgrade stage="draft" to "canonical"`);
  }

  // 1. Pre-compile SSOT Canvas Drift Check
  const liveParts = (liveSnapshot?.components || []).filter((c) => c.componentType === 'part');
  let liveDigests = { sheetDigest: 'EMPTY', blockDigests: {} };
  if (liveParts.length > 0) {
    const liveIr = snapshotToIr(liveSnapshot);
    liveDigests = computeBlockDigests(liveIr);
  }

  if (lockData && !options.forceIr && liveParts.length > 0) {
    const drift = checkCanvasDrift(lockData, liveDigests);
    if (drift.drifted) {
      const detail = drift.driftedBlocks.map((b) => `${b.blockId}(lock=${b.lockedHash} != live=${b.liveHash})`).join(', ');
      throw new Error(
        `ERR_CANVAS_DRIFT: manual canvas edits detected in [${detail}]. Run "node scripts/sch-to-ir.mjs" to sync IR first, or pass --force-ir to overwrite.`,
      );
    }
  }

  // 2. Determine dirty blocks vs unchanged blocks
  const targetDigests = computeBlockDigests(canonicalIr);
  const blockFilter = options.blocks ? new Set(String(options.blocks).split(',').map((s) => s.trim())) : null;
  const dirtyBlocks = [];
  const unchangedBlocks = [];

  for (const b of canonicalIr.blocks) {
    if (blockFilter && !blockFilter.has(b.id)) {
      unchangedBlocks.push(b.id);
      continue;
    }
    const liveH = liveDigests.blockDigests?.[b.id];
    const targetH = targetDigests.blockDigests?.[b.id];
    if (!options.rebuildAll && liveParts.length > 0 && liveH && liveH === targetH) {
      unchangedBlocks.push(b.id);
    } else {
      dirtyBlocks.push(b);
    }
  }

  const dirtyBlockMap = new Map(dirtyBlocks.map((b) => [b.id, b]));
  const existingByDes = new Map();
  const existingDesToPrimId = {};
  for (const p of liveParts) {
    if (p.designator) {
      existingByDes.set(p.designator, p);
      existingDesToPrimId[p.designator] = p.primitiveId;
    }
  }

  const ops = {
    removeWires: [],
    removeNetFlags: [],
    removeParts: [],
    replaceParts: [],
    updateParts: [],
    addParts: [],
    addWires: [],
    addNetFlags: [],
    setNoConnects: [],
  };

  // Detect orphan canvas parts (removed from IR) inside dirty blocks or during full-sheet compile
  const targetDesSet = new Set((canonicalIr.components || []).map((c) => c.designator));
  const dirtyPinCoordsForWireCleanup = new Set();
  const ptKey = (x, y) => `${Math.round(x * 100) / 100},${Math.round(y * 100) / 100}`;

  for (const livePart of liveParts) {
    if (!livePart.designator) continue;
    const isOrphan = !targetDesSet.has(livePart.designator);
    const inDirtyBlock = dirtyBlocks.some((b) => isPtInBBox(livePart.x, livePart.y, b.bbox, 15));
    const shouldPrune = isOrphan && (inDirtyBlock || !blockFilter);
    if (shouldPrune) {
      ops.removeParts.push({ designator: livePart.designator, primitiveId: livePart.primitiveId });
      for (const gp of liveSnapshot?.pinGeoms?.[livePart.primitiveId] || []) {
        dirtyPinCoordsForWireCleanup.add(ptKey(gp.x, gp.y));
      }
    }
  }

  // 3. Assign missing block bboxes & bbox-aware auto-layout inside dirty blocks
  const placedAbsPins = new Map(); // "DES#NUM" -> { x, y, side, blockId }
  const placementWarnings = [];

  dirtyBlocks.forEach((block, bIdx) => {
    const bbox = block.bbox || [80 + (bIdx % 3) * 520, 240 + Math.floor(bIdx / 3) * 420, 560 + (bIdx % 3) * 520, 620 + Math.floor(bIdx / 3) * 420];
    block._resolvedBBox = bbox;

    const blockComps = canonicalIr.components.filter((c) => c.blockId === block.id);
    for (const comp of blockComps) {
      const existing = existingByDes.get(comp.designator);
      if (existing && liveSnapshot?.pinGeoms?.[existing.primitiveId]) {
        for (const gp of liveSnapshot.pinGeoms[existing.primitiveId]) {
          dirtyPinCoordsForWireCleanup.add(ptKey(gp.x, gp.y));
        }
      }
    }

    // Remove wires that touch/cross the dirty block bbox OR connect to dirty/removed component pins
    for (const w of liveSnapshot?.wires || []) {
      const line = w.line || [];
      let touchesDirty = false;
      for (let i = 0; i + 3 < line.length; i += 4) {
        if (
          doesSegIntersectBBox(line[i], line[i + 1], line[i + 2], line[i + 3], bbox, 15) ||
          dirtyPinCoordsForWireCleanup.has(ptKey(line[i], line[i + 1])) ||
          dirtyPinCoordsForWireCleanup.has(ptKey(line[i + 2], line[i + 3]))
        ) {
          touchesDirty = true;
          break;
        }
      }
      if (touchesDirty && !ops.removeWires.includes(w.primitiveId)) {
        ops.removeWires.push(w.primitiveId);
      }
    }
    for (const nf of (liveSnapshot?.components || []).filter((c) => c.componentType === 'netflag')) {
      if ((isPtInBBox(nf.x, nf.y, bbox, 15) || dirtyPinCoordsForWireCleanup.has(ptKey(nf.x, nf.y))) && !ops.removeNetFlags.includes(nf.primitiveId)) {
        ops.removeNetFlags.push(nf.primitiveId);
      }
    }

    let autoCursorX = snap10(bbox[0] + 90);
    let autoCursorY = snap10(bbox[3] - 90);
    let rowMaxH = 100;

    for (const comp of blockComps) {
      const existing = existingByDes.get(comp.designator);
      const fb = comp.geometry?.fullBBox || comp.geometry?.bodyBBox;
      const compW = fb ? Math.max(80, snap10(fb.maxX - fb.minX + 50)) : 140;
      const compH = fb ? Math.max(80, snap10(fb.maxY - fb.minY + 50)) : 120;

      let x;
      let y;
      if (comp.pos && Number.isFinite(comp.pos.x) && Number.isFinite(comp.pos.y)) {
        x = snap10(comp.pos.x);
        y = snap10(comp.pos.y);
      } else if (existing && Number.isFinite(existing.x) && Number.isFinite(existing.y)) {
        x = existing.x;
        y = existing.y;
      } else {
        if (autoCursorX + compW / 2 > bbox[2] - 40) {
          autoCursorX = snap10(bbox[0] + 90);
          autoCursorY -= snap10(rowMaxH);
          rowMaxH = 100;
        }
        x = snap10(autoCursorX + compW / 2 - 40);
        y = autoCursorY;
        autoCursorX += compW;
        rowMaxH = Math.max(rowMaxH, compH);
      }

      // Resolve deterministic rotation
      let rotation = comp.geometry?.solvedRotation ?? existing?.rotation ?? 0;
      let mirror = comp.geometry?.solvedMirror ?? Boolean(existing?.mirror);
      if (comp.geometry?.solvedRotation === undefined && comp.geometry?.rot0Pins && comp.orient?.primary) {
        const solved = solveOrientation(comp.orient, comp.geometry.rot0Pins);
        if (solved.ok) {
          rotation = solved.rotation;
          mirror = solved.mirror;
        }
      }

      if (existing) {
        const existingMpn = existing.otherProperty?.['Manufacturer Part'] || existing.name || '';
        const existingLcsc = existing.supplierId || existing.otherProperty?.['Supplier Part'] || '';
        const targetLcsc = comp.device?.lcsc || '';
        const targetMpn = comp.device?.mpn || '';
        const modelChanged =
          Boolean(comp.device?.libraryUuid && targetMpn) &&
          ((targetLcsc && existingLcsc && targetLcsc !== existingLcsc) ||
            (!targetLcsc && existingMpn && !existingMpn.startsWith('={') && targetMpn !== existingMpn));

        if (modelChanged) {
          ops.replaceParts.push({
            designator: comp.designator,
            primitiveId: existing.primitiveId,
            libraryUuid: comp.device.libraryUuid,
            name: targetMpn,
          });
        }

        const existingVal = existing.otherProperty?.Value || '';
        const valChanged = comp.value !== undefined && comp.value !== existingVal;
        const poseChanged = existing.x !== x || existing.y !== y || (existing.rotation || 0) !== rotation || Boolean(existing.mirror) !== mirror;

        if (poseChanged || valChanged || modelChanged) {
          ops.updateParts.push({
            designator: comp.designator,
            primitiveId: existing.primitiveId,
            x,
            y,
            rotation,
            mirror,
            ...(valChanged ? { properties: sanitizeSourceProps(existing.otherProperty, comp.value) } : {}),
          });
        }
      } else {
        if (!comp.device?.libraryUuid || !comp.device?.mpn) {
          throw new Error(
            `ERR_MISSING_LIBRARY_BINDING: new component "${comp.designator}" lacks device.libraryUuid / mpn; run ir-resolve.mjs first`,
          );
        }
        ops.addParts.push({
          designator: comp.designator,
          libraryUuid: comp.device.libraryUuid,
          name: comp.device.mpn,
          x,
          y,
          rotation,
          mirror,
          ...(comp.value ? { properties: { Value: String(comp.value) } } : {}),
        });
      }

      // Compute absolute pin positions for block wire synthesis
      const placedPins = comp.geometry?.placedPins || [];
      if (placedPins.length > 0) {
        for (const pp of placedPins) {
          placedAbsPins.set(`${comp.designator}#${pp.pinNumber}`, {
            designator: comp.designator,
            pinNumber: String(pp.pinNumber),
            pinName: pp.pinName,
            x: x + pp.dx,
            y: y + pp.dy,
            side: pp.side,
            blockId: block.id,
          });
        }
      } else if (existing && liveSnapshot?.pinGeoms?.[existing.primitiveId]) {
        const dxShift = x - existing.x;
        const dyShift = y - existing.y;
        for (const gp of liveSnapshot.pinGeoms[existing.primitiveId]) {
          placedAbsPins.set(`${comp.designator}#${gp.pinNumber}`, {
            designator: comp.designator,
            pinNumber: String(gp.pinNumber),
            pinName: gp.pinName,
            x: gp.x + dxShift,
            y: gp.y + dyShift,
            side: gp.side || 'right',
            blockId: block.id,
          });
        }
      }
    }
  });

  // 4. Synthesize wires & NetFlags for all pins belonging to components in dirty blocks
  const occupiedNetByPt = new Map();
  for (const [ , pAbs] of placedAbsPins) {
    occupiedNetByPt.set(`${pAbs.x},${pAbs.y}`, `__PIN_${pAbs.designator}#${pAbs.pinNumber}`);
  }
  for (const net of canonicalIr.nets || []) {
    const dirtyPinCoords = [];
    for (const pref of net.pins || []) {
      const parsed = parsePinRef(pref, false);
      const abs = placedAbsPins.get(`${parsed.designator}#${parsed.pinNumber}`);
      if (abs && dirtyBlockMap.has(abs.blockId)) {
        dirtyPinCoords.push(abs);
      }
    }
    if (dirtyPinCoords.length === 0) continue;

    const isGnd = isGroundNet(net.name, net.class);
    const isPwr = isPowerNet(net.name, net.class);

    if (isGnd || isPwr) {
      for (const pAbs of dirtyPinCoords) {
        const { wires, flags } = synthesizePowerOrGroundStub(pAbs, net.name, isGnd, occupiedNetByPt);
        ops.addWires.push(...wires);
        ops.addNetFlags.push(...flags);
      }
      continue;
    }

    // Group dirty pins by blockId
    const byBlock = new Map();
    for (const pAbs of dirtyPinCoords) {
      if (!byBlock.has(pAbs.blockId)) byBlock.set(pAbs.blockId, []);
      byBlock.get(pAbs.blockId).push(pAbs);
    }

    for (const [ , blockPins] of byBlock) {
      const manhattan =
        blockPins.length === 2
          ? Math.abs(blockPins[0].x - blockPins[1].x) + Math.abs(blockPins[0].y - blockPins[1].y)
          : Infinity;
      const useDirect =
        net.wireStyle === 'direct' ||
        (net.wireStyle !== 'stub30' && blockPins.length === 2 && net.pins.length === 2 && manhattan <= 100);

      if (useDirect && blockPins.length === 2) {
        const label = net.name.startsWith('$1N') || net.name.startsWith('AUTO_NET_') ? undefined : net.name;
        const directSegs = synthesizeDirectTwoPinNet(blockPins[0], blockPins[1], label);
        const segPts = directSegs.flatMap((s) => [[s.line[0], s.line[1]], [s.line[2], s.line[3]]]);
        const collides = segPts.some(([x, y]) => {
          const owner = occupiedNetByPt.get(`${x},${y}`);
          return owner !== undefined && owner !== net.name && !owner.startsWith(`__PIN_${blockPins[0].designator}#`) && !owner.startsWith(`__PIN_${blockPins[1].designator}#`);
        });
        if (!collides) {
          for (const [x, y] of segPts) occupiedNetByPt.set(`${x},${y}`, net.name);
          ops.addWires.push(...directSegs);
          continue;
        }
      }
      for (const pAbs of blockPins) {
        let len = 20;
        let tip = stepOutward(pAbs.x, pAbs.y, pAbs.side, len);
        for (const cand of [20, 30, 10, 40]) {
          const t = stepOutward(pAbs.x, pAbs.y, pAbs.side, cand);
          const owner = occupiedNetByPt.get(`${t.x},${t.y}`);
          if (owner === undefined || owner === net.name) {
            len = cand;
            tip = t;
            break;
          }
        }
        occupiedNetByPt.set(`${tip.x},${tip.y}`, net.name);
        ops.addWires.push({
          line: [pAbs.x, pAbs.y, tip.x, tip.y],
          net: net.name,
        });
      }
    }
  }

  // 5. Explicit No-Connect markers inside dirty blocks
  for (const up of canonicalIr.unconnectedPins || []) {
    const parsed = parsePinRef(up, false);
    const comp = canonicalIr.components.find((c) => c.designator === parsed.designator);
    if (comp && dirtyBlockMap.has(comp.blockId)) {
      ops.setNoConnects.push({
        designator: parsed.designator,
        pinNumber: parsed.pinNumber,
        primitiveId: existingDesToPrimId[parsed.designator] || null,
      });
    }
  }

  // 6. Validate placementHint.maxDistGrid constraints inside dirty blocks
  for (const comp of canonicalIr.components || []) {
    if (!comp.placementHint?.near || !Number.isFinite(comp.placementHint?.maxDistGrid)) continue;
    const targetRef = comp.placementHint.near;
    let targetPt = null;
    if (targetRef.includes('.')) {
      const p = parsePinRef(targetRef, false);
      if (p.isCanonical) targetPt = placedAbsPins.get(`${p.designator}#${p.pinNumber}`);
    }
    const compPinEntry = [...placedAbsPins.entries()].find(([k]) => k.startsWith(`${comp.designator}#`));
    const compPt = compPinEntry ? compPinEntry[1] : null;
    if (targetPt && compPt) {
      const dist = Math.hypot(compPt.x - targetPt.x, compPt.y - targetPt.y);
      if (dist > comp.placementHint.maxDistGrid) {
        placementWarnings.push(
          `WARN_PLACEMENT_DIST: ${comp.designator} is ${Math.round(dist)} units from ${targetRef} (maxDistGrid=${comp.placementHint.maxDistGrid})`,
        );
      }
    }
  }

  const projId = liveSnapshot?.proj?.uuid || 'offline-proj';
  const schName =
    canonicalIr.meta?.schematicName ||
    liveSnapshot?.pageInfo?.parentSchematicName ||
    liveSnapshot?.schs?.[0]?.name ||
    'Schematic1';
  const pageName =
    canonicalIr.meta?.pageName ||
    liveSnapshot?.pageInfo?.name ||
    liveSnapshot?.schs?.[0]?.page?.[0]?.name ||
    'P1';

  return {
    identity: { projectId: projId, schematicName: schName, pageName },
    unchangedBlocks,
    dirtyBlocks: dirtyBlocks.map((b) => b.id),
    dirtyPartDesignators: canonicalIr.components.filter((c) => dirtyBlockMap.has(c.blockId)).map((c) => c.designator),
    targetDigests,
    existingDesToPrimId,
    placementWarnings,
    opsCounts: {
      removeWires: ops.removeWires.length,
      removeNetFlags: ops.removeNetFlags.length,
      removeParts: ops.removeParts.length,
      addParts: ops.addParts.length,
      replaceParts: ops.replaceParts.length,
      updateParts: ops.updateParts.length,
      addWires: ops.addWires.length,
      addNetFlags: ops.addNetFlags.length,
      setNoConnects: ops.setNoConnects.length,
    },
    ops,
  };
}

// ============================================================================
// CLI Entrypoint (`--dry-run` default, `--apply` to execute)
// ============================================================================

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const inFile = opts.in || opts._[0];
  if (!inFile) {
    throw new Error(
      `Usage: node scripts/ir-apply-sch.mjs --in <canonical.ir.json> [--lock <project.ir.lock.json>] [--dry-run | --apply] [--force-ir] [--blocks b1,b2]`,
    );
  }

  const canonicalIr = readJsonFile(inFile);
  const lockData = opts.lock && fs.existsSync(opts.lock) ? readJsonFile(opts.lock) : null;
  const isApply = Boolean(opts.apply) && !opts['dry-run'];

  let liveSnapshot;
  let cliPath = null;
  let pickedSession = null;

  if (opts.snapshot) {
    if (isApply) throw new Error(`Cannot use --apply with offline --snapshot`);
    liveSnapshot = readJsonFile(opts.snapshot);
  } else {
    const res = collectLiveSnapshot(opts);
    cliPath = res.cliPath;
    pickedSession = res.session;
    liveSnapshot = res.snapshot;
  }

  const plan = compileIrPlan(canonicalIr, liveSnapshot, lockData, {
    forceIr: Boolean(opts['force-ir']),
    rebuildAll: Boolean(opts['rebuild-all']),
    blocks: opts.blocks,
  });

  if (!isApply) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          mode: 'dry-run',
          canvasMutated: false,
          identity: plan.identity,
          unchangedBlocks: plan.unchangedBlocks,
          dirtyBlocks: plan.dirtyBlocks,
          opsCounts: plan.opsCounts,
          ...(plan.placementWarnings?.length ? { placementWarnings: plan.placementWarnings } : {}),
          ...(opts.verbose ? { ops: plan.ops } : {}),
        },
        null,
        2,
      ),
    );
    return;
  }

  if (plan.dirtyBlocks.length === 0) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          mode: 'apply',
          canvasMutated: false,
          message: 'All blocks match live canvas digests; 0 operations needed.',
          unchangedBlocks: plan.unchangedBlocks,
        },
        null,
        2,
      ),
    );
    return;
  }

  const partsRes = runCli(
    cliPath,
    ['invoke', '--session', pickedSession.sessionId, '--code-file', '-'],
    APPLY_PARTS_JS,
    { plan },
  );
  if (!partsRes.ok || !partsRes.value) {
    throw new Error(`CLI parts apply failed: ${JSON.stringify(partsRes)}`);
  }

  // Re-synthesize dirty-block wires using LIVE pin coordinates returned from JLCEDA
  let finalWires = plan.ops.addWires;
  let finalFlags = plan.ops.addNetFlags;
  const liveGeoms = partsRes.value.livePinGeoms || {};
  if (Object.keys(liveGeoms).length > 0) {
    const liveSnapWithUpdatedPins = {
      ...liveSnapshot,
      components: (canonicalIr.components || []).map((c) => {
        const ex = (liveSnapshot?.components || []).find((lc) => lc.designator === c.designator);
        return {
          componentType: 'part',
          designator: c.designator,
          primitiveId: partsRes.value.desToPrimId[c.designator] || ex?.primitiveId || c.designator,
          x: c.pos?.x ?? ex?.x ?? 0,
          y: c.pos?.y ?? ex?.y ?? 0,
          rotation: c.geometry?.solvedRotation ?? ex?.rotation ?? 0,
          mirror: c.geometry?.solvedMirror ?? Boolean(ex?.mirror),
          otherProperty: ex?.otherProperty || {},
        };
      }),
      pinGeoms: { ...(liveSnapshot?.pinGeoms || {}) },
    };
    for (const [des, geoms] of Object.entries(liveGeoms)) {
      const pid = partsRes.value.desToPrimId[des];
      if (pid) liveSnapWithUpdatedPins.pinGeoms[pid] = geoms;
    }
    const irNoOfflineGeom = structuredClone(canonicalIr);
    for (const c of irNoOfflineGeom.components) {
      if (liveGeoms[c.designator]) {
        c.geometry = {
          ...(c.geometry || {}),
          placedPins: liveGeoms[c.designator].map((gp) => ({
            pinNumber: String(gp.pinNumber),
            pinName: gp.pinName,
            dx: gp.x - (c.pos?.x ?? 0),
            dy: gp.y - (c.pos?.y ?? 0),
            side: gp.side || 'right',
          })),
        };
      }
    }
    const wirePlan = compileIrPlan(irNoOfflineGeom, liveSnapWithUpdatedPins, null, {
      forceIr: true,
      rebuildAll: true,
      blocks: plan.dirtyBlocks.join(','),
    });
    finalWires = wirePlan.ops.addWires;
    finalFlags = wirePlan.ops.addNetFlags;
  }

  const wiresRes = runCli(
    cliPath,
    ['invoke', '--session', pickedSession.sessionId, '--code-file', '-'],
    APPLY_WIRES_JS,
    {
      identity: plan.identity,
      desToPrimId: partsRes.value.desToPrimId,
      addWires: finalWires,
      addNetFlags: finalFlags,
      setNoConnects: plan.ops.setNoConnects,
    },
  );
  if (!wiresRes.ok || !wiresRes.value) {
    throw new Error(`CLI wires apply failed: ${JSON.stringify(wiresRes)}`);
  }

  const mergedExecution = {
    removedWires: partsRes.value.removedWires,
    removedNetFlags: partsRes.value.removedNetFlags,
    removedParts: partsRes.value.removedParts,
    addedParts: partsRes.value.addedParts,
    replacedParts: partsRes.value.replacedParts,
    updatedParts: partsRes.value.updatedParts,
    addedWires: wiresRes.value.addedWires,
    addedNetFlags: wiresRes.value.addedNetFlags,
    setNoConnects: wiresRes.value.setNoConnects,
    errors: [...partsRes.value.errors, ...wiresRes.value.errors],
  };

  // Post-apply snapshot -> update SSOT lock + run E01-E11 electrical quality gate
  const postSnapRes = runCli(
    cliPath,
    ['invoke', '--session', pickedSession.sessionId, '--code-file', '-'],
    SNAPSHOT_COLLECTOR_JS,
  );
  let postAudit = null;
  if (postSnapRes.ok && postSnapRes.value) {
    if (opts.lock) {
      const postIr = snapshotToIr(postSnapRes.value);
      const postDigests = computeBlockDigests(postIr);
      fs.writeFileSync(
        opts.lock,
        JSON.stringify(
          {
            generatedAt: new Date().toISOString(),
            projectName: canonicalIr.meta.projectName,
            ...postDigests,
          },
          null,
          2,
        ),
        'utf8',
      );
    }
    const report = auditSnapshot(postSnapRes.value);
    postAudit = {
      score: report.score,
      passed: report.gate.passed,
      counts: report.counts,
    };
  }

  console.log(
    JSON.stringify(
      {
        ok: mergedExecution.errors.length === 0,
        mode: 'apply',
        canvasMutated: true,
        dirtyBlocks: plan.dirtyBlocks,
        unchangedBlocks: plan.unchangedBlocks,
        execution: mergedExecution,
        ...(opts.lock ? { lockUpdated: opts.lock } : {}),
        ...(postAudit ? { postAudit } : {}),
      },
      null,
      2,
    ),
  );
  if (mergedExecution.errors.length > 0) process.exitCode = 1;
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  try {
    main();
  } catch (err) {
    console.error(`IR_APPLY_ERROR: ${err.message}`);
    process.exit(1);
  }
}
