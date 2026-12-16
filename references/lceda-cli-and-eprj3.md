# 嘉立创EDA专业版 官方 CLI（`lceda-pro`）与 `.eprj3` / `Source API` 调理规范

本规范面向支持内置命令行的 **嘉立创EDA专业版桌面端（`lceda-pro` / `easyeda-pro`，最低基线 `v4.1.70+`）**。

> **防过时最高原则**：客户端随版本迭代会不断新增或转正接口（如 `Source API`、等待屏障、新 CLI 子命令）。**一切命令行参数、类名、方法签名、枚举与文件格式字段，永远以本机当前运行客户端的 `--help`、`doc api`、`doc format` 实时输出为唯一权威**；下文具体接口说明均为防御性指引，若与本机 `doc` 输出不同，无条件以本机 `doc` 为准。

---

## 1. 环境探测与 Windows 执行铁律

1. **禁止硬编码路径或盲猜 `PATH`**：每次新会话先运行只读探测脚本（或按探测器结果取绝对路径）：
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File "%USERPROFILE%\.claude\skills\easyeda-cli\scripts\detect-easyeda-cli.ps1" -Text
   ```
   - 探测输出包含：`edition`（`lceda-pro` / `easyeda-pro`）、`executable`（如 `C:/Program Files/lceda-pro/lceda-pro.exe`）、`version`、`onPath`。
   - 若 `ambiguous: true`（同时装了国内版和国际版），先让用户指定并严禁混用；`< 4.1.70` 须先升级客户端。
2. **Windows PowerShell stdout 捕获陷阱（必读！）**：
   - PowerShell 中直接 `$x = & "C:/Program Files/lceda-pro/lceda-pro.exe" --help` **会丢失标准输出**！
   - **必须**在命令末尾加 `| Out-String`（或重定向文件），或者使用 Git Bash；所有路径参数与 JS 内路径统一用正斜杠 `C:/...`。
3. **会前检查三件套（只读探测）**：
   ```powershell
   & $cli doctor | Out-String
   & $cli mode query | Out-String
   & $cli session list | Out-String
   ```
   - `doctor` 看 `connected` 与 `versionMatch`；`mode query` 区分 `ONLINE`（不可切换）、`HALF_OFFLINE`（离线+本地文件）与 `OFFLINE`；`session list` 区分 `origin: "user"`（用户窗口，**严禁 `close` / `abort`**）与脚本新建会话。

---

## 2. 渐进式文档发现（禁止裸导全量命名空间）

**一切命令、API、枚举和文件格式字段以本机安装版本的 `--help` 与 `doc` 输出为唯一权威**（优先于任何旧 Skill 或记忆）：

```powershell
& $cli --search netlist | Out-String
& $cli doc api --search createBoard | Out-String
& $cli doc api --class-name SCH_SourcePrimitiveWire | Out-String
& $cli doc api --class-name SCH_SourcePrimitiveWire --method-name add | Out-String
& $cli doc format --class-name TMSchComponent | Out-String
```

- **红线**：**禁止裸跑 `doc api`（~62 KB / 714 项）或 `doc format`（~67 KB / 199 项）直接进对话**，必须遵循 `--search` → `--class-name` → `--method-name`（`--search` 返回上限 50 项，超出时加类前缀如 `SCH_` / `PCB_` / `DMT_` 缩小范围；search 参数与 narrowing 参数不可混用）。

---

## 3. 原理图优先用异步 `Source API`（快且无需切页）+ 两道等待屏障

相比传统画布接口（`SCH_Primitive*`），`SCH_Source*` 直接面向工程数据源（支持 `.eprj3` 双向同步，不渲染画布、无需目标图页处于激活标签页）：

1. **必须传完整三元组寻址（无隐式当前页）**：
   ```javascript
   const projectId = (await eda.dmt_Project.getCurrentProjectInfo()).uuid;
   const schematic = (await eda.dmt_Schematic.getAllSchematicsInfo())[0];
   const identity = { projectId, schematicName: schematic.name, pageName: schematic.page[0].name };
   ```
   （名称必须从 `getAllSchematicsInfo()` / `getAllSchematicPagesInfo()` 读取，禁止猜测。）
2. **用 `SCH_SourcePin.getGeometry()` 消除坐标盲猜**：
   - 直接返回全部引脚的真实 `side`、`length`、`direction` 与含旋转/镜像的 `bodyBBox`，用于精准推导 `30` 单位引线、端口齐平与碰撞避让（彻底替代老版本人工推算）。
3. **检查内层 `res.ok`、参数取值来源与保留键规则**：
   - 每个 Source 方法独立返回 `{ ok, value, error }`，必须在 JS 代码内显式校验 `if (!res.ok) throw new Error(...)`。
   - **系统库 `libraryUuid` 与 `add` 器件 `name` 取值来源（P0 高频坑）**：
     - 系统库不能瞎猜 `'lcsc'`，必须先调用 `await eda.lib_LibrariesList.getSystemLibraryUuid()` 获取真实 UUID（`0819f05c4eef4c71ace90d822a990e87`）；
     - `SCH_SourcePrimitiveComponent.add` 的 `name` 必须是**精确型号全名**（如 `tlc555qdrg4`、`0603WAF1002T5E`），严禁填缩写或 device `uuid`！建议来自 `getByLcscIds` 的 `name` 或 `batchSearchDevices` 的 `attributes['Manufacturer Part']` / `displayTitle`（或直接使用 `scripts/ir-resolve.mjs` 自动查库绑定）。
   - **Source `get` vs Canvas `get` 返回形态差异 + `addNetLabel` 精度铁律**：
     - `SCH_SourcePrimitiveComponent.get` 返回**单个对象**（内含 `pins` 数组，带 `pinNumber`、`pinName` 与**绝对坐标** `x/y`），与 `LIB_Symbol.getGeometry` 的 `rot=0` 相对坐标互补；而 `PCB_PrimitiveComponent.get` / `getAll` 返回**普通对象数组**（直接读 `.designator`、`.x`、`.y`，切勿调用不存在的 `getState_Designator()`）。
     - Source 写入是**字面几何**（不自动吸附合并）：`addNetLabel(net, x, y)` 必须精确落在引脚端点绝对坐标上（哪怕偏移 10 单位也会直接导致整颗器件悬空！），且每次 `addNetLabel` 会隐式生成导线组。
   - 向 `properties` 传 `Symbol`、`Device`、`Footprint`、`Unique ID` 等内部保留键会被拒（`PARAM_INVALID`），修改前务必先用 `doc api --class-name <Options>` 核对允许字段。
4. **写入后按本机支持情况等待异步屏障（先查 `doc api` 确认可用性）**：
   - **要读磁盘 / `.eprj3` 交接 / 关闭会话 / 切换项目** → 优先检查并调用 `eda.sch_SourceDocument.waitForPersistReady({ projectId })`（云工程返回 `{ notApplicable: true }` 即成功；大工程可适当放宽 `timeoutMs`）。
   - **要在图上查询网表 / 跑 DRC / 区域查询** → 确保目标编辑器已激活后调用 `eda.sch_Document.waitForAllDocsConsistent({ timeoutMs: 60000 })`。
   - **刚新建/重命名/删改工程树或打开标签页** → 按 `doc api` 中 `DMT_Project` / `DMT_EditorControl` 提供的 `waitFor*Ready` 屏障等待就绪。

---

## 4. 会话、`invoke`、`.eprj3` 与 PCB 回退策略

1. **会话生命周期管理**：
   - 打开工程：`open --path "C:/.../MyBoard.eprj3" [--headless true]`；用完自己新建的窗口必须 `session close --session <id> --destroy`，绝不遗留游离渲染窗口，更绝不调用 `stop` / `session abort` 或关掉 `origin: user` 窗口。
2. **`invoke` 脚本调用规范（防 `async function` 静默返回 `null`）**：
   - 较长或生成式 JS 代码禁止内联到 `--code`（Windows 命令行上限约 32 KB 会报 `ENAMETOOLONG`），统一写入临时 `.js` 文件并通过 `--code-file <path> --args '{...}'` 传入（代码内通过 `__CLI__.args` 读取）。
   - **`--code` / `--code-file` 本身就是 async 函数体，严禁自己再包一层 `async function run(){...}`**（否则主流程不会 `await` 它，直接秒级返回 `value: null`）：直接写 `const info = await eda.dmt_Project.getCurrentProjectInfo(); return info;`。
   - `invoke` 外层 `ok: true` 仅代表 JS 执行完毕，业务结果必须检查 `value`；超时（`REQUEST_TIMEOUT`）**不会打断已在运行的编辑器内代码**，不可盲目重试带副作用写操作。
   - 返回 `File`/`Blob` 需先在 JS 内用 `FileReader.readAsDataURL` 转 Base64 再返回。
3. **文件系统与 `.eprj3` 校验边界**：
   - `SYS_FileSystem` 仅允许写 `getProjectsPaths()` 返回的工程根路径之下；调用 `saveFileToFileSystem` 前先用 `doc api --class-name SYS_FileSystem` 核对当前版本的参数列表。
   - `.eprj3`（文件夹化工程）保存即双向实时同步；若生成了完整 `.esch2`/`.epcb2`/`.epan2` 流文件，打开前跑 `format validate --file <path>`（注意同时检查内层 `value.ok` 与 `value.problems`）。
4. **PCB 接口与自动布线动态探测策略（防死绑旧版假设）**：
   - **先探测再选接口**：执行 PCB 读写前，先跑 `doc api --search PCB_Source` 查看当前客户端版本是否已正式下发所需的 `PCB_Source*` 方法；若当前版本尚未导出或仍不完整，则使用成熟的 `PCB_Primitive*` 画布 API（切勿不经探测盲目禁用新版能力，也勿盲调未导出的方法）。
   - **长耗时作业优先异步接口**：调用自动布线等长耗时任务前，先通过 `doc api --class-name PCB_Document` 检查是否提供异步作业接口（如 `startAutoRouting` + `getAutoJobStatus`），优先采用异步轮询替代易阻塞超时的同步长调用。
5. **CLI 内置 MCP 服务**：
   - 新版客户端自身也支持 `lceda-pro --mcp stdio`（本地）与 `lceda-pro --mcp http --port 3030 --token <t>`（远程/网页代理），可与或替代传统 WebSocket Bridge MCP 使用。
