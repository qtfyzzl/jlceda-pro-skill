---
name: jlceda-pro
description: >-
  Guides AI agents in operating JLCEDA Pro / EasyEDA Pro (嘉立创EDA专业版 v4.1.70+)
  via the official built-in CLI (lceda-pro / easyeda-pro with Source APIs &
  .eprj3) or the jlc-eda-mcp bridge server. Use whenever designing, reading,
  creating, auditing, tidying, or exporting JLCEDA schematics, symbols,
  footprints, PCBs, or library devices.
license: MIT
compatibility: Requires Node.js 18+ and JLCEDA Pro / EasyEDA Pro desktop client v4.1.70+ (v4.1.128+ recommended)
metadata:
  author: qtfyzzl
  version: "2.1.0"
---

# 嘉立创EDA专业版（JLCEDA Pro v4.1+）AI 工程与操作规范

面向 **`lceda-pro` / `easyeda-pro v4.1.70+`（推荐 `v4.1.128+`）**，支持 **官方内置 CLI 主通道** 与 **`jlc-eda-mcp` 网关兼容通道**。动手前按当前阶段按需读取子规范（渐进式加载，勿一次性全读）：

- **官方 CLI / `.eprj3` / `Source API` 规范**：调用 `lceda-pro.exe`、`doc api`、`SCH_Source*` 与异步等待屏障前，必读 [lceda-cli-and-eprj3.md](references/lceda-cli-and-eprj3.md)。
- **电源架构与 T0/T1/T2 器件必要性策略**：规划供电树、评估保护/滤波器件去留与收敛 BOM 前，必读 [power-architecture-and-bom-strategy.md](references/power-architecture-and-bom-strategy.md)。
- **模拟电路与电源完整性规则**：核算 LDO/Buck 降额、ESR、MLCC 偏压、Op-Amp/ADC、I2C 或运行 [sch-electrical-audit.mjs](scripts/sch-electrical-audit.mjs) 时，必读 [analog-electrical-rules.md](references/analog-electrical-rules.md)。
- **原理图排版美学规范**：排布图幅、标题栏避让、分区框与短引线前，必读 [schematic-layout-style.md](references/schematic-layout-style.md)。
- **PCB 布局布线与 DFM 清单**：进入 `importChanges`、P0–P7 布局、Net Class、铺铜与 DRC/导出前，必读 [pcb-layout-and-dfm.md](references/pcb-layout-and-dfm.md)。

---

## 设计对话交互铁律（先评后问、微调克制、获准再动）

在原理图或 PCB 设计的对话过程中，只要用户的话语涉及**具体设计点**（电路拓扑、器件选型/参数、模块摆放、板框/接插件位置、线宽/走线、铺铜、过孔或接口改动），**严禁直接动手改图**，必须先按以下四步响应（纯只读查询、解释或运行只读审计脚本除外）：

1. **逐句逐点拆解**：提取用户本句话中的每个设计意图与具体改动点，不遗漏隐含约束。
2. **可行性与隐患评估**：结合当前工程实况、电源树预算、载流/温升、信号回流、封装间距与 DFM，简明评估该方案是否可行，指出潜在硬伤或边界风险（无隐患则明确确认可行）。
3. **给出克制的“微调级”更优方案（严禁大幅度魔改）**：
   - 若存在更稳妥、更精简（如 T2 冗余裁剪）或更易布线/制造的做法，提出**最小改动幅度**的优化建议；
   - **必须尊重用户原有架构、既定板框、已锁定元件位置与已布铜线**，严禁未经要求推翻重画、跨模块大改或强行堆料。
4. **先询问确认，获准后再执行**：清晰列出拟执行的动作（或“原方案 vs 微调方案”二选一），**等用户明确确认后**再调用 CLI / API 执行写入。

---

## 标准调用流程（v4.1+ 双通道）

1. **连接探测（同一任务固定单一通道，勿混切）**：
   - **官方 CLI（主通道）**：运行 `doctor`（从 `value.bridgeVersion` 读版本，勿传 `--version`）、`mode query`、`session list`（Windows PowerShell 必须加 `| Out-String`）；长脚本走 `--code-file <tmp.js> --args '{...}'`；原理图优先 `SCH_Source*` + `waitForPersistReady` / `waitForAllDocsConsistent`；严禁关闭 `origin: "user"` 用户窗口。
   - **MCP 网关（兼容通道）**：调 `easyeda_bridge_status` 确认 `count > 0`，多窗口用 `easyeda_select_window`；若遇宿主对非空 `args` 数组序列化异常，改传 `argsJson`。
2. **渐进查签名，严禁盲猜 API 与枚举**：
   - CLI 用 `doc api --search <kw>` → `--class-name <Cls>` → `--method-name <m>`（禁裸跑 `doc api`）；MCP 用 `easyeda_api_search` + `easyeda_api_describe`。
   - `SCH_Source*` 必传 `{ projectId, schematicName, pageName }` 三元组并校验内层 `.ok`，`properties` 禁传 `Symbol`/`Device`/`Footprint`/`Unique ID` 保留键。
3. **核对激活文档类型**（`dmt_SelectControl.getCurrentDocumentInfo()`）：
   - `1` 原理图页、`2` 符号、`3` PCB、`4` 封装、`5` 工程（`sch_*` 仅 `1|2` 有效，`pcb_*` 仅 `3|4` 有效；切页用 `dmt_EditorControl.activateDocument([tabId])`）。

---

## 画布基准参数速查

- **单位**：PCB / 封装（`pcb_*`）为 **`mil`**（`1 mm ≈ 39.3701 mil`），动手前用 `pcb_Document.getCanvasOrigin()` 核对原点；原理图 / 符号（`sch_*`）为 **`0.01 inch`（`10 mil`）**，常用图幅 `A4 = 1170×825`、`A3 = 1655×1170`（模块 `≥ 5` 个选 A3）。
- **常用 PCB 图层（`EPCB_LayerId`）**：`1` `TOP`、`2` `BOTTOM`、`3` `TOP_SILKSCREEN`、`4` `BOTTOM_SILKSCREEN`、`9` `TOP_ASSEMBLY`、`11` `BOARD_OUTLINE`、`12` `MULTI`（通孔焊盘必用 `12`）、`13` `DOCUMENT`（4 层板内电层自 `15` 起）。
- **大小写敏感枚举**：
  - `ESCH_PrimitivePinType`：`'IN'`、`'OUT'`、`'BI'`（全大写），`'Passive'`、`'Open Collector'`、`'Open Emitter'`、`'Power'`、`'Ground'`、`'HIZ'`、`'Terminator'`、`'Undefined'`（首字母大写）。
  - `ESCH_PrimitiveComponentType`：`'part'`、`'sheet'`、`'netflag'`、`'netport'`。

---

## v4.1+ 核心 API 与防弹窗铁律（精简版）

1. **器件选型与工程库防阻塞弹窗**：
   - 通用阻容、开关、二极管、常见 IC 优先用 `lib_Device.search` 搜立创系统库真实器件放置，严禁放置未绑定封装的“裸符号”。
   - 放置前先搜 `lib_Device.search(name, "project", null, null, 20, 1)`：已入图器件直接复用工程库对象，**严禁再用个人库对象重复 `create` 或同名删建**（会触发“器件有更新”模态弹窗阻塞）；自定义器件按「保存符号 → 保存 `1..N` 封装 → `lib_Device.modify` 绑定 → 最后入图」顺序执行。
   - 打开库符号/封装统一调 `dmt_EditorControl.openLibraryDocument([libUuid, "2"|"4", uuid])`（第 2 参必须为字符串 `"2"` 或 `"4"`，勿用 `openInEditor`）。
2. **属性无损修改与引脚极性真值**：
   - `sch_PrimitiveComponent.modify` 仅对 `componentType === "part"` 调用；必须先 `get([id])` 并完整回传原 `supplierId` 与浅拷贝 `otherProperty`（键名禁套多余双引号，阻容值统一用 `Value`）；`delete` 仅传 1 个参数；`sch_PrimitivePin.modify` 必须显式传原 `y` 坐标。
   - **严禁凭 `rotation` 推断二极管/TVS/电解极性**（不同器件 `0°` 朝向各异），必须用 `SCH_SourcePin.getGeometry()` + `eda.sch_Netlist.getNetlist('JLCEDA')` `pinInfoMap` 核实真实引脚所连网络。
3. **导线正交 `4N` 与 T 型节点拓扑**：
   - 导线读回 `line` 为 `4N` 扁平独立线段 `[x1,y1,x2,y2,...]`，写入须为严格水平/垂直正交段；T 型交点必须拆段共享精确端点（跨过中间不算连通），单点 4 路星形分支拆为「主干 + 分支」分次创建。
4. **门禁审计与 DRC 边界**：
   - 封装页（`documentType: 4`）禁调 `pcb_Drc.check`；原理图完稿或转 PCB 前必跑 [sch-electrical-audit.mjs](scripts/sch-electrical-audit.mjs)（支持 `--strict`、`--min-score 90`、`--json`，输出百分制评分与 `fix:` 建议）。

---

## 校验责任边界（严禁虚报“已可投产”）

| 本地只读脚本已证明（有确定性证据） | 嘉立创 EDA 客户端仍必须复核（本地无证据） |
| :--- | :--- |
| 原理图 4N 导线端点连通、引脚悬空、未拆分 T 型节点、多网短路（`E01–E03`） | 客户端完整原生 DRC/ERC（自定义规则、差分对、阻抗） |
| 基于真实引脚坐标与网表的 TVS/LED/电解极性、MLCC 降额、I2C/ADC 与封装绑定（`E04–E09`） | PCB 真实铺铜填充、孤岛死铜、大电流过孔载流与回流路径 |
| 标题栏禁区、页内 NetPort 与双稳压源冲突 / P-MOS 热瓶颈 / AMS1117 ESR 策略（`E10–E11`） | 3D 结构干涉、实物封装公差、温升与上电时序实测 |
