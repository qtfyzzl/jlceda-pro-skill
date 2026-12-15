# jlceda-pro-skill

面向 **嘉立创 EDA 专业版（JLCEDA Pro / EasyEDA Pro）** 的 AI Agent 工程规范、电路审校指南与零修改只读电气审计脚本库。

支持双通道协同驱动：
- **官方内置 CLI（`lceda-pro` / `easyeda-pro v4.1.70+`）**：渐进式 `doc api` / `doc format` 查询、`SCH_Source*` 异步数据源读写、`waitForPersistReady` / `waitForAllDocsConsistent` 双等待屏障与 `.eprj3` 双向同步。
- **MCP 网关通道（`jlc-eda-mcp`）**：兼容 v3.x / v4.x WebSocket Bridge API，集成高频防弹窗、防 `30000ms` 超时与实测避坑清单。

---

## 核心特性

1. **Power Tree First 与器件必要性分级（T0 / T1 / T2）**：先预算电源域再落图，明确区分 **T0 必要 / T1 条件必要 / T2 非必要（可裁剪或 NC）**，防止盲目堆叠大电流主路 P-MOSFET、多余多级 PTC 或重复退耦造成的过热与 BOM 膨胀。
2. **模拟与电源完整性实战基准**：定量校核 LDO 压差与结温、成品传感器模块板载 LDO 欠压风险、`AMS1117`/`LM1117` 纯 MLCC ESR 稳定性、MLCC 直流偏压降额（`≥2×–3×`）、`C0G/NP0` 强制域、I2C 多模块并联上拉、SAR ADC 戴维南内阻/电荷池电容与 TVS/电解真实引脚极性。
3. **原理图排版美学与 PCB DFM 闭环**：A3/A4 图幅选型、标题栏硬禁区避让、三行整排分区、页内零冗余 `NetPort` + `30` 单位短引线、三级文本规范，以及 P0–P7 布局优先级、Net Class 分级与 2/4 层铺铜策略。
4. **配套 11 项只读电气与策略审计脚本 + 7 种离线计算器（[scripts/sch-electrical-audit.mjs](scripts/sch-electrical-audit.mjs)）**：零修改读取当前激活原理图并输出 `[E01]–[E11]` 诊断报告，覆盖连通性、T 型节点、极性、DC 偏压、I2C、ADC、电源策略与 BOM 收敛统计。

---

## 文档目录索引

| 文件 | 用途说明 |
| :--- | :--- |
| [SKILL.md](SKILL.md) | Agent 入口核心规范：双通道调用流程、画布单位/图层/枚举基准、API 高频避坑与防弹窗规则 |
| [references/power-architecture-and-bom-strategy.md](references/power-architecture-and-bom-strategy.md) | 电源架构“先规划后画图”五步法、T0/T1/T2 器件必要性分级矩阵、4 类典型场景模板与 BOM 收敛策略 |
| [references/analog-electrical-rules.md](references/analog-electrical-rules.md) | 模拟电路与电气安全基准：LDO/Buck/Boost 降额、LC/磁珠阻尼、Op-Amp/ADC、TVS/EN 隔离、I2C/晶振与 E01–E11 说明 |
| [references/schematic-layout-style.md](references/schematic-layout-style.md) | 原理图排版美学与网格规范：A3/A4 图幅、右下角标题栏禁区、三行齐平分区、短出线与三级文本落位 |
| [references/pcb-layout-and-dfm.md](references/pcb-layout-and-dfm.md) | PCB 布局布线与 DFM 复核清单：转 PCB 门禁、P0–P7 优先级、Net Class、2/4 层铺铜与制造导出核查 |
| [references/lceda-cli-and-eprj3.md](references/lceda-cli-and-eprj3.md) | 官方 CLI 与 `.eprj3`/`Source API` 调理规范：PowerShell 输出捕获、渐进式文档发现、等待屏障与回退策略 |
| [scripts/sch-electrical-audit.mjs](scripts/sch-electrical-audit.mjs) | 零修改只读电气与电源策略审计脚本（`[E01–E11]`）及离线定量计算器（`calc`） |

---

## 安装与使用

### 1. 环境依赖
- **Node.js `v18+`**（运行 `scripts/sch-electrical-audit.mjs`）
- **嘉立创 EDA 专业版 `v4.1.70+`**（实测 `v4.1.128+` 支持完整 `SCH_Source*` 与 CLI `invoke` 审计）

### 2. 安装为 Agent Skill
将本仓库直接克隆到对应 Agent 的 Skill 目录（文件夹名建议保持 `jlceda-pro`）：

- **Antigravity**：
  ```bash
  git clone https://github.com/qtfyzzl/jlceda-pro-skill.git ~/.gemini/config/skills/jlceda-pro
  ```
- **Claude Code**：
  ```bash
  git clone https://github.com/qtfyzzl/jlceda-pro-skill.git ~/.claude/skills/jlceda-pro
  ```

> 若同时配合官方 CLI 探测脚本使用，建议保留 `%USERPROFILE%\.claude\skills\easyeda-cli\scripts\detect-easyeda-cli.ps1`（Windows）。

### 3. 运行只读电气审计与离线计算器

在嘉立创 EDA 专业版打开原理图后，直接运行（**零修改画布**）：

```powershell
# 执行 E01–E11 全量只读电气、版面与电源策略审计
node scripts/sch-electrical-audit.mjs

# 输出 JSON 格式报告
node scripts/sch-electrical-audit.mjs --json
```

离线模拟与电源定量核算（不依赖打开的 EDA 窗口）：

```powershell
# P-MOSFET 防反接热耗散与压降评估
node scripts/sch-electrical-audit.mjs calc pmos-loss --i-load 20 --rdson-mohm 13.5 --rtheta 50 --ta 25

# LDO 压差与结温校核
node scripts/sch-electrical-audit.mjs calc ldo --vin-max 5.2 --vin-min 4.8 --vout 3.3 --iout 0.6 --rtheta 80 --vdrop 1.1 --tjmax 125

# Buck 占空比、电感纹波与 Isat/Idc 降额
node scripts/sch-electrical-audit.mjs calc buck --vin-min 9 --vin-nom 11.1 --vin-max 12.6 --vout 5 --iout 2 --fsw-khz 570 --l-uh 6.8 --isat 4.3 --idc 3

# 分压器 Thevenin 内阻与精度区间
node scripts/sch-electrical-audit.mjs calc divider --vin 12.6 --rtop 330000 --rbot 47000 --tol 1

# I2C 并联上拉与上升时间校核
node scripts/sch-electrical-audit.mjs calc i2c --vdd 3.3 --rp 10000,4700,10000,10000 --cbus-pf 120 --speed 400

# LC / 磁珠滤波谐振与 Middlebrook 阻尼估算
node scripts/sch-electrical-audit.mjs calc lc-damping --l-uh 10 --c-uf 10 --esr-mohm 20

# 无源晶振匹配电容推荐（C0G/NP0）
node scripts/sch-electrical-audit.mjs calc crystal --cl-pf 12 --cstray-pf 4
```

---

## 许可协议

本项目采用 [MIT License](LICENSE) 开源。
