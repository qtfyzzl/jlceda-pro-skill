#!/usr/bin/env node
/**
 * JLCEDA Pro Circuit IR v1 Deterministic Core Engine
 * Implements the 6 mandatory architectural invariants:
 *  1. Dual-key pin addressing (`DESIGNATOR.PIN_NAME#PIN_NUMBER`) + `pinGroups` disambiguation
 *  2. Semantic orientation solver (`orient` -> deterministic rotation in Y-up CCW coordinates)
 *  3. Block-scoped deterministic content/canvas digests for hybrid block redraw & PCB uniqueId preservation
 *  4. Role / signalClass / placementHint validation across blocks & components
 *  5. Single-Source-of-Truth (`ir.lock.json`) drift detection helper
 *  6. Critic loop guard (`maxIterations <= 3` + finding-signature cycle breaker)
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJsonFile } from './lib/cli.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA_PATH = path.resolve(__dirname, '../schemas/circuit-ir.v1.schema.json');
export const CIRCUIT_IR_SCHEMA = JSON.parse(fs.readFileSync(SCHEMA_PATH, 'utf8'));

// Live-verified JLCEDA Pro schematic Y-up 90-degree CCW side cycle:
// rot=0 -> idx + 0; rot=90 -> idx + 1; rot=180 -> idx + 2; rot=270 -> idx + 3
export const SIDES_CCW = ['right', 'top', 'left', 'bottom'];
export const VALID_SIDES = new Set(CIRCUIT_IR_SCHEMA.properties.components.items.properties.orient.properties.primary.properties.side.enum);
export const VALID_TIERS = new Set(CIRCUIT_IR_SCHEMA.properties.components.items.properties.tier.enum);
export const VALID_SIGNAL_CLASSES = new Set(CIRCUIT_IR_SCHEMA.properties.blocks.items.properties.signalClass.enum);
export const VALID_BLOCK_ROLES = new Set(CIRCUIT_IR_SCHEMA.properties.blocks.items.properties.role.enum);
export const VALID_STAGES = new Set(CIRCUIT_IR_SCHEMA.properties.stage.enum);
export const VALID_NET_CLASSES = new Set(CIRCUIT_IR_SCHEMA.properties.nets.items.properties.class.enum);
export const VALID_WIRE_STYLES = new Set(CIRCUIT_IR_SCHEMA.properties.nets.items.properties.wireStyle.enum);

export const DEFAULT_PIN_GROUPS = {
  mergePowerPins: ['GND', 'PGND', 'AGND', 'DGND', 'EP', 'PAD'],
  neverMergePins: ['NC', 'DNC'],
};

// ============================================================================
// 1. Dual-Key Pin Parsing & Deterministic Disambiguation
// ============================================================================

/**
 * Parse a pin reference:
 *  - Canonical: "U3.VIN#2" -> { designator: "U3", pinName: "VIN", pinNumber: "2", isCanonical: true }
 *  - Draft:     "U3.VIN"   -> { designator: "U3", pinName: "VIN", pinNumber: null, isCanonical: false }
 *  - Local pin: "VIN#2"    -> { designator: null, pinName: "VIN", pinNumber: "2", isCanonical: true }
 */
export function parsePinRef(rawRef, allowLocal = false) {
  const s = String(rawRef || '').trim();
  if (!s) {
    throw new Error(`ERR_PIN_SYNTAX: empty pin reference`);
  }
  const dotIdx = s.indexOf('.');
  let designator = null;
  let pinToken = s;
  if (dotIdx >= 0) {
    designator = s.slice(0, dotIdx).trim();
    pinToken = s.slice(dotIdx + 1).trim();
    if (!/^[A-Z]+[0-9]+$/i.test(designator)) {
      throw new Error(`ERR_PIN_SYNTAX: invalid designator "${designator}" in "${s}"`);
    }
  } else if (!allowLocal) {
    throw new Error(`ERR_PIN_SYNTAX: missing designator prefix in "${s}" (expected DESIGNATOR.NAME#NUM)`);
  }

  const hashIdx = pinToken.lastIndexOf('#');
  if (hashIdx > 0 && hashIdx < pinToken.length - 1) {
    const pinName = pinToken.slice(0, hashIdx).trim();
    const pinNumber = pinToken.slice(hashIdx + 1).trim();
    return { designator, pinName, pinNumber, isCanonical: true };
  }
  if (hashIdx === 0 || hashIdx === pinToken.length - 1) {
    throw new Error(`ERR_PIN_SYNTAX: malformed "#number" in "${s}"`);
  }
  return { designator, pinName: pinToken, pinNumber: null, isCanonical: false };
}

/**
 * Resolve a draft or canonical pin reference against a component's real pin table.
 * Strictly forbids "pick first" on ambiguous multi-pins!
 */
export function resolvePinRef(rawRef, compPins, pinGroups = DEFAULT_PIN_GROUPS) {
  const parsed = parsePinRef(rawRef, false);
  const mergeSet = new Set((pinGroups?.mergePowerPins || DEFAULT_PIN_GROUPS.mergePowerPins).map((x) => x.toUpperCase()));
  const neverSet = new Set((pinGroups?.neverMergePins || DEFAULT_PIN_GROUPS.neverMergePins).map((x) => x.toUpperCase()));

  if (parsed.isCanonical) {
    const exact = compPins.find((p) => String(p.pinNumber) === parsed.pinNumber);
    if (!exact) {
      throw new Error(
        `ERR_PIN_NOT_FOUND: ${parsed.designator} has no pin #${parsed.pinNumber} (available: ${compPins.map((p) => `${p.pinName}#${p.pinNumber}`).join(', ')})`,
      );
    }
    if (String(exact.pinName) !== parsed.pinName) {
      throw new Error(
        `ERR_PIN_MISMATCH: ${rawRef} name "${parsed.pinName}" does not match symbol pin #${parsed.pinNumber} actual name "${exact.pinName}"`,
      );
    }
    return [`${parsed.designator}.${exact.pinName}#${exact.pinNumber}`];
  }

  const matches = compPins.filter((p) => String(p.pinName).toUpperCase() === parsed.pinName.toUpperCase());
  if (matches.length === 0) {
    throw new Error(
      `ERR_PIN_NOT_FOUND: ${parsed.designator} has no pin named "${parsed.pinName}" (available: ${compPins.map((p) => `${p.pinName}#${p.pinNumber}`).join(', ')})`,
    );
  }
  if (matches.length === 1) {
    const m = matches[0];
    return [`${parsed.designator}.${m.pinName}#${m.pinNumber}`];
  }

  const upper = parsed.pinName.toUpperCase();
  if (!neverSet.has(upper) && mergeSet.has(upper)) {
    return matches
      .slice()
      .sort((a, b) => String(a.pinNumber).localeCompare(String(b.pinNumber), undefined, { numeric: true }))
      .map((m) => `${parsed.designator}.${m.pinName}#${m.pinNumber}`);
  }

  const candidates = matches.map((m) => `${parsed.designator}.${m.pinName}#${m.pinNumber}`).join(', ');
  throw new Error(
    `ERR_AMBIGUOUS_PIN: "${rawRef}" matches ${matches.length} pins (${candidates}); specify explicit NAME#NUM dual key`,
  );
}

// ============================================================================
// 2. Semantic Orientation Solver (Y-up CCW Quadrant Cycle)
// ============================================================================

export function inferSideFromOffset(dx, dy) {
  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx < 0 ? 'left' : 'right';
  }
  return dy >= 0 ? 'top' : 'bottom';
}

export function applyRotationToSide(side0, rotationDeg, mirror = false) {
  if (!VALID_SIDES.has(side0)) {
    throw new Error(`ERR_ORIENT_SIDE: invalid side "${side0}"`);
  }
  let base = side0;
  if (mirror) {
    if (base === 'left') base = 'right';
    else if (base === 'right') base = 'left';
  }
  const normRot = (((Math.round(rotationDeg / 90) * 90) % 360) + 360) % 360;
  const steps = normRot / 90;
  const idx0 = SIDES_CCW.indexOf(base);
  return SIDES_CCW[(idx0 + steps) % 4];
}

export function recoverRot0Side(currentSide, rotationDeg, mirror = false) {
  if (!VALID_SIDES.has(currentSide)) return null;
  const normRot = (((Math.round(rotationDeg / 90) * 90) % 360) + 360) % 360;
  const steps = normRot / 90;
  const idxCur = SIDES_CCW.indexOf(currentSide);
  let base = SIDES_CCW[(idxCur - steps + 4) % 4];
  if (mirror) {
    if (base === 'left') base = 'right';
    else if (base === 'right') base = 'left';
  }
  return base;
}

/**
 * Rotate a local (dx, dy) offset in Y-up schematic coordinates (90° CCW steps, optional X-mirror first).
 */
export function rotateOffsetCCW(dx, dy, rotationDeg, mirror = false) {
  const mx = mirror ? -dx : dx;
  const my = dy;
  const normRot = (((Math.round(rotationDeg / 90) * 90) % 360) + 360) % 360;
  switch (normRot) {
    case 0:
      return { dx: mx, dy: my };
    case 90:
      return { dx: -my, dy: mx };
    case 180:
      return { dx: -mx, dy: -my };
    case 270:
      return { dx: my, dy: -mx };
    default:
      throw new Error(`ERR_ROTATION_STEP: rotation must be multiple of 90 (got ${rotationDeg})`);
  }
}

export function rotateBBoxCCW(bbox, rotationDeg, mirror = false) {
  if (!bbox) return null;
  const corners = [
    rotateOffsetCCW(bbox.minX, bbox.minY, rotationDeg, mirror),
    rotateOffsetCCW(bbox.minX, bbox.maxY, rotationDeg, mirror),
    rotateOffsetCCW(bbox.maxX, bbox.minY, rotationDeg, mirror),
    rotateOffsetCCW(bbox.maxX, bbox.maxY, rotationDeg, mirror),
  ];
  return {
    minX: Math.min(...corners.map((c) => c.dx)),
    minY: Math.min(...corners.map((c) => c.dy)),
    maxX: Math.max(...corners.map((c) => c.dx)),
    maxY: Math.max(...corners.map((c) => c.dy)),
  };
}

function findPinSide0(localRef, rot0Pins) {
  const p = parsePinRef(localRef, true);
  const hit = p.isCanonical
    ? rot0Pins.find((x) => String(x.pinNumber) === p.pinNumber && String(x.pinName) === p.pinName) ||
      rot0Pins.find((x) => String(x.pinNumber) === p.pinNumber)
    : rot0Pins.find((x) => String(x.pinName).toUpperCase() === p.pinName.toUpperCase());
  if (!hit) {
    throw new Error(`ERR_ORIENT_PIN_NOT_FOUND: pin "${localRef}" not found in symbol pin table`);
  }
  const side0 = hit.side0 || (hit.dx !== undefined && hit.dy !== undefined ? inferSideFromOffset(hit.dx, hit.dy) : null);
  if (!side0 || !VALID_SIDES.has(side0)) {
    throw new Error(`ERR_ORIENT_NO_SIDE0: pin "${localRef}" has no valid rot=0 side`);
  }
  return side0;
}

/**
 * Deterministically solve component `rotation` (and optional `mirror`) from semantic `orient`.
 * @param {object} orient - `{ primary: { pin: "VIN#2", side: "left" }, secondary?: { pin: "PH#8", side: "right" }, allowMirror?: boolean }`
 * @param {Array} rot0Pins - `[{ pinNumber: "2", pinName: "VIN", side0: "left" | dx, dy }, ...]`
 */
export function solveOrientation(orient, rot0Pins) {
  if (!orient?.primary?.pin || !VALID_SIDES.has(orient?.primary?.side)) {
    throw new Error(`ERR_ORIENT_INVALID: orient.primary must specify { pin, side }`);
  }
  const pSide0 = findPinSide0(orient.primary.pin, rot0Pins);
  const sSide0 = orient.secondary?.pin ? findPinSide0(orient.secondary.pin, rot0Pins) : null;
  const mirrorModes = orient.allowMirror ? [false, true] : [false];

  let primaryOnlyMatch = null;
  for (const mirror of mirrorModes) {
    for (const rotation of [0, 90, 180, 270]) {
      const pActual = applyRotationToSide(pSide0, rotation, mirror);
      if (pActual !== orient.primary.side) continue;
      if (!sSide0) {
        return { ok: true, rotation, mirror, secondarySatisfied: true };
      }
      const sActual = applyRotationToSide(sSide0, rotation, mirror);
      if (sActual === orient.secondary.side) {
        return { ok: true, rotation, mirror, secondarySatisfied: true };
      }
      if (!primaryOnlyMatch) {
        primaryOnlyMatch = { rotation, mirror, actualSecondarySide: sActual };
      }
    }
  }

  if (primaryOnlyMatch) {
    return {
      ok: true,
      rotation: primaryOnlyMatch.rotation,
      mirror: primaryOnlyMatch.mirror,
      secondarySatisfied: false,
      warning: `WARN_ORIENT_SECONDARY_RELAXED: primary ${orient.primary.pin}->${orient.primary.side} locked rotation=${primaryOnlyMatch.rotation}°, secondary ${orient.secondary.pin} landed on ${primaryOnlyMatch.actualSecondarySide} instead of ${orient.secondary.side}`,
    };
  }

  return {
    ok: false,
    code: 'ERR_ORIENT_UNSOLVABLE',
    message: `Cannot orient ${orient.primary.pin} (rot0=${pSide0}) to ${orient.primary.side}`,
  };
}

// ============================================================================
// 3. IR v1 Validator, Block Drift Digests & Critic Loop Oscillation Guard
// ============================================================================

export function validateCircuitIr(ir) {
  const errors = [];
  const warnings = [];

  if (!ir || typeof ir !== 'object') {
    return { ok: false, errors: ['IR root must be a JSON object'], warnings };
  }
  for (const reqKey of CIRCUIT_IR_SCHEMA.required || []) {
    if (ir[reqKey] === undefined) errors.push(`Missing required top-level field "${reqKey}"`);
  }
  if (ir.irVersion !== CIRCUIT_IR_SCHEMA.properties.irVersion.const) {
    errors.push(`Unsupported irVersion "${ir.irVersion}" (expected "${CIRCUIT_IR_SCHEMA.properties.irVersion.const}")`);
  }
  if (!VALID_STAGES.has(ir.stage)) errors.push(`Invalid stage "${ir.stage}" (expected "draft"|"canonical")`);
  if (ir.ssot?.primary !== 'ir') errors.push(`ssot.primary must be "ir" to enforce Single Source of Truth`);
  if (!ir.meta?.projectName) errors.push(`meta.projectName is required`);
  const maxIterCap = CIRCUIT_IR_SCHEMA.properties.criticPolicy.properties.maxIterations.maximum || 3;
  if (!ir.criticPolicy || ir.criticPolicy.maxIterations < 1 || ir.criticPolicy.maxIterations > maxIterCap) {
    errors.push(`criticPolicy.maxIterations must be between 1 and ${maxIterCap} (got ${ir.criticPolicy?.maxIterations})`);
  }

  const blockIds = new Set();
  for (const b of ir.blocks || []) {
    if (!b.id) errors.push(`Block missing id`);
    else if (blockIds.has(b.id)) errors.push(`Duplicate block id "${b.id}"`);
    else blockIds.add(b.id);
    if (!VALID_BLOCK_ROLES.has(b.role)) errors.push(`Block "${b.id}" has invalid role "${b.role}"`);
    if (!VALID_SIGNAL_CLASSES.has(b.signalClass)) errors.push(`Block "${b.id}" has invalid signalClass "${b.signalClass}"`);
  }
  if (blockIds.size === 0) errors.push(`blocks[] must contain at least 1 functional block`);

  const compSet = new Set();
  for (const c of ir.components || []) {
    if (!c.designator || !/^[A-Z]+[0-9]+$/i.test(c.designator)) {
      errors.push(`Invalid component designator "${c.designator}"`);
    } else if (compSet.has(c.designator)) {
      errors.push(`Duplicate component designator "${c.designator}"`);
    } else {
      compSet.add(c.designator);
    }
    if (!blockIds.has(c.blockId)) errors.push(`Component "${c.designator}" references unknown blockId "${c.blockId}"`);
    if (!VALID_TIERS.has(c.tier)) errors.push(`Component "${c.designator}" has invalid tier "${c.tier}" (expected T0|T1|T2)`);
    if (!c.role) errors.push(`Component "${c.designator}" missing role`);
    if (!VALID_SIGNAL_CLASSES.has(c.signalClass)) {
      errors.push(`Component "${c.designator}" has invalid signalClass "${c.signalClass}"`);
    }
    if (c.orient?.primary) {
      try {
        const op = parsePinRef(c.orient.primary.pin, true);
        if (ir.stage === 'canonical' && !op.isCanonical) {
          errors.push(`Component "${c.designator}" orient.primary.pin "${c.orient.primary.pin}" must use NAME#NUM in canonical stage`);
        }
      } catch (e) {
        errors.push(`Component "${c.designator}" orient.primary.pin error: ${e.message}`);
      }
      if (!VALID_SIDES.has(c.orient.primary.side)) {
        errors.push(`Component "${c.designator}" orient.primary.side "${c.orient.primary.side}" invalid`);
      }
    }
  }

  const pinOwnerNet = new Map();
  const netNames = new Set();
  for (const net of ir.nets || []) {
    if (!net.name) {
      errors.push(`Net with empty name`);
      continue;
    }
    if (net.class && !VALID_NET_CLASSES.has(net.class)) {
      errors.push(`Net "${net.name}" has invalid class "${net.class}"`);
    }
    if (net.wireStyle && !VALID_WIRE_STYLES.has(net.wireStyle)) {
      errors.push(`Net "${net.name}" has invalid wireStyle "${net.wireStyle}"`);
    }
    if (netNames.has(net.name)) errors.push(`Duplicate net entry "${net.name}"`);
    netNames.add(net.name);

    for (const pref of net.pins || []) {
      try {
        const p = parsePinRef(pref, false);
        if (!compSet.has(p.designator)) {
          errors.push(`Net "${net.name}" references unknown component "${p.designator}" in "${pref}"`);
        }
        if (ir.stage === 'canonical' && !p.isCanonical) {
          errors.push(`Canonical IR net "${net.name}" forbids non-dual-key pin "${pref}" (must be DESIGNATOR.NAME#NUM)`);
        }
        if (p.isCanonical) {
          const canonKey = `${p.designator}#${p.pinNumber}`;
          if (pinOwnerNet.has(canonKey) && pinOwnerNet.get(canonKey) !== net.name) {
            errors.push(`Pin short conflict: "${pref}" is bound to both "${pinOwnerNet.get(canonKey)}" and "${net.name}"`);
          }
          pinOwnerNet.set(canonKey, net.name);
        }
      } catch (e) {
        errors.push(`Net "${net.name}" pin error: ${e.message}`);
      }
    }
  }

  for (const up of ir.unconnectedPins || []) {
    try {
      const p = parsePinRef(up, false);
      if (ir.stage === 'canonical' && !p.isCanonical) {
        errors.push(`Canonical IR unconnectedPins forbids "${up}" without #NUM`);
      }
      if (p.isCanonical && pinOwnerNet.has(`${p.designator}#${p.pinNumber}`)) {
        errors.push(`Pin "${up}" is listed in unconnectedPins but also wired to net "${pinOwnerNet.get(`${p.designator}#${p.pinNumber}`)}"`);
      }
    } catch (e) {
      errors.push(`unconnectedPins error: ${e.message}`);
    }
  }

  return { ok: errors.length === 0, errors, warnings };
}

function sha256(obj) {
  return crypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex').slice(0, 16);
}

/**
 * Compute deterministic per-block & full-sheet digests for SSOT drift detection (`ir.lock.json`).
 */
export function computeBlockDigests(ir) {
  const blockDigests = {};
  const sortedBlocks = [...(ir.blocks || [])].sort((a, b) => a.id.localeCompare(b.id));

  for (const b of sortedBlocks) {
    const comps = (ir.components || [])
      .filter((c) => c.blockId === b.id)
      .sort((a, c) => a.designator.localeCompare(c.designator))
      .map((c) => ({
        d: c.designator,
        v: c.value || '',
        fp: c.device?.footprint || '',
        lcsc: c.device?.lcsc || '',
        o: c.orient?.primary || null,
        pos: c.pos || null,
      }));
    const compDesSet = new Set(comps.map((c) => c.d));
    const blockNetBindings = [];
    for (const n of [...(ir.nets || [])].sort((a, c) => a.name.localeCompare(c.name))) {
      const relevantPins = (n.pins || []).filter((pr) => compDesSet.has(pr.split('.')[0])).sort();
      if (relevantPins.length > 0) {
        blockNetBindings.push({ net: n.name, pins: relevantPins });
      }
    }
    blockDigests[b.id] = sha256({ bbox: b.bbox || null, comps, nets: blockNetBindings });
  }

  return {
    irVersion: ir.irVersion || '1.0',
    sheetDigest: sha256(blockDigests),
    blockDigests,
  };
}

/**
 * Compare current canvas digests against locked SSOT digests (`ir.lock.json`).
 */
export function checkCanvasDrift(lockData, liveDigests) {
  const driftedBlocks = [];
  for (const [blockId, lockedHash] of Object.entries(lockData?.blockDigests || {})) {
    const liveHash = liveDigests?.blockDigests?.[blockId];
    if (liveHash !== lockedHash) {
      driftedBlocks.push({ blockId, lockedHash, liveHash: liveHash || 'MISSING' });
    }
  }
  return {
    drifted: driftedBlocks.length > 0,
    driftedBlocks,
  };
}

/**
 * Critic loop oscillation & iteration-cap guard (`maxIterations <= 3`).
 */
export function createCriticLoopGuard({ maxIterations = 3, haltOnCycle = true } = {}) {
  const cap = Math.min(Math.max(1, maxIterations), 3);
  const seenSignatures = new Set();
  let round = 0;

  return {
    step(findings = []) {
      const actionable = findings
        .filter((f) => f.severity === 'ERROR' || f.severity === 'WARN')
        .map((f) => `${f.code}:${f.severity}:${f.target}`)
        .sort();

      if (actionable.length === 0) {
        return { allowContinue: false, status: 'converged', round };
      }

      const sig = sha256(actionable);
      if (haltOnCycle && seenSignatures.has(sig)) {
        return {
          allowContinue: false,
          status: 'oscillation_cycle_detected',
          round,
          message: `Detected repeated finding set at round ${round}; halting auto-fix for human decision`,
        };
      }
      seenSignatures.add(sig);

      if (round >= cap) {
        return {
          allowContinue: false,
          status: 'max_iterations_exceeded',
          round,
          message: `Reached maxIterations=${cap}; escalating remaining ${actionable.length} findings to human review`,
        };
      }

      round++;
      return { allowContinue: true, status: 'continue', round, signature: sig };
    },
  };
}

// ============================================================================
// CLI Entrypoint (`validate` / `solve-orient`)
// ============================================================================

function main() {
  const args = process.argv.slice(2);
  const cmd = args[0];
  if (cmd === 'validate') {
    const file = args[1];
    if (!file) throw new Error(`Usage: node scripts/ir-core.mjs validate <file.ir.json>`);
    const ir = readJsonFile(file);
    const res = validateCircuitIr(ir);
    const digests = res.ok ? computeBlockDigests(ir) : null;
    console.log(JSON.stringify({ ...res, ...(digests ? { digests } : {}) }, null, 2));
    if (!res.ok) process.exitCode = 1;
    return;
  }
  if (cmd === 'solve-orient') {
    const getFlag = (k, def) => {
      const i = args.indexOf(`--${k}`);
      return i >= 0 ? args[i + 1] : def;
    };
    const pin = getFlag('pin', 'K#1');
    const targetSide = getFlag('target-side', 'top');
    const rot0Side = getFlag('rot0-side', 'left');
    const [pinName, pinNumber] = pin.split('#');
    const res = solveOrientation(
      { primary: { pin, side: targetSide } },
      [{ pinName, pinNumber: pinNumber || '1', side0: rot0Side }],
    );
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exitCode = 1;
    return;
  }
  throw new Error(`Usage: node scripts/ir-core.mjs <validate <file.ir.json> | solve-orient --pin K#1 --target-side top --rot0-side left>`);
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  try {
    main();
  } catch (err) {
    console.error(`IR_CORE_ERROR: ${err.message}`);
    process.exit(1);
  }
}
