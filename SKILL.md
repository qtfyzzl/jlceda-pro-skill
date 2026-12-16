---
name: jlceda-pro
description: >-
  Guides AI agents in operating JLCEDA Pro / EasyEDA Pro (嘉立创EDA专业版) via
  the official built-in CLI (lceda-pro / easyeda-pro with Source APIs & .eprj3)
  or the jlc-eda-mcp bridge server. Use whenever designing, reading, creating,
  auditing, tidying, or exporting JLCEDA schematics, symbols, footprints, PCBs,
  or library devices.
license: MIT
compatibility: Requires Node.js 18+ and JLCEDA Pro / EasyEDA Pro desktop client (built-in CLI requires CLI-capable client release such as v4.1.70+)
metadata:
  author: qtfyzzl
  version: "2.6.0"
---

# 嘉立创EDA专业版（JLCEDA Pro）AI 工程与操作规范

支持 **官方内置 CLI 主通道（`lceda-pro` / `easyeda-pro`）** 与 **`jlc-eda-mcp` 网关兼容通道**。动手前按当前任务阶段按需读取子规范（渐进式加载，勿一次性全读）：

- **官方 CLI / `.eprj3` / `Source API` 规范**：调用 CLI、`doc api`、`Source API` 与异步等待屏障前，必读 [lceda-cli-and-eprj3.md](references/lceda-cli-and-eprj3.md)。
- **声明式电路中间表示层（Circuit IR v1 架构契约）**：使用或扩展双键引脚 IR、语义朝向反解、块级增量编译、`sch-to-ir` 单一事实源回写与 Critic 防震荡机制前，必读 [ir-architecture-and-roadmap.md](references/ir-architecture-and-roadmap.md)。
- **电源架构与 T0/T1/T2 器件必要性策略**：规划供电树、评估保护/滤波器件去留与收敛 BOM 前，必读 [power-architecture-and-bom-strategy.md](references/power-architecture-and-bom-strategy.md)。
- **模拟电路与电源完整性规则**：核算 LDO/Buck 降额、ESR、MLCC 偏压、Op-Amp/ADC、I2C 或运行 [sch-electrical-audit.mjs](scripts/sch-electrical-audit.mjs) 时，必读 [analog-electrical-rules.md](references/analog-electrical-rules.md)。
- **原理图排版美学规范**：排布图幅、标题栏避让、分区框与短引线前，必读 [schematic-layout-style.md](references/schematic-layout-style.md)。
- **PCB 布局布线与 DFM 清单**：进入 `importChanges`、P0–P7 布局、Net Class、铺铜与 DRC/导出前，必读 [pcb-layout-and-dfm.md](references/pcb-layout-and-dfm.md)。

---

## 版本解耦与知识权威度分级（防客户端升级误导）

严禁将历史版本的临时 Bug 或特定参数个数当作永恒定律。所有规则严格按以下**三级权威度**执行：

1. **第一权威：本机客户端实时自省（Runtime Introspection First）**
   - 当前安装客户端实时返回的 `--help`、`doctor`、`doc api`、`doc format`（或 MCP `easyeda_api_describe`）是**唯一最高权威**。
   - **冲突裁决铁律**：一旦本 Skill 记录的静态方法名、参数顺序/类型、返回值结构或功能可用性与本机 `doc api` 输出不一致，**无条件服从本机 `doc api`**，绝不按旧经验硬套。
2. **第二权威：跨版本恒成立的硬件工程与物理不变量**
   - 下方的「设计对话交互铁律」、电源树预算与 T0/T1/T2 必要性分级、器件热耗/降额/ESR/偏压/极性物理规律、正交连通几何与排版/DFM 原则，均源自电子工程客观规律与基础数据模型，**不随 EDA 版本变化而失效**。
3. **第三权威：防御性调用习惯（Defensive Patterns，向前兼容）**
   - 针对客户端模态弹窗、异步落盘、属性覆盖等机制，一律采用**「先探测能力 → 先读后改（Read-Modify-Write）→ 写后状态复验」**的防御性写法。即便新版客户端已优化底层行为，防御性写法依然 100% 安全无副作用，不会产生反向误导。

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

## 标准调用流程（动态探测 + 双通道协同）

1. **连接与能力探测（同一任务固定单一通道，勿混切）**：
   - **官方 CLI（主通道）**：先运行 `doctor`（读取 `value.bridgeVersion` 确认连通与版本）、`mode query`、`session list`（Windows PowerShell 调用 GUI 二进制须接 `| Out-String` 防止丢 stdout）；长脚本走 `--code-file <tmp.js> --args '{...}'`；严禁关闭或中断 `origin: "user"` 用户窗口。
   - **MCP 网关（兼容通道）**：调 `easyeda_bridge_status` 确认 `count > 0`，多窗口用 `easyeda_select_window`；若宿主对非空 `args` 数组序列化异常，改传 `argsJson`。
2. **调前动态查签名（拒绝死记硬背 API）**：
   - CLI 用 `doc api --search <kw>` → `--class-name <Cls>` → `--method-name <m>`（禁裸跑 `doc api` 倾倒全量）；MCP 用 `easyeda_api_search` + `easyeda_api_describe`。
   - 原理图或 PCB 优先探测当前版本是否已导出对应的 `*_Source*` 数据源接口与 `waitFor*` 等待屏障；若某方法在当前版本未导出或签名已演进，按 `doc api` 实况选用对应稳定接口。
3. **核对激活文档上下文**：调用 `dmt_SelectControl.getCurrentDocumentInfo()` 确认 `documentType`（原理图/符号/PCB/封装/工程）与当前标签页匹配后再调图元接口；切页用 `dmt_EditorControl.activateDocument`。

---

## 画布与物理坐标不变量（参考基准）

- **画布单位**：PCB / 封装画布单位为 **`mil`**（`1 mm ≈ 39.3701 mil`），动手前用 `pcb_Document.getCanvasOrigin()` 核对原点；原理图 / 符号画布步长为 **`0.01 inch`（`10 mil`）**，常用图幅 `A4 = 1170×825`、`A3 = 1655×1170`（模块 `≥ 5` 个优先 A3）。
- **枚举与图层查询原则**：常用顶/底铜层为 `1`/`2`、板框层 `11`、通孔多层 `12`；凡涉及引脚电气类型（`ESCH_PrimitivePinType`）、图元类别、焊盘形状或内电层 ID，**写入前若有不确定一律通过 `doc api` 核对当前版本枚举定义**（严格区分大小写）。

---

## 防御性工程与调用习惯（跨版本向前兼容）

1. **工程库快照防弹窗机制（基于嘉立创工程库数据模型）**：
   - 通用阻容、开关、二极管、常见 IC 优先通过 `lib_Device.search` 选用立创系统库真实带封装器件，禁止向原理图直接放置无封装的“裸符号”。
   - 放置已入图器件前先搜 `"project"` 工程库复用现有器件引用，避免重复用个人库对象 `create` 或同名删建触发客户端“器件更新确认”模态框阻塞；自定义器件遵循「保存符号 → 保存匹配封装 → 绑定 Device → 最后入图」顺序。
   - 打开库文档或替换图框前先用 `doc api` 核对接口参数类型（如 `openLibraryDocument` 的 `docType` 类型）；若写操作遇请求超时，**先读取当前页面/图元状态复验是否已生效，切勿盲目重复写入**。
2. **防御性 Read-Modify-Write 与真实引脚极性核查**：
   - 修改器件或引脚前先 `get` 读取现存完整对象，筛选目标图元类型（如 `part`），保留未修改属性（如 `supplierId`、`otherProperty`、原坐标；属性键勿套多余引号）后写回，防止缺省字段被清空。
   - **严禁凭 `rotation` 角度臆测二极管/TVS/电解极性**（不同库器件 `0°` 初始朝向各异），必须通过引脚几何接口（`SCH_SourcePin.getGeometry` 或 `getAllPinsByPrimitiveId`）结合网表 `pinInfoMap` 核实真实引脚所连网络。
3. **正交连通几何与互补式质量门禁**：
   - 导线保持水平/垂直正交，引脚与网络符号必须精确落在导线端点上，T 型交点显式拆段共享端点（防跨线虚连），复杂星形汇流点按「主干 + 分支」分段写入。
   - 先结合当前客户端原生 ERC/DRC 检查（若新版原生接口返回明细违例列表应直接采纳），再运行只读脚本 [sch-electrical-audit.mjs](scripts/sch-electrical-audit.mjs) 完成原生 DRC 不覆盖的模拟降额、T0/T1/T2 电源策略与 `E01–E11` 百分制门禁审计。

---

## 校验责任边界与强制审计门禁（严禁虚报“已可投产”）

> **强制收尾动作**：每次原理图绘图、修改或转 PCB（`importChanges`）前，**必须完成两项检查**：（1）运行 `node scripts/sch-electrical-audit.mjs`（正式交付推荐加 `--strict --min-score 90`），确认 `ERROR=0` 且逐条处理告警中的 `fix:` 修复建议；（2）按 [schematic-layout-style.md](references/schematic-layout-style.md) 第 5 节执行**文字排版生成后自检**，逐项核查网络标号、引脚文本与说明文本的**重叠、越界（含图幅边框与分区框）、可读性、对齐和间距**，对不符合项立即调整直至全部满足；**禁止跳过审计直接宣称电路或 PCB 就绪**。

| 本地只读脚本已证明（有确定性证据） | 嘉立创 EDA 客户端仍必须复核（本地无证据） |
| :--- | :--- |
| 原理图导线端点连通、引脚悬空、未拆分 T 型节点、多网短路（`E01–E03`） | 客户端完整原生 DRC/ERC（自定义规则、差分对、阻抗） |
| 基于真实引脚坐标与网表的 TVS/LED/电解极性、MLCC 降额、I2C/ADC 与封装绑定（`E04–E09`） | PCB 真实铺铜填充、孤岛死铜、大电流过孔载流与回流路径 |
| 标题栏禁区、页内 NetPort 与双稳压源冲突 / P-MOS 热瓶颈 / AMS1117 ESR 策略（`E10–E11`） | 3D 结构干涉、实物封装公差、温升与上电时序实测 |
