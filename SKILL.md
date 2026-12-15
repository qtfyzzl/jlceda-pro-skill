---
name: jlceda-pro
description: >-
  Guides AI agents in operating JLCEDA Pro / EasyEDA Pro (嘉立创EDA专业版) via
  either the official built-in CLI (lceda-pro / easyeda-pro v4.1.70+ with
  Source APIs & .eprj3) or the jlc-eda-mcp bridge server. Use whenever reading,
  creating, auditing, tidying, or exporting JLCEDA schematics, symbols,
  footprints, PCBs, or library devices.
license: MIT
compatibility: Requires Node.js 18+ and JLCEDA Pro / EasyEDA Pro desktop client v4.1.70+ (CLI/audit) or jlc-eda-mcp
metadata:
  author: qtfyzzl
  version: "2.0.0"
---

# 嘉立创EDA专业版（JLCEDA Pro）AI 操作与工程规范

支持通过 **官方内置 CLI（`lceda-pro v4.1.70+`，本机实测 `v4.1.128.eafc08c8`）** 与 **`jlc-eda-mcp` 网关（v3.x/v4.x 兼容）** 双通道驱动本地嘉立创EDA专业版。动手操作前按任务阶段读取对应深层规范：

- **官方 CLI / `.eprj3` / `Source API` 调理规范**：通过 `lceda-pro.exe` 命令行、渐进式 `doc api`/`doc format` 查询、`SCH_Source*` 异步读写与等待屏障、`--code-file` 注入前，**必须先读取** [lceda-cli-and-eprj3.md](references/lceda-cli-and-eprj3.md)。
- **电源架构规划与器件必要度分级策略（先规划再画图）**：设计或评审供电方案、区分 T0 必要 / T1 条件必要 / T2 非必要（防过度设计与 BOM 膨胀）及做物料收敛前，**必须先读取** [power-architecture-and-bom-strategy.md](references/power-architecture-and-bom-strategy.md)。
- **原理图排版美学与网格规范**：绘制、整理或美化原理图前，**必须先读取** [schematic-layout-style.md](references/schematic-layout-style.md)（A3 `1655×1170` 选型、标题栏 `Y≥210` 禁区、页内零 `NetPort` + `30` 单位短引线、三行整排分区与三级文本落位）。
- **PCB 布局布线与电源/DFM 深层规范**：进入 PCB 阶段（`importChanges`、布局、Net Class、铺铜、DRC/Gerber 检查）或电源/I2C 参数校核时，**必须先读取** [pcb-layout-and-dfm.md](references/pcb-layout-and-dfm.md)。
- **模拟电路、电源完整性与电气安全规范**：进行模拟/电源设计、器件选型降额、LDO/运放/ADC/保护/I2C 审校，或运行十一项只读电气审计脚本（[sch-electrical-audit.mjs](scripts/sch-electrical-audit.mjs)）时，**必须先读取** [analog-electrical-rules.md](references/analog-electrical-rules.md)。

## 本地环境配置

- **官方 CLI 主通道（推荐，v4.1.128）**：`C:/Program Files/lceda-pro/lceda-pro.exe`（未入 `PATH` 时需绝对路径；PowerShell 中必须接 `| Out-String` 捕获 stdout），官方配套只读探测脚本位于 `%USERPROFILE%\.claude\skills\easyeda-cli\scripts\detect-easyeda-cli.ps1`。
- **MCP 网关通道（`jlc-eda-mcp`）**：`<JLC_EDA-MCP>/dist/index.js`（Compact 模式 `~/.gemini/config/mcp_config.json`；扩展包 `bundled-gateway/run-api-gateway_v1.0.6.eext`，Bridge 端口 `127.0.0.1:49620-49629`）。
- **API 类型定义（离线查枚举/签名/示例）**：优先用 CLI `doc api --search/--class-name/--method-name` 实时查本机版本，辅以 `node_modules/@jlceda/pro-api-types/index.d.ts`。

## 标准调用流程（双通道协同）

1. **会话与连接探测（二选一，勿在同一任务混切）**：
   - **CLI 通道**：先运行 `detect-easyeda-cli.ps1 -Text`、`& $cli doctor | Out-String`、`& $cli mode query | Out-String`、`& $cli session list | Out-String`；长脚本走 `--code-file <tmp.js> --args '{...}'`，原理图读写优先 `SCH_Source*` + `waitForPersistReady` / `waitForAllDocsConsistent`，写完后用 `session close --session <id> --destroy` 关掉脚本新建窗口（严禁关闭 `origin: "user"` 窗口）。
   - **MCP 网关通道**：先调 `easyeda_bridge_status` 确认 `count > 0`，多窗口用 `easyeda_select_window`。
2. **禁止猜测 API 方法名、参数个数与枚举大小写**：
   - CLI 用 `doc api --search <kw>` → `--class-name <Cls>` → `--method-name <m>`（绝不裸跑 `doc api` 倾倒全量）；MCP 用 `easyeda_api_search` + `easyeda_api_describe`。
   - MCP 调用 `args` 必须为一维扁平数组；若遇宿主环境对非空 `args` 数组序列化异常，改传字符串参数 `argsJson`（如 `'["id"]'`）。
   - `Source API` 必须传完整 `{ projectId, schematicName, pageName }` 三元组，校验内层 `.ok`，并禁止在 `properties` 传 `Symbol`/`Device`/`Footprint`/`Unique ID` 保留键；用 `SCH_SourcePin.getGeometry()` 获取真实引脚方位和外包络后再连线。
3. **先确认当前激活文档类型**：调用 `dmt_SelectControl.getCurrentDocumentInfo()`：
   - `documentType`：`1` = 原理图页，`2` = 符号（Symbol），`3` = PCB，`4` = 封装（Footprint），`5` = 工程。
   - `pcb_*` 接口仅在 `3` 或 `4` 生效；`sch_*` 接口仅在 `1` 或 `2` 生效。
   - 列举标签页用 `dmt_EditorControl.getSplitScreenTree()`，切换用 `dmt_EditorControl.activateDocument`（`[tabId]`）。
   - **打开个人库符号/封装（统一接口，纠正 `openInEditor` 报错）**：实测 `lib_Footprint.openInEditor` / `lib_Symbol.openInEditor` 易因报错 `"[object Object]"` 失败；**统一改用** `dmt_EditorControl.openLibraryDocument` 传 `[libraryUuid, docType, uuid]`（第 1 参为库 UUID，第 2 参必须为字符串 `"2"`（符号）或 `"4"`（封装），第 3 参为目标 UUID；传数字 `2`/`4` 会超时）。

## 单位、图层与常用参数

- **PCB / 封装画布（`pcb_*`）**：坐标、焊盘、线宽、字号单位均为 **`mil`**（`100 mil = 2.54 mm`，`1 mm ≈ 39.3701 mil`）。绘制前用 `pcb_Document.getCanvasOrigin()` 核对原点。
- **原理图 / 符号画布（`sch_*`）**：坐标单位步长为 **`0.01 inch`**（`10` 单位 = `0.1 inch` = `100 mil`）。常见图幅：`Drawing-Symbol_A4` = `1170 × 825`，`Drawing-Symbol_A3` = `1655 × 1170`（模块 `≥ 5` 个优先选 A3）。
- **常用图层 ID（`EPCB_LayerId`）**：`1` `TOP`、`2` `BOTTOM`、`3` `TOP_SILKSCREEN`、`4` `BOTTOM_SILKSCREEN`、`9` `TOP_ASSEMBLY`、`11` `BOARD_OUTLINE`、`12` `MULTI`（通孔焊盘必须用 `12`）、`13` `DOCUMENT`。
- **关键枚举值（严格区分大小写，直接查自 `index.d.ts`）**：
  - `ESCH_PrimitivePinShape`：`'None'`、`'Inverted'`、`'Clock'`、`'Inverted Clock'`
  - `ESCH_PrimitivePinType`：`'IN'`、`'OUT'`、`'BI'`（前三个全大写）、`'Passive'`、`'Open Collector'`、`'Open Emitter'`、`'Power'`、`'Ground'`、`'HIZ'`、`'Terminator'`、`'Undefined'`（其余首字母大写；传错会导致第 9 参报 `无法创建引脚图元`）
  - `ESCH_PrimitiveComponentType`：`'part'`、`'sheet'`、`'netflag'`、`'netport'` 等。
- **常用图元调用**：
  - **焊盘**（`pcb_PrimitivePad.create`）：`[12, "1", x, y, 0, ["RECT", 63, 63, 0], "", ["ROUND", 40], 0, 0, 0, true, 0]`（形状支持 `ELLIPSE` / `RECT` / `OVAL` / `NGON`；贴片焊盘钻孔传 `null`）
  - **直线**（`pcb_PrimitiveLine.create`）：`["", layer, startX, startY, endX, endY, lineWidth, false]`
  - **文本**（`pcb_PrimitiveString.create`）：`[layer, x, y, text, "default", fontSize, lineWidth, alignMode, rotation, false, 0, false, false]`
  - **个人库 UUID**：`lib_LibrariesList.getPersonalLibraryUuid()`

## 实测避坑规则（v3.2.127 运行笔记固化，必查）

1. **标准通用器件优先搜立创库，严禁自建复杂常用件并防 30000ms 超时**：
   - 开关、电阻、电容、二极管、常见 IC 等通用器件，**必须先用 `lib_Device.search` 搜立创官方库/系统库真实器件 UUID 放置**（能不自建就不自建；实测自建滑块开关 `sch_PrimitiveComponent.create` 曾连续 10 次触发 `30000ms` 超时，改搜立创标准器件一次放通）。
   - **已入图个人库器件或替换图框时的 30000ms 超时与复验**：个人库修改后再次对个人库对象调 `sch_PrimitiveComponent.create`，会触发“发现这个器件有更新...”阻塞至 `30000ms` 超时；向已有图框的页面放置新图框（如 `Drawing-Symbol_A3`）同样可能因替换提示弹窗触发 `30000ms` 超时但实际页面内已经完成替换，**此类操作超时后必须调用 `dmt_Schematic.getCurrentSchematicPageInfo()` 复验结果，切勿盲目重复写入**。
2. **禁止对工程库调 `lib_Device.get` / `lib_Symbol.get`**：
   - v3.2.127 中 `lib_Device.get(uuid, "project")` 与 `lib_Symbol.get(uuid, "project")` 均会抛出 `TypeError: Cannot read properties of undefined (reading 'parent_tag')`。
   - **必须**：查当前工程库器件详情统一改用 `lib_Device.search(key, "project", null, null, 50, 1)`。若 `lib_Symbol.search` 对个人库传非空关键字抛错，改为传空串 `""` 拉出列表后在本地按 `name` 过滤。
3. **`sch_PrimitiveComponent.modify` 必须整对象保留旧属性且过滤非 `part` 图元**：
   - 修改 `designator`、`name` 等前，**必须先调用 `sch_PrimitiveComponent.get([id])`**。调用 `modify` 时必须显式回传原有 `supplier`、`supplierId`、`manufacturer`、`manufacturerId` 以及完整浅拷贝的 `otherProperty`（否则原 `Cxxxx` 与 `Value` 会被静默清空！）。
   - 键名**严禁额外包裹双引号转义**（避免产生 `"\"Voltage Rating\""` 脏键与重复空值键），阻容/电感参数优先用无引号标准键 `Value`。
   - 仅允许对 `componentType === "part"` 的元件调用 `sch_PrimitiveComponent.modify`；若把 `netflag` / `netport` 混入批量更新会报错 `"仅当器件类型为元件时允许使用该函数进行修改"`。
   - **`sch_PrimitiveComponent.delete` 只接受 1 个参数**（`["id"]` 或 `[["id1", "id2"]]`），传 2 个参数会直接报错。
4. **`sch_PrimitiveWire` 的 `line` 4N 扁平数组、星形拆段与 T 型节点拓扑**：
   - 读回导线时 `line` 为**扁平 `4N` 数组** `[x1, y1, x2, y2, x3, y3, x4, y4, ...]`，即**每 4 个数字表示一条独立直线段**，不是连续折线 `[x0, y0, x1, y1, ...]`！调用 `create` 传二维线段数组 `[[x1,y1,x2,y2], [x2,y2,x3,y3]]`（每段严格水平或垂直）。
   - **禁止一次传入复杂 4 路星形分支**：单点有 4 条分支的复杂线组（如四通星形结点）一次调用 `sch_PrimitiveWire.create` 会直接报 `"create failed!"`；**必须拆成「主干 + 分支短线段」分次调用 `create`**，EDA 会自动合并至同一导线图元。
   - **T 型连接规则**：垂直导线仅端点落在另一根长导线中间线段上（未在该交点拆分或共享端点）**在电气上不连通**；做 T 型分支必须确保线段端点在交点 `(xt, yt)` 处完全重合（把主干在 `(xt, yt)` 拆为两段）。
5. **`sch_PrimitiveRectangle.getAll()` Y 坐标版本差异与 `sch_PrimitivePin.modify` 翻转**：
   - **`sch_PrimitiveRectangle.getAll()` Y 符号版本差异**：`v3.2.127` 中 `getAll()` 返回的 `topLeftY` 带负号（如 `+1130` 返回 `-1130`），而 `v4.1.128` 已改为正常正数。编写审计脚本时必须兼容双版本：`Y_top = topLeftY < 0 ? -topLeftY : topLeftY`、`Y_bottom = Y_top - height`。
   - **`sch_PrimitivePin.modify` 不传 `y` 会翻转 Y 坐标**：修改引脚前必须先 `getAll()` 记下 `(x, y)`，`modify` 时显式传入 `y: originalY`，改后再 `getAll()` 复验（`pcb_PrimitivePad.modify` 无此问题）。
6. **保存顺序与 `lib_Device.modify` 参数**：
   - 编辑个人库符号或封装后，必须**先分别保存符号/封装标签页，最后再调用 `lib_Device.modify`** 绑定 `association`，防止编辑器关闭/保存时用旧关联覆盖掉 `lib_Device.modify` 的结果。
   - 调用 `lib_Device.modify` 7 个位置参数 `(deviceUuid, libraryUuid, deviceName, classification, association, description, property)` 时，`classification` 保持原分类传 `[]` 或 `undefined`（勿乱传 `null` 触发 `.attributes` 读取空指针），且勿跳过第 5 参 `association`。
7. **二进制导出、DRC 盲区兜底与严禁凭 `rotation` 推断极性**：
   - `sch_ManufactureData.getNetlistFile()`、`getRenderImage` 等返回 `File`/`Blob` 的接口，通过 JSON MCP 调用仅返回 `{}`；而在 CLI `invoke` JS 内可通过 `File.text()` / `FileReader.readAsDataURL()` 读取，且 `eda.sch_Netlist.getNetlist('JLCEDA')` 可直接返回结构化 JSON 字符串。
   - **严禁仅凭 `rotation` 判断元件方向或极性**：不同立创库器件的 `0°` 默认方向各异（实测如 `CL31A226MPHNNNE` 在 `rot=0` 时为垂直放置，而 `SMBJ16A` `rot=270` 与 `SMBJ7.5A` `rot=90` 均为阴极朝上、阳极朝下）。必须通过 `SCH_SourcePin.getGeometry()`（无本体包围盒的自定义符号返回空列表时回退 `getAllPinsByPrimitiveId()`）+ `pinInfoMap` 核实真实引脚坐标与连接网络。
   - 封装页（`documentType: 4`）禁止调 `pcb_Drc.check`（会触发 `30000ms` 超时）。
   - `sch_Drc.check(true, false, true)` 仅返回 `boolean` 时，务必运行 [sch-electrical-audit.mjs](scripts/sch-electrical-audit.mjs) 完成全图 `4N` 导线连通、模拟/电源规则与 E01–E11 百分制门禁核查（支持 `--strict`、`--min-score 90`、`--json`，每条报错均自带 `fix:` 建议）。

## 校验责任边界（严禁虚报“已可投产”）

| 本地只读脚本已证明（有确定性证据） | 嘉立创 EDA 客户端仍必须复核（本地无证据） |
| :--- | :--- |
| 原理图 4N 导线端点连通、引脚悬空、未拆分 T 型节点、多网短路（`E01–E03`） | 客户端完整原生 DRC/ERC（自定义规则、差分对、阻抗） |
| 基于真实引脚坐标与网表的 TVS/LED/电解极性、MLCC 降额、I2C/ADC 与封装绑定（`E04–E09`） | PCB 真实铺铜填充、孤岛死铜、大电流过孔载流与回流路径 |
| 标题栏禁区、页内 NetPort 与双稳压源冲突 / P-MOS 热瓶颈 / AMS1117 ESR 策略（`E10–E11`） | 3D 结构干涉、实物封装公差、温升与上电时序实测 |

## 防弹窗与工程库/器件关联优化规范（重要）

1. **放置前先查工程库（禁止重复用个人库/系统库覆盖）**：
   - 放置前先调 `lib_Device.search(name, "project", null, null, 20, 1)`。若工程库已存在且无需升级，直接传入工程库搜索返回项，避免触发 `“发现这个器件有更新，是否先更新掉工程里的这个器件？”`。
   - 确实需要批量同步个人库最新修订时，提示用户在 EDA 界面点一次 **设计 → 更新工程库**。
2. **严禁“半成品入图后再改个人库”，严禁同名删建**：
   - 自定义器件严格按 **画完并核对符号引脚 → 保存符号 → 画完 `1..N` 焊盘完全匹配的封装 → 保存封装 → 创建/绑定 `lib_Device` → 最后放入原理图** 顺序执行。
   - 已被工程引用的个人库器件/符号/封装**严禁 `delete` 后同名 `create`**，必须原地 `modify` / `updateDocumentSource`。
3. **禁止向原理图直接放置“裸符号”**：
   - 只能通过 `lib_Device` 器件放置；严禁使用 `ELIB_LibraryType.SYMBOL` / `placeSymbolWithMouse` 直接放未绑定封装的符号，防止触发器件关联弹窗。
4. **一键关联与版本漂移体检**：
   - 并行比对 `sch_PrimitiveComponent.getAll("part")`、`lib_Device.search("", "project", null, null, 100, 1)` 与个人库 `lib_Device.search("", personalLibUuid, null, null, 100, 1)`，核实画布元件均绑定了非空 `symbol` 与 `footprint`，并定位个人库已改但工程库未同步的器件。
