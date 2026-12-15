#!/usr/bin/env node
/**
 * JLCEDA Pro Read-Only Electrical Audit & Analog Calculator
 * - Live mode: queries open JLCEDA Pro v4.1.70+ session via CLI (`session list` + `invoke`)
 *   using SCH_Netlist.getNetlist('JLCEDA'), SCH_SourcePin.getGeometry(), and canvas primitives.
 * - Offline mode (`calc`): deterministic calculations for LDO, Buck, Divider, I2C, LC damping, Crystal.
 */

import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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
    if (next === undefined || next.startsWith('--')) {
      opts[key] = true;
    } else {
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

/**
 * Invoke lceda-pro CLI safely on Windows PowerShell or direct execution.
 * Avoids PowerShell's empty-stdout quirk on GUI binaries by falling back to `| Out-String`.
 */
function runCli(cliPath, args, stdinCode = null) {
  let tmpFile = null;
  const finalArgs = [...args];
  try {
    if (stdinCode !== null) {
      const idx = finalArgs.indexOf('-');
      if (idx >= 0) {
        tmpFile = path.join(os.tmpdir(), `jlceda_audit_${process.pid}_${Date.now()}.js`);
        fs.writeFileSync(tmpFile, stdinCode, 'utf8');
        finalArgs[idx] = tmpFile.replace(/\\/g, '/');
      }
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
      const escapedArgs = finalArgs.map((s) => `'${String(s).replace(/'/g, "''")}'`).join(' ');
      const psCmd = `& '${cliPath.replace(/'/g, "''")}' ${escapedArgs} | Out-String`;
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

// ============================================================================
// Offline Analog / Power Calculators (`calc`)
// ============================================================================

function numOpt(opts, key, def) {
  if (opts[key] === undefined) return def;
  const n = Number(opts[key]);
  if (!Number.isFinite(n)) throw new Error(`Invalid number for --${key}: ${opts[key]}`);
  return n;
}

function runCalc(subcmd, opts) {
  switch (subcmd) {
    case 'ldo': {
      const vinMax = numOpt(opts, 'vin-max', 5.2);
      const vinMin = numOpt(opts, 'vin-min', 4.8);
      const vout = numOpt(opts, 'vout', 3.3);
      const iout = numOpt(opts, 'iout', 0.5);
      const iq = numOpt(opts, 'iq-ma', 5) / 1000;
      const rtheta = numOpt(opts, 'rtheta', 80);
      const ta = numOpt(opts, 'ta', 25);
      const tjMax = numOpt(opts, 'tjmax', 125);
      const vdrop = numOpt(opts, 'vdrop', 1.1);
      const headroom = vinMin - vout;
      const pdiss = (vinMax - vout) * iout + vinMax * iq;
      const tj = ta + pdiss * rtheta;
      return {
        calc: 'ldo',
        headroom_v: round(headroom, 3),
        dropout_v: vdrop,
        headroom_pass: headroom >= vdrop + 0.2,
        p_diss_w: round(pdiss, 3),
        t_j_c: round(tj, 1),
        thermal_limit_85pct_c: round(tjMax * 0.85, 1),
        thermal_pass: tj < tjMax * 0.85,
      };
    }
    case 'buck': {
      const vinMin = numOpt(opts, 'vin-min', 9);
      const vinNom = numOpt(opts, 'vin-nom', 11.1);
      const vinMax = numOpt(opts, 'vin-max', 12.6);
      const vout = numOpt(opts, 'vout', 5.0);
      const iout = numOpt(opts, 'iout', 2.0);
      const fsw = numOpt(opts, 'fsw-khz', 570) * 1000;
      const lUh = numOpt(opts, 'l-uh', 6.8);
      const isat = numOpt(opts, 'isat', 4.3);
      const idc = numOpt(opts, 'idc', 3.0);
      const eta = numOpt(opts, 'eff', 0.9);
      const lH = lUh * 1e-6;
      const dNom = vout / (eta * vinNom);
      const dMin = vout / (eta * vinMax);
      const dMax = vout / (eta * vinMin);
      const diL = ((vinMax - vout) * dMin) / (lH * fsw);
      const iPeak = iout + diL / 2;
      const iRms = Math.sqrt(iout * iout + (diL * diL) / 12);
      const iCinRms = iout * Math.sqrt(dNom * (1 - dNom));
      return {
        calc: 'buck',
        duty_cycle: { min: round(dMin, 4), nom: round(dNom, 4), max: round(dMax, 4) },
        t_on_min_ns_actual: round((dMin / fsw) * 1e9, 1),
        t_off_min_ns_actual: round(((1 - dMax) / fsw) * 1e9, 1),
        ripple_pp_a: round(diL, 3),
        ripple_ratio_pct: round((diL / iout) * 100, 1),
        i_peak_a: round(iPeak, 3),
        i_rms_a: round(iRms, 3),
        isat_req_125pct_a: round(1.25 * iPeak, 3),
        isat_pass: isat >= 1.25 * iPeak,
        idc_req_115pct_a: round(1.15 * iRms, 3),
        idc_pass: idc >= 1.15 * iRms,
        i_cin_rms_a: round(iCinRms, 3),
      };
    }
    case 'divider': {
      const vin = numOpt(opts, 'vin', 12.6);
      const rtop = numOpt(opts, 'rtop', 330000);
      const rbot = numOpt(opts, 'rbot', 47000);
      const tol = numOpt(opts, 'tol', 1.0) / 100;
      const vNom = (vin * rbot) / (rtop + rbot);
      const vMin = (vin * (rbot * (1 - tol))) / (rtop * (1 + tol) + rbot * (1 - tol));
      const vMax = (vin * (rbot * (1 + tol))) / (rtop * (1 - tol) + rbot * (1 + tol));
      const rTh = (rtop * rbot) / (rtop + rbot);
      const iqUa = (vin / (rtop + rbot)) * 1e6;
      return {
        calc: 'divider',
        v_nom_v: round(vNom, 4),
        v_min_v: round(vMin, 4),
        v_max_v: round(vMax, 4),
        r_thevenin_ohm: round(rTh, 1),
        quiescent_ua: round(iqUa, 2),
        needs_charge_bucket_cap: rTh > 10000,
      };
    }
    case 'i2c': {
      const vdd = numOpt(opts, 'vdd', 3.3);
      const cbusPf = numOpt(opts, 'cbus-pf', 120);
      const speedKhz = numOpt(opts, 'speed', 400);
      const volMax = numOpt(opts, 'vol-max', 0.4);
      const iolMinMa = numOpt(opts, 'iol-min', 3.0);
      const rpRaw = String(opts.rp ?? '4700').split(',').map((s) => Number(s.trim()));
      if (rpRaw.some((v) => !Number.isFinite(v) || v <= 0)) {
        throw new Error(`Invalid --rp value: ${opts.rp}`);
      }
      const rEq = 1 / rpRaw.reduce((acc, r) => acc + 1 / r, 0);
      const trNs = 0.8473 * rEq * (cbusPf * 1e-12) * 1e9;
      const trLimit = speedKhz >= 1000 ? 120 : speedKhz >= 400 ? 300 : 1000;
      const rpMin = (vdd - volMax) / (iolMinMa / 1000);
      const iSinkMa = ((vdd - volMax) / rEq) * 1000;
      return {
        calc: 'i2c',
        resistors_ohm: rpRaw,
        r_eq_ohm: round(rEq, 1),
        t_rise_ns: round(trNs, 1),
        t_rise_limit_ns: trLimit,
        rise_pass: trNs <= trLimit,
        r_min_ohm: round(rpMin, 1),
        sink_current_ma: round(iSinkMa, 2),
        sink_pass: rEq >= rpMin,
      };
    }
    case 'lc-damping': {
      const lUh = numOpt(opts, 'l-uh', 10);
      const cUf = numOpt(opts, 'c-uf', 10);
      const esrOhm = numOpt(opts, 'esr-mohm', 20) / 1000;
      const lH = lUh * 1e-6;
      const cF = cUf * 1e-6;
      const f0 = 1 / (2 * Math.PI * Math.sqrt(lH * cF));
      const z0 = Math.sqrt(lH / cF);
      const q = z0 / Math.max(esrOhm, 1e-4);
      const zeta = 1 / (2 * q);
      return {
        calc: 'lc-damping',
        f0_hz: round(f0, 1),
        z0_ohm: round(z0, 3),
        q_factor_unloaded: round(q, 2),
        damping_zeta: round(zeta, 3),
        peaking_risk: zeta < 0.5,
        middlebrook_cd_uf: round(4 * cUf, 2),
        middlebrook_rd_ohm: round(z0, 3),
      };
    }
    case 'crystal': {
      const clPf = numOpt(opts, 'cl-pf', 12);
      const cstrayPf = numOpt(opts, 'cstray-pf', 4);
      const cMatch = 2 * (clPf - cstrayPf);
      return {
        calc: 'crystal',
        c_load_pf: clPf,
        c_stray_pf: cstrayPf,
        c1_c2_recommended_pf: round(cMatch, 1),
        dielectric: 'C0G/NP0 mandatory',
      };
    }
    case 'pmos-loss': {
      const iLoad = numOpt(opts, 'i-load', 20);
      const rdsonMohm = numOpt(opts, 'rdson-mohm', 13.5);
      const hotMult = numOpt(opts, 'rdson-hot-mult', 1.5);
      const rtheta = numOpt(opts, 'rtheta', 50);
      const ta = numOpt(opts, 'ta', 25);
      const tjMax = numOpt(opts, 'tjmax', 150);
      const rdson25 = rdsonMohm / 1000;
      const rdsonHot = rdson25 * hotMult;
      const p25 = iLoad * iLoad * rdson25;
      const pHot = iLoad * iLoad * rdsonHot;
      const vDrop25Mv = iLoad * rdson25 * 1000;
      const vDropHotMv = iLoad * rdsonHot * 1000;
      const tj25 = ta + p25 * rtheta;
      const tjHot = ta + pHot * rtheta;
      const limit85 = tjMax * 0.85;
      return {
        calc: 'pmos-loss',
        i_load_a: iLoad,
        rdson_25c_mohm: rdsonMohm,
        rdson_hot_mohm: round(rdsonHot * 1000, 2),
        p_loss_25c_w: round(p25, 3),
        p_loss_hot_w: round(pHot, 3),
        v_drop_25c_mv: round(vDrop25Mv, 1),
        v_drop_hot_mv: round(vDropHotMv, 1),
        t_j_25c_est_c: round(tj25, 1),
        t_j_hot_est_c: round(tjHot, 1),
        thermal_limit_85pct_c: round(limit85, 1),
        thermal_pass_25c: tj25 < limit85,
        thermal_pass_hot: tjHot < limit85,
      };
    }
    default:
      throw new Error(`Unknown calc subcommand: ${subcmd}. Supported: ldo, buck, divider, i2c, lc-damping, crystal, pmos-loss`);
  }
}

function round(val, digits) {
  const p = 10 ** digits;
  return Math.round(val * p) / p;
}

// ============================================================================
// Live Schematic Snapshot Acquisition
// ============================================================================

const INVOKE_COLLECTOR_JS = `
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

return { proj, pageInfo, netlist, components, wires, rects, polys, texts, pinGeoms };
`;

// ============================================================================
// Parsing & Graph Helpers
// ============================================================================

function parseOhms(str) {
  if (!str) return null;
  const s = String(str).replace(/\(NC\)|NC|DNP/gi, '').trim();
  const m = s.match(/([\d.]+)\s*([kKmM]?)\s*(Ω|ohm|R)?/);
  if (!m) return null;
  const num = Number(m[1]);
  if (!Number.isFinite(num)) return null;
  const mult = m[2] === 'k' || m[2] === 'K' ? 1e3 : m[2] === 'M' ? 1e6 : m[2] === 'm' ? 1e-3 : 1;
  return num * mult;
}

function parseVoltageRating(props) {
  const candidates = [props['Voltage Rating'], props.Description, props['LCSC Part Name']];
  for (const c of candidates) {
    if (!c) continue;
    const m = String(c).match(/额定电压[:：]?\s*([\d.]+)\s*V|\b([\d.]+)\s*V\b/i);
    if (m) return Number(m[1] || m[2]);
  }
  return null;
}

function inferRailVoltage(netName) {
  if (!netName) return null;
  const n = netName.toUpperCase();
  if (n === 'VBAT' || n.includes('3S')) return 12.6;
  if (n.includes('SERVO')) return 6.4;
  if (n.includes('24V')) return 24;
  if (n.includes('12V')) return 12;
  if (n.includes('5V')) return 5.0;
  if (n.includes('3V3') || n.includes('3.3V')) return 3.3;
  if (n.includes('1V8') || n.includes('1.8V')) return 1.8;
  return null;
}

function isGndNet(netName) {
  return /^(A|D|P)?GND$/i.test(String(netName || '').trim());
}

function isPositiveRail(netName) {
  return inferRailVoltage(netName) !== null;
}

function ptKey(x, y) {
  return `${Math.round(x * 100) / 100},${Math.round(y * 100) / 100}`;
}

function distPtToSegment(px, py, s) {
  const dx = s.x2 - s.x1;
  const dy = s.y2 - s.y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(px - s.x1, py - s.y1);
  let t = ((px - s.x1) * dx + (py - s.y1) * dy) / lenSq;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (s.x1 + t * dx), py - (s.y1 + t * dy));
}

function isStrictInteriorPointOnOrthogonalSeg(px, py, s) {
  if (s.y1 === s.y2 && py === s.y1) {
    const minX = Math.min(s.x1, s.x2);
    const maxX = Math.max(s.x1, s.x2);
    return px > minX && px < maxX;
  }
  if (s.x1 === s.x2 && px === s.x1) {
    const minY = Math.min(s.y1, s.y2);
    const maxY = Math.max(s.y1, s.y2);
    return py > minY && py < maxY;
  }
  return false;
}

class UnionFind {
  constructor() {
    this.parent = new Map();
  }
  find(k) {
    if (!this.parent.has(k)) this.parent.set(k, k);
    let r = k;
    while (this.parent.get(r) !== r) r = this.parent.get(r);
    while (this.parent.get(k) !== r) {
      const p = this.parent.get(k);
      this.parent.set(k, r);
      k = p;
    }
    return r;
  }
  union(a, b) {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent.set(ra, rb);
  }
}

// ============================================================================
// 11-Point Electrical, Layout & Power-Strategy Audit Engine
// ============================================================================

const VERIFICATION_BOUNDARY = {
  verifiedLocally: [
    '原理图 4N 导线端点连通性、引脚悬空/Near-Miss 与未拆分 T 型节点 (E01–E02)',
    '网络标签/端口落位、多网短路与孤立网络名核查 (E03)',
    '基于真实引脚坐标与 pinInfoMap 的单向 TVS/LED/电解电容极性核查 (E04)',
    'MLCC 直流偏压耐压降额、C0G/NP0、I2C 上拉、SAR ADC 戴维南内阻、脏键与封装绑定 (E05–E09)',
    '标题栏禁区与页内 NetPort 版面规范 (E10)',
    '双稳压源同轨短接、防呆大电流口 P-MOS 热瓶颈、AMS1117 纯 MLCC ESR 与多级保险丝策略 (E11)',
  ],
  mustVerifyInClient: [
    '嘉立创 EDA 客户端原生 DRC / ERC（含自定义规则、差分对与阻抗约束）',
    'PCB 真实铺铜填充、孤岛死铜、大电流过孔载流与回流路径连续性',
    '3D 结构干涉、接插件机械方向与封装实物焊盘/丝印公差',
    '实际温升测试、上电时序示波器验证与 EMC/EMI 实测',
  ],
};

function ruleWeight(code, severity) {
  if (severity === 'ERROR') return 15;
  if (severity === 'WARN') {
    return code === 'E09' || code === 'E10' ? 2 : 5;
  }
  return 0;
}

function defaultFix(code, severity, target, message) {
  if (severity === 'INFO') return '无需强制修改，按需复核确认即可';
  switch (code) {
    case 'E01':
      return `检查 ${target} 引脚坐标（使用 SCH_SourcePin.getGeometry()），将导线端点精确落到引脚端头或明确标为 NC`;
    case 'E02':
      return `在交点/引脚处将长导线拆分为两段共享端点的正交线段，确保形成有效电气 T 型节点`;
    case 'E03':
      return `检查 ${target} 处网络符号/端口位置与命名，确保落在导线端点且同一连通图只绑定唯一网络名`;
    case 'E04':
      return `核实 ${target} 引脚 K/A 或 +/- 真实网表连接并翻转器件方向（切勿仅凭 rotation 角度判断）`;
    case 'E05':
      if (/MLCC/.test(message)) return `将 ${target} 替换为额定耐压 ≥ 2×–3× 电源轨电压的 X7R/X5R 电容（如 5V 轨选 16V/25V）`;
      if (/C0G|NP0/.test(message)) return `将 ${target} 替换为 C0G/NP0 Ⅰ类陶瓷电容`;
      if (/板载 3\.3V LDO/.test(message)) return `确认 ${target} 是否自带板载 LDO：若是则改喂 +5V 或绕过 LDO 接其 3VO 引脚`;
      return `在 ${target} 供电脚就近补足 100nF + 10uF 退耦电容或改由独立稳压轨供电`;
    case 'E06':
      return `在电源入口最前端（TVS 之前）串联按总峰值选型的保险丝/PTC，并按接口防呆情况评估防反接`;
    case 'E07':
      return `在 ${target} 预留一组上拉电阻焊盘（多模块时可先标 NC），并用 calc i2c 核实并联等效阻值 ≥ 1.2kΩ 且 t_r 达标`;
    case 'E08':
      return `在 ${target} 紧邻 ADC 引脚对地并联 10nF–100nF 电荷池电容（或调小分压阻值使 R_th ≤ 10kΩ）`;
    case 'E09':
      if (/Footprint/.test(message)) return `通过标准器件库重新绑定 ${target} 的有效 Footprint 封装，严禁放置裸符号`;
      return `通过 sch_PrimitiveComponent.get + modify 清理 ${target} 带多余双引号的脏属性键，保留原 supplierId 与 Value`;
    case 'E10':
      return `将 ${target} 移出右下角标题栏安全区（A3 保持 Y ≥ 210，避开 X ≥ 940, Y < 205）`;
    case 'E11':
      if (/多稳压源/.test(message)) return `断开 ${target} 上多余的稳压器输出（如将开发板 3V3 隔离为独立网络 U1_3V3），保证单轨单源`;
      if (/P-MOS/.test(message)) return `运行 calc pmos-loss 核算温升；防呆口(XT60)建议裁剪主路单管 P-MOS，或将其移至低电流逻辑支路/改用理想二极管控制器`;
      if (/准 LDO/.test(message)) return `将 ${target} 换为 MLCC-stable CMOS LDO（如 RT9013/ME6211/TLV757P），或在输出端并联 22–47uF 钽/铝电解电容`;
      if (/小电流标识/.test(message)) return `核对 ${target} 装机实配 20–30A 汽车插片保险丝，并修正原理图 Value/封装标注防装错`;
      return `按 T0/T1/T2 策略精简冗余分支 PTC（保留 T0 主保险丝，避免挤占下游 LDO Dropout 裕量）`;
    default:
      return `复核 ${target} 对应连线与参数配置`;
  }
}

function auditSnapshot(data, gateOpts = {}) {
  const findings = [];
  const push = (code, severity, target, message, detail = null, fix = null) => {
    findings.push({
      code,
      severity,
      weight: ruleWeight(code, severity),
      target,
      message,
      fix: fix || defaultFix(code, severity, target, message),
      ...(detail ? { detail } : {}),
    });
  };

  const { proj, pageInfo, netlist, components, wires, rects, polys, texts, pinGeoms } = data;
  const parts = components.filter((c) => c.componentType === 'part');
  const netFlags = components.filter((c) => c.componentType === 'netflag');
  const netPorts = components.filter((c) => c.componentType === 'netport');

  // Index netlist props by Unique ID or Designator
  const nlByUid = netlist?.components || {};
  const nlByDes = new Map();
  for (const [uid, comp] of Object.entries(nlByUid)) {
    const des = comp?.props?.Designator;
    if (des) nlByDes.set(des, { uid, ...comp });
  }

  // Parse 4N wire segments & build UnionFind over wire vertices + netflag/netport + pins
  const segs = [];
  const uf = new UnionFind();
  const wireVertSet = new Set();

  for (const w of wires) {
    const line = w.line || [];
    for (let i = 0; i + 3 < line.length; i += 4) {
      const s = { id: w.primitiveId, net: w.net || '', x1: line[i], y1: line[i + 1], x2: line[i + 2], y2: line[i + 3] };
      segs.push(s);
      const k1 = ptKey(s.x1, s.y1);
      const k2 = ptKey(s.x2, s.y2);
      wireVertSet.add(k1);
      wireVertSet.add(k2);
      uf.union(k1, k2);
    }
  }

  // Pre-union pins sharing exact official netlist net IDs (including $1N... and named nets)
  const nlNetAnchor = new Map();
  for (const part of parts) {
    const uid = part.uniqueId || part.otherProperty?.['Unique ID'];
    const nlComp = (uid && nlByUid[uid]) || nlByDes.get(part.designator) || {};
    const geomList = pinGeoms?.[part.primitiveId] || [];
    const pinMap = nlComp.pinInfoMap || {};
    for (const g of geomList) {
      const nlNet = pinMap[g.pinNumber]?.net;
      if (!nlNet) continue;
      const k = ptKey(g.x, g.y);
      if (!nlNetAnchor.has(nlNet)) nlNetAnchor.set(nlNet, k);
      else uf.union(nlNetAnchor.get(nlNet), k);
    }
  }

  // Cluster metadata: track flags, ports, named wires, pins
  const clusterNets = new Map();
  const addClusterLabel = (pt, labelObj) => {
    const r = uf.find(pt);
    if (!clusterNets.has(r)) clusterNets.set(r, { flags: new Set(), ports: new Set(), wireNets: new Set(), pins: [] });
    const entry = clusterNets.get(r);
    if (labelObj.flagNet) entry.flags.add(labelObj.flagNet);
    if (labelObj.portNet) entry.ports.add(labelObj.portNet);
    if (labelObj.wireNet) entry.wireNets.add(labelObj.wireNet);
    if (labelObj.pin) entry.pins.push(labelObj.pin);
  };

  for (const s of segs) {
    if (s.net) addClusterLabel(ptKey(s.x1, s.y1), { wireNet: s.net });
  }
  for (const f of netFlags) {
    addClusterLabel(ptKey(f.x, f.y), { flagNet: f.net });
  }
  for (const p of netPorts) {
    addClusterLabel(ptKey(p.x, p.y), { portNet: p.net });
  }

  // Resolve every part's pins with geometry + netlist + wire-graph resolved net
  const resolvedParts = [];
  const netToPins = new Map();
  const allPinRecords = [];

  for (const part of parts) {
    const uid = part.uniqueId || part.otherProperty?.['Unique ID'];
    const nlComp = (uid && nlByUid[uid]) || nlByDes.get(part.designator) || {};
    const props = { ...(part.otherProperty || {}), ...(nlComp.props || {}) };
    const footprintName = part.footprint?.name || '';
    const hasFootprint = Boolean(props.Footprint || part.footprint?.uuid || footprintName);
    const geomList = pinGeoms?.[part.primitiveId] || [];
    const pinMap = nlComp.pinInfoMap || {};

    const pins = geomList.map((g) => {
      const k = ptKey(g.x, g.y);
      const nlPin = pinMap[g.pinNumber] || {};
      const r = uf.find(k);
      const cMeta = clusterNets.get(r);
      const explicitNames = cMeta
        ? [...new Set([...cMeta.flags, ...cMeta.ports, ...cMeta.wireNets])].filter(Boolean)
        : [];
      const nlNet = nlPin.net && !nlPin.net.startsWith('$1N') ? nlPin.net : '';
      const resolvedNet = explicitNames[0] || nlNet || nlPin.net || `CLUSTER_${r}`;
      const isNamed = Boolean(explicitNames[0] || nlNet);
      const rec = {
        designator: part.designator || '?',
        primitiveId: part.primitiveId,
        pinNumber: g.pinNumber,
        pinName: g.pinName || nlPin.name || '',
        x: g.x,
        y: g.y,
        side: g.side,
        direction: g.direction,
        rawNet: nlPin.net || '',
        resolvedNet,
        isNamed,
        hasWireTouch: wireVertSet.has(k),
        clusterRoot: r,
      };
      addClusterLabel(k, { pin: rec });
      if (!netToPins.has(resolvedNet)) netToPins.set(resolvedNet, []);
      netToPins.get(resolvedNet).push(rec);
      allPinRecords.push(rec);
      return rec;
    });

    resolvedParts.push({
      designator: part.designator || '?',
      primitiveId: part.primitiveId,
      name: props['Manufacturer Part'] || part.name || props.Value || '',
      footprintName,
      hasFootprint,
      props,
      x: part.x,
      y: part.y,
      rotation: part.rotation,
      pins,
    });
  }

  const siblingPinCoords = new Set();
  const buildSiblingSet = (part) => {
    siblingPinCoords.clear();
    for (const p of part.pins) siblingPinCoords.add(ptKey(p.x, p.y));
  };

  // [E01] Pin connectivity & near-miss check
  for (const part of resolvedParts) {
    const isPassive = /^(R|C|L|D|LED|F)\d+/i.test(part.designator);
    const isSwitch = /^SW\d+/i.test(part.designator);
    buildSiblingSet(part);
    for (const pin of part.pins) {
      const cMeta = clusterNets.get(pin.clusterRoot);
      const pinCountInCluster = cMeta ? cMeta.pins.length : 1;
      const flagCountInCluster = cMeta ? cMeta.flags.size + cMeta.ports.size : 0;
      const trulyIsolated = !pin.hasWireTouch && pinCountInCluster <= 1 && flagCountInCluster === 0;

      if (trulyIsolated) {
        let minDist = Infinity;
        for (const s of segs) {
          if (!isPassive && (siblingPinCoords.has(ptKey(s.x1, s.y1)) || siblingPinCoords.has(ptKey(s.x2, s.y2)))) {
            continue;
          }
          const d = distPtToSegment(pin.x, pin.y, s);
          if (d < minDist) minDist = d;
        }
        for (const fp of [...netFlags, ...netPorts]) {
          const d = Math.hypot(pin.x - fp.x, pin.y - fp.y);
          if (d < minDist) minDist = d;
        }

        if (((isPassive && minDist > 0 && minDist <= 25) || (!isPassive && minDist > 0 && minDist <= 5)) && !isSwitch) {
          push(
            'E01',
            'ERROR',
            `${part.designator}.${pin.pinNumber}(${pin.pinName})`,
            `疑似封装旋转或导线微偏导致的悬空断线（距最近导线/网络符仅 ${round(minDist, 1)} 单位）`,
            { pinXY: [pin.x, pin.y], nearestDist: round(minDist, 1) },
          );
        } else if (isPassive) {
          push('E01', 'ERROR', `${part.designator}.${pin.pinNumber}(${pin.pinName})`, '无源器件引脚完全悬空未接入电路');
        } else if (/^(VIN|VCC|VDD|GND|3V3|5V|OUT|IN|EN|BOOT|PH|SW|COMP|SS|VSENSE|FB|SDA|SCL)$/i.test(pin.pinName)) {
          push('E01', 'WARN', `${part.designator}.${pin.pinNumber}(${pin.pinName})`, '关键电源/控制/总线引脚未连接');
        }
      } else if (isPassive && !pin.isNamed && pinCountInCluster <= 1 && flagCountInCluster === 0) {
        push('E01', 'ERROR', `${part.designator}.${pin.pinNumber}(${pin.pinName})`, '引脚仅连出死线头（未连接到任何其他器件或网络标签）');
      }
    }
  }

  // [E02] Wire 4N T-touch & pass-through check
  for (const sA of segs) {
    for (const [px, py] of [[sA.x1, sA.y1], [sA.x2, sA.y2]]) {
      for (const sB of segs) {
        if (sA.id === sB.id) continue;
        if (isStrictInteriorPointOnOrthogonalSeg(px, py, sB)) {
          push('E02', 'ERROR', `Wire@${px},${py}`, `导线端点落在另一线段中间（未拆分 T 型节点，电气可能不连通）`);
        }
      }
    }
  }
  for (const pin of allPinRecords) {
    for (const s of segs) {
      if (isStrictInteriorPointOnOrthogonalSeg(pin.x, pin.y, s) && !wireVertSet.has(ptKey(pin.x, pin.y))) {
        push('E02', 'WARN', `${pin.designator}.${pin.pinNumber}`, `导线从引脚坐标 (${pin.x},${pin.y}) 直接穿过而未打断点，请核实连通性`);
      }
    }
  }

  // [E03] Multi-net short & orphan netflag/netport
  const flagPortCountByName = new Map();
  for (const fp of [...netFlags, ...netPorts]) {
    const r = uf.find(ptKey(fp.x, fp.y));
    if (!wireVertSet.has(ptKey(fp.x, fp.y)) && !(clusterNets.get(r)?.pins?.length > 0)) {
      push('E03', 'ERROR', `${fp.componentType}:${fp.net}@(${fp.x},${fp.y})`, '网络符号/端口未落在任何导线端点或引脚上');
    }
    flagPortCountByName.set(fp.net, (flagPortCountByName.get(fp.net) || 0) + 1);
  }
  for (const [root, meta] of clusterNets) {
    const combined = [...new Set([...meta.flags, ...meta.ports, ...meta.wireNets])];
    if (combined.length > 1) {
      push('E03', 'ERROR', `Cluster:${root}`, `同一连通线段混合绑定了多个不同网络名: ${combined.join(', ')}`);
    }
  }
  for (const [netName, count] of flagPortCountByName) {
    if (count === 1 && !isGndNet(netName)) {
      push('E03', 'WARN', netName, `全局网络符号/端口 "${netName}" 在全页仅出现 1 次（确认是否存在孤立网络或拼写笔误）`);
    }
  }

  // [E04] True-pin polarity check (TVS, LED, Electrolytic)
  for (const part of resolvedParts) {
    const isTvs = /TVS/i.test(part.props.Type || '') || /SMBJ|SMAJ|SMF|PESD/i.test(part.name);
    if (isTvs && part.pins.length >= 2) {
      const pCat = part.pins.find((p) => /^(K|C|CAT|CATHODE)$/i.test(p.pinName));
      const pAno = part.pins.find((p) => /^(A|ANO|ANODE)$/i.test(p.pinName));
      if (pCat && pAno) {
        if (isPositiveRail(pAno.resolvedNet) && isGndNet(pCat.resolvedNet)) {
          push('E04', 'ERROR', part.designator, `单向 TVS 极性反接！阳极(${pAno.pinName})接正电源 ${pAno.resolvedNet}，阴极(${pCat.pinName})接 ${pCat.resolvedNet}`);
        } else if (isPositiveRail(pCat.resolvedNet) && isGndNet(pAno.resolvedNet)) {
          push('E04', 'INFO', part.designator, `单向 TVS 极性核对正确：阴极(${pCat.pinName})→${pCat.resolvedNet}，阳极(${pAno.pinName})→${pAno.resolvedNet}`);
        }
      }
    }

    if (/^LED/i.test(part.designator) && part.pins.length === 2) {
      const pCat = part.pins.find((p) => /^(K|C)$/i.test(p.pinName));
      const pAno = part.pins.find((p) => /^A$/i.test(p.pinName));
      if (pCat && pAno && isGndNet(pAno.resolvedNet) && isPositiveRail(pCat.resolvedNet)) {
        push('E04', 'ERROR', part.designator, `LED 极性反接：阳极(A)接地，阴极(K)接正电轨 ${pCat.resolvedNet}`);
      }
    }

    const isElec = /2200uF|1000uF|470uF|cap-th|电解/i.test(`${part.name} ${part.footprintName} ${part.props.Footprint || ''} ${part.props.Description || ''}`);
    if (isElec && part.pins.length === 2) {
      const pPos = part.pins.find((p) => p.pinName === '+');
      const pNeg = part.pins.find((p) => p.pinName === '-');
      if (pPos && pNeg && isGndNet(pPos.resolvedNet) && isPositiveRail(pNeg.resolvedNet)) {
        push('E04', 'ERROR', part.designator, `有极性电解电容反接！正极(+)接 ${pPos.resolvedNet}，负极(-)接 ${pNeg.resolvedNet}`);
      } else if (!pPos || !pNeg) {
        push('E04', 'INFO', part.designator, `电解电容引脚名均为数字(${part.pins.map((p) => p.pinNumber).join('/')})，请对照封装丝印 '+' 脚确认焊盘极性`);
      }
    }
  }

  // [E05] Power integrity: MLCC DC-bias derating, C0G for analog/COMP/XTAL, LDO module dropout & DevKit load
  for (const part of resolvedParts) {
    if (!/^C\d+/i.test(part.designator)) continue;
    const diel = String(part.props['Temperature Coefficient'] || part.props.Description || '');
    const isClass2 = /X5R|X7R|Y5V/i.test(diel);
    const vRated = parseVoltageRating(part.props);
    const railVoltages = part.pins.map((p) => inferRailVoltage(p.resolvedNet)).filter((v) => v !== null);
    const maxRail = railVoltages.length ? Math.max(...railVoltages) : null;

    if (isClass2 && vRated && maxRail && (vRated < 2 * maxRail || (/X5R|Y5V/i.test(diel) && vRated <= 2 * maxRail))) {
      push(
        'E05',
        'WARN',
        part.designator,
        `MLCC(${diel}) 耐压裕量不足：额定 ${vRated}V 挂在 ${maxRail}V 电源轨（推荐 ≥ 2×~3× 降额），直流偏压下实际容值可能仅剩 30–60%`,
      );
    }

    const onSensitivePin = part.pins.some((p) => {
      const peers = netToPins.get(p.resolvedNet) || [];
      return peers.some((peer) => /^(COMP|XTAL|OSC|XI|XO|VREF|FB|VSENSE)$/i.test(peer.pinName));
    });
    if (isClass2 && onSensitivePin) {
      push('E05', 'WARN', part.designator, `模拟补偿/晶振/基准节点电容使用了 ${diel} Ⅱ类陶瓷，建议改用 C0G/NP0 Ⅰ类陶瓷以防温漂与失真`);
    }
  }

  // Module onboard LDO dropout check & MCU decoupling
  for (const part of resolvedParts) {
    const model = `${part.name} ${part.props.Description || ''}`.toUpperCase();
    if (/BNO055|GY-?302|BH1750|SGP30/.test(model)) {
      const vinPin = part.pins.find((p) => /^(VIN|VCC|VDD)$/i.test(p.pinName));
      if (vinPin && inferRailVoltage(vinPin.resolvedNet) === 3.3) {
        push('E05', 'WARN', part.designator, `模块(${part.name}) 的 ${vinPin.pinName} 接在了 ${vinPin.resolvedNet}：若模块板载 3.3V LDO，经压降后芯片实际仅约 2.3–3.0V 易导致随机掉线`);
      }
    }
    if (/ESP32|STM32|PICO/i.test(model)) {
      const supplyRails = [...new Set(part.pins.map((p) => p.resolvedNet).filter((n) => inferRailVoltage(n) !== null))];
      for (const rail of supplyRails) {
        const hasCap = (netToPins.get(rail) || []).some((p) => /^C\d+/i.test(p.designator));
        if (!hasCap) {
          push('E05', 'WARN', `${part.designator}(${rail})`, `主控电源轨 ${rail} 上未检测到本地退耦电容，建议就近补足 100nF + 10uF`);
        }
      }
      const mcu3v3Nets = new Set(part.pins.filter((p) => inferRailVoltage(p.resolvedNet) === 3.3).map((p) => p.resolvedNet));
      const sharedModules = resolvedParts.filter(
        (other) =>
          other.designator !== part.designator &&
          /PCA9685|BNO055|BH1750|SGP30|SHT30/i.test(`${other.name} ${other.props.Description || ''}`) &&
          other.pins.some((p) => mcu3v3Nets.has(p.resolvedNet)),
      );
      if (sharedModules.length >= 4) {
        push('E05', 'WARN', part.designator, `开发板 3V3 引脚(${[...mcu3v3Nets].join(',')})同时给 ${sharedModules.length} 个外设模块供电（叠加 Wi-Fi 峰值与 SGP30 加热器），须核实板载 LDO 热耗与电流裕量`);
      }
    }
  }

  // [E06] Input Fuse & Reverse Polarity Check
  const hasPowerInput = resolvedParts.some((p) => /XT60|DC_JACK|POWER/i.test(`${p.name} ${p.props.Description || ''}`));
  const hasInputTvs = resolvedParts.some((p) => /TVS/i.test(p.props.Type || '') && p.pins.some((pin) => /VBAT|VIN/i.test(pin.resolvedNet)));
  const hasFuse = resolvedParts.some((p) => /^F\d+/i.test(p.designator) || /FUSE|PTC/i.test(`${p.name} ${p.props.Description || ''}`));
  if (hasPowerInput && hasInputTvs && !hasFuse) {
    push('E06', 'WARN', 'PowerInput', '电池/直流入口接了单向 TVS 但未检测到前置保险丝/PTC 与防反接保护，反接或过压误接（如 4S 电池）存在烧毁风险');
  }

  // [E07] I2C pull-up check
  const i2cNets = [...netToPins.keys()].filter((n) => /(SDA|SCL)$/i.test(n));
  for (const net of i2cNets) {
    const pinsOnBus = netToPins.get(net) || [];
    const resistors = [];
    const devices = new Set();
    for (const p of pinsOnBus) {
      if (/^R\d+/i.test(p.designator)) {
        const part = resolvedParts.find((x) => x.designator === p.designator);
        const valStr = `${part?.props?.Value || ''} ${part?.props?.Description || ''}`;
        const isNc = /\bNC\b|\bDNP\b|不焊/i.test(valStr);
        resistors.push({ des: p.designator, ohms: parseOhms(part?.props?.Value), isNc });
      } else {
        devices.add(p.designator);
      }
    }
    const popRes = resistors.filter((r) => !r.isNc && r.ohms);
    const ncRes = resistors.filter((r) => r.isNc);
    if (popRes.length === 0 && ncRes.length === 0) {
      push('E07', 'WARN', net, `I2C 总线 ${net}（挂接 ${[...devices].join(', ')}）在载板上未放置上拉电阻焊盘，须确保从机模块确认自带合适上拉且未串联过多`);
    } else if (popRes.length === 0 && ncRes.length > 0) {
      push('E07', 'INFO', net, `I2C 总线 ${net} 载板预留上拉电阻 ${ncRes.map((r) => r.des).join(',')} 为 NC（依赖 ${devices.size} 个挂接模块内置上拉，注意多模块并联等效阻值不宜 < 1.2kΩ）`);
    } else {
      const rEq = 1 / popRes.reduce((acc, r) => acc + 1 / r.ohms, 0);
      const tr400 = 0.8473 * rEq * 120e-12 * 1e9;
      if (tr400 > 300) {
        push('E07', 'WARN', net, `I2C 总线 ${net} 等效上拉 ${round(rEq, 0)}Ω（按 120pF 估算 t_r=${round(tr400, 1)}ns > 300ns），跑 400kHz 需核实总电容或调小上拉`);
      }
    }
  }

  // [E08] ADC / Feedback divider Thevenin impedance & charge-bucket check
  const dividerNets = [...netToPins.keys()].filter((n) => /ADC|VSENSE|FB/i.test(n));
  for (const net of dividerNets) {
    const pins = netToPins.get(net) || [];
    const rPins = pins.filter((p) => /^R\d+/i.test(p.designator));
    const cPins = pins.filter((p) => /^C\d+/i.test(p.designator));
    if (rPins.length === 2) {
      const rObjs = rPins.map((rp) => {
        const part = resolvedParts.find((x) => x.designator === rp.designator);
        return { des: rp.designator, ohms: parseOhms(part?.props?.Value), otherPins: part?.pins.filter((x) => x.resolvedNet !== net) || [] };
      });
      if (rObjs[0].ohms && rObjs[1].ohms) {
        const rTh = (rObjs[0].ohms * rObjs[1].ohms) / (rObjs[0].ohms + rObjs[1].ohms);
        const hasGndCap = cPins.some((cp) => {
          const part = resolvedParts.find((x) => x.designator === cp.designator);
          return part?.pins.some((x) => isGndNet(x.resolvedNet));
        });
        if (/ADC/i.test(net) && rTh > 10000 && !hasGndCap) {
          push('E08', 'ERROR', net, `ADC 分压节点 ${net} 戴维南内阻高达 ${round(rTh / 1000, 1)}kΩ（>10kΩ）且未并接对地电荷池电容，SAR 采样将严重失真`);
        } else if (/ADC/i.test(net)) {
          push('E08', 'INFO', net, `ADC 分压 ${net}: R_th=${round(rTh / 1000, 1)}kΩ，${hasGndCap ? '已并接对地采样电容' : '内阻合理'}`);
        }
      }
    }
  }

  // [E09] Property hygiene
  for (const part of resolvedParts) {
    const dirtyKeys = Object.keys(part.props).filter((k) => k.startsWith('"') && k.endsWith('"'));
    if (dirtyKeys.length > 0) {
      push('E09', 'WARN', part.designator, `存在 ${dirtyKeys.length} 个带多余双引号的脏属性键（如 ${dirtyKeys[0]}）`);
    }
    if (!part.hasFootprint) {
      push('E09', 'ERROR', part.designator, '缺少 Footprint 封装绑定');
    }
  }

  // [E10] Layout hygiene (title block keepout + intra-page NetPorts + rectangle overlaps)
  const sheetW = Number(pageInfo?.titleBlockData?.Width?.value || 1655);
  const titleMinX = sheetW >= 1500 ? 940 : 620;
  const titleMaxY = 205;
  const seenRects = new Set();
  for (const r of rects) {
    const yTop = r.topLeftY < 0 ? -r.topLeftY : r.topLeftY;
    const yBot = yTop - r.height;
    const xRight = r.topLeftX + r.width;
    const rk = `${r.topLeftX},${yTop},${r.width},${r.height}`;
    if (seenRects.has(rk)) continue;
    seenRects.add(rk);
    if (xRight > titleMinX && yBot < titleMaxY) {
      push('E10', 'WARN', `Rect@${r.topLeftX},${yBot}`, `分区矩形底边(${yBot})侵入右下角标题栏安全区(X>=${titleMinX}, Y<${titleMaxY})`);
    }
  }
  for (const t of texts) {
    if (t.x > titleMinX && t.y < titleMaxY) {
      push('E10', 'WARN', `Text@${t.x},${t.y}`, `注释文本 "${String(t.content).slice(0, 20)}..." 落入右下角标题栏安全区`);
    }
  }
  if (netPorts.length > 0) {
    push('E10', 'INFO', 'NetPorts', `当前单页使用了 ${netPorts.length} 个 NetPort；按标杆工程规范，页内短距连线推荐改用 30 单位短线+网络名，或确保同侧 NetPort 的 X 完全齐平且 ΔY >= 20`);
  }

  // [E11] Strategic Power-Tree & Over-Design Audit
  // 11A. Single-Source-per-Rail (detect dual regulator outputs shorted to same net)
  const railSources = [];
  for (const part of resolvedParts) {
    const sig = `${part.name} ${part.props.Description || ''} ${part.props.Type || ''}`;
    if (/AMS1117|LM1117|LD1117|NCP1117|ME6211|XC6206|RT9013|TLV7|HT73|CR3525|MP1584|LM2596/i.test(sig)) {
      for (const p of part.pins) {
        if (/^(VOUT|OUT|OUT\+|VO)$/i.test(p.pinName) && p.resolvedNet && !isGndNet(p.resolvedNet) && !p.resolvedNet.startsWith('CLUSTER_')) {
          railSources.push({ designator: part.designator, name: part.name, net: p.resolvedNet, kind: 'ext-reg' });
        }
      }
    } else if (/TPS54|SY8|MP2|XL4|LM25|ETA/i.test(sig)) {
      for (const swPin of part.pins.filter((p) => /^(PH|SW|LX)$/i.test(p.pinName))) {
        const swPeers = netToPins.get(swPin.resolvedNet) || [];
        for (const peer of swPeers) {
          if (!/^L\d+/i.test(peer.designator)) continue;
          const lPart = resolvedParts.find((x) => x.designator === peer.designator);
          for (const lp of lPart?.pins || []) {
            if (lp.resolvedNet !== swPin.resolvedNet && !isGndNet(lp.resolvedNet) && isPositiveRail(lp.resolvedNet)) {
              railSources.push({ designator: part.designator, name: part.name, net: lp.resolvedNet, kind: 'buck' });
            }
          }
        }
      }
    } else if (/ESP32|ARDUINO|PICO|NUCLEO/i.test(sig)) {
      const has5vIn = part.pins.some((p) => /^(5V|5VIN|VIN|VBUS)$/i.test(p.pinName) && inferRailVoltage(p.resolvedNet) === 5.0);
      if (has5vIn) {
        const p3v3Pins = part.pins.filter((p) => /^(3V3|3\.3V)$/i.test(p.pinName) && p.resolvedNet && !isGndNet(p.resolvedNet) && !p.resolvedNet.startsWith('CLUSTER_'));
        if (p3v3Pins.length > 0) {
          railSources.push({ designator: part.designator, name: part.name, net: p3v3Pins[0].resolvedNet, kind: 'devkit-ldo' });
        }
      }
    }
  }
  const sourcesByRail = new Map();
  for (const s of railSources) {
    if (!sourcesByRail.has(s.net)) sourcesByRail.set(s.net, new Map());
    sourcesByRail.get(s.net).set(s.designator, s);
  }
  for (const [net, srcMap] of sourcesByRail) {
    if (srcMap.size >= 2) {
      const list = [...srcMap.values()].map((s) => `${s.designator}(${s.name})`).join(', ');
      push('E11', 'ERROR', net, `多稳压源输出同轨短接冲突！${list} 共用电源轨 ${net}，严禁将外部稳压器输出与开发板板载 LDO 或另一路稳压器直接短接`);
    }
  }
  const devkitSources = railSources.filter((s) => s.kind === 'devkit-ldo');
  const ext3v3Sources = railSources.filter((s) => s.kind === 'ext-reg' && inferRailVoltage(s.net) === 3.3);
  if (devkitSources.length > 0 && ext3v3Sources.length > 0) {
    const dkNets = new Set(devkitSources.map((s) => s.net));
    const extNets = new Set(ext3v3Sources.map((s) => s.net));
    const overlap = [...dkNets].some((n) => extNets.has(n));
    if (!overlap) {
      push('E11', 'INFO', 'PowerIsolation', `单轨单源隔离良好：开发板 ${devkitSources.map((s) => `${s.designator}:${s.net}`).join(',')} 与外部 3.3V 稳压 ${ext3v3Sources.map((s) => `${s.designator}:${s.net}`).join(',')} 已完全隔离，未发生输出短接`);
    }
  }

  // 11B. Keyed Connector + High-Current Series P-MOSFET Thermal Bottleneck Check
  const hasKeyedPowerConn = resolvedParts.some((p) => /XT60|XT30|XT90|TYPE-?C|USB-?C/i.test(`${p.name} ${p.footprintName} ${p.props.Description || ''}`));
  const hasHighCurrentActuator = resolvedParts.some((p) => /SERVO|MOTOR|CR3525|10AWG/i.test(`${p.name} ${p.footprintName} ${p.props.Description || ''}`));
  for (const part of resolvedParts) {
    const sig = `${part.name} ${part.footprintName} ${part.props.Description || ''} ${part.props.Type || ''}`;
    if (/^Q\d+/i.test(part.designator) && /P沟道|P-CH|PMOS|AOD4185|AO3401|SI2301|IRF9|P-MOS/i.test(sig)) {
      const onMainBus = part.pins.some((p) => /VBAT|VIN|MAIN/i.test(p.resolvedNet) || (p.resolvedNet.startsWith('$1N') && (netToPins.get(p.resolvedNet) || []).some((peer) => /^F\d+/i.test(peer.designator))));
      if (hasKeyedPowerConn && hasHighCurrentActuator && onMainBus) {
        push(
          'E11',
          'WARN',
          `${part.designator}(${part.name})`,
          `策略与热耗提醒：主入口采用自带机械防反接的接口(如 XT60)，却在大电流舵机/电池主母线串联单管 P-MOS(${part.footprintName || 'TO-252'})；按 20A×13.5mΩ 估算稳态功耗 5.4W(热态>8W)极易过热烧毁。建议用 calc pmos-loss 核算，裁剪主路 P-MOS 或仅移至低电流逻辑支路`,
        );
      }
    }
  }

  // 11C. Quasi-LDO (AMS1117/LM1117) Pure-MLCC ESR Stability Check
  for (const part of resolvedParts) {
    const sig = `${part.name} ${part.props.Description || ''}`;
    if (!/AMS1117|LM1117|LD1117|NCP1117/i.test(sig)) continue;
    const voutNets = [...new Set(part.pins.filter((p) => /^(VOUT|OUT|VO)$/i.test(p.pinName) && p.resolvedNet).map((p) => p.resolvedNet))];
    for (const voutNet of voutNets) {
      const railPins = netToPins.get(voutNet) || [];
      const capParts = [...new Set(railPins.filter((p) => /^C\d+/i.test(p.designator)).map((p) => p.designator))]
        .map((des) => resolvedParts.find((x) => x.designator === des))
        .filter(Boolean);
      const hasEsrCap = capParts.some((c) => /电解|钽|TANT|ELEC|CAP-TH|铝|220uF|470uF|1000uF|2200uF/i.test(`${c.name} ${c.footprintName} ${c.props.Footprint || ''} ${c.props.Description || ''} ${c.props.Type || ''}`));
      if (capParts.length > 0 && !hasEsrCap) {
        push(
          'E11',
          'WARN',
          `${part.designator}(${voutNet})`,
          `准 LDO ${part.name} 输出端 ${voutNet} 仅检测到陶瓷 MLCC 电容(${capParts.map((c) => c.designator).join(',')})；该系列依赖 0.1–2Ω ESR 稳定，纯低 ESR MLCC 存在自激振荡与偏压跌容风险，建议改用 MLCC-stable CMOS LDO 或改用/并联钽电容与铝电解`,
        );
      }
    }
  }

  // 11D. Multi-Stage Fuse / PTC Grading & Rating Mismatch Check
  const fuseParts = resolvedParts.filter((p) => /^F\d+/i.test(p.designator) || /FUSE|PTC|保险丝|自恢复/i.test(`${p.name} ${p.props.Description || ''}`));
  if (hasHighCurrentActuator) {
    for (const f of fuseParts) {
      const fsig = `${f.name} ${f.footprintName} ${f.props.Value || ''} ${f.props.Description || ''}`;
      const isPtc = /PTC|自恢复|1812L|1206L|0805L|MF-MSMF/i.test(fsig);
      const onMainInput = f.pins.some((p) => p.resolvedNet.startsWith('$1N') && (netToPins.get(p.resolvedNet) || []).some((peer) => /XT60|Q\d+/i.test(`${peer.designator} ${resolvedParts.find((x) => x.designator === peer.designator)?.name || ''}`)));
      if (!isPtc && onMainInput && /\b[1-5]A\b/i.test(fsig)) {
        push(
          'E11',
          'WARN',
          f.designator,
          `大电流执行器主板的主输入保险丝(${f.name} / ${f.footprintName})出现小电流标识(≤5A)；若实物按此误插 3A 保险片将在舵机并发时瞬间熔断，请确认装机实配 20–30A 插片保险丝`,
        );
      }
    }
  }
  if (fuseParts.length >= 3) {
    push(
      'E11',
      'WARN',
      `Fuses(${fuseParts.map((f) => f.designator).join(',')})`,
      `全板串联/分布了 ${fuseParts.length} 级保险丝与 PTC，请按 T0/T1/T2 策略核实分级选择性：确认下级 PTC 冷阻压降未挤占 LDO Dropout 裕量，并评估已由前置 Buck 限流保护的支路(T2)是否可裁剪精简`,
    );
  }

  // 11E. BOM Consolidation Summary
  const discreteParts = resolvedParts.filter((p) => /^(R|C|L|D|LED|F|Q)\d+/i.test(p.designator));
  const uniqueSkus = new Set(
    discreteParts.map((p) => p.props['Supplier Part'] || p.props.supplierId || `${p.name}|${p.props.Value || ''}|${p.footprintName}`),
  );
  push('E11', 'INFO', 'BOMStrategy', `无源与分立器件共 ${discreteParts.length} 颗、约 ${uniqueSkus.size} 种规格料号（建议按立创基础库与阻容值收敛原则控制在最精简集合）`);

  const counts = { ERROR: 0, WARN: 0, INFO: 0 };
  let totalDeduction = 0;
  for (const f of findings) {
    counts[f.severity]++;
    totalDeduction += f.weight || 0;
  }
  const score = Math.max(0, 100 - totalDeduction);
  const strict = Boolean(gateOpts.strict);
  const minScore = gateOpts.minScore !== undefined && gateOpts.minScore !== null ? Number(gateOpts.minScore) : null;
  const passed = counts.ERROR === 0 && (!strict || counts.WARN === 0) && (minScore === null || score >= minScore);

  return {
    project: proj?.friendlyName || proj?.name || 'unknown',
    page: pageInfo?.parentSchematicName ? `${pageInfo.parentSchematicName}/${pageInfo.name}` : 'unknown',
    score,
    gate: {
      passed,
      strict,
      minScore,
      deduction: totalDeduction,
    },
    stats: {
      parts: parts.length,
      netFlags: netFlags.length,
      netPorts: netPorts.length,
      wires: wires.length,
      rects: rects.length,
      polys: polys.length,
      texts: texts.length,
    },
    counts,
    findings,
    verificationBoundary: VERIFICATION_BOUNDARY,
  };
}

// ============================================================================
// Main Entrypoint
// ============================================================================

function formatReport(report) {
  const lines = [];
  lines.push(`=== JLCEDA 原理图电气与电源策略审计报告 (E01–E11) ===`);
  lines.push(`工程: ${report.project} | 图页: ${report.page}`);
  lines.push(`图元: ${report.stats.parts} 器件, ${report.stats.netFlags} NetFlag, ${report.stats.netPorts} NetPort, ${report.stats.wires} 导线, ${report.stats.rects} 矩形, ${report.stats.texts} 文本`);
  const gateTag = report.gate.passed ? 'PASS' : 'FAIL';
  const gateMeta = [
    `评分=${report.score}/100`,
    `门禁=${gateTag}`,
    report.gate.strict ? 'strict=on' : null,
    report.gate.minScore !== null ? `min-score=${report.gate.minScore}` : null,
  ].filter(Boolean).join(' | ');
  lines.push(`汇总: ERROR=${report.counts.ERROR}, WARN=${report.counts.WARN}, INFO=${report.counts.INFO} | ${gateMeta}`);
  lines.push('');

  for (const sev of ['ERROR', 'WARN', 'INFO']) {
    const list = report.findings.filter((f) => f.severity === sev);
    if (!list.length) continue;
    lines.push(`--- ${sev} (${list.length}) ---`);
    for (const f of list) {
      lines.push(`[${f.code}] ${f.target}: ${f.message}`);
      if (sev !== 'INFO' && f.fix) {
        lines.push(`      fix: ${f.fix}`);
      }
    }
    lines.push('');
  }
  lines.push('--- 校验边界提醒（客户端仍须复核） ---');
  for (const item of report.verificationBoundary.mustVerifyInClient) {
    lines.push(`- ${item}`);
  }
  return lines.join('\n');
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts._[0] === 'calc') {
    const res = runCalc(opts._[1], opts);
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  const gateOpts = {
    strict: Boolean(opts.strict),
    minScore: opts['min-score'] !== undefined ? numOpt(opts, 'min-score', 0) : null,
  };

  let snapshot;
  if (opts.snapshot) {
    snapshot = JSON.parse(fs.readFileSync(opts.snapshot, 'utf8').replace(/^\uFEFF/, ''));
  } else {
    const cliPath = findCliExecutable(opts.cli);
    const sessRes = runCli(cliPath, ['session', 'list']);
    if (!sessRes.ok || !Array.isArray(sessRes.value) || sessRes.value.length === 0) {
      throw new Error(`No alive lceda-pro/easyeda-pro editor session found: ${JSON.stringify(sessRes)}`);
    }
    const picked = opts.session
      ? sessRes.value.find((s) => s.sessionId === opts.session)
      : sessRes.value.find((s) => s.origin === 'user') || sessRes.value[0];
    if (!picked) throw new Error(`Session not found: ${opts.session}`);

    const invRes = runCli(cliPath, ['invoke', '--session', picked.sessionId, '--code-file', '-'], INVOKE_COLLECTOR_JS);
    if (!invRes.ok || !invRes.value) {
      throw new Error(`CLI invoke failed: ${JSON.stringify(invRes)}`);
    }
    snapshot = invRes.value;
  }

  const report = auditSnapshot(snapshot, gateOpts);
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatReport(report));
  }
  if (!report.gate.passed) {
    process.exitCode = 1;
  }
}

export { auditSnapshot, runCalc, formatReport, VERIFICATION_BOUNDARY };

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  try {
    main();
  } catch (err) {
    console.error(`AUDIT_ERROR: ${err.message}`);
    process.exit(1);
  }
}
