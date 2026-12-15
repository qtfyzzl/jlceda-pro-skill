# 声明式电路中间表示层（Circuit IR v1）架构契约与渐进路线图

本规范旨在将 **“AI 的电路/布局工程判断”** 与 **“嘉立创 EDA 底层 API 的机械坐标/属性脏活”** 彻底解耦，并针对工程落地中最易失控的 6 个边界问题立下硬性架构契约。

---

## 一、六大核心架构契约（Must-Hold Invariants）

### 1. 引脚双键寻址（`NAME#NUMBER`）与引脚组消歧规则
- **编译态强制双键**：编译态 IR（`stage: "canonical"`）中所有引脚引用必须写作 **`DESIGNATOR.PIN_NAME#PIN_NUMBER`**（如 `U3.VIN#2`、`D1.K#1`、`U1.GND#44`），严禁仅写 `U3.VIN`。
- **草稿态确定性消歧（严禁“默认取第一个”）**：在查库前草稿态（`stage: "draft"`）若写了 `U1.GND` 或 `U4.IN+`，`ir-resolve` 按顶层 `pinGroups` 策略裁决：
  - 若该引脚名在器件内**唯一** → 自动升级锁定为 `NAME#NUM`；
  - 若存在**多个同名引脚**且属于 `pinGroups.mergePowerPins`（默认 `["GND", "PGND", "AGND", "EP"]`）→ 确定性展开为全部同名电源/地引脚列表；
  - 若存在**多个同名引脚**且属于 `neverMergePins`（如 `NC`/`DNC`）或普通信号/多通道引脚（如双运放 `IN+`、多组 `VDD` 未声明合并）→ **直接抛出 `ERR_AMBIGUOUS_PIN` 硬错误并列出所有候选 `#NUM`**，绝不隐式盲取第一个。

### 2. 语义朝向意图（`orient`）替代手写 `rotation`
- **AI 只定信号流朝向，脚本反解角度**：IR 组件层不让 LLM 直接计算 `0/90/180/270` 旋转角，而是声明**引脚方位意图**：
  ```json
  "orient": {
    "primary": { "pin": "VIN#2", "side": "left" },
    "secondary": { "pin": "PH#8", "side": "right" }
  }
  ```
- **实测几何置换反解**：基于嘉立创 EDA 原理图 Y 轴向上逆时针旋转环 `['right', 'top', 'left', 'bottom']`（每 `+90°` 逆时针步进 1 位），编译器由 `rot=0` 原始引脚方位唯一反解出 `rotation ∈ {0, 90, 180, 270}`；若 `secondary` 因符号原生脚位无法在无镜像下同时满足，发出 `WARN_ORIENT_SECONDARY_RELAXED`（默认不镜像芯片以免文字倒置，除非显式设置 `allowMirror: true`）。

### 3. 混合块级增量 Diff（拒绝脆弱的 `4N` 最小线段 Diff）
- **放弃线段级图同构 Diff**：嘉立创客户端会自动合并共网正交导线为扁平 `4N` 数组，做最小线段级增删复杂度极高且极易留残线。
- **模块粒度重绘 + 器件原地 `modify` 保 PCB 关联**：
  - 以功能分区框 `blockId` 为最小增量编译单元，对每个 `block` 计算确定性内容哈希 `blockDigest`；
  - 未变更的 `block` **零 API 调用跳过**；
  - 发生变更的脏 `block`：**同 `designator` 既有器件一律原地 `modify` 更新坐标/朝向/属性（严格保留 `uniqueId` 与 `supplierId`，不断开已同步的 PCB 封装与已布铜线！）**，仅将该 `block` 所属的内部旧导线、旧 `NetFlag` 清空并按新拓扑一次性干净重绘。

### 4. 跨阶段显式传递布局工程意图（`role` / `signalClass` / `placementHint`）
- 防止两阶段拆分后第二阶段看不到原始工程约束而退化为“盲排格子”，`circuit.ir.json` 在第一阶段即内嵌布局意图字段：
  - `blocks[].role`：`power_input` | `buck_switching` | `ldo_linear` | `mcu_core` | `analog_afe` | `sensor_bus` | `actuator_drive` | `io_interface`
  - `components[].signalClass`：`power_high_di_dt` | `switching_node` | `analog_sensitive` | `clock_rf` | `digital_bus` | `general`
  - `components[].placementHint`：如 `{ "near": "U3.VIN#2", "maxDistGrid": 40, "note": "输入退耦紧贴 VIN" }`，供第二阶段布局与审计器双重校验。

### 5. 单一事实源（IR as SSOT）+ 画布漂移门禁 + `sch-to-ir` 回写
- **架构承诺**：启用 IR 工作流时，**`*.ir.json` 为唯一事实源（SSOT），EDA 画布为编译渲染目标**。
- **防覆盖漂移门禁（Drift Guard）**：每次编译或导出均生成 `*.ir.lock.json` 记录各块的画布快照摘要 `canvasDigest`。下次正向编译前先采样当前画布摘要：若用户在 EDA 界面做了手动修改导致摘要不一致，编译器立即报 `ERR_CANVAS_DRIFT` 中止写入，提示用户先运行 **`node scripts/sch-to-ir.mjs`（反向回写同步 IR）** 或显式传 `--force-ir`，杜绝静默覆盖用户心血。

### 6. Critic 审校闭环防震荡上限（`≤ 3` 轮）与独立物理验证分层
- **防死循环熔断**：自动“生成 → 审计挑刺 → 按 `fix:` 修图”闭环强制设置 `maxIterations: 3` 与**缺陷集合哈希环检测（Cycle Detection）**；一旦某轮修复后缺陷指纹重复出现或满 3 轮仍未收敛，立即熔断并输出冲突权衡项交由人工拍板。
- **清醒界定验证独立性**：同模型 + 同套静态规则的 Critic 主要价值在于**剥离生成者的上下文盲区**；更高阶的物理真值独立验证（**NGSpice 瞬态/环路仿真 + Datasheet 极限参数表交叉核对**）作为二期增强验证源接入，不在一期盲目堆砌复杂度。

---

## 二、循序渐进三阶段实施路线图

| 阶段 | 状态 | 核心交付物 | 工程目标与风险边界 |
| :--- | :---: | :--- | :--- |
| **Phase 1：契约、核心引擎与只读反向提取** | **已落地** | [schemas/circuit-ir.v1.schema.json](../schemas/circuit-ir.v1.schema.json)<br>[scripts/ir-core.mjs](../scripts/ir-core.mjs)<br>[scripts/sch-to-ir.mjs](../scripts/sch-to-ir.mjs) | 钉死双键消歧、`orient` 旋转角反解、Schema 校验、块级漂移指纹与 Critic 熔断器；支持**纯只读**将任意已打开的嘉立创原理图一键导出为标准 IR v1 + Lock 基线（零改图风险）。 |
| **Phase 2：库器件与符号几何解析器** | **已落地** | [scripts/ir-resolve.mjs](../scripts/ir-resolve.mjs) | 输入草稿态 `circuit.draft.ir.json`，**优先复用 `"project"` 工程库**（防更新弹窗），再走 `batchSearchDevices` 检索立创系统库（优选 `Basic Part`、拒绝无封装裸符号），调用 `LIB_Symbol.getGeometry` 纯只读读取 `rot=0` `bodyBBox` 与引脚表，自动求解 `solvedRotation` 并升级为 `canonical` 双键 IR。 |
| **Phase 3：块级增量正向编译器** | **已落地** | [scripts/ir-apply-sch.mjs](../scripts/ir-apply-sch.mjs) | 默认 `--dry-run` 只读预检；前置校验 `ir.lock.json` 防画布漂移（`ERR_CANVAS_DRIFT`）；走 `SCH_Source*`（天然不弹版本更新框）对未变模块 `0` 调用跳过，对脏模块既有同位号器件原地 `update`/`replace`（保 `Unique ID` 不断 PCB 铜线），重绘模块内正交线与直立 `NetFlag` + `setNoConnect` + 双等待屏障 + 自动触发 `E01–E11` 审计验收。 |
| **Phase 4（远期增强）：独立物理仿真交叉验证** | 规划中 | `NGSpice` / Datasheet 核对 | 在静态门禁与 Critic 之外引入独立电路求解器对环路相位裕度、浪涌与瞬态跌落做二次物理验证。 |

---

## 三、Circuit IR v1 全链路工具快速使用（Phase 1–3 已闭环）

```powershell
# 1. [Phase 2] 将草稿态 IR 解析升级为 Canonical 双键 IR（自动查工程库/立创库、读符号 bbox、反解旋转角，零修改画布）
node scripts/ir-resolve.mjs --in circuit.draft.ir.json --out project.ir.json

# 2. [Phase 3 · 默认只读预检] 生成块级增量编译计划（校验漂移锁、输出脏模块与拟执行操作统计，不改画布）
node scripts/ir-apply-sch.mjs --in project.ir.json --lock project.ir.lock.json --dry-run

# 3. [Phase 3 · 获准后写入] 执行增量写入 + 双等待屏障 + 更新 ir.lock.json + 自动跑 E01–E11 评分验收
node scripts/ir-apply-sch.mjs --in project.ir.json --lock project.ir.lock.json --apply

# 4. [Phase 1] 当用户在 EDA 手动改图后，从画布只读反向回写同步 IR 与漂移锁（消除 ERR_CANVAS_DRIFT）
node scripts/sch-to-ir.mjs --out project.ir.json --lock project.ir.lock.json

# 5. 离线校验任意 Circuit IR v1 文件合法性
node scripts/ir-core.mjs validate project.ir.json
```
