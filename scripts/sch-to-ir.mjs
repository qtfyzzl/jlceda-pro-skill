#!/usr/bin/env node
/**
 * JLCEDA Pro Read-Only Schematic -> Circuit IR v1 Exporter (`sch2ir`)
 * - Bridges manual canvas edits back into the Single Source of Truth (`*.ir.json`)
 * - Generates `*.ir.lock.json` block digests for pre-compile canvas drift detection
 * - Zero canvas mutation (`origin: "user"` session safe)
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_PIN_GROUPS,
  VALID_SIDES,
  computeBlockDigests,
  inferSideFromOffset,
  validateCircuitIr,
} from './ir-core.mjs';
import { collectLiveSnapshot, parseCliArgs, readJsonFile } from './lib/cli.mjs';

function cleanTemplateStr(v) {
  const s = String(v || '').trim();
  if (!s || s.startsWith('={')) return '';
  return s;
}

function sanitizePinName(name, num) {
  const raw = String(name || num || 'P').trim().replace(/[#.\s]+/g, '_');
  return raw || String(num);
}

function inferBlockRoleAndSignal(title) {
  const t = String(title || '').toUpperCase();
  if (/BUCK|DC-?DC|5V|开关|降压/.test(t)) return { role: 'buck_switching', signalClass: 'switching_node' };
  if (/SERVO|舵机|电机|MOTOR/.test(t)) return { role: 'actuator_drive', signalClass: 'power_high_di_dt' };
  if (/LDO|3V3|3\.3V|稳压/.test(t)) return { role: 'ldo_linear', signalClass: 'general' };
  if (/输入|电池|保护|VBAT|XT60/.test(t)) return { role: 'power_input', signalClass: 'power_high_di_dt' };
  if (/MCU|ESP32|STM32|主控/.test(t)) return { role: 'mcu_core', signalClass: 'clock_rf' };
  if (/ADC|采样|运放|模拟|AFE/.test(t)) return { role: 'analog_afe', signalClass: 'analog_sensitive' };
  if (/传感器|I2C|SENSOR|IMU/.test(t)) return { role: 'sensor_bus', signalClass: 'digital_bus' };
  if (/接口|USB|UART|CAN|排针/.test(t)) return { role: 'io_interface', signalClass: 'digital_bus' };
  return { role: 'general', signalClass: 'general' };
}

function inferComponentMeta(des, mpn, val, dnp) {
  const sig = `${des} ${mpn} ${val}`.toUpperCase();
  if (dnp) return { tier: 'T2', role: 'optional_dnp', signalClass: 'general' };
  if (/^F\d+/.test(des)) return { tier: 'T0', role: 'protection_fuse', signalClass: 'power_high_di_dt' };
  if (/^L\d+/.test(des)) return { tier: 'T0', role: 'inductor_power', signalClass: 'switching_node' };
  if (/SMBJ|SMAJ|TVS|PESD/.test(sig)) return { tier: 'T0', role: 'protection_tvs', signalClass: 'power_high_di_dt' };
  if (/^Q\d+/.test(des)) return { tier: 'T1', role: 'power_switch_mosfet', signalClass: 'power_high_di_dt' };
  if (/^LED\d+/.test(des)) return { tier: 'T1', role: 'indicator_led', signalClass: 'general' };
  if (/TPS54|CR3525|AMS1117|RT9013|ME6211/.test(sig)) return { tier: 'T0', role: 'regulator', signalClass: 'switching_node' };
  if (/ESP32|STM32/.test(sig)) return { tier: 'T0', role: 'mcu', signalClass: 'clock_rf' };
  if (/^C\d+/.test(des)) return { tier: 'T0', role: 'capacitor_decoupling_or_filter', signalClass: 'general' };
  if (/^R\d+/.test(des)) return { tier: 'T0', role: 'resistor', signalClass: 'general' };
  if (/^J\d+/.test(des)) return { tier: 'T0', role: 'connector', signalClass: 'general' };
  return { tier: 'T0', role: 'ic_or_module', signalClass: 'digital_bus' };
}

function classifyNet(netName) {
  const n = String(netName || '').toUpperCase();
  if (/^(A|D|P)?GND$/.test(n)) return 'ground';
  if (/^(VBAT|VIN|VBUS|V_SERVO|\+?\d+V\d*|\+\d+\.\d+V)$/.test(n) || /3V3|5V|12V|SERVO/.test(n)) return 'power';
  if (/SW|PH|BOOT/.test(n)) return 'switching';
  if (/ADC|VREF|VSENSE|FB|COMP/.test(n)) return 'analog_sensitive';
  if (/CLK|XTAL|RF/.test(n)) return 'clock_rf';
  if (/SDA|SCL|TX|RX|MOSI|MISO|PWM/.test(n)) return 'digital_bus';
  return 'signal';
}

export function snapshotToIr(snapshot) {
  const { proj, pageInfo, netlist, components = [], wires = [], rects = [], texts = [], pinGeoms = {} } = snapshot;
  const sheetW = Number(pageInfo?.titleBlockData?.Width?.value || 1655);
  const sheet = sheetW >= 1500 ? 'A3' : sheetW >= 1100 ? 'A4' : 'custom';

  // 1. Extract partition blocks from rectangles (ignore outer sheet frame covering >= 85% width)
  const uniqueBoxes = [];
  const seenBoxKeys = new Set();
  for (const r of rects) {
    if (!r.width || !r.height || r.width >= sheetW * 0.85) continue;
    const yTop = Math.abs(r.topLeftY);
    const yBot = yTop - r.height;
    const minX = Math.round(r.topLeftX);
    const maxX = Math.round(r.topLeftX + r.width);
    const minY = Math.round(Math.min(yBot, yTop));
    const maxY = Math.round(Math.max(yBot, yTop));
    const key = `${minX},${minY},${maxX},${maxY}`;
    if (seenBoxKeys.has(key)) continue;
    seenBoxKeys.add(key);
    uniqueBoxes.push({ minX, minY, maxX, maxY, area: (maxX - minX) * (maxY - minY) });
  }
  uniqueBoxes.sort((a, b) => b.minY - a.minY || a.minX - b.minX);

  const usedBlockIds = new Set();
  const blocks = uniqueBoxes.map((b) => {
    const insideTexts = texts
      .filter((t) => t.x >= b.minX - 5 && t.x <= b.maxX + 5 && t.y >= b.minY - 5 && t.y <= b.maxY + 5)
      .sort((t1, t2) => (Number(t2.fontSize) || 10) - (Number(t1.fontSize) || 10));
    const titleRaw = insideTexts[0]?.content ? String(insideTexts[0].content).split(/\r?\n/)[0].trim().slice(0, 40) : '';
    const title = titleRaw || `Block_${b.minX}_${b.minY}`;
    const normKey = titleRaw ? titleRaw.toLowerCase().replace(/\s+/g, ' ') : `${b.minX},${b.minY},${b.maxX},${b.maxY}`;
    const baseId = `blk_${crypto.createHash('sha256').update(normKey).digest('hex').slice(0, 8)}`;
    let blockId = baseId;
    let suffix = 2;
    while (usedBlockIds.has(blockId)) {
      blockId = `${baseId}_${suffix++}`;
    }
    usedBlockIds.add(blockId);
    const { role, signalClass } = inferBlockRoleAndSignal(title);
    return {
      id: blockId,
      title,
      role,
      signalClass,
      bbox: [b.minX, b.minY, b.maxX, b.maxY],
      _area: b.area,
    };
  });

  // 2. Index netlist & build UnionFind over 4N wires + netflags/netports + netlist IDs
  const nlByUid = netlist?.components || {};
  const nlByDes = new Map();
  for (const [uid, comp] of Object.entries(nlByUid)) {
    const des = comp?.props?.Designator;
    if (des) nlByDes.set(des, { uid, ...comp });
  }

  const ptKey = (x, y) => `${Math.round(x * 100) / 100},${Math.round(y * 100) / 100}`;
  const parent = new Map();
  const find = (k) => {
    if (!parent.has(k)) parent.set(k, k);
    let r = k;
    while (parent.get(r) !== r) r = parent.get(r);
    while (parent.get(k) !== r) {
      const p = parent.get(k);
      parent.set(k, r);
      k = p;
    }
    return r;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };

  const wireTouch = new Set();
  for (const w of wires) {
    const line = w.line || [];
    for (let i = 0; i + 3 < line.length; i += 4) {
      const k1 = ptKey(line[i], line[i + 1]);
      const k2 = ptKey(line[i + 2], line[i + 3]);
      wireTouch.add(k1);
      wireTouch.add(k2);
      union(k1, k2);
    }
  }

  const parts = components.filter((c) => c.componentType === 'part' && /^[A-Z]+[0-9]+$/i.test(c.designator || ''));
  const netFlags = components.filter((c) => c.componentType === 'netflag' || c.componentType === 'netport');

  const nlNetAnchor = new Map();
  for (const part of parts) {
    const uid = part.uniqueId || part.otherProperty?.['Unique ID'];
    const nlComp = (uid && nlByUid[uid]) || nlByDes.get(part.designator) || {};
    const pinMap = nlComp.pinInfoMap || {};
    for (const g of pinGeoms[part.primitiveId] || []) {
      const nlNet = pinMap[g.pinNumber]?.net;
      if (!nlNet) continue;
      const k = ptKey(g.x, g.y);
      if (!nlNetAnchor.has(nlNet)) nlNetAnchor.set(nlNet, k);
      else union(nlNetAnchor.get(nlNet), k);
    }
  }

  const clusterNames = new Map();
  const addName = (k, n) => {
    if (!n) return;
    const r = find(k);
    if (!clusterNames.has(r)) clusterNames.set(r, new Set());
    clusterNames.get(r).add(n);
  };
  for (const w of wires) {
    const line = w.line || [];
    if (w.net && line.length >= 2) addName(ptKey(line[0], line[1]), w.net);
  }
  for (const f of netFlags) addName(ptKey(f.x, f.y), f.net);

  // 3. Build components[], nets[], unconnectedPins[]
  const irComponents = [];
  const netPinsMap = new Map();
  const rawClusterPins = new Map();
  let needsFallbackBlock = false;

  for (const part of parts) {
    const uid = part.uniqueId || part.otherProperty?.['Unique ID'];
    const nlComp = (uid && nlByUid[uid]) || nlByDes.get(part.designator) || {};
    const props = { ...(part.otherProperty || {}), ...(nlComp.props || {}) };
    const mpn =
      cleanTemplateStr(props['Manufacturer Part']) ||
      cleanTemplateStr(part.name) ||
      cleanTemplateStr(props['LCSC Part Name']) ||
      part.designator;
    const val = cleanTemplateStr(props.Value);
    const lcsc = cleanTemplateStr(props['Supplier Part'] || part.supplierId || props.supplierId);
    const footprint = cleanTemplateStr(part.footprint?.name || props.Footprint);
    const dnp = /\bNC\b|\bDNP\b|不焊/i.test(`${val} ${props.Description || ''}`);

    // Smallest enclosing block
    const px = Number(part.x) || 0;
    const py = Number(part.y) || 0;
    const enclosing = blocks
      .filter((b) => px >= b.bbox[0] && px <= b.bbox[2] && py >= b.bbox[1] && py <= b.bbox[3])
      .sort((a, b) => a._area - b._area)[0];
    const blockId = enclosing ? enclosing.id : 'block_main';
    if (!enclosing) needsFallbackBlock = true;

    const geoms = pinGeoms[part.primitiveId] || [];
    const pinMap = nlComp.pinInfoMap || {};

    let orient = undefined;
    if (geoms.length > 0) {
      const g0 = geoms[0];
      const pName0 = sanitizePinName(g0.pinName || pinMap[g0.pinNumber]?.name, g0.pinNumber);
      const side = VALID_SIDES.has(g0.side) ? g0.side : inferSideFromOffset((g0.x || 0) - px, (g0.y || 0) - py);
      orient = { primary: { pin: `${pName0}#${g0.pinNumber}`, side } };
    }

    const meta = inferComponentMeta(part.designator, mpn, val, dnp);
    irComponents.push({
      designator: part.designator,
      blockId,
      ...(val ? { value: val } : {}),
      tier: meta.tier,
      ...(dnp ? { dnp: true } : {}),
      role: meta.role,
      signalClass: meta.signalClass,
      device: {
        mpn,
        ...(lcsc ? { lcsc } : {}),
        ...(footprint ? { footprint } : {}),
      },
      ...(orient ? { orient } : {}),
      pos: { x: px, y: py },
    });

    for (const g of geoms) {
      const nlPin = pinMap[g.pinNumber] || {};
      const pName = sanitizePinName(g.pinName || nlPin.name, g.pinNumber);
      const dualKey = `${part.designator}.${pName}#${g.pinNumber}`;
      const k = ptKey(g.x, g.y);
      const r = find(k);
      const explicit = [...(clusterNames.get(r) || [])][0];
      const nlNamed = nlPin.net && !nlPin.net.startsWith('$1N') ? nlPin.net : '';
      const resolvedName = explicit || nlNamed || nlPin.net || '';

      if (!rawClusterPins.has(r)) rawClusterPins.set(r, []);
      rawClusterPins.get(r).push({ dualKey, resolvedName, hasWire: wireTouch.has(k), hasNamedFlag: Boolean(explicit || nlNamed) });
    }
  }

  if (needsFallbackBlock || blocks.length === 0) {
    blocks.push({
      id: 'block_main',
      title: '主电路区',
      role: 'general',
      signalClass: 'general',
    });
  }

  const unconnectedPins = [];
  let autoIdx = 1;
  for (const [, items] of rawClusterPins) {
    if (items.length === 1 && !items[0].hasNamedFlag) {
      unconnectedPins.push(items[0].dualKey);
      continue;
    }
    const netName = items.find((x) => x.resolvedName && !x.resolvedName.startsWith('$1N'))?.resolvedName
      || items.find((x) => x.resolvedName)?.resolvedName
      || `AUTO_NET_${autoIdx++}`;
    if (!netPinsMap.has(netName)) netPinsMap.set(netName, new Set());
    for (const it of items) netPinsMap.get(netName).add(it.dualKey);
  }

  const cleanBlocks = blocks.map(({ _area, ...rest }) => rest);
  irComponents.sort((a, b) => a.designator.localeCompare(b.designator, undefined, { numeric: true }));

  const irNets = [...netPinsMap.entries()]
    .map(([name, pinSet]) => ({
      name,
      class: classifyNet(name),
      wireStyle: 'auto',
      pins: [...pinSet].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })),
    }))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

  unconnectedPins.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

  const ir = {
    irVersion: '1.0',
    stage: 'canonical',
    ssot: {
      primary: 'ir',
      driftPolicy: 'abort-unless-synced',
    },
    meta: {
      projectName: proj?.friendlyName || proj?.name || 'UntitledProject',
      ...(pageInfo?.parentSchematicName ? { schematicName: pageInfo.parentSchematicName } : {}),
      ...(pageInfo?.name ? { pageName: pageInfo.name } : {}),
      sheet,
    },
    pinGroups: DEFAULT_PIN_GROUPS,
    criticPolicy: {
      maxIterations: 3,
      haltOnCycle: true,
    },
    blocks: cleanBlocks,
    components: irComponents,
    nets: irNets,
    unconnectedPins,
  };

  const check = validateCircuitIr(ir);
  if (!check.ok) {
    throw new Error(`Exported IR failed self-validation: ${check.errors.join('; ')}`);
  }
  return ir;
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const snapshot = opts.snapshot ? readJsonFile(opts.snapshot) : collectLiveSnapshot(opts).snapshot;

  const ir = snapshotToIr(snapshot);
  const digests = computeBlockDigests(ir);

  if (opts.out) {
    fs.writeFileSync(opts.out, JSON.stringify(ir, null, 2), 'utf8');
  }
  if (opts.lock) {
    const lockPayload = {
      generatedAt: new Date().toISOString(),
      projectName: ir.meta.projectName,
      ...digests,
    };
    fs.writeFileSync(opts.lock, JSON.stringify(lockPayload, null, 2), 'utf8');
  }

  if (opts.out) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          projectName: ir.meta.projectName,
          blocks: ir.blocks.length,
          components: ir.components.length,
          nets: ir.nets.length,
          unconnectedPins: ir.unconnectedPins.length,
          sheetDigest: digests.sheetDigest,
          out: opts.out,
          ...(opts.lock ? { lock: opts.lock } : {}),
        },
        null,
        2,
      ),
    );
  } else {
    console.log(JSON.stringify(ir, null, 2));
  }
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  try {
    main();
  } catch (err) {
    console.error(`SCH2IR_ERROR: ${err.message}`);
    process.exit(1);
  }
}
