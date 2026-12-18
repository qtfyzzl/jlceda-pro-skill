# 嘉立创EDA专业版 PCB 画板规范与复核清单（AI 工程基准）

融合开源硬件 Agent Skill（`easyeda-agent`、`pcb-layout-skill`、`kicad-skills`、`daishuge/pcb-skill`）与电源/信号校核（`gemcad-spice-power`）沉淀为可直接在 `jlc-eda-mcp` 执行的 PCB 规范。

## 0. PCB 设计对话渐进评审与非破坏性微调原则（必守）

在每一次涉及 PCB 设计点（板框尺寸、接插件/器件位置、层数、线宽、过孔、铺铜、局部改线）的对话中，执行修改前必须遵守：
1. **逐点可行性评估**：先针对用户提出的每一句话/每个设计点分析载流温升、回流连续性、射频/电感净空、装配干涉与嘉立创制板工艺（DFM）可行性。
2. **克制提出微调更优方案（严禁大幅魔改）**：如有更佳做法，仅提出**局部微调级**替代方案；默认严格保留用户已锁定的器件坐标、板框外形与已布通的铜线，禁止擅自清空整板走线或大幅度挪动无关模块。
3. **确认后再落图**：简明对比原方案与微调建议，获得用户明确确认后再调用 `pcb_*` API 执行写入。

## 1. 原理图转 PCB 与前期计算门禁

在执行 `pcb_Document.importChanges()` 之前，必须先过数值与连通门禁（**禁止靠心算凑线宽或位置**）：

1. **原理图拓扑与模拟/电源前置审计（与客户端原生 ERC/DRC 互补）**：
   - 先用 `doc api --class-name SCH_Drc` 确认并运行当前客户端原生检查（若当前版本原生接口支持返回违例明细则一并处理）；同时运行只读脚本 [sch-electrical-audit.mjs](../scripts/sch-electrical-audit.mjs) 覆盖原生 DRC 不涉及的模拟降额与电源策略，确认 `ERROR == 0`（详尽规则见 [analog-electrical-rules.md](analog-electrical-rules.md) 及 [power-architecture-and-bom-strategy.md](power-architecture-and-bom-strategy.md)）。
2. **模拟/电源与总线数值校核**：
   - **开关电源（Buck/Boost）**：按目标输入/输出算占空比与导通窗口；电感纹波按 `25–40%` 选取且满足 $I_{sat} \ge 1.25 \cdot I_{peak}$、$I_{dc} \ge 1.15 \cdot I_{rms}$；MLCC 去耦电容必须计入**直流偏压降额**（X5R/X7R 在额定耐压下有效容值常跌至标称的 **30–60%**）；输入电容承受 RMS 纹波电流 $I_{Cin,rms} = I_{out}\sqrt{D(1-D)}$。
   - **LDO 热裕量**：核算 $P_{diss} = (V_{in,max} - V_{out}) I_{out,max}$ 与结温 $T_J = T_A + P_{diss} R_{\theta JA}$。
   - **I2C 上拉校准**：$t_r \approx 0.8473 \, R_p C_{bus}$（对照 100 kHz `1000 ns` / 400 kHz `300 ns`），且满足 $R_p \ge (V_{DD} - V_{OL,max}) / I_{OL,min}$、无跨电压域倒灌与 7-bit 地址冲突。
   - **外露端口**：USB-C、供电输入与外露 I/O 具备 TVS/ESD 保护（$V_{RWM} > V_{rail,max}$，钳位电压低于被保护引脚极限耐压）。

## 2. P0–P7 固定布局优先级

严格按优先级固定器件坐标（`pcb_*` 画布单位 **`mil`**，`1 mm ≈ 39.3701 mil`）：

- **P0 机械与对外接口**：板框（层 `11` `BOARD_OUTLINE`）、定位孔、USB-C/排针/开关/大电流端子（统一朝向板边向外）。
- **P1 射频天线净空**：Wi-Fi/BLE 模组（如 ESP32-S3）天线端须伸出板边或在其下方/周围用 `pcb_PrimitiveRegion.create` 设置全层**禁布/禁铺铜区**（Cutout / Keepout）。
- **P2 功率转换关键环路**：DC-DC 芯片（如 TPS54331）、功率电感、续流二极管、自举与输入输出电容紧凑围成最小面积闭环，SW 开关节点铺小面积宽铜皮减少辐射。
- **P3 紧邻退耦与晶振**：每个 IC 供电脚就近贴放 `100 nF` 去耦电容（$\le 2\text{ mm}$ ≈ `80 mil`，小容值更靠近引脚，大容值在外侧），电容 GND 端就近打地过孔直连参考地平面；`COMP` 补偿、晶振负载与精密模拟滤波器须采用 `C0G/NP0` 电容，晶振贴近 MCU 并做局部包地。
- **P4 功能分区隔离与完整地平面**：反对盲目把地平面大刀割裂导致高频回流绕远；采用“空间功能分区 + 完整参考地平面”，让大电流（舵机/DC-DC 开关回路）与微弱模拟/传感器区在几何上各自就近回流互不交叉；电流采样分流器必须从焊盘内侧走开尔文四线差分，LC/磁珠滤波须按 Middlebrook 阻尼准则防谐振尖峰且磁珠额定电流 $\ge 2\times I_{DC}$。
- **P5 安装与可达性（`layout-lint`）**：核对器件外框（Courtyard）无重叠，大焊盘（接插件、电源焊盘）周边留足焊接/散热操作空间。

## 3. 布线、Net Class 分级与铜皮策略

1. **禁止全板单一细线宽**：
   - 使用 `pcb_Drc.createNetClass` 与 `pcb_Drc.addNetToNetClass` 对网络分类。
   - 普通信号 / I2C / UART：`6–10 mil`（常用 `8–10 mil`）；`3V3` / 分支电源：`15–25 mil` 或铺铜；大电流舵机 / `VIN` 主母线按温升载流加宽走线或直接用多边形铜皮（Pour / Region）连接，换层必须并联**多颗过孔**分流。
2. **回流路径与换层约束**：
   - 保持参考地平面完整，高速/时钟/USB 差分线（`pcb_Drc.createDifferentialPair`）严禁跨过电源/地平面分割缝隙。
   - 高频/高速信号换层时，在信号过孔旁紧邻放置**回流地过孔（Stitching Via）**。
   - 走线采用 45° 折线或圆弧过渡，禁止 90° 锐角或楼梯状锯齿走线。
3. **2 层板 vs 4 层板铺铜策略分离**：
   - **2 层板**：主要采用顶层/底层大面积 GND 铺铜（`pcb_PrimitivePour.create` + `rebuildCopperRegions`），密集补打上下层缝合地孔，避免被横穿走线切成细长铜皮瓶颈（Plane Neck）或孤岛。
   - **4 层板**：用 `pcb_Layer.setTheNumberOfCopperLayers` 与物理层叠配置，严格保留完整内电地层（避免在内电地层穿插大量信号线）。

## 4. 高速接口差分对与 ESD 泄放路径专项布线（`zhbi98/pcb-layout-design` + `ChengminLi/AI-PCB-layout` 蒸馏）

> 本节的硬规则蒸馏自 GitHub 高热度专项布线仓库（DDR / USB / CAN 差分对与 ESD 泄放路径）与功率电子设计审查仓库（开关回路 / 门极驱动回路 / 爬电距离）。**凡板上出现 USB、以太网、CAN、RS485、DDR、LVDS、MIPI、SD 卡或高速 ADC/DAC 接口，必须先读本节再布线**；纯低速 GPIO / I2C / UART 板可跳过。

### 4.1 差分对通用硬规则（USB / CAN / RS485 / LVDS / 以太网）

1. **等长与等间距（首要）**：差分对两根线必须**并行、等长、等间距**，长度差控制在协议允许的 skew 上限内（USB 2.0 通常 `≤ 50 mil`，CAN `≤ 100 mil`，具体以信号速率折算）。长度补偿（Serpentine）做在**失配源头附近**，不做在靠近连接器/端接电阻的一侧。
2. **阻抗连续**：差分阻抗（USB 90Ω / CAN 120Ω / LVDS 100Ω）由线宽、线距、参考层决定，布线全程不得突变；**换层必须成对换**，且每对过孔旁放回流地过孔（Stitching Via）维持返回路径连续。
3. **参考平面完整**：差分对严禁跨过地平面 / 电源平面分割缝隙；若被迫跨缝，在缝隙两侧紧邻补缝电容（跨接电容）或改为连续参考层。
4. **对内 / 对间间距**：对内间距（线距）保持恒定；**对间间距 `≥ 3×` 对内线距**，避免串扰；差分对与其它高速信号 / 时钟 / 晶振保持 `≥ 20 mil` 净空。
5. **严禁 90° 与阶梯**：只用 45° 折线或圆弧过渡；拐角处保持线距恒定，不做"宽窄相挤"。

### 4.2 专项接口要点

- **USB 2.0（90Ω 差分）**：`D+`/`D-` 等长走线，差分对优先布在**顶/底层单一层**不换层；USB 连接器到 ESD 器件、再到主控的路径尽量短；USB 3.x 的 `SSTX±`/`SSRX±` 超高速对须独立屏蔽与更严等长。
- **CAN（120Ω 差分，端接电阻）**：`CANH`/`CANL` 差分走线，**端接电阻 `120Ω` 必须放在总线最远两端**（不是随便放中间）；CAN 收发器到连接器路径短，ESD/TVS 紧贴连接器。
- **RS485**：`A`/`B` 差分，端接 `120Ω` 置于总线物理两端；终端电阻旁预留偏置电阻焊盘（`560Ω`/`560Ω` 偏置，按总线长度决定是否贴）。
- **以太网 / RMII**：`TX±`/`RX±` 差分对，磁珠/变压器（MagJack）紧贴连接器，变压器初级/次级地隔离清楚；差分对跨变压器前后参考平面不割裂。
- **DDR / 存储**：时钟差分对优先且最短；同组数据线（Byte Lane）**组内等长**（`DQS` 相对 `DQ` 留固定偏置）；地址/命令线相对时钟参考统一等长；`VREF` 走线加宽并远离噪声。

### 4.3 ESD / TVS 泄放路径硬规则（先过保护，再进芯片）

1. **物理位置铁律**：ESD/TVS 器件**紧贴连接器/插座焊盘**（`≤ 100 mil`），绝不允许把 TVS 放在连接器和被保护芯片之间的**远侧**。
2. **电流泄放路径短而粗**：从连接器信号脚 → TVS → **GND 平面**的路径必须最短、最粗、直接打地过孔；**严禁用细长走线把 ESD 电流先绕到主控再回流**。
3. **信号路径顺序**：`连接器 → TVS/ESD → (串阻/共模电感) → 被保护芯片`；**TVS 必须位于信号进入 PCB 后的第一级**，让浪涌在离入口最近处被钳位泄放，不穿过敏感电路。
4. **单点接地**：ESD 泄放地过孔直连参考地平面，不与模拟地 / 传感器地共享狭窄回流路径；泄放过孔 `≥ 2` 颗并联降感。
5. **接口地脚**：USB/HDMI/以太网外壳地（Shield GND）单独走线，经**磁珠 + 电容**或直接多点接地，避免外壳噪声直接注入信号地。

### 4.4 功率回路 / 门极驱动回路（`ChengminLi/AI-PCB-layout` 蒸馏）

1. **开关回路最小面积**：Buck/Boost 的 `输入电容 → 开关管 → 电感 → 输出电容` 高频 `di/dt` 回路面积最小化；SW 开关节点铜皮**短而宽**（减小辐射），不铺大面积。
2. **门极驱动回路**：栅极电阻紧贴 MOS 栅极，驱动回路（Driver → 栅阻 → MOS 栅极 → 源极 → Driver 地）面积最小，源极开尔文采样单点回地，避免功率地噪声窜入门极。
3. **爬电距离 / 电气间隙**：高压节点（> 48V，市电整流、PFC）按安规留爬电距离；跨高低压区的地平面严格隔离并标识，禁止走线跨越隔离带。
4. **热铜皮**：大电流 MOS / 二极管利用敷铜 + 多颗热过孔把热导到背面铜皮散热，核算温升不要只靠正面铜皮。

## 5. `jlc-eda-mcp` PCB 高频接口与签核门禁

- **常用接口链**：
  - **导图前置绑定检查（重要）**：`pcb_Document.importChanges(schUuid, true)` 要求原理图与目标 PCB 归属于同一个 **Board（`Schematic1 → Board1 → PCB1`）**；游离新建、无 `parentBoardName` 绑定的 PCB 直接调 `importChanges` 会失败，需先确认或创建 Board 关联。
  - **返回值形态提醒**：`pcb_PrimitiveComponent.getAll()` / `get()` 返回**普通对象数组**，直接读取 `c.designator`、`c.x`、`c.y`（单位 `mil`），不要臆造 `getState_*()` 方法；移动器件用 `pcb_PrimitiveComponent.modify(primitiveId, { x, y })`。
  - 规则：`pcb_Drc.createNetClass` / `addNetToNetClass` / `overwriteNetRules` / `check`
  - 图元：`pcb_PrimitiveComponent.getAll` / `modify`、`pcb_PrimitiveLine.create`、`pcb_PrimitiveVia.create`、`pcb_PrimitivePour.create` / `rebuildCopperRegions`、`pcb_PrimitiveRegion.create`
  - 自动布线联动：`pcb_ManufactureData.getDsnFile` → FreeRouting → `pcb_Document.importAutoRouteSesFile`
  - 导出：`pcb_ManufactureData.getGerberFile` / `getBomFile` / `getPickAndPlaceFile` / `get3DFile`（配合 `gemcad_viewer_open` 或 `gemcad_check_step` 查看 3D 装配与结构）
- **布线后“超越普通 DRC”四项必查**：
  1. **电源细线排查**：逐条核查电源网络 `pcb_Net.getAllPrimitivesByNet`，确认无局部被误拉成 `6–10 mil` 细线或单颗小过孔卡脖子；
  2. **菊花链地排查**：大电流与传感器地是否靠整面地铜皮回流而非串联细地线；
  3. **噪声耦合排查**：`FB` 反馈线、晶振、I2C 是否远离电感底下与 `SW` 高压摆率开关节点；
  4. **制造导出复核**：运行 `pcb_Drc.check` 并检查丝印不压焊盘、板边工艺留白、以及最终打包输出的 Gerber / BOM / 坐标文件是否完整一致。
