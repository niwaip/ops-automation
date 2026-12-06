# 结构化业务报表解析 Skill 设计共识 (v1.0)

> 来源：2026-12-02 `/grill-with-docs` 4 轮设计评审结论。术语见 [GLOSSARY.md](../../GLOSSARY.md)，架构边界见 [ADR-006](../adr/ADR-006-portable-skill-zero-host-coupling.md)，技术调研见 [Complex-PDF-Table-Domain-Modeling-Research_v1.0.md](./Complex-PDF-Table-Domain-Modeling-Research_v1.0.md)。

## 1. 定位与边界

| 维度 | 决策 |
| :--- | :--- |
| 能力定位 | 通用“结构化业务报表”子系统，汽车供需表只是第一个内置**报表模板** |
| 激活条件 | ① 上传 PDF 命中已有模板指纹；② 用户明确要求建模 / 入库 / 跨期对比。合同、论文等仍走通用阅读 |
| 未建模报表的单点提问 | 先局部看图直接回答，末尾提示“回复‘开始建模’可固化模板”；不强制打断 |
| 版面范围 | 单页及多页续表的**有线网格**报表（扫描件 + 矢量 PDF）；无网格线纯空白对齐扫描表不在范围内 |
| 多页处理 | 列网格同构的连续页自动纵向缝合，无表头续页继承首页**标准周期键**；非同构页（封面、图表、纪要）跳过并在回执说明 |

## 2. 架构：零宿主耦合的可迁移 Skill

```
skills/structured-report/
├── SKILL.md              # 宿主 Agent 编排：分诊 → Grill-Me → 抽样验真 → 入库 → 对比
├── requirements.txt      # 纯 pip 依赖，无系统级 poppler
├── scripts/report_cli.py # 确定性重活，禁止 import dsh_modules
└── profiles/             # 可随包迁移的报表模板（只含结构与规则）
```

- **依赖**：`pypdfium2`、`pdfplumber`、`opencv-python-headless`、`numpy`、`Pillow`、`httpx`、`pydantic`、`openpyxl`。
- **模型调用**：标准 OpenAI 兼容多模态接口，环境变量注入端点与密钥；预留 `reasoning_model`（建模 / 归因）与 `ocr_model`（局部切片转录）两个槽位，未单独配置时复用平台主模型。
- **CLI 子命令（职责）**：
  - `triage`：查原件哈希是否已入库、是否匹配已有模板
  - `decompose`：网格拓扑与合并跨度检测、切分**锚点区块**、生成框选预览图
  - `dry-run`：按候选模板试解析代表性单元格与钩稽，产出切片供**抽样验真**
  - `save-profile`：校验并持久化报表模板（必须先通过 dry-run 确认）
  - `extract`：按网格并发局部识别 → 钩稽 → 存疑单元格放大重认 → 写入期次快照
  - `diff`：跨期对比，输出 Markdown 摘要所需数据与 `.xlsx` 底稿
- **对话职责**：`Grill-Me` 追问与大白话报数由宿主 Agent 依据 `SKILL.md` 主持，不在 Python 里用正则解析用户回答。

## 3. 数据与存储隔离

| 对象 | 位置 | 约束 |
| :--- | :--- | :--- |
| 报表模板 | 工作区，或固化到技能 `profiles/` | 强约束锚点拓扑、**单元格槽位图例**、周期解析规则、**钩稽断言**；观测到的行名只作可选拼写参考，导出时可清空 |
| 原件、切片缓存、期次快照 | 仅工作区 `.report-analyst/<profile_id>/` | 永不进入技能目录 |
| 新增行 | 以当期真实网格为准自动纳入 | 报告中提示“检测到新增行项” |

## 4. 关键流程规则

1. **建模门禁**：Grill-Me 控制在 1~2 轮，只问机器无法从网格与文字确定的歧义；保存前必须完成抽样验真（原图切片 + 自然语言报数 + 用户确认）。
2. **钩稽自愈**：横纵残差交叉定位可疑单元格 → 1 轮 2 倍放大重认 → 仍不平则快照标记 `verified_with_discrepancies`，对应格标记**存疑单元格**并附原图证据；用户可用自然语言覆写单格并触发重算，不阻断整表入库。
3. **单元格四态**：`numeric`（含显式 `±0`）、`blank`（钩稽按 0 计；对比时识别投产 `blank→N` 与打切 `N→blank`）、`formula_na`（`#DIV/0!` / `#N/A` / `-`，如实保留不重扫）、`illegible`（触发重扫与告警）。
4. **版本与时间轴**：期次快照以 `(所属期次, 修订版号)` 唯一归档，不覆盖同月旧版；跨月或对年初计划对比默认取各期最新修订版。时间列借合并表头跨度继承年份，规范为标准周期键（如 `2024-03`、`2025-03`、`2024-H1`、`2024-CY`、`FY2024`）。
5. **跨期对比双轨**：有独立年初计划 / 阶段基准快照时做跨快照对齐求差，并反向核对表内“年计差 / 前回差”；缺基准原件但槽位图例含差值槽位时，用“当期值 − 差值”反推基准。所有差值计算由代码完成，LLM 只负责解读。
6. **交付形态**：对话输出核心异动、Top 增减、投产 / 打切变动与存疑风险；同时生成多 Sheet `.xlsx` 差异底稿（各基准原值、Δ、变化率、钩稽状态高亮）。

## 5. 存量迁移

- 新建 `skills/structured-report/`，汽车供需表作为首个内置模板 `profiles/car_supply_demand.json`。
- 退役 `skills/car-supply-demand/`（含宿主私有 `slash_dispatch.py` 钩子与 8 处 `dsh_modules` 依赖），同步更新 `personal-slash-registry.util.spec.ts` 与 `test_car_supply_demand_e2e.py`。
- 沙箱镜像 `docker/user-sandbox/Dockerfile` 增加一次 `pip install -r skills/structured-report/requirements.txt`。
