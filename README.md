# jlceda-pro-skill

面向 **嘉立创 EDA 专业版（JLCEDA Pro / EasyEDA Pro）** 的 AI Agent 工程规范、电源架构策略指南、零修改只读质量门禁脚本与离线回归评测套件。

---

## 仓库关系与权威源（维护者必读）

> **唯一权威源 = 本仓库的 `main` 分支（`https://github.com/qtfyzzl/jlceda-pro-skill`）。**
> 其余任何本地拷贝都是派生副本，改动一律先落到本仓库、再同步出去，禁止反向回写。

| 角色 | 说明 |
| :--- | :--- |
| **GitHub 主仓库（本仓库）** | 唯一权威源。本地开发目录即本仓库根目录，改完 `git commit` + `git push`（走代理）。 |
| **本地生效 Skill 目录** | `~/.gemini/config/skills/jlceda-pro`（Antigravity）/ `~/.claude/skills/jlceda-pro`（Claude Code）等。改完主仓库后 **同步复制** 过去才全局生效，**不是** git 仓库、**不是**权威源。 |
| **工作区/项目级副本** | `<workspace>/.agents/skills/jlceda-pro`。供特定宿主（如 WorkBuddy）在项目内加载，属独立拷贝，**不要**直接改——改了不会被主仓库追踪，还得搬回。 |

### 标准维护流程

1. **改动**：只在本仓库根目录编辑文件。
2. **自检**：`npm test`（须 `32 passed, 0 failed`）。
3. **隐私红线**：写入内容**禁止**包含个人用户名、本地绝对路径（`C:\Users\...`）或 `file:///` 链接。
4. **提交推送**：`git add <files> && git commit`，然后走代理 `git -c http.proxy=http://127.0.0.1:10808 -c https.proxy=http://127.0.0.1:10808 push origin main`（仅在用户明确要求时 push，不自动推）。
5. **同步到本地生效目录**：`cp` 变更文件到 `~/.gemini/config/skills/jlceda-pro/`（或对应宿主目录），并 `diff -q` 校验一致。
6. **发版**：打 `v*` tag 并 `git push origin <tag>`，触发 `.github/workflows/release.yml` 自动打包 Release ZIP。

---

## 系统架构（Skill 工程大脑 + 双通道执行层）

采用 **官方 CLI 直连为主 + 内置 WS Bridge 的 MCP 兼容通道为辅** 的双通道架构（区别于外置独立 HTTP Bridge 方案，MCP 通道将 WebSocket Bridge 内置在 `jlc-eda-mcp` 进程内，少一跳转发、免多开后台服务）：

```text
┌────────────────────────────────────────────────────────────────────────────┐
│                        AI Agent / AI IDE (Engineering Brain)               │
│  SKILL.md + references/ (电源树/模拟/排版/PCB) + eval/ + sch-electrical-audit │
└───────────────────────┬─────────────────────────────────┬──────────────────┘
                        │                                 │
      【主通道（推荐 · 官方内置 CLI，v4.1.70+）】          【兼容通道（MCP · 内置 Bridge）】
                        │                                 │
              Shell / Node 脚本                       stdio (MCP)
                        ▼                                 ▼
         lceda-pro.exe / easyeda-pro           jlc-eda-mcp（进程内自带 WS Bridge）
       (invoke / doc api / SCH_Source*            监听 127.0.0.1:49620-49629
        / --mcp stdio / .eprj3)                           │
                        │                       WS /eda（握手 easyeda-bridge）
                        │                                 ▼
                        │                      Run API Gateway 扩展 (.eext)
                        │                                 │
                        └──────────────┬──────────────────┘
                                       ▼
                        嘉立创 EDA 专业版桌面端 (EasyEDA Pro)
```

---

## 核心特性

1. **渐进式设计评审交互门禁（先评后问、微调克制、获准再动）**：在原理图与 PCB 设计对话中，对用户每句涉及设计点的指令逐点分析工程可行性与隐患，给出尊重原架构的**局部微调更优方案**（拒绝擅自推翻魔改），明确询问确认后再执行写操作。
2. **Power Tree First 与器件必要性分级（T0 / T1 / T2）**：先建立电源域预算表再落图，明确区分 **T0 必要 / T1 条件必要 / T2 非必要（可裁剪或 NC）**，防止盲目堆叠大电流主路 P-MOSFET、多余多级 PTC 或重复退耦造成的过热与 BOM 膨胀。
3. **模拟与电源完整性实战基准**：定量校核 LDO 压差与结温、成品传感器模块板载 LDO 欠压风险、`AMS1117`/`LM1117` 纯 MLCC ESR 稳定性、MLCC 直流偏压降额（`≥2×–3×`）、`C0G/NP0` 强制域、I2C 多模块并联上拉、SAR ADC 戴维南内阻/电荷池电容与 TVS/电解真实引脚极性。
4. **可闭环的 11 项只读质量门禁脚本（[scripts/sch-electrical-audit.mjs](scripts/sch-electrical-audit.mjs)）**：
   - 零修改读取当前打开原理图，输出 **`[E01]–[E11]`** 诊断报告、**百分制量化评分（`0–100`）** 与 **每条告警自带可执行 `fix:` 修复建议**；
   - 支持 `--strict`（零容忍 WARN）、`--min-score <N>`（分数门禁）、`--json` 与 `--snapshot <file.json>` 离线模式；
   - 内置 7 种离线模拟/电源定量计算器（`pmos-loss` / `ldo` / `buck` / `divider` / `i2c` / `lc-damping` / `crystal`）。
5. **声明式中间表示层全闭环（Circuit IR v1 · `ir-resolve` → `ir-apply-sch` ↔ `sch-to-ir`）**：落地双键引脚（`NAME#NUM` + `pinGroups`）、语义朝向反解（`orient` → 旋转角）、零改图库几何解析（`LIB_Symbol.getGeometry`）、**块级增量正向编译器（默认 `--dry-run` 预检、前置 `ir.lock.json` 防画布漂移、既有器件原地 `update/replace` 保 PCB `Unique ID`、正交短线与直立 `NetFlag` 重绘）**，以及 Critic `≤3` 轮防震荡熔断器，配套 **28 项离线回归评测**（[eval/run-eval.mjs](eval/run-eval.mjs)）。

---

## 本地脚本已证明 vs 客户端必须复核（校验边界）

| 本地只读脚本已证明（有确定性证据） | 嘉立创 EDA 客户端仍必须复核（本地无证据，不可声称已可投产） |
| :--- | :--- |
| 原理图 `4N` 导线端点连通性、引脚悬空 / Near-Miss 与未拆分 T 型节点（`E01–E02`） | 客户端原生完整原理图/PCB DRC（自定义规则、差分对与阻抗约束） |
| 网络标签/端口落位、多网短路与孤立网络名（`E03`） | PCB 真实铺铜填充、孤岛死铜、散热过孔载流与回流路径连续性 |
| 基于真实引脚坐标与 `pinInfoMap` 的单向 TVS / LED / 电解电容极性（`E04`） | 3D 结构干涉、接插件机械方向与封装实物焊盘/丝印公差 |
| MLCC 耐压降额、C0G/NP0、I2C 上拉、ADC 戴维南内阻、脏键与封装绑定（`E05–E09`） | 实际负载温升、上电时序示波器验证与 EMC/EMI 测试 |
| 标题栏禁区与页内 `NetPort` 版面规范（`E10`） | 多层板真实叠层与制板厂工艺公差 |
| 双稳压源同轨冲突、防呆大电流口 P-MOS 热瓶颈、`AMS1117` 纯 MLCC ESR 与多级保险丝策略（`E11`） | 极端工况短时浪涌与整机保护选择性实测 |

---

## 文档与工程目录索引

| 文件 | 用途说明 |
| :--- | :--- |
| [SKILL.md](SKILL.md) | Agent 入口核心规范：标准 Frontmatter、双通道调用流程、画布单位/图层/枚举基准、API 避坑与防弹窗规则 |
| [references/power-architecture-and-bom-strategy.md](references/power-architecture-and-bom-strategy.md) | 电源架构“先规划后画图”五步法、T0/T1/T2 器件必要性分级矩阵、4 类典型场景模板与 BOM 收敛策略 |
| [references/analog-electrical-rules.md](references/analog-electrical-rules.md) | 模拟电路与电气安全基准：LDO/Buck/Boost 降额、LC/磁珠阻尼、Op-Amp/ADC、TVS/EN 隔离、I2C/晶振与 E01–E11 说明 |
| [references/schematic-layout-style.md](references/schematic-layout-style.md) | 原理图排版美学与网格规范：A3/A4 图幅、右下角标题栏禁区、三行齐平分区、短出线与三级文本落位 |
| [references/pcb-layout-and-dfm.md](references/pcb-layout-and-dfm.md) | PCB 布局布线与 DFM 复核清单：转 PCB 门禁、P0–P7 优先级、Net Class、2/4 层铺铜与制造导出核查 |
| [references/lceda-cli-and-eprj3.md](references/lceda-cli-and-eprj3.md) | 官方 CLI 与 `.eprj3`/`Source API` 调理规范：PowerShell 输出捕获、渐进式文档发现、等待屏障与回退策略 |
| [references/ir-architecture-and-roadmap.md](references/ir-architecture-and-roadmap.md) | 声明式 Circuit IR v1 六大架构契约（双键引脚、朝向反解、混合块级 Diff、SSOT 漂移门禁、Critic 熔断）与三阶段路线图 |
| [schemas/circuit-ir.v1.schema.json](schemas/circuit-ir.v1.schema.json) | Circuit IR v1 形式化 JSON Schema 定义 |
| [scripts/ir-core.mjs](scripts/ir-core.mjs) / [scripts/ir-resolve.mjs](scripts/ir-resolve.mjs) / [scripts/ir-apply-sch.mjs](scripts/ir-apply-sch.mjs) / [scripts/sch-to-ir.mjs](scripts/sch-to-ir.mjs) / [scripts/ir-critic-loop.mjs](scripts/ir-critic-loop.mjs) | IR 核心校验/朝向反解引擎、草稿库几何解析器、块级增量正向编译器（`--dry-run` / `--apply`）、反向提取器（`sch2ir`）与 Critic 防震荡闭环驱动器 |
| [scripts/lib/cli.mjs](scripts/lib/cli.mjs) | 共享 CLI 调用、PowerShell 输出兼容与零改图只读快照采集模块 |
| [scripts/sch-electrical-audit.mjs](scripts/sch-electrical-audit.mjs) | 零修改只读电气与电源策略审计脚本（`[E01–E11]`、百分制门禁、`fix:` 建议）及 7 项离线计算器（`calc`） |
| [eval/cases.json](eval/cases.json) / [eval/run-eval.mjs](eval/run-eval.mjs) | 离线回归评测集（32 项）与一键验证脚本（`npm test`） |

---

## 安装与使用

### 1. AI 智能体一键安装与配置指令（推荐 · 直接复制发给 AI）

将下方整段指令直接复制发送给 **Antigravity、Claude Code、Codex、Cursor 或 OpenCode** 等支持 Agent Skills 的智能体，即可自动完成安装、目录校验、32 项离线回归自检与本机嘉立创 EDA 只读探测（代码块右上角可一键复制）：

```text
请帮我安装、配置并自检 jlceda-pro（嘉立创EDA专业版 AI Skill），严格按以下步骤执行：

1. 确定安装目标目录（确保 SKILL.md 直接位于该目录根部，禁止多套一层子目录）：
   - Antigravity：~/.gemini/config/skills/jlceda-pro（Windows：%USERPROFILE%\.gemini\config\skills\jlceda-pro）
   - Claude Code：~/.claude/skills/jlceda-pro（Windows：%USERPROFILE%\.claude\skills\jlceda-pro）
   - Codex：~/.codex/skills/jlceda-pro（Windows：%USERPROFILE%\.codex\skills\jlceda-pro）
   - 其他 Agent 或项目级安装：当前工作区 .agents/skills/jlceda-pro
   （若无法确定当前宿主环境，请先向我确认目标路径。）

2. 非破坏性下载与部署（本仓库零第三方 npm 依赖，无需执行 npm install）：
   - 若目标目录已存在：若它是 https://github.com/qtfyzzl/jlceda-pro-skill.git 的干净克隆，执行 git pull --ff-only 更新；若含本地修改或为非 Git 目录，请先提示我确认或备份，严禁静默覆盖删除已有文件。
   - 若本机有 git：执行 git clone https://github.com/qtfyzzl/jlceda-pro-skill.git "<目标目录>"
   - 若本机无 git：从 https://github.com/qtfyzzl/jlceda-pro-skill/archive/refs/heads/main.zip 下载 ZIP 到系统临时目录并解压，将解压出的文件夹重命名为 jlceda-pro 放入对应 skills 目录，随后清理临时文件。
   - 结构硬校验：确认 <目标目录>/SKILL.md、<目标目录>/references/、<目标目录>/schemas/、<目标目录>/scripts/lib/cli.mjs、<目标目录>/scripts/sch-electrical-audit.mjs、<目标目录>/eval/run-eval.mjs 均直接存在。

3. 离线回归门禁自检（必须全部通过）：
   - 检查 node -v 确认 Node.js >= 18.0.0；
   - 在 <目标目录> 下运行：
     npm test
   - 确认输出 "0 failed"（32 passed, 0 failed）且退出码为 0。

4. 本机嘉立创EDA专业版免配置探测（无需安装扩展，严禁关闭、重启或修改任何已打开的 EDA 窗口）：
   - 探测本机安装的国内版 lceda-pro 或国际版 easyeda-pro 可执行文件（如 Windows 默认 "C:/Program Files/lceda-pro/lceda-pro.exe" 或 "C:/Program Files/easyeda-pro/easyeda-pro.exe"，以及 PATH / 注册表 / macOS / Linux 常见安装位置）。
   - 若找到客户端，仅以只读方式执行 `doctor` 与 `session list`（从 `doctor` 返回的 `value.bridgeVersion` 读取版本号，命令行参数以当前客户端 `--help` 为准；在 Windows PowerShell 中调用 GUI 可执行文件须接 `| Out-String` 捕获 stdout；严禁对 `origin: "user"` 会话调用 close / abort / stop）。

5. 最后按清单向我汇报：
   - Skill 实际安装路径与 32 项回归测试结果；
   - 检测到的嘉立创EDA发行版（lceda-pro / easyeda-pro）、可执行文件路径、bridgeVersion 版本号、是否已在 PATH 中，以及当前已连接的活跃工程会话标题（若客户端未启动请提示我打开）。
```

### 2. 详细配置说明：嘉立创 EDA 需要配置吗？

**结论：使用官方内置 CLI 主通道时，嘉立创 EDA 客户端本身完全不需要任何额外配置（免插件、免改端口、开箱即用）。**

| 通道类型 | 嘉立创 EDA 客户端侧配置 | AI IDE / 本机侧配置 | 适用场景 |
| :--- | :--- | :--- | :--- |
| **主通道：官方内置 CLI（推荐）** | **无需任何配置**（只要版本 `≥ v4.1.70`，推荐 `v4.1.128+`，正常打开并登录即可，无需装扩展） | 将本仓库放到对应 `skills/jlceda-pro` 目录即可；需 `Node.js ≥ 18`（可选把安装目录加入系统 `PATH` 以便直接输入 `lceda-pro`） | 日常原理图/PCB 设计、只读审计、IR 增量编译与回归检查 |
| **备选通道：MCP 网关（`jlc-eda-mcp`）** | **仅走 MCP 时需要**：在嘉立创 EDA「高级 → 扩展管理器」安装 `run-api-gateway.eext` 并保持启用 | 在 AI IDE 的 `mcp_config.json` 中配置 `jlc-eda-mcp` 服务（会自动监听 `127.0.0.1:49620-49629` 与扩展握手） | 需要通过原生 MCP Tool（而非终端 CLI）直接调用单条 API 时 |

**完整配置步骤（仅需 2 分钟）**：
1. **确认基础软件**：安装 `Node.js v18+` 与嘉立创 EDA 专业版（`v4.1.70+`）。打开嘉立创 EDA 并登录你的账号，打开目标工程。
2. **安装 Skill**：使用上方第 1 节的一键指令发给 AI，或手动执行 `git clone` 放到 `~/.gemini/config/skills/jlceda-pro`（Antigravity）/ `~/.claude/skills/jlceda-pro`（Claude Code）。
3. **验证连通（免改任何设置）**：在 Skill 目录下运行只读体检，确认本机 CLI 通道正常打通：
   ```powershell
   # 1. 离线回归自检（应输出 32 passed, 0 failed）
   npm test

   # 2. 对当前打开的嘉立创 EDA 原理图执行零修改只读审计
   node scripts/sch-electrical-audit.mjs
   ```

### 3. 手动安装与下载方式
- **方式 A（Git 克隆安装，推荐）**：
  - **Antigravity**：
    ```bash
    git clone https://github.com/qtfyzzl/jlceda-pro-skill.git ~/.gemini/config/skills/jlceda-pro
    ```
  - **Claude Code**：
    ```bash
    git clone https://github.com/qtfyzzl/jlceda-pro-skill.git ~/.claude/skills/jlceda-pro
    ```
  - **更新到最新版**：进入安装目录运行 `git pull --ff-only`。
- **方式 B（GitHub 源码包直接下载，免 Git）**：
  下载 [main.zip](https://github.com/qtfyzzl/jlceda-pro-skill/archive/refs/heads/main.zip) 解压后，将文件夹重命名为 `jlceda-pro` 并放入上述 `skills/` 目录（确保 `SKILL.md` 直接位于 `jlceda-pro/SKILL.md` 下）；打 `v*` 标签发布后也可从 Releases 下载 `jlceda-pro-skill.zip`。

> 若配合官方 CLI 自动探测脚本使用，建议保留 `%USERPROFILE%\.claude\skills\easyeda-cli\scripts\detect-easyeda-cli.ps1`（Windows）。

### 4. 运行只读电气审计、质量门禁与回归测试

```powershell
# 1. 对当前打开的嘉立创 EDA 原理图执行 E01–E11 只读审计（输出百分制评分与 fix 建议）
node scripts/sch-electrical-audit.mjs

# 2. 启用严格质量门禁（零容忍 WARN 且分数须 >= 90，不达标返回非 0 退出码）
node scripts/sch-electrical-audit.mjs --strict --min-score 90

# 3. 输出 JSON 报告（适合 CI 或 Agent 程序化消费）
node scripts/sch-electrical-audit.mjs --json

# 4. [IR 正向流] 草稿 IR 查库升级 -> 只读预检增量计划 (--dry-run) -> 确认后执行写入 (--apply)
node scripts/ir-resolve.mjs --in circuit.draft.ir.json --out project.ir.json
node scripts/ir-apply-sch.mjs --in project.ir.json --lock project.ir.lock.json --dry-run
node scripts/ir-apply-sch.mjs --in project.ir.json --lock project.ir.lock.json --apply

# 5. [IR 反向流] 手动改图后从当前打开的原理图只读回写同步 IR 与块级漂移锁
node scripts/sch-to-ir.mjs --out project.ir.json --lock project.ir.lock.json

# 6. 运行离线回归评测套件（验证 6 组电路快照 + 7 项模拟计算器 + 19 项 IR 全链路与审计契约）
npm test
```

### 5. 离线模拟与电源定量核算（不依赖打开的 EDA 窗口）

```powershell
# P-MOSFET 防反接热耗散与压降评估（含 25°C 与热态 Rds(on) 温升）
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
