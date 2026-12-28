# Pirten 开发者计划监控面板（Magpie 插件）分阶段实施计划书

> 每完成一个阶段并通过验证后，将对应条目打勾 `[x]` 并划掉 `~~...~~`。

---

## ~~阶段一：工程骨架与开源基础配置~~ ✅
- [x] ~~创建分阶段任务计划书 `PLAN.md`~~
- [x] ~~创建 `package.json`（配置 `magpie-pirten-monitor` 包信息、`magpie.hooks`、`magpie.page`、`magpie.panels` 绑定 `pirten` 供应商，以及默认阈值 `magpie.options`）~~
- [x] ~~添加开源 `MIT` 协议文件 `LICENSE`~~

## ~~阶段二：核心分析引擎与交接模板库（`src/templates.mjs` & `src/analyzer.mjs`）~~ ✅
- [x] ~~整理官方标准交接指令模板库 `src/templates.mjs`（催写 5 小节 `HANDOFF.md` 指令、新窗口首句续接指令、官方 `AGENTS.md` 6 条避坑+交接规则全文）~~
- [x] ~~实现 `/v1/responses` 与 `/v1/chat/completions` 双协议只读解析器（识别用户轮次、保守有效回合数、工具调用明细数、上下文 Token 估算与 `usage` 校准）~~
- [x] ~~实现会话识别与「独立主窗口 vs 内部并发子代理」智能归并逻辑（支持面板手动拆分/归并覆盖）~~
- [x] ~~实现「下限从严（≥2 用户 + ≥15 回合）、上限从紧（总调用含重试/中断/子代理、轮次、180K Token 三线联动）」状态判定与「未满 15 轮闲置废卷」检测~~
- [x] ~~实现 4 项硬规则自动避坑巡检（上下文压缩/缩水检测、中途换模型与 `codex-auto-review` 检测、多窗口首句重复题目检测[豁免交接首句]、内存明文密钥格式检测）及首句 30 字脱敏标题提取~~

## ~~阶段三：核心引擎全覆盖单元测试（`tests/analyzer.test.mjs`）~~ ✅
- [x] ~~编写覆盖合格线（含单回合多工具调用防虚报）、503 重试与流中断计入 100 次上限、子代理自动归并、78 轮/180K 预警、闲置抢救提醒、4 项违规巡检与标题脱敏的自动化单元测试~~
- [x] ~~运行测试套件并确保 100% 用例通过~~

## ~~阶段四：网关旁路观察钩子、持久化存储与 Windows 桌面弹窗（`src/store.mjs`、`src/notifier.mjs`、`pirten.hooks.mjs`）~~ ✅
- [x] ~~实现脱敏状态原子持久化与同源前端快照生成器 `src/store.mjs`（写入 `data/state.json` 与 `ui/live-state.js`，零原始对话代码落盘）~~
- [x] ~~实现原生桌面弹窗通知器 `src/notifier.mjs`（Windows 原生 Toast / 系统通知 + 跨平台兼容 + 同会话同级别防刷屏去重）~~
- [x] ~~实现 Magpie 异步请求观察入口 `pirten.hooks.mjs`（`onRequest` / `onResponse` 严格返回 `undefined` 保持 100% 旁路只读，同时同步 `ctx.options` 中的阈值与归档/清空/拆分操作）~~

## ~~阶段五：Magpie 侧边栏主监控台与 `pirten` 供应商摘要卡片（`ui/*`）~~ ✅
- [x] ~~编写符合 Magpie 沙箱 CSP 规范（无内联脚本、兼容 `connect-src 'none'`、自适应 `magpie.theme` 亮/暗色主题）的共享样式 `ui/styles.css`~~
- [x] ~~构建侧边栏主监控台 `ui/index.html` + `ui/app.js`（顶部今日战绩与合规率总览 + 中部活跃会话与未满 15 轮闲置抢救提醒 + 3 个一键复制交接按钮 + 阈值微调抽屉 + 底部历史归档与一键清空）~~
- [x] ~~构建 `pirten` 供应商详情页嵌入式摘要小卡片 `ui/provider-panel.html` + `ui/provider-panel.js`~~

## ~~阶段六：端到端全链路联调与开源 `README.md` 收尾~~ ✅
- [x] ~~编写并运行端到端模拟网关流量测试 `tests/e2e-hooks.test.mjs`（验证 `pirten.hooks.mjs` 全链路状态流转与快照输出，测试后清理临时运行文件）~~
- [x] ~~编写面向 GitHub 开源与 `magpie-plugin` 社区检索的完整 `README.md`~~
- [x] ~~核对 Git 工作区状态，确认无任何敏感或临时文件残留~~
