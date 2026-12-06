---
name: structured-report
zh_name: "高密结构化报表解析与跨期分析"
description: "通用高密结构化 PDF 报表（如汽车供需表、多期产销存台账、嵌套网格报表）的无损解析、图例建模、数学钩稽自愈与跨期对比 Excel 导出技能。"
tags:
  - "structured-report"
  - "pdf"
  - "vision"
  - "supply-demand"
  - "reconciliation"
  - "xlsx"
triggers:
  - "汽车供需表"
  - "供需表"
  - "汽车供需"
  - "订单会送信"
  - "高密报表"
  - "结构化报表"
  - "跨期对比"
  - "钩稽校验"
  - "拆解"
  - "生成配置"
  - "抽样核对"
  - "拆解报表"
  - "报表配置"
  - "提取报表"
  - "多期对比"
  - "月度供需"
  - "structured-report"
  - "car_supply_demand"
deliverables:
  - ".xlsx"
  - ".json"
input_formats:
  - ".pdf"
requires_execution: true
inspect_requires_execution: true
pdf_vision_policy: "sliced_only"
execution_mode: tool_workflow
default_rounds: 5
---

# 高密结构化报表解析与跨期分析 (`structured-report`)

本技能提供零宿主耦合的通用高密报表解析工具链（位于 `scripts/report_cli.py`），通过**像素级网格线拓扑检测 + 语义锚点切片 + 分块对齐多模态 VLM 读数 + 数学钩稽高倍率自愈 + 跨期对比 `.xlsx` 导出**，实现高密度复杂 PDF 报表的可审计、可复算解析。

## 1. 核心原则与红线

- **预装依赖就绪，严禁 `pip install`**：沙箱已预装 `pypdfium2`、`pdfplumber`、`pypdf` 等解析依赖且本技能脚本开箱即用，**严禁执行 `pip install` / `apt` 安装第三方包或另写临时依赖安装命令**。
- **严禁调用 `pdf_zone_extract` 或 `pdftotext` 硬读整页高密报表，也严禁直接对整页大 PDF 或 `page_*_anchors_preview.png` 调 `vision_inspect` 读主矩阵数字**：必须先通过 `bash` 调用 `{SKILL_DIR}/scripts/report_cli.py`（`triage` / `extract` / `query` / `decompose`）完成高精度切图与结构化分块提取。
- **优先命中已有配置按需提取**：当 `triage` 返回 `matched_profile`（如 `car_supply_demand`），或 `list` 中已有匹配的 `active` 配置（如标题为供需表/订单会送信）时，**禁止用 `summary_box` 汇总表替代主矩阵月度单元格，也禁止在未创建 JSON 文件时盲调 `dry-run`**：
  - 若用户仅询问**特定行或特定月份区间**的局部指标（如只查“NVMC 合计”或特定月份，无需全表钩稽或导出 `.xlsx`），请优先使用局部精确提取：`extract --profile <profile_id> --row "<行关键字>" --target-period "<月份>"`（可省略 `--target-period` 先看全部列期，单次仅需数秒）；
  - 若需要全表多维分析、跨期对比 (`diff`) 或导出 `.xlsx`，则调用 `extract --profile <profile_id> --period ... --revision ...` 提取并自动钩稽，再通过 `query <snapshot_id> --row "..." --period "..."` 精确读取目标行与目标月份的所有槽位数值。
- **看图核对规则**：`decompose` 和 `dry-run` 会在 `/workspace/.report-analyst/` 下生成高清局部切片 `.png`（如 `legend_box`、`top_header`、`left_stub`、`dry_run_cell_*.png`），请使用 `vision_inspect` 查看这些**局部切片 PNG** 获取真实字段与数字，**严禁不看切片图就凭空编造 JSON 配置或样本数字**。
- **四态单元格建模**：严格区分 `numeric`（数值，含 `▲` 负号与 `±0`）、`blank`（空白）、`formula_na`（`#DIV/0!` / `#N/A`）、`illegible`（`[模糊不可辨认]`），严禁把空白或公式错误强行当成 `0`。
- **先抽样验真，再全表提取**：遇到未匹配到 `active` 配置的新报表版式时，必须先 `decompose` + `dry-run` 抽样 2 个代表性单元格请用户确认口径后，再执行 `save-profile --confirmed` 激活。
- **数学钩稽强制校验**：全表提取后默认执行 `reconcile_snapshot`；发现超容差项时自动对涉事单元格进行 450 DPI + 2x 放大复读自愈；仍不平则如实标记 `unreconciled=True` 并在报告中披露。
- **目录隔离**：技能目录（`profiles/`）只存干净的领域契约，具体工作区切片、原件归档、快照与导出表统一存放在 `/workspace/.report-analyst/` 或 `/workspace/*.xlsx`。

## 2. 标准 CLI 工作流 (`scripts/report_cli.py`)

统一入口：`python3 {SKILL_DIR}/scripts/report_cli.py --workspace /workspace <command> ...`

1. **分诊 (`triage`)**（所有报表任务的第一步）：检查 SHA-256 是否已入库，并匹配已激活的 `profile`：
   ```bash
   python3 {SKILL_DIR}/scripts/report_cli.py --workspace /workspace triage "<PDF绝对路径>"
   ```
   - **表头上方/表外宏观汇总栏与列批注快速提取 (`summary`)**（**无论是否匹配到 `profile` 均适用**）：若 `triage` 返回 `auxiliary_summary_regions_count > 0`（或用户询问表头上方独立汇总栏、季度/半年度/年度总览卡片、同比/进度、或列上方批注横幅），**请直接执行 `summary`**（自动 450 DPI 几何切卡、结构化转录全部并排汇总卡片及 `column_annotations` 列批注并落盘缓存），**不要去主表快照里硬找或估算**：
     ```bash
     python3 {SKILL_DIR}/scripts/report_cli.py --workspace /workspace summary "<PDF绝对路径>" --page 1
     ```
     - 注：`extract`（靶向提取）与 `summary` 均会自动返回 `column_annotations`（主表列头正上方的局部横幅/虚线框批注及其对应的 `cols` / `periods`），可直接定位被特殊标注的月份或区间后再按对应 `period_key` 靶向提取主表行数据。
   - **主表行列明细查询**：
     - 若 `next_action == "answer_from_snapshot"`：直接运行 `query <snapshot_id> --row "<目标行名>" --period "<目标周期，支持逗号多选>" --slots "<可选指标槽位>"` 回答，无需重复提取（`--row` 自动忽略空格，`--period` 与 `--slots` 均支持逗号多选）。
     - 若 `next_action == "extract_targeted"`（表示旧快照存在未平钩稽项）或 `next_action == "extract"` 且用户询问**主表中特定行与特定月份/区间**，**严禁自写 `pdf2image` 切图，也严禁手工用宽 `crop_box` 一次截多列调 `vision_inspect`**，请直接套用 `triage` 返回的 `recommended_command_template`，并将 `<...>` 替换为用户本轮真实询问的 PDF 路径、行名、周期与槽位：
       ```bash
       python3 {SKILL_DIR}/scripts/report_cli.py --workspace /workspace extract "<PDF绝对路径>" \
         --profile <matched_profile> --period <period> --revision <revision> \
         --row "<用户提问的目标行名>" --target-period "<用户提问的目标周期，支持逗号多选>" \
         --slots "<可选：所需指标槽位，支持逗号多选>" --quiet
       ```
       - **输出与防截断注意**：`--row`、`--target-period` 与 `--slots` **均支持逗号多选**（如 `--row "2.5L 24/6/3 L/O,2.0L 24/3/8 L/O"`），建议先用精准行名与 `--slots` 精简输出（或使用 `--output /tmp/out.json` 写出纯净 JSON）；CLI 进度提示打印在 `stderr`，**严禁加 `2>&1` 后直接交给 `json.load`**。若工具返回中出现 `已自动截断` 或 `已为控制上下文预算折叠` 提示，**严禁凭记忆估算或编造缺失数值**，必须缩小 `--row` / `--slots` 重新提取后再作答。
2. **版式拆解与图例/局部视觉核验 (`decompose`)**（新表入库，或需要查看图例框、多带高清表头/汇总切片时均可使用）：
   ```bash
   python3 {SKILL_DIR}/scripts/report_cli.py --workspace /workspace decompose "<PDF绝对路径>" --page 1
   ```
   - `decompose` 会自动输出 450 DPI 多分带高清切片（`page_1_summary_box*.png`、`page_1_top_header.png`、`page_1_legend_box.png` 等），可直接配合 `vision_inspect` 对目标局部切片进行视觉复核。
3. **抽样验真 (`dry-run`) 与激活 (`save-profile`)**：
   ```bash
   python3 .../report_cli.py dry-run "/workspace/报表.pdf" --profile-draft draft.json
   # 用户确认后：
   python3 .../report_cli.py save-profile --profile-draft draft.json --confirmed
   ```
4. **全表提取 + 钩稽自愈 + 单期导出 (`extract`)**：
   ```bash
   python3 .../report_cli.py extract "/workspace/报表.pdf" \
     --profile car_supply_demand --period 2024-06 --revision 0604 \
     --role rolling_period --export-xlsx "/workspace/2024-06_供需提取.xlsx"
   ```
5. **跨期对比与 `.xlsx` 导出 (`diff`)**：
   ```bash
   python3 .../report_cli.py diff \
     --base "car_supply_demand__2024-05__0504" \
     --target "car_supply_demand__2024-06__0604" \
     --xlsx "/workspace/跨期对比分析.xlsx"
   ```
6. **快照检索与配置查询 (`query` / `list` / `reconcile` / `export-profile`)**：
   - `query <snapshot_id> --row "NVMC" --period "2024-06"`：按行名与周期精准检索已提取快照的 14 槽位原子事实。
   - `list`：列出已加载配置与已归档快照台账。
   - `reconcile <snapshot_id>`：对已有快照重跑钩稽核对与高倍率自愈。
   - `export-profile <profile_id> --output out.json --strip-instances`：导出脱敏可复用配置。

## 3. 内置已激活领域配置

- `car_supply_demand`（汽车月度供需送信表）：支持 14 槽位嵌套单元格（生产/订单/销售/在库/剩余订单及其年计差/前回差/前年比/月数），内置 H1、CY2024、FY2024 横向钩稽断言。
  - 核心精确 `slot_id`：`production`（生产）、`order`（订单，单数）、`sales`（销售）、`inventory`（在库）、`rem_order`（剩余订单）；差值与月数槽位：`prod_ap_diff`、`prod_prev_diff`、`order_ap_diff`、`order_prev_diff`、`sales_yoy`、`sales_ap_diff`、`sales_prev_diff`、`inv_months`、`rem_order_months`。
