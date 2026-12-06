# ADR-006: 结构化报表解析采用零宿主耦合的可迁移 Skill 架构

- **状态**: Accepted
- **日期**: 2026-12-02

## 背景与权衡

复杂业务 PDF 报表的“拆解建模 → 局部高精识别 → 数学钩稽验真 → 跨期对比”能力需要在本平台个人沙箱与其他主流 Agent 环境（如 Claude Code、Antigravity 等）之间自由迁移复用。此前的 `car-supply-demand` 技能虽然放在 `skills/` 目录下，但直接导入了 8 个沙箱宿主私有模块（`dsh_modules.*`），并通过宿主私有的 `slash_dispatch.py` 钩子截断 Agent 循环、用硬编码正则充当对话解析器，导致技能离开当前仓库即无法运行，也无法支持灵活的 `Grill-Me` 业务追问。

## 决策

将结构化业务报表能力构建为**零宿主代码耦合的自包含 Skill 包**：
1. **确定性重活收敛为独立 CLI（`scripts/report_cli.py`）**：禁止导入任何 `dsh_modules` 或宿主私有代码；基于纯 `pip` 跨平台依赖（`pypdfium2`、`pdfplumber`、`opencv-python-headless`、`numpy`、`Pillow`、`httpx`、`pydantic`）独立完成网格拓扑重建、局部裁剪拼接、并发视觉接口调用、钩稽恒等式求解与跨期差值计算。
2. **交互式建模归还宿主 Agent（`SKILL.md` 编排）**：由宿主大模型遵循 `SKILL.md` 指引主持 `Grill-Me` 隐性业务知识追问与大白话抽样试算核对，确认后调用 CLI 持久化标准 JSON 格式的**报表模板（Report Profile）**。
3. **视觉模型通信遵循标准 OpenAI 兼容协议**：通过环境变量注入端点、密钥与独立的轻量 OCR 模型名称（`REPORT_OCR_MODEL`），在当前平台内仅通过环境变量默认指向沙箱模型代理，不产生代码级绑定。
4. **模板随包可迁移**：支持将已验真的报表模板固化至技能目录自身的 `profiles/` 下，复制整个技能文件夹即可连同引擎与成熟业务模板一并迁移。

## 备选方案与放弃原因

- **深度内嵌进 `personal-sandbox-runner` 主循环**：虽可直接复用内存态 Telemetry 与缓存，但彻底丧失跨 Agent 平台迁移能力，且容易继续膨胀 `runner.py`。
- **每种报表格式复制生成独立 Skill 代码包**：会导致网格提取、钩稽求解与跨期对比引擎在多个目录重复维护，后续算法升级难以同步。

## 影响

- 宿主容器构建（`docker/user-sandbox/Dockerfile`）或目标迁移环境需执行一次 `pip install -r skills/<skill>/requirements.txt` 安装跨平台视觉与校验依赖（去除了对操作系统级 `poppler` 二进制的隐式依赖）。
- 个人沙箱内如需保留快捷斜杠命令体验，仅允许通过极薄的可选适配层转发至 `report_cli.py` 或交由宿主 Agent 循环处理，核心逻辑不得回流至宿主。
