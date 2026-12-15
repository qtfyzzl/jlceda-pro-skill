#!/usr/bin/env node
/**
 * JLCEDA Pro Circuit IR v1 Phase-2 Deterministic Library & Geometry Resolver (`ir-resolve`)
 *
 * Responsibilities:
 *  1. Resolve draft components against JLCEDA libraries (Project Library FIRST to prevent
 *     "device updated" modal popups, then LCSC System / Personal library via `batchSearchDevices`
 *     and exact `searchByProperties` / `getByLcscIds`), strictly rejecting bare symbols without footprints.
 *  2. Fetch read-only `rot=0` symbol `bodyBBox`, `fullBBox`, and `pins` via `LIB_Symbol.getGeometry`
 *     (ZERO schematic canvas mutation!).
 *  3. Deterministically upgrade draft pin refs (`U1.VIN` -> `U1.VIN#1`, `U1.GND` -> merged power pins,
 *     ambiguous `NC` / multi-channel `IN+` -> hard `ERR_AMBIGUOUS_PIN`).
 *  4. Solve semantic `orient` into exact `solvedRotation ∈ {0, 90, 180, 270}` and precompute rotated
 *     `placedPins` & `rotatedBodyBBox` for Phase-3 layout/compiler.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
   applyRotationToSide,
  DEFAULT_PIN_GROUPS,
  VALID_SIDES,
  inferSideFromOffset,
  parsePinRef,
  resolvePinRef,
  rotateBBoxCCW,
  rotateOffsetCCW,
  solveOrientation,
  validateCircuitIr,
} from './ir-core.mjs';

const DEFAULT_CLI_PATHS = [
  'C:/Program Files/lceda-pro/lceda-pro.exe',
  'C:/Program Files/easyeda-pro/easyeda-pro.exe',
];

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
        tmpFile = path.join(os.tmpdir(), `jlceda_ir_resolve_${process.pid}_${Date.now()}.js`);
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
// Live Read-Only Library & Symbol Geometry Collector (Runs inside JLCEDA CLI)
// ============================================================================

const LIVE_RESOLVE_JS = `
const safeCall = async (obj, method, ...args) => {
  try {
    if (!obj || typeof obj[method] !== 'function') return null;
    return await obj[method](...args);
  } catch {
    return null;
  }
};

const reqs = (__CLI__ && __CLI__.args && __CLI__.args.requests) || [];
const sysLib = await safeCall(eda.lib_LibrariesList, 'getSystemLibraryUuid');
const personalLib = await safeCall(eda.lib_LibrariesList, 'getPersonalLibraryUuid');
const projItems = (await safeCall(eda.lib_Device, 'search', '', 'project', undefined, undefined, 200, 1)) || [];

const resolved = {};
const pendingBatch = [];

for (const r of reqs) {
  const lcscTarget = (r.lcsc || '').trim().toUpperCase();
  const mpnTarget = (r.mpn || '').trim().toUpperCase();

  // 1. Project library FIRST (prevents modal update popups on already-placed devices)
  const projHit = projItems.find((it) => {
    const sup = String(it.supplierId || it.otherProperty?.['Supplier Part'] || '').toUpperCase();
    const mpn = String(it.manufacturerId || it.otherProperty?.['Manufacturer Part'] || it.name || '').toUpperCase();
    if (lcscTarget && sup === lcscTarget) return true;
    if (mpnTarget && mpn === mpnTarget) return true;
    return false;
  });

  if (projHit && (projHit.symbol?.uuid || projHit.symbolUuid) && (projHit.footprint?.uuid || projHit.footprintUuid)) {
    const symUuid = projHit.symbol?.uuid || projHit.symbolUuid;
    const geom = (await safeCall(eda.lib_Symbol, 'getGeometry', symUuid, 'project'))
      || (projHit.symbol?.libraryUuid ? await safeCall(eda.lib_Symbol, 'getGeometry', symUuid, projHit.symbol.libraryUuid) : null)
      || (sysLib ? await safeCall(eda.lib_Symbol, 'getGeometry', symUuid, sysLib) : null);
    if (geom && Array.isArray(geom.pins) && geom.pins.length > 0) {
      resolved[r.designator] = {
        source: 'project',
        deviceUuid: projHit.uuid,
        libraryUuid: projHit.libraryUuid || 'project',
        mpn: projHit.manufacturerId || projHit.otherProperty?.['Manufacturer Part'] || projHit.name,
        lcsc: projHit.supplierId || projHit.otherProperty?.['Supplier Part'] || '',
        footprint: projHit.footprint?.name || projHit.footprintName || '',
        footprintUuid: projHit.footprint?.uuid || projHit.footprintUuid,
        symbolUuid: symUuid,
        partClass: projHit.otherProperty?.['JLCPCB Part Class'] || '',
        geom,
      };
      continue;
    }
  }

  pendingBatch.push(r);
}

// 2. Batch search LCSC system library for remaining components
if (pendingBatch.length > 0) {
  const queryMap = new Map();
  for (const r of pendingBatch) {
    const wd = [r.lcsc, r.mpn, r.query, r.value, r.footprint].filter(Boolean).join(' ').trim();
    if (wd) queryMap.set(r.designator, wd);
  }
  const uniqueWds = [...new Set(queryMap.values())];
  const groups = (await safeCall(eda.lib_Device, 'batchSearchDevices', {
    uid: 'lcsc',
    queries: uniqueWds.map((wd) => ({ wd, limit: 8 })),
  })) || [];
  const byWd = new Map(groups.map((g) => [g.wd, g.devices || []]));

  for (const r of pendingBatch) {
    const wd = queryMap.get(r.designator);
    let candidates = [...(byWd.get(wd) || [])];

    // Fallback search if composite wd was too strict and lcsc or mpn alone exists
    if (candidates.length === 0 && (r.lcsc || r.mpn)) {
      const fbWd = (r.lcsc || r.mpn).trim();
      const fbGroups = (await safeCall(eda.lib_Device, 'batchSearchDevices', {
        uid: 'lcsc',
        queries: [{ wd: fbWd, limit: 8 }],
      })) || [];
      candidates = fbGroups[0]?.devices || [];
    }

    // Personal library fallback if still empty
    if (candidates.length === 0 && personalLib && (r.mpn || r.query)) {
      const pHits = (await safeCall(eda.lib_Device, 'search', r.mpn || r.query, personalLib, undefined, undefined, 10, 1)) || [];
      for (const ph of pHits) {
        const sUuid = ph.symbol?.uuid || ph.symbolUuid;
        const fUuid = ph.footprint?.uuid || ph.footprintUuid;
        if (!sUuid || !fUuid) continue;
        const geom = await safeCall(eda.lib_Symbol, 'getGeometry', sUuid, personalLib);
        if (geom && Array.isArray(geom.pins) && geom.pins.length > 0) {
          resolved[r.designator] = {
            source: 'personal',
            deviceUuid: ph.uuid,
            libraryUuid: personalLib,
            mpn: ph.name,
            lcsc: ph.supplierId || '',
            footprint: ph.footprint?.name || ph.footprintName || '',
            footprintUuid: fUuid,
            symbolUuid: sUuid,
            partClass: '',
            geom,
          };
          break;
        }
      }
      if (resolved[r.designator]) continue;
    }

    // Deterministically score & pick best candidate with valid symbol + footprint
    const lcscReq = (r.lcsc || '').trim().toUpperCase();
    const mpnReq = (r.mpn || '').trim().toUpperCase();
    const fpReq = (r.footprint || '').trim().toUpperCase();

    const validCands = candidates.filter((d) => d.symbol?.uuid && d.footprint?.uuid);
    const exactFiltered = lcscReq
      ? validCands.filter((d) => String(d.attributes?.['Supplier Part'] || '').toUpperCase() === lcscReq)
      : validCands;

    const scored = exactFiltered.map((d, idx) => {
      let score = 100 - idx;
      const sup = String(d.attributes?.['Supplier Part'] || '').toUpperCase();
      const mpn = String(d.attributes?.['Manufacturer Part'] || d.displayTitle || '').toUpperCase();
      const fp = String(d.footprint?.displayTitle || d.attributes?.['Supplier Footprint'] || '').toUpperCase();
      const cls = String(d.attributes?.['JLCPCB Part Class'] || '');
      if (lcscReq && sup === lcscReq) score += 500;
      if (mpnReq && mpn === mpnReq) score += 200;
      else if (mpnReq && mpn.includes(mpnReq)) score += 80;
      if (fpReq && fp.includes(fpReq)) score += 100;
      if (/BASIC/i.test(cls)) score += 30; // Prefer JLCPCB Basic Part for BOM cost optimization
      return { d, score };
    }).sort((a, b) => b.score - a.score);

    for (const item of scored) {
      const d = item.d;
      const sLib = d.symbol.libraryUuid || sysLib;
      const geom = sLib ? await safeCall(eda.lib_Symbol, 'getGeometry', d.symbol.uuid, sLib) : null;
      if (geom && Array.isArray(geom.pins) && geom.pins.length > 0) {
        resolved[r.designator] = {
          source: 'lcsc',
          deviceUuid: d.uuid,
          libraryUuid: d.libraryUuid || sysLib,
          mpn: d.attributes?.['Manufacturer Part'] || d.displayTitle,
          lcsc: d.attributes?.['Supplier Part'] || '',
          footprint: d.footprint?.displayTitle || d.attributes?.['Supplier Footprint'] || '',
          footprintUuid: d.footprint.uuid,
          symbolUuid: d.symbol.uuid,
          partClass: d.attributes?.['JLCPCB Part Class'] || '',
          geom,
        };
        break;
      }
    }
  }
}

return { resolved };
`;

function sanitizePinName(name, num) {
  const raw = String(name || num || 'P').trim().replace(/[#.\s]+/g, '_');
  return raw || String(num);
}

/**
 * Pure deterministic compiler pass:
 * Upgrades a `draft` (or `canonical`) IR + resolved device/geometry dictionary into a `canonical` IR.
 */
export function resolveDraftIr(draftIr, resolvedCatalog) {
  const ir = structuredClone(draftIr);
  const warnings = [];
  const pinGroups = ir.pinGroups || DEFAULT_PIN_GROUPS;

  const compPinTables = new Map();

  // Pass 2A & 2B: Bind device + rot0 geometry + solve semantic orientation
  for (const comp of ir.components || []) {
    const entry = resolvedCatalog?.[comp.designator];
    if (!entry) {
      throw new Error(
        `ERR_DEVICE_UNRESOLVED: could not resolve component "${comp.designator}" (${JSON.stringify(comp.device || {})})`,
      );
    }
    if (!entry.footprintUuid && !entry.footprint) {
      throw new Error(`ERR_BARE_SYMBOL_NO_FOOTPRINT: "${comp.designator}" resolved without a valid footprint`);
    }
    if (!entry.geom || !Array.isArray(entry.geom.pins) || entry.geom.pins.length === 0) {
      throw new Error(`ERR_SYMBOL_GEOMETRY_MISSING: "${comp.designator}" has no readable symbol pin geometry`);
    }

    const rot0Pins = entry.geom.pins.map((p) => {
      const pinNumber = String(p.pinNumber);
      const pinName = sanitizePinName(p.pinName, pinNumber);
      const dx = Number(p.x) || 0;
      const dy = Number(p.y) || 0;
      const side0 = VALID_SIDES.has(p.side) ? p.side : inferSideFromOffset(dx, dy);
      return {
        pinNumber,
        pinName,
        dx,
        dy,
        side0,
        length: Number(p.length) || 0,
      };
    });
    compPinTables.set(comp.designator, rot0Pins);

    comp.device = {
      ...comp.device,
      mpn: entry.mpn || comp.device?.mpn || comp.designator,
      ...(entry.lcsc ? { lcsc: entry.lcsc } : {}),
      footprint: entry.footprint || comp.device?.footprint,
      ...(entry.deviceUuid ? { deviceUuid: entry.deviceUuid } : {}),
      ...(entry.libraryUuid ? { libraryUuid: entry.libraryUuid } : {}),
      ...(entry.symbolUuid ? { symbolUuid: entry.symbolUuid } : {}),
      ...(entry.footprintUuid ? { footprintUuid: entry.footprintUuid } : {}),
      ...(entry.partClass ? { partClass: entry.partClass } : {}),
      source: entry.source || 'offline',
    };

    // Upgrade orient pin refs to canonical NAME#NUM and solve deterministic rotation
    let solvedRotation = 0;
    let solvedMirror = false;
    if (comp.orient?.primary) {
      const canonPrimaryList = resolvePinRef(`${comp.designator}.${comp.orient.primary.pin}`, rot0Pins, {
        mergePowerPins: [],
        neverMergePins: ['NC', 'DNC'],
      });
      comp.orient.primary.pin = canonPrimaryList[0].slice(comp.designator.length + 1);

      if (comp.orient.secondary?.pin) {
        const canonSecList = resolvePinRef(`${comp.designator}.${comp.orient.secondary.pin}`, rot0Pins, {
          mergePowerPins: [],
          neverMergePins: ['NC', 'DNC'],
        });
        comp.orient.secondary.pin = canonSecList[0].slice(comp.designator.length + 1);
      }

      const solved = solveOrientation(comp.orient, rot0Pins);
      if (!solved.ok) {
        throw new Error(`${solved.code} on ${comp.designator}: ${solved.message}`);
      }
      solvedRotation = solved.rotation;
      solvedMirror = solved.mirror;
      if (solved.warning) warnings.push(`${comp.designator}: ${solved.warning}`);
    } else {
      const p0 = rot0Pins[0];
      comp.orient = {
        primary: { pin: `${p0.pinName}#${p0.pinNumber}`, side: p0.side0 },
      };
    }

    const placedPins = rot0Pins.map((p) => {
      const rotOff = rotateOffsetCCW(p.dx, p.dy, solvedRotation, solvedMirror);
      return {
        pinNumber: p.pinNumber,
        pinName: p.pinName,
        dx: rotOff.dx,
        dy: rotOff.dy,
        side: applyRotationToSide(p.side0, solvedRotation, solvedMirror),
        length: p.length,
      };
    });

    comp.geometry = {
      bodyBBox: rotateBBoxCCW(entry.geom.bodyBBox, solvedRotation, solvedMirror),
      fullBBox: rotateBBoxCCW(entry.geom.fullBBox, solvedRotation, solvedMirror),
      solvedRotation,
      solvedMirror,
      rot0Pins,
      placedPins,
    };

    // Upgrade placementHint.near if it references a draft pin on another component
    if (comp.placementHint?.near && comp.placementHint.near.includes('.')) {
      // Deferred until all compPinTables are populated (handled below)
    }
  }

  for (const comp of ir.components || []) {
    if (comp.placementHint?.near && comp.placementHint.near.includes('.')) {
      const parsed = parsePinRef(comp.placementHint.near, false);
      const targetPins = compPinTables.get(parsed.designator);
      if (targetPins) {
        const upgraded = resolvePinRef(comp.placementHint.near, targetPins, pinGroups);
        comp.placementHint.near = upgraded[0];
      }
    }
  }

  // Pass 2C: Upgrade all net pins and unconnectedPins to canonical NAME#NUM
  const accountedPinKeys = new Set();
  for (const net of ir.nets || []) {
    const expanded = [];
    for (const rawPin of net.pins || []) {
      const parsed = parsePinRef(rawPin, false);
      const table = compPinTables.get(parsed.designator);
      if (!table) {
        throw new Error(`ERR_UNKNOWN_COMPONENT: net "${net.name}" references unknown component "${parsed.designator}"`);
      }
      const canonRefs = resolvePinRef(rawPin, table, pinGroups);
      for (const cr of canonRefs) {
        expanded.push(cr);
        const cp = parsePinRef(cr, false);
        accountedPinKeys.add(`${cp.designator}#${cp.pinNumber}`);
      }
    }
    net.pins = [...new Set(expanded)];
  }

  const expandedUnconnected = [];
  for (const rawUp of ir.unconnectedPins || []) {
    const parsed = parsePinRef(rawUp, false);
    const table = compPinTables.get(parsed.designator);
    if (!table) {
      throw new Error(`ERR_UNKNOWN_COMPONENT: unconnectedPins references unknown component "${parsed.designator}"`);
    }
    // NC pins must NOT merge implicitly unless single or explicitly #NUM
    const canonRefs = resolvePinRef(rawUp, table, pinGroups);
    for (const cr of canonRefs) {
      expandedUnconnected.push(cr);
      const cp = parsePinRef(cr, false);
      accountedPinKeys.add(`${cp.designator}#${cp.pinNumber}`);
    }
  }
  ir.unconnectedPins = [...new Set(expandedUnconnected)];

  // Warn on undeclared open pins (and auto-register explicitly named NC/DNC pins into unconnectedPins)
  for (const [des, table] of compPinTables.entries()) {
    const undeclared = [];
    for (const p of table) {
      const key = `${des}#${p.pinNumber}`;
      if (accountedPinKeys.has(key)) continue;
      const dual = `${des}.${p.pinName}#${p.pinNumber}`;
      if (/^(NC|DNC)$/i.test(p.pinName)) {
        ir.unconnectedPins.push(dual);
        accountedPinKeys.add(key);
      } else {
        undeclared.push(dual);
      }
    }
    if (undeclared.length > 0) {
      warnings.push(`WARN_UNDECLARED_OPEN_PINS on ${des}: ${undeclared.join(', ')} not wired or listed in unconnectedPins`);
    }
  }

  ir.stage = 'canonical';
  const validation = validateCircuitIr(ir);
  if (!validation.ok) {
    throw new Error(`ERR_CANONICAL_VALIDATION: ${validation.errors.join('; ')}`);
  }

  return { ir, warnings };
}

function readJsonFile(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const inFile = opts.in || opts._[0];
  if (!inFile) {
    throw new Error(`Usage: node scripts/ir-resolve.mjs --in <draft.ir.json> [--out <canonical.ir.json>] [--catalog <offline-catalog.json>]`);
  }
  const draftIr = readJsonFile(inFile);

  let resolvedCatalog;
  if (opts.catalog) {
    resolvedCatalog = readJsonFile(opts.catalog);
  } else {
    const cliPath = findCliExecutable(opts.cli);
    const sessRes = runCli(cliPath, ['session', 'list']);
    if (!sessRes.ok || !Array.isArray(sessRes.value) || sessRes.value.length === 0) {
      throw new Error(`No alive lceda-pro/easyeda-pro editor session found`);
    }
    const picked = opts.session
      ? sessRes.value.find((s) => s.sessionId === opts.session)
      : sessRes.value.find((s) => s.origin === 'user') || sessRes.value[0];
    if (!picked) throw new Error(`Session not found: ${opts.session}`);

    const requests = (draftIr.components || []).map((c) => ({
      designator: c.designator,
      mpn: c.device?.mpn || '',
      lcsc: c.device?.lcsc || '',
      query: c.device?.query || '',
      footprint: c.device?.footprint || '',
      value: c.value || '',
    }));
    const invRes = runCli(
      cliPath,
      ['invoke', '--session', picked.sessionId, '--code-file', '-'],
      LIVE_RESOLVE_JS,
      { requests },
    );
    if (!invRes.ok || !invRes.value?.resolved) {
      throw new Error(`CLI library resolution failed: ${JSON.stringify(invRes)}`);
    }
    resolvedCatalog = invRes.value.resolved;
  }

  const { ir, warnings } = resolveDraftIr(draftIr, resolvedCatalog);
  if (opts.out) {
    fs.writeFileSync(opts.out, JSON.stringify(ir, null, 2), 'utf8');
    console.log(
      JSON.stringify(
        {
          ok: true,
          stage: ir.stage,
          resolvedComponents: ir.components.length,
          sources: ir.components.reduce((acc, c) => {
            const s = c.device.source || 'unknown';
            acc[s] = (acc[s] || 0) + 1;
            return acc;
          }, {}),
          warnings,
          out: opts.out,
        },
        null,
        2,
      ),
    );
  } else {
    console.log(JSON.stringify({ ok: true, warnings, ir }, null, 2));
  }
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  try {
    main();
  } catch (err) {
    console.error(`IR_RESOLVE_ERROR: ${err.message}`);
    process.exit(1);
  }
}
