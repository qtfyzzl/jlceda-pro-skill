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

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkCanvasDrift,
  computeBlockDigests,
  parsePinRef,
  solveOrientation,
  validateCircuitIr,
} from './ir-core.mjs';
import { auditSnapshot } from './sch-electrical-audit.mjs';
import { snapshotToIr } from './sch-to-ir.mjs';

const DEFAULT_CLI_PATHS = [
  'C:/Program Files/lceda-pro/lceda-pro.exe',
  'C:/Program Files/easyeda-pro/easyeda-pro.exe',
];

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

const SNAPSHOT_COLLECTOR_JS = `
const safeCall = async (obj, method, ...args) => {
  try {
    if (!obj || typeof obj[method] !== 'function') return null;
    return await obj[method](...args);
  } catch {
    return null;
  }
};
const proj = await safeCall(eda.dmt_Project, 'getCurrentProjectInfo');
const schs = (await safeCall(eda.dmt_Schematic, 'getAllSchematicsInfo')) || [];
const pageInfo = await safeCall(eda.dmt_Schematic, 'getCurrentSchematicPageInfo');
const netlistRaw = await safeCall(eda.sch_Netlist, 'getNetlist', 'JLCEDA');
let netlist = null;
if (typeof netlistRaw === 'string' && netlistRaw.trim().startsWith('{')) {
  try { netlist = JSON.parse(netlistRaw); } catch {}
} else if (netlistRaw && typeof netlistRaw === 'object') {
  netlist = netlistRaw.components ? netlistRaw : (netlistRaw.value && netlistRaw.value.components ? netlistRaw.value : null);
}
const components = (await safeCall(eda.sch_PrimitiveComponent, 'getAll')) || [];
const wires = (await safeCall(eda.sch_PrimitiveWire, 'getAll')) || [];
const rects = (await safeCall(eda.sch_PrimitiveRectangle, 'getAll')) || [];
const texts = (await safeCall(eda.sch_PrimitiveText, 'getAll')) || [];
const polys = (await safeCall(eda.sch_PrimitivePolygon, 'getAll')) || [];

const schName = (pageInfo && pageInfo.parentSchematicName) || (schs[0] && schs[0].name);
const pageName = (pageInfo && pageInfo.name) || (schs[0] && schs[0].page && schs[0].page[0] && schs[0].page[0].name);

const pinGeoms = {};
for (const c of components) {
  if (c.componentType !== 'part') continue;
  let geomArr = null;
  if (proj && schName && pageName) {
    const g = await safeCall(eda.sch_SourcePin, 'getGeometry', {
      projectId: proj.uuid,
      schematicName: schName,
      pageName,
      primitiveId: c.primitiveId,
    });
    if (Array.isArray(g) && g.length > 0) geomArr = g;
    else if (g && g.ok && Array.isArray(g.value) && g.value.length > 0) geomArr = g.value;
  }
  if (geomArr) pinGeoms[c.primitiveId] = geomArr;
}
return { proj, schs, pageInfo, netlist, components, wires, rects, polys, texts, pinGeoms };
`;

const APPLY_EXECUTOR_JS = `
const plan = __CLI__.args.plan;
const id = plan.identity;
const results = {
  removedWires: 0,
  removedNetFlags: 0,
  addedParts: [],
  replacedParts: [],
  updatedParts: [],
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

// 1. Wipe old wires & netflags strictly inside dirty blocks
for (const wid of plan.ops.removeWires) {
  const r = await eda.sch_SourcePrimitiveWire.remove({ ...id, primitiveId: wid });
  if (checkRes('removeWire:' + wid, r)) results.removedWires++;
}
for (const fid of plan.ops.removeNetFlags) {
  const r = await eda.sch_SourcePrimitiveComponent.removeNetFlag({ ...id, primitiveId: fid });
  if (checkRes('removeNetFlag:' + fid, r)) results.removedNetFlags++;
}

// 2. Add / Replace / Update parts in place (preserving Unique ID gge<N> for PCB!)
const desToPrimId = { ...(plan.existingDesToPrimId || {}) };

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
    if (r.value?.primitiveId) desToPrimId[op.designator] = r.value.primitiveId;
  }
}

// 3. Add orthogonal wires (1 call per segment so T-junctions render junction dots) & upright NetFlags
for (const w of plan.ops.addWires) {
  const r = await eda.sch_SourcePrimitiveWire.add({
    ...id,
    line: w.line,
    ...(w.net ? { net: w.net } : {}),
  });
  if (checkRes('addWire:' + (w.net || 'seg'), r)) results.addedWires++;
}

for (const nf of plan.ops.addNetFlags) {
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

// 4. Mark explicit unconnected pins as No-Connect
for (const nc of plan.ops.setNoConnects) {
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

// 5. Dual async wait barriers (persist + canvas rebuild consistency)
if (typeof eda.sch_SourceDocument?.waitForPersistReady === 'function') {
  await eda.sch_SourceDocument.waitForPersistReady({ projectId: id.projectId, timeoutMs: 60000 }).catch(() => null);
}
if (typeof eda.sch_Document?.waitForAllDocsConsistent === 'function') {
  await eda.sch_Document.waitForAllDocsConsistent({ timeoutMs: 60000 }).catch(() => null);
}

return results;
`;

function parseCliArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      opts._.push(a);
      continue;
    }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) opts[key] = true;
    else {
      opts[key] = next;
      i++;
    }
  }
  return opts;
}

function readJsonFile(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
}

function findCliExecutable(explicitPath) {
  if (explicitPath) return explicitPath;
  for (const p of DEFAULT_CLI_PATHS) {
    if (fs.existsSync(p)) return p;
  }
  return DEFAULT_CLI_PATHS[0];
}

function runCli(cliPath, args, stdinCode = null, cliArgsObj = null) {
  let tmpFile = null;
  const finalArgs = [...args];
  try {
    if (stdinCode !== null) {
      const idx = finalArgs.indexOf('-');
      if (idx >= 0) {
        tmpFile = path.join(os.tmpdir(), `jlceda_ir_apply_${process.pid}_${Date.now()}.js`);
        fs.writeFileSync(tmpFile, stdinCode, 'utf8');
        finalArgs[idx] = tmpFile.replace(/\\/g, '/');
      }
    }
    if (cliArgsObj !== null) {
      finalArgs.push('--args', JSON.stringify(cliArgsObj));
    }
    let raw = '';
    try {
      raw = execFileSync(cliPath, finalArgs, { encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
    } catch (err) {
      raw = err?.stdout || '';
    }
    if (!raw || !raw.trim()) {
      const escaped = finalArgs.map((s) => `'${String(s).replace(/'/g, "''")}'`).join(' ');
      const psCmd = `& '${cliPath.replace(/'/g, "''")}' ${escaped} | Out-String`;
      raw = execFileSync('powershell.exe', ['-NoProfile', '-Command', psCmd], {
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
      });
    }
    const trimmed = raw.trim();
    const jsonStart = trimmed.indexOf('{');
    if (jsonStart < 0) throw new Error(`CLI returned non-JSON: ${trimmed.slice(0, 240)}`);
    return JSON.parse(trimmed.slice(jsonStart));
  } finally {
    if (tmpFile && fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
  }
}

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
  const hasConflict = (pts) =>
    pts.some(([x, y]) => {
      const owner = occupiedNetByPt.get(ptKey(x, y));
      return owner !== undefined && owner !== netName;
    });
  const claim = (pts) => {
    for (const [x, y] of pts) occupiedNetByPt.set(ptKey(x, y), netName);
  };

  for (let slot = 0; slot < 8; slot++) {
    const reach = 20 + slot * 20;
    const wires = [];
    const flags = [];
    const checkPts = [];

    if (isGnd) {
      const fType = groundFlagType(netName);
      if (side === 'bottom') {
        const fy = py - reach;
        checkPts.push([px, fy]);
        if (hasConflict(checkPts)) continue;
        wires.push({ line: [px, py, px, fy] });
        flags.push({ type: fType, net: netName, x: px, y: fy, rotation: 0 });
      } else if (side === 'left' || side === 'right') {
        const sx = side === 'left' ? px - reach : px + reach;
        const fy = py - 10;
        checkPts.push([sx, py], [sx, fy]);
        if (hasConflict(checkPts)) continue;
        wires.push({ line: [px, py, sx, py] });
        wires.push({ line: [sx, py, sx, fy] });
        flags.push({ type: fType, net: netName, x: sx, y: fy, rotation: 0 });
      } else {
        const sy = py + 15 + slot * 10;
        const sx = px + reach;
        const fy = sy - 10;
        checkPts.push([px, sy], [sx, sy], [sx, fy]);
        if (hasConflict(checkPts)) continue;
        wires.push({ line: [px, py, px, sy] });
        wires.push({ line: [px, sy, sx, sy] });
        wires.push({ line: [sx, sy, sx, fy] });
        flags.push({ type: fType, net: netName, x: sx, y: fy, rotation: 0 });
      }
    } else {
      if (side === 'top') {
        const fy = py + reach;
        checkPts.push([px, fy]);
        if (hasConflict(checkPts)) continue;
        wires.push({ line: [px, py, px, fy] });
        flags.push({ type: 'Power', net: netName, x: px, y: fy, rotation: 0 });
      } else if (side === 'left' || side === 'right') {
        const sx = side === 'left' ? px - reach : px + reach;
        const fy = py + 10;
        checkPts.push([sx, py], [sx, fy]);
        if (hasConflict(checkPts)) continue;
        wires.push({ line: [px, py, sx, py] });
        wires.push({ line: [sx, py, sx, fy] });
        flags.push({ type: 'Power', net: netName, x: sx, y: fy, rotation: 0 });
      } else {
        const sy = py - 15 - slot * 10;
        const sx = px + reach;
        const fy = sy + 10;
        checkPts.push([px, sy], [sx, sy], [sx, fy]);
        if (hasConflict(checkPts)) continue;
        wires.push({ line: [px, py, px, sy] });
        wires.push({ line: [px, sy, sx, sy] });
        wires.push({ line: [sx, sy, sx, fy] });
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
    replaceParts: [],
    updateParts: [],
    addParts: [],
    addWires: [],
    addNetFlags: [],
    setNoConnects: [],
  };

  // 3. Assign missing block bboxes & auto-grid component positions inside dirty blocks
  const placedAbsPins = new Map(); // "DES#NUM" -> { x, y, side, blockId }

  dirtyBlocks.forEach((block, bIdx) => {
    const bbox = block.bbox || [80 + (bIdx % 3) * 520, 240 + Math.floor(bIdx / 3) * 420, 560 + (bIdx % 3) * 520, 620 + Math.floor(bIdx / 3) * 420];
    block._resolvedBBox = bbox;

    // Collect old wires & netflags strictly inside this dirty block's bbox for clean redraw
    for (const w of liveSnapshot?.wires || []) {
      const line = w.line || [];
      let inside = line.length >= 4;
      for (let i = 0; i + 1 < line.length; i += 2) {
        if (!isPtInBBox(line[i], line[i + 1], bbox, 15)) {
          inside = false;
          break;
        }
      }
      if (inside && !ops.removeWires.includes(w.primitiveId)) {
        ops.removeWires.push(w.primitiveId);
      }
    }
    for (const nf of (liveSnapshot?.components || []).filter((c) => c.componentType === 'netflag')) {
      if (isPtInBBox(nf.x, nf.y, bbox, 15) && !ops.removeNetFlags.includes(nf.primitiveId)) {
        ops.removeNetFlags.push(nf.primitiveId);
      }
    }

    const blockComps = canonicalIr.components.filter((c) => c.blockId === block.id);
    let autoCursorX = snap10(bbox[0] + 90);
    let autoCursorY = snap10(bbox[3] - 90);

    for (const comp of blockComps) {
      const existing = existingByDes.get(comp.designator);
      let x;
      let y;
      if (comp.pos && Number.isFinite(comp.pos.x) && Number.isFinite(comp.pos.y)) {
        x = snap10(comp.pos.x);
        y = snap10(comp.pos.y);
      } else if (existing && Number.isFinite(existing.x) && Number.isFinite(existing.y)) {
        x = existing.x;
        y = existing.y;
      } else {
        x = autoCursorX;
        y = autoCursorY;
        autoCursorX += 140;
        if (autoCursorX > bbox[2] - 80) {
          autoCursorX = snap10(bbox[0] + 90);
          autoCursorY -= 120;
        }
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

    for (const [, blockPins] of byBlock) {
      const manhattan =
        blockPins.length === 2
          ? Math.abs(blockPins[0].x - blockPins[1].x) + Math.abs(blockPins[0].y - blockPins[1].y)
          : Infinity;
      const useDirect =
        net.wireStyle === 'direct' ||
        (net.wireStyle !== 'stub30' && blockPins.length === 2 && net.pins.length === 2 && manhattan <= 140);

      if (useDirect && blockPins.length === 2) {
        const label = net.name.startsWith('$1N') || net.name.startsWith('AUTO_NET_') ? undefined : net.name;
        ops.addWires.push(...synthesizeDirectTwoPinNet(blockPins[0], blockPins[1], label));
      } else {
        for (const pAbs of blockPins) {
          const tip = stepOutward(pAbs.x, pAbs.y, pAbs.side, 30);
          ops.addWires.push({
            line: [pAbs.x, pAbs.y, tip.x, tip.y],
            net: net.name,
          });
        }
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
    targetDigests,
    existingDesToPrimId,
    opsCounts: {
      removeWires: ops.removeWires.length,
      removeNetFlags: ops.removeNetFlags.length,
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
    cliPath = findCliExecutable(opts.cli);
    const sessRes = runCli(cliPath, ['session', 'list']);
    if (!sessRes.ok || !Array.isArray(sessRes.value) || sessRes.value.length === 0) {
      throw new Error(`No alive lceda-pro/easyeda-pro session found`);
    }
    pickedSession = opts.session
      ? sessRes.value.find((s) => s.sessionId === opts.session)
      : sessRes.value.find((s) => s.origin === 'user') || sessRes.value[0];
    if (!pickedSession) throw new Error(`Session not found: ${opts.session}`);

    const snapRes = runCli(cliPath, ['invoke', '--session', pickedSession.sessionId, '--code-file', '-'], SNAPSHOT_COLLECTOR_JS);
    if (!snapRes.ok || !snapRes.value) {
      throw new Error(`Failed to collect live schematic snapshot: ${JSON.stringify(snapRes)}`);
    }
    liveSnapshot = snapRes.value;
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

  const applyRes = runCli(
    cliPath,
    ['invoke', '--session', pickedSession.sessionId, '--code-file', '-'],
    APPLY_EXECUTOR_JS,
    { plan },
  );
  if (!applyRes.ok || !applyRes.value) {
    throw new Error(`CLI apply execution failed: ${JSON.stringify(applyRes)}`);
  }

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
        ok: applyRes.value.errors.length === 0,
        mode: 'apply',
        canvasMutated: true,
        dirtyBlocks: plan.dirtyBlocks,
        unchangedBlocks: plan.unchangedBlocks,
        execution: applyRes.value,
        ...(opts.lock ? { lockUpdated: opts.lock } : {}),
        ...(postAudit ? { postAudit } : {}),
      },
      null,
      2,
    ),
  );
  if (applyRes.value.errors.length > 0) process.exitCode = 1;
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
