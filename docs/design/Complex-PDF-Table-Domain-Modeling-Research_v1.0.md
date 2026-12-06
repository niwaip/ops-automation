# 复杂业务报表 PDF 语义拆解、领域建模与钩稽校验技术调研报告 (v1.0)

> **背景与目标**：针对高分辨率、多层级、单格嵌套多指标且需跨期对比（年初计划 AP / 期中修订 / 月度滚动）的复杂业务 PDF 报表（如主机厂月度供需送信表），调研 2024–2026 年学术界代表性论文与工业界优秀开源项目，提炼可直接复用到本平台个人沙箱（`personal-sandbox-runner`）的架构范式与算法组件。

---

## 1. 核心问题与业界共识对照

本项目的目标链路为：
`首次上传新格式 PDF` → `版面拆解 + Grill-Me 补齐隐性业务知识 + 抽样大白话验真` → `固化领域模板与布局配方` → `后续同格式 PDF 自动匹配模板 + 小模型局部高精提取 + 数学钩稽自愈` → `跨期（年初/期中/当期）精确变化对比`。

调研表明，这一思路与 2024–2025 年多模态文档解析与 LLM 数据工程的**四大前沿演进方向高度吻合**：
1. **从“整页端到端硬读”转向“先定锚点、再异构局部并发解析”**（如 ByteDance **Dolphin**、华中科大 **MonkeyOCR**）；
2. **从“纯像素比例硬切”转向“物理网格线/合并跨度（`rowspan`/`colspan`）几何重建”**（如 **img2table**、**RapidAI/TableStructureRec**、IBM **Docling**）；
3. **从“提示词软约束”转向“交互式合成可执行数据断言 + 验证驱动靶向重试”**（如 UC Berkeley **DocETL**、**SPADE**）；
4. **从“扁平 Markdown 文本推理”转向“层级树路径规范化 + 神经符号（Neuro-Symbolic）钩稽与对比”**（如 Microsoft **HiTab**、Google **Chain-of-Table**、财报数学钩稽自纠错体系）。

---

## 2. 重点论文深度拆解与借鉴点

### 2.1 两阶段文档拆解：Dolphin & MonkeyOCR
- **Dolphin** (*"Dolphin: Document Image Parsing via Heterogeneous Anchor Prompting"*, ACL 2025, ByteDance)
  - **来源**：https://github.com/bytedance/Dolphin
  - **核心机制**：提出 **Analyze-then-Parse（先分析后解析）** 两阶段范式。Stage 1 在整页尺度仅输出版面元素的边界框锚点（Anchors）与阅读顺序；Stage 2 将各锚点裁剪为高清局部图像，按元素类型注入**异构专属提示词（Heterogeneous Prompts）**并行解码。
  - **可借鉴点**：将页面中的“标题带”、“左上角单元格图例框”、“顶部季度/财年汇总表”、“主表矩阵块”视为**不同语义类型的锚点**，分别配发不同的输出 Schema，避免用同一套通用表格提示词硬套所有区域。
- **MonkeyOCR** (*"MonkeyOCR: Document Parsing with a Structure-Recognition-Relation Triplet Paradigm"*, 2025)
  - **来源**：https://github.com/Yuliang-Liu/MonkeyOCR
  - **核心机制**：提出 **SRR（Structure 结构检测 - Recognition 局部内容识别 - Relation 逻辑关系重组）** 三元组解耦。实验证明 3B 级小模型在 SRR 解耦下显著优于整页直出的 72B 视觉大模型。
  - **可借鉴点**：验证了“**小模型局部 OCR + 外部结构关系重组**”的性价比优势——模型只负责认清局部裁剪块里的字符与数字，跨年表头归属与车系父子树关系放到 Relation 阶段结合几何跨度重建。

### 2.2 交互式规则合成与验证重试：DocETL & SPADE (UC Berkeley EPIC Lab)
- **DocETL** (*"DocETL: Agentic Query Rewriting and Evaluation for Complex Document Processing"*, VLDB 2025)
  - **来源**：https://github.com/ucbepic/docetl
  - **核心机制**：针对复杂文档单次提取准确率低的问题，提供 `Split -> Gather -> Map -> Resolve -> Reduce` 算子体系：
    - `Gather` 算子：切分文档局部块时，自动将外围共享上下文（如跨块表头、前置图例定义）渲染挂载到每个子块上；
    - **Validation-Driven Retry**：每个提取算子绑定确定性校验表达式（Validation Rule），校验不通过时仅对失败分片携带失败原因做局部重试。
- **SPADE** (*"SPADE: Synthesizing Data Quality Assertions for Large Language Model Pipelines"*, PVLDB 2024)
  - **来源**：https://github.com/shreyashankar/spade-experiments
  - **核心机制**：观察用户在原型校准阶段对输出的修改与约束反馈，**自动将自然语言业务要求合成为可执行的 Python 数据质量断言函数（Assertions）**，并过滤掉高误报规则。
  - **可借鉴点**：直接赋能我们的 **`Grill-Me` 互动建模阶段**——当用户确认“▲代表负差”、“1~6月之和等于上半年”、“单格左下角是生产台数”时，系统不仅记录文本说明，而是直接编译为领域模板 JSON 中的**可执行断言规则集（Executable Assertions）**。

### 2.3 层级表格表示与财报数学钩稽：HiTab、TAT-QA & Chain-of-Table
- **HiTab** (*"HiTab: A Hierarchical Table Dataset for Question Answering and Natural Language Generation"*, ACL 2022, Microsoft) & **MultiHiertt / TAT-QA**
  - **核心机制**：研究具有**多级嵌套列头**（如 `年份 -> 月份/区间 -> 子指标`）和**树形缩进行头**（如 `总计 -> 系列合计 -> 燃油/混动 -> 排量`）的统计与财务报表。核心结论是：Markdown 二维扁平表无法无损表达多层父子表头，必须转化为**双树索引坐标（Hierarchical Tuple Indexing）**：
    `(row_hierarchy_path, col_hierarchy_path, cell_slot_metric) -> value`。
- **Chain-of-Table** (ICLR 2024, Google Research) & **2024–2025 财报数学钩稽（Mathematical Reconciliation）研究**
  - **核心结论**：多模态大模型在多行列算术核对与跨表差值计算上存在系统性幻觉；纯靠提示词让 LLM“自我检查算术（Textual Self-Correction）”往往失效。高可靠系统普遍采用**神经符号（Neuro-Symbolic）架构**：
    1. VLM 负责将局部视觉块映射为原子数值；
    2. 确定性代码执行会计/统计恒等式（横向区间加总、纵向父子汇总、表内跨区核对）；
    3. 利用横纵加总残差**交叉定位（Cross-Localization）**出错的具体单元格，对该单元格单独放大重扫或交人工裁决。

---

## 3. 优秀开源项目对比与选型借鉴

| 开源项目 | 仓库地址 | 核心长处 | 适合借鉴的部分 | 不建议直接照搬的部分 |
| :--- | :--- | :--- | :--- | :--- |
| **`img2table`** | `xavctn/img2table` | 纯轻量形态学图像处理提取有线表，毫秒级输出每个单元格 `bbox` 与 `rowspan`/`colspan` | **有线表实线检测、交点拓扑重建与合并单元格跨度推算算法**（零 GPU/重模型依赖，极易内嵌进沙箱） | 内置 OCR 封装较简单，复杂单格多值仍需交由我们的 VLM + 图例模板解析 |
| **`RapidAI / TableStructureRec`** | `RapidAI/TableStructureRec` (`wired_table_rec`) | ONNX 轻量有线表识别，支持轻微弯曲/断线扫描件，输出物理 `cell_bboxes` 与逻辑行列 `logic_points` | **`logic_points: [r0, r1, c0, c1]` 数据契约设计**，以及对断线/虚线框（如送信区间虚线框）的鲁棒恢复思路 | 无需强绑全套 RapidOCR 流水线，仅在纯形态学遇到断线表时作为轻量备选 |
| **`Docling`** (IBM) | `docling-project/docling` | 企业级文档结构化标准，`DoclingDocument` 协议完备 | **`TableCell` 数据模型设计**（同时保存 `row_span`、`col_span`、`column_header`、`row_header` 与像素级 `provenance` 溯源框） | 全量深度学习模型栈体积较大，不宜整体塞入轻量个人沙箱每次冷启动加载 |
| **`PP-StructureV3` / `MinerU`** | `PaddlePaddle/PaddleOCR` / `opendatalab/MinerU` | 通用复杂版面（多栏论文、印章、公式、跨页表）端到端解析标杆 | **跨页表头缝合策略**、**视觉框选可视化调试图（Overlay Debug View）规范** | 面向开放世界通用论文/书籍设计，依赖重；对单格内嵌套 6 个业务子数字的工业供需表仍无领域语义感知 |
| **`DocETL`** | `ucbepic/docetl` | 声明式 YAML/JSON 文档流水线、上下文 `Gather` 与校验重试机制 | **`Profile` 声明式校验规则语法**与**失败分片局部重试（Targeted Re-OCR）控制流** | 其面向长文本 MapReduce 的 Agent 重写器偏重，表格场景用确定性网格分块更稳更快 |

---

## 4. 面向本项目的融合落地蓝图（吸收最佳实践后的最小完备架构）

综合上述论文与开源实践，我们的复杂业务 PDF 解析能力可收敛为 **4 个核心模块**：

1. **轻量有线网格拓扑提取器（借鉴 `img2table` + `Docling` 单元格模型）**
   - 用纯 Python 形态学水平/垂直线检测提取页面内所有封闭表格框与内部网格交点，直接算出每个物理格的 `[x0, y0, x1, y1]` 及逻辑跨度 `[r0, r1, c0, c1]`。
   - **直接收益**：
     - 彻底消灭硬编码归一化坐标，`1月`、`2月` 绝不漏切；
     - 顶部跨列合并单元格（如 `2024年` 横跨 `c1..c13`、`2025年` 横跨 `c14..c16`）自动把年份前缀继承给下属的 `2月`、`3月`，根治跨年同名月份去重丢失问题；
     - 左侧车系栏内的纵向合并与缩进竖线直接映射为父子层级树。

2. **异构锚点 + `Grill-Me` 规则合成器（借鉴 `Dolphin` + `SPADE`）**
   - 首次遇到新格式 PDF 时，对识别出的独立物理框（标题区、左上图例框、顶部汇总表、表头带、行头栏）并发发送异构探针；
   - 通过 `Grill-Me` 交互问答确认**单格方位映射（Cell Slot Schema）**、**符号规则**与**业务关注点**，并挑 1~2 个真实单元格生成“大白话试算结果”供用户一眼验真；
   - 将确认结果编译为声明式 `DomainProfile JSON`（含版面匹配指纹、动态网格提取配方 `LayoutRecipe`、以及可执行断言集 `Assertions`）。

3. **带上下文挂载的小模型并发提取与靶向自愈（借鉴 `MonkeyOCR` + `DocETL`）**
   - 按逻辑行列网格切成小分片，自动挂载对应列的表头路径、对应行的车系树路径及单格图例说明（`Gather` 机制），并发请求小模型输出严格受控 JSON；
   - 执行横纵数学钩稽断言（横向时间累加 = 区间合计列、纵向子项累加 = 父级合计行、主表总计 = 顶部汇总框）；
   - 若出现残差不平，利用横纵残差交叉定位可疑单元格，单独裁剪该格原图 2x 放大触发二次复核（Validation-Driven Retry）。

4. **双树路径规范化台账与神经符号对比引擎（借鉴 `HiTab` + 财报钩稽框架）**
   - 每期验真通过的数据按 `(profile_id, snapshot_role [annual_plan|midterm|rolling], period_edition)` 存入独立台账，原子记录统一采用 `(row_path, target_period, sub_metric) -> numeric_value`；
   - 跨期对比时由 Python 确定性 Join 计算 `当期 vs 年初计划`、`当期 vs 期中/上期` 的增减量与变化率，再交由 LLM 结合领域术语输出异动归因报告。
