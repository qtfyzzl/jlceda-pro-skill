/**
 * Shared JLCEDA Pro CLI & Snapshot Acquisition Utilities
 * Centralizes argument parsing, BOM-safe JSON loading, PowerShell-safe CLI execution,
 * session selection, and read-only schematic snapshot collection.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_CLI_PATHS = [
  'C:/Program Files/lceda-pro/lceda-pro.exe',
  'C:/Program Files/easyeda-pro/easyeda-pro.exe',
];

export function parseCliArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      opts._.push(a);
      continue;
    }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      opts[key] = true;
    } else {
      opts[key] = next;
      i++;
    }
  }
  return opts;
}

export function readJsonFile(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
}

export function findCliExecutable(explicitPath) {
  if (explicitPath) return explicitPath;
  for (const p of DEFAULT_CLI_PATHS) {
    if (fs.existsSync(p)) return p;
  }
  return DEFAULT_CLI_PATHS[0];
}

/**
 * Invoke lceda-pro/easyeda-pro CLI safely on Windows PowerShell or direct execution.
 * Falls back to `| Out-String` on Windows when GUI binary stdout is dropped.
 */
export function runCli(cliPath, args, stdinCode = null, cliArgsObj = null) {
  let tmpFile = null;
  const finalArgs = [...args];
  try {
    if (stdinCode !== null) {
      const idx = finalArgs.indexOf('-');
      if (idx >= 0) {
        tmpFile = path.join(os.tmpdir(), `jlceda_cli_${process.pid}_${Date.now()}.js`);
        fs.writeFileSync(tmpFile, stdinCode, 'utf8');
        finalArgs[idx] = tmpFile.replace(/\\/g, '/');
      }
    }
    if (cliArgsObj !== null) {
      finalArgs.push('--args', JSON.stringify(cliArgsObj));
    }

    let raw = '';
    try {
      raw = execFileSync(cliPath, finalArgs, {
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
      });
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
    if (jsonStart < 0) {
      throw new Error(`CLI returned non-JSON output: ${trimmed.slice(0, 300)}`);
    }
    return JSON.parse(trimmed.slice(jsonStart));
  } finally {
    if (tmpFile && fs.existsSync(tmpFile)) {
      fs.unlinkSync(tmpFile);
    }
  }
}

export function pickCliSession(cliPath, explicitSessionId = null) {
  const sessRes = runCli(cliPath, ['session', 'list']);
  if (!sessRes.ok || !Array.isArray(sessRes.value) || sessRes.value.length === 0) {
    throw new Error(`No alive lceda-pro/easyeda-pro editor session found: ${JSON.stringify(sessRes)}`);
  }
  const picked = explicitSessionId
    ? sessRes.value.find((s) => s.sessionId === explicitSessionId)
    : sessRes.value.find((s) => s.origin === 'user') || sessRes.value[0];
  if (!picked) throw new Error(`Session not found: ${explicitSessionId}`);
  return picked;
}

/**
 * Shared read-only collector executed inside JLCEDA Pro CLI `invoke`.
 * Ensures an active schematic tab is ready in headless sessions before reading primitives.
 */
export const SNAPSHOT_COLLECTOR_JS = `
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
let pageInfo = await safeCall(eda.dmt_Schematic, 'getCurrentSchematicPageInfo');

if (!pageInfo && schs[0]?.page?.[0]?.uuid) {
  const tabId = await safeCall(eda.dmt_EditorControl, 'openDocument', schs[0].page[0].uuid);
  if (tabId) await safeCall(eda.dmt_EditorControl, 'waitForDocumentReady', tabId);
  await safeCall(eda.sch_Document, 'waitForAllDocsConsistent', { timeoutMs: 30000 });
  pageInfo = await safeCall(eda.dmt_Schematic, 'getCurrentSchematicPageInfo');
} else {
  await safeCall(eda.sch_Document, 'waitForAllDocsConsistent', { timeoutMs: 15000 });
}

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
  if (!c.footprint?.uuid && !c.footprint?.name && !c.otherProperty?.Footprint && proj && schName && pageName) {
    const det = await safeCall(eda.sch_SourcePrimitiveComponent, 'get', {
      projectId: proj.uuid,
      schematicName: schName,
      pageName,
      primitiveId: c.primitiveId,
    });
    const srcFp = det?.value?.properties?.Footprint || det?.value?.properties?.FootprintName;
    if (srcFp) {
      c.footprint = { ...(c.footprint || {}), uuid: srcFp };
    }
  }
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
  if (geomArr) {
    pinGeoms[c.primitiveId] = geomArr;
  } else {
    const fb = await safeCall(eda.sch_PrimitiveComponent, 'getAllPinsByPrimitiveId', c.primitiveId);
    if (Array.isArray(fb) && fb.length > 0) {
      pinGeoms[c.primitiveId] = fb.map((p) => ({
        pinId: p.primitiveId,
        pinNumber: p.pinNumber,
        pinName: p.pinName,
        x: p.x,
        y: p.y,
        side: p.side || 'unknown',
        length: p.pinLength || 0,
        direction: p.pinType || 'Undefined',
      }));
    }
  }
}

return { proj, schs, pageInfo, netlist, components, wires, rects, polys, texts, pinGeoms };
`;

export function collectLiveSnapshot(opts = {}) {
  const cliPath = findCliExecutable(opts.cli);
  const picked = pickCliSession(cliPath, opts.session);
  const invRes = runCli(cliPath, ['invoke', '--session', picked.sessionId, '--code-file', '-'], SNAPSHOT_COLLECTOR_JS);
  if (!invRes.ok || !invRes.value) {
    throw new Error(`CLI snapshot collection failed: ${JSON.stringify(invRes)}`);
  }
  return { cliPath, session: picked, snapshot: invRes.value };
}
