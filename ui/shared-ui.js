/*
 * 前端共享桥接、主题同步、无网络沙箱轮询与本地选项即时投影层
 * 严格兼容 Magpie CSP：无 fetch/XHR、无内联脚本、无内联 style 属性
 */

(function () {
  const HANDOFF_WRITE_PROMPT =
    "当前会话已接近任一上限的 85% 安全交接点（GPT 85 次调用 / 85 轮助手回复 / 212500 输入令牌；Gemini 119 次调用 / 119 轮助手回复 / 850K 输入令牌，或已收到 X-Pirten-Handoff-Status 提醒）。请立即停止开启新的重构或扩展任务，将手头正在进行的最小改动收尾到可编译/可定位状态，并在项目根目录创建或覆盖写入 `HANDOFF.md`，必须完整包含以下 5 节（严禁写入任何真实 API Key、Token 或私钥）：\n\n" +
    "1. **当前总目标与验收标准**（一句话说明最终要做成什么、怎么算通过）\n" +
    "2. **已完成改动清单**（精确列出改过的文件路径、关键函数/符号与改动要点）\n" +
    "3. **已运行验证与真实结果**（已执行的命令、通过项、当前仍存在的失败点与原样报错摘要）\n" +
    "4. **未完成事项与下一步第一条指令**（按顺序写明新会话接手后立刻要做的 1~3 步）\n" +
    "5. **关键约束与已排雷结论**（明确不能碰的边界、已经试过但行不通的方案）\n\n" +
    "写完 `HANDOFF.md` 后请立即停下，告知我进度已保存并提醒我开新会话；同时根据下一步直接生成一句可复制的新会话开场白，写明本轮要完成的具体子任务和可验证的验收结果，并请新助手先读 `HANDOFF.md`（请填好实际内容，不要留占位符）。";

  const HANDOFF_RESUME_PROMPT =
    "请先读 HANDOFF.md，然后按「未完成事项与下一步第一条指令」继续推进本轮具体子任务，并运行对应验证命令确认验收结果。";

  const AGENTS_MD_TEMPLATE =
    "# 高通过率与多 Agent 避坑规则 + 会话自动交接规则（Codex CLI / AGENTS.md）\n\n" +
    "用 Codex CLI 在 free.pirten.com 开发时，从分工到测试都遵守以下 6 条规则。长任务接近任一上限的 85% 时，自动写好 `HANDOFF.md` 并提醒用户开新会话。\n\n" +
    "## 高通过率与多 Agent 避坑硬规则（6 条）\n\n" +
    "1. **在同一会话里完成开发和验证**。每个独立会话都要完成真实的端到端编程任务，从改代码到跑测试。至少 2 轮用户交互、至少 15 轮有效历史助手消息，并有系统指令、有效工具声明、实际工具调用及配对结果。单轮问答、只查一行或不用工具的短活并入主会话，不要单独开会话或刻意凑轮数。\n" +
    "2. **多 Agent 分工不重叠**。每个会话负责独立模块或子任务。不要把同一道题或相同提示词重复派发。同题达到计奖上限后不再加分，合格会话仍可采用，分别计入质量通过率和分档。\n" +
    "3. **不压缩上下文，不中途换模型**。关闭客户端的自动压缩，也不要手动压缩（`/compact`）。同一会话不要切到非本站模型继续开发。\n" +
    "4. **用编程客户端接入**。允许合规的本地发前脱敏和不改写已发历史的外层会话交接。禁止刷量、历史折叠、上下文压缩、改写已发工具参数或回复、篡改推理密文。转发前拦截不产生普通判卷，录制后历史不完整可能免计或判失败。自动续接请开启「单次失败即停止」，避免循环创建短会话拉低通过率。选用 Codex CLI、Claude Code、OpenCode 或 Cline。支持 Responses 的客户端请用 `/v1/responses`。新版 Codex 用户请在 `~/.codex/config.toml` 顶层设置 `approvals_reviewer = \"user\"`，改由用户审批，停用本站未开放的自动审批模型 `codex-auto-review`。\n" +
    "5. **保护密钥、凭据和私有代码**。提示词、命令行输出、日志、单元测试和交接文件中严禁出现真实 API Key、Token、PEM 私钥、个人敏感信息、公司私仓代码或公司和客户的保密资料。建议用 [隔离启动脚本](https://free.pirten.com/isolation)，只开放当前项目目录。\n" +
    "6. **提前交接，别误点撤回**。在调用次数、历史助手轮数或输入上下文达到各自上限的 85% 时，按下方流程写好 `HANDOFF.md`，提醒用户开新会话。在「我的质量」页撤回会话后，未交付的内容将永久删除。撤回不新增未通过记录，已产生的用量仍计入消耗。\n\n" +
    "## 会话自动交接硬规则\n\n" +
    "为避免触发单会话调用、助手轮数或输入上下文上限（本站不启用上下文压缩），请在长任务中严格执行以下交接流程。当前单会话上限：GPT 100 次调用 / GPT 100 轮助手回复 / Gemini 140 次调用 / Gemini 140 轮助手回复 / GPT 250K 输入令牌 / Gemini 1M 输入令牌（以本站网关上限为准，不按客户端显示的模型总窗口估算）。\n\n" +
    "1. **主动计数与预警**：\n" +
    "   - 在连续开发与工具调用过程中，持续关注调用次数、助手轮数和输入上下文，分别计数。\n" +
    "   - 正常阶段专注于端到端代码修改、命令验证与排查。未接近下方任一预警线且用户未主动要求交接时，不要在会话刚起步阶段提前打断交接，以免留下短会话。\n\n" +
    "2. **触发交接时机（满足任一条件即执行）**：\n" +
    "   - 调用次数、助手轮数或输入上下文达到各自上限的 **85%**（约 GPT 85 次调用 / GPT 85 轮助手回复 / Gemini 119 次调用 / Gemini 119 轮助手回复 / GPT 212500 输入令牌 / Gemini 850K 输入令牌），或收到 `X-Pirten-Handoff-Status: warn`（`rotate_required` 时直接换新会话）；\n" +
    "   - 读入长日志或大文件后，自估当前上下文输入已接近上述 **85%** 预警线时及时收口。\n\n" +
    "3. **交接动作（写入 `HANDOFF.md` 后停下）**：\n" +
    "   - 立刻将当前进行中的最小改动收尾到可编译/可定位状态，不要在临近上限时开启新的大重构。\n" +
    "   - 在项目根目录创建或覆盖写入 `HANDOFF.md`，必须包含以下 5 节：\n" +
    "     1. **当前总目标与验收标准**（一句话说明最终要做成什么、怎么算通过）\n" +
    "     2. **已完成改动清单**（精确列出改过的文件路径、关键函数/符号与改动要点）\n" +
    "     3. **已运行验证与真实结果**（命令、通过项、当前仍存在的失败点与原样报错摘要）\n" +
    "     4. **未完成事项与下一步第一条指令**（按顺序写明新会话接手后立刻要做的 1~3 步）\n" +
    "     5. **关键约束与已排雷结论**（明确不能碰的边界、已经试过但行不通的方案）\n" +
    "   - 写完 `HANDOFF.md` 后，告诉用户进度已保存，提醒用户开新会话。根据下一步直接生成一句可复制的开场白，写明本轮要完成的具体子任务和可验证的验收结果，并请新助手先读 `HANDOFF.md`。请填好实际内容，不留占位符。\n\n" +
    "4. **新会话接手规则**：\n" +
    "   - 当用户要求阅读 `HANDOFF.md` 继续时，先完整读取 `HANDOFF.md` 与其中提到的关键文件，再从「下一步第一条指令」继续推进，不要重复做已完成的改动。\n" +
    "   - 全部任务验收完成后，可按需更新或清理 `HANDOFF.md`。\n";

  const MODEL_PROFILES = {
    gpt: {
      family: "gpt",
      maxCalls: 100,
      warnCalls: 85,
      dangerCalls: 93,
      maxTurns: 100,
      warnTurns: 85,
      dangerTurns: 93,
      maxTokens: 250000,
      warnTokens: 212500,
      dangerTokens: 230000,
      minUserTurns: 2,
      minQualifyRounds: 15,
      bonusMinRounds: 75,
      bonusMaxRounds: 100
    },
    gemini: {
      family: "gemini",
      maxCalls: 140,
      warnCalls: 119,
      dangerCalls: 130,
      maxTurns: 140,
      warnTurns: 119,
      dangerTurns: 130,
      maxTokens: 1000000,
      warnTokens: 850000,
      dangerTokens: 920000,
      minUserTurns: 2,
      minUserTurnsWithTools: 1,
      minQualifyRounds: 15,
      bonusMinRounds: 85,
      bonusMaxRounds: 140
    }
  };

  const DEFAULT_OPTS = {
    providerId: "pirten",
    targetModel: "gpt-6.3-astra",
    geminiModel: "gemini-4-neon-high",
    warnCalls: 85,
    dangerCalls: 93,
    maxCalls: 100,
    warnTurns: 85,
    dangerTurns: 93,
    maxTurns: 100,
    minUserTurns: 2,
    minQualifyRounds: 15,
    warnTokens: 212500,
    dangerTokens: 230000,
    maxTokens: 250000,
    idleRescueMinutes: 15,
    desktopNotifications: true,
    autoMergeSubagents: true,
    archivedSessions: [],
    splitSessionIds: [],
    mergeSessionMap: {},
    clearBeforeTimestamp: 0
  };

  function normalizeUiOptions(raw) {
    const opts = Object.assign({}, DEFAULT_OPTS, raw || {});
    for (const key of ["warnCalls", "dangerCalls", "maxCalls", "warnTurns", "dangerTurns", "maxTurns", "minUserTurns", "minQualifyRounds", "warnTokens", "dangerTokens", "maxTokens", "idleRescueMinutes"]) {
      const value = Number(opts[key]);
      const minimum = key.endsWith("Tokens") ? 1000 : 1;
      opts[key] = Number.isFinite(value) && value >= minimum ? value : DEFAULT_OPTS[key];
    }
    opts.providerId = String(opts.providerId || "pirten").trim().toLowerCase() || "pirten";
    opts.targetModel = String(opts.targetModel || "gpt-6.3-astra").trim().toLowerCase() || "gpt-6.3-astra";
    opts.geminiModel = String(opts.geminiModel || "gemini-4-neon-high").trim().toLowerCase() || "gemini-4-neon-high";
    opts.warnCalls = Math.min(opts.warnCalls, opts.maxCalls);
    opts.dangerCalls = Math.min(opts.maxCalls, Math.max(opts.dangerCalls, opts.warnCalls));
    opts.warnTurns = Math.min(opts.warnTurns, opts.maxTurns);
    opts.dangerTurns = Math.min(opts.maxTurns, Math.max(opts.dangerTurns, opts.warnTurns));
    opts.warnTokens = Math.min(opts.warnTokens, opts.maxTokens);
    opts.dangerTokens = Math.min(opts.maxTokens, Math.max(opts.dangerTokens, opts.warnTokens));
    return opts;
  }

  function resolveSessionLimits(session, opts) {
    const lower = String((session && session.primaryModel) || "").trim().toLowerCase();
    const isGemini = Boolean(lower && ((opts.geminiModel && lower.includes(opts.geminiModel)) || lower.includes("gemini-4-neon")));
    if (isGemini) {
      const profile = MODEL_PROFILES.gemini;
      const hasPairedTools = Boolean((session.toolOutputCount || 0) > 0 && (session.toolCallCount || 0) > 0);
      return {
        family: "gemini",
        maxCalls: profile.maxCalls,
        warnCalls: profile.warnCalls,
        dangerCalls: profile.dangerCalls,
        maxTurns: profile.maxTurns,
        warnTurns: profile.warnTurns,
        dangerTurns: profile.dangerTurns,
        maxTokens: profile.maxTokens,
        warnTokens: profile.warnTokens,
        dangerTokens: profile.dangerTokens,
        minUserTurns: hasPairedTools ? profile.minUserTurnsWithTools : opts.minUserTurns,
        minQualifyRounds: opts.minQualifyRounds,
        bonusMinRounds: profile.bonusMinRounds,
        bonusMaxRounds: profile.bonusMaxRounds
      };
    }
    return {
      family: "gpt",
      maxCalls: opts.maxCalls,
      warnCalls: opts.warnCalls,
      dangerCalls: opts.dangerCalls,
      maxTurns: opts.maxTurns,
      warnTurns: opts.warnTurns,
      dangerTurns: opts.dangerTurns,
      maxTokens: opts.maxTokens,
      warnTokens: opts.warnTokens,
      dangerTokens: opts.dangerTokens,
      minUserTurns: opts.minUserTurns,
      minQualifyRounds: opts.minQualifyRounds,
      bonusMinRounds: MODEL_PROFILES.gpt.bonusMinRounds,
      bonusMaxRounds: MODEL_PROFILES.gpt.bonusMaxRounds
    };
  }

  function applyTheme(themeObj) {
    const isDark =
      themeObj && typeof themeObj.dark === "boolean"
        ? themeObj.dark
        : window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
    document.documentElement.setAttribute("data-theme", isDark ? "dark" : "light");
  }

  async function initMagpieBridge(onOptionsLoaded) {
    applyTheme(window.magpie && window.magpie.theme);
    if (window.magpie) {
      try {
        if (window.magpie.ready && typeof window.magpie.ready.then === "function") {
          const theme = await window.magpie.ready;
          applyTheme(theme || window.magpie.theme);
        }
        if (typeof window.magpie.onTheme === "function") {
          window.magpie.onTheme((t) => applyTheme(t));
        }
        if (window.magpie.options && typeof window.magpie.options.get === "function") {
          const saved = await window.magpie.options.get();
          if (saved && typeof saved === "object" && typeof onOptionsLoaded === "function") {
            onOptionsLoaded(saved);
          }
        }
      } catch {
        // standalone preview fallback
      }
    } else if (window.matchMedia) {
      window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => applyTheme(null));
    }
  }

  async function savePluginOptions(nextOpts) {
    if (window.magpie && window.magpie.options && typeof window.magpie.options.set === "function") {
      await window.magpie.options.set(nextOpts);
      return true;
    }
    return false;
  }

  // 通过动态插入并销毁同源 <script src="./live-state.js?t=..."> 刷新快照（兼容 connect-src 'none'）
  function startSnapshotPolling(onUpdate, intervalMs) {
    let activeScript = null;
    window.__onPirtenLiveStateLoaded = function (data) {
      if (data && typeof onUpdate === "function") {
        onUpdate(data);
      }
    };

    if (window.__PIRTEN_LIVE_STATE__) {
      onUpdate(window.__PIRTEN_LIVE_STATE__);
    }

    function pollOnce() {
      if (activeScript && activeScript.parentNode) {
        activeScript.parentNode.removeChild(activeScript);
      }
      const script = document.createElement("script");
      script.src = "./live-state.js?t=" + Date.now();
      script.async = true;
      const cleanup = function () {
        if (script.parentNode) {
          script.parentNode.removeChild(script);
        }
        if (activeScript === script) {
          activeScript = null;
        }
      };
      script.addEventListener("load", cleanup);
      script.addEventListener("error", cleanup);
      activeScript = script;
      document.head.appendChild(script);
    }

    const timer = setInterval(pollOnce, intervalMs || 2500);
    return function stop() {
      clearInterval(timer);
    };
  }

function evaluateSessionStatus(session, options = {}, now = Date.now()) {
  const opts = normalizeUiOptions(options);
  const limits = resolveSessionLimits(session, opts);
  const isBackground = session.kind === "background_memory";
  const countsKnown = session.countSource !== "unverified" && !session.mixedProviderHistory;
  const meetsLocalThreshold = !isBackground && countsKnown && session.userTurns >= limits.minUserTurns &&
    session.conservativeRounds >= limits.minQualifyRounds;
  const missingUserTurns = Math.max(0, limits.minUserTurns - session.userTurns);
  const missingRounds = Math.max(0, limits.minQualifyRounds - session.conservativeRounds);
  const idleMs = Math.max(0, now - session.lastActivityAt);
  const isRunning = session.inFlightCount > 0;
  const needsFollowUp = !isBackground && countsKnown && !session.archived && !meetsLocalThreshold &&
    session.totalCalls > 0 && !isRunning && idleMs >= opts.idleRescueMinutes * 60_000;
  const inBonusZone = !isBackground && countsKnown && meetsLocalThreshold &&
    session.conservativeRounds >= limits.bonusMinRounds && session.conservativeRounds <= limits.bonusMaxRounds;
  const serverHandoffStatus = String(session.serverHandoffStatus || "").toLowerCase();
  const isServerRotateRequired = serverHandoffStatus === "rotate_required";
  const isServerWarn = serverHandoffStatus === "warn";
  const hasRisk = session.alerts.some(a => a.level === "warn" || a.level === "danger");
  const hasCriticalRisk = session.alerts.some(a => a.level === "danger");
  const isDangerLimit = isServerRotateRequired || session.totalCalls >= limits.dangerCalls ||
    (countsKnown && session.conservativeRounds >= limits.dangerTurns) || session.inputTokens >= limits.dangerTokens;
  const isWarnHandoff = isServerRotateRequired || isServerWarn || session.totalCalls >= limits.warnCalls ||
    (countsKnown && session.conservativeRounds >= limits.warnTurns) || session.inputTokens >= limits.warnTokens;
  const handoffReasons = [];
  if (isServerRotateRequired) handoffReasons.push("服务端要求换新会话 (rotate_required)");
  else if (isServerWarn) handoffReasons.push("服务端交接提醒 (X-Pirten-Handoff-Status: warn)");
  if (session.totalCalls >= limits.warnCalls) handoffReasons.push(`请求尝试 ${session.totalCalls}/${limits.maxCalls}`);
  if (countsKnown && session.conservativeRounds >= limits.warnTurns) handoffReasons.push(`助手轮次 ${session.conservativeRounds}/${limits.maxTurns}`);
  if (session.inputTokens >= limits.warnTokens) handoffReasons.push(`上下文 ${Math.round(session.inputTokens / 1000)}K/${Math.round(limits.maxTokens / 1000)}K tokens`);
  let level = "normal";
  let badgeText = "尚未满足本地计数条件";
  if (isBackground) badgeText = "后台记忆任务（按任务特征识别）";
  else if (!countsKnown) badgeText = "历史计数待校正";
  else if (meetsLocalThreshold) {
    level = "qualified";
    badgeText = inBonusZone ? "达到本地计数条件 · 已入 +10% 加分区" : "达到本地计数条件";
  }
  if (!isBackground && needsFollowUp) { level = "rescue"; badgeText = `待跟进 · 缺 ${missingUserTurns} 条用户消息 / ${missingRounds} 个回合`; }
  if (hasRisk) { level = "warn"; badgeText = "存在风险提醒"; }
  if (isWarnHandoff) { level = "warn"; badgeText = isServerWarn ? "服务端已提示交接" : "已到 85% 交接预警线"; }
  if (hasCriticalRisk || isDangerLimit) {
    level = "danger";
    badgeText = isServerRotateRequired ? "请立即换新会话" : isDangerLimit ? "请收尾并写 HANDOFF.md" : "存在重要风险提醒";
  }
  return {
    level, badgeText, meetsLocalThreshold, missingUserTurns, missingRounds,
    needsFollowUp, isRunning, idleMinutes: Math.floor(idleMs / 60_000),
    isWarnHandoff, isDangerLimit, hasRisk, handoffReasons,
    inBonusZone, serverHandoffStatus, limits,
    callsPercent: Math.min(100, Math.round(session.totalCalls / limits.maxCalls * 100)),
    turnsPercent: Math.min(100, Math.round(session.conservativeRounds / limits.maxTurns * 100)),
    tokensPercent: Math.min(100, Math.round(session.inputTokens / limits.maxTokens * 100))
  };
}


  function projectViewModelWithOptions(rawVm, rawOpts) {
    const opts = normalizeUiOptions(Object.assign({}, rawVm && rawVm.options || {}, rawOpts || {}));
    const now = Date.now();
    const archivedIds = Object.prototype.hasOwnProperty.call(rawOpts || {}, "archivedSessions")
      ? rawOpts.archivedSessions : (rawVm && rawVm.sessions ? rawVm.sessions.filter(s => s.archived) : ((rawVm && rawVm.archivedSessions) || [])).map(s => s.id);
    const archivedSet = new Set(archivedIds || []);
    const sourceList = rawVm && rawVm.sessions || [].concat(rawVm && rawVm.activeSessions || [], rawVm && rawVm.backgroundSessions || [], rawVm && rawVm.archivedSessions || []);
    const seen = new Set();
    const recomputed = [];
    for (const item of sourceList) {
      if (!item || !item.id || item.provider !== opts.providerId || seen.has(item.id)) continue;
      seen.add(item.id);
      if (opts.clearBeforeTimestamp > 0 && item.lastActivityAt <= opts.clearBeforeTimestamp && !item.inFlightCount) continue;
      const session = Object.assign({}, item, { archived: archivedSet.has(item.id) });
      session.status = evaluateSessionStatus(session, opts, now);
      recomputed.push(session);
    }
    recomputed.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
    const today = new Date(now);
    today.setHours(0, 0, 0, 0);
    const conversations = recomputed.filter(s => s.kind !== "background_memory");
    const todaySessions = conversations.filter(s => s.createdAt >= today.getTime() || s.lastActivityAt >= today.getTime());
    const activeSessions = conversations.filter(s => !s.archived);
    const backgroundSessions = recomputed.filter(s => s.kind === "background_memory" && !s.archived);
    const archivedSessions = recomputed.filter(s => s.archived);
    return {
      generatedAt: rawVm && rawVm.generatedAt || now,
      options: opts,
      sessions: sourceList,
      allGlobalAlerts: rawVm && (rawVm.allGlobalAlerts || rawVm.globalAlerts) || [],
      globalAlerts: (rawVm && (rawVm.allGlobalAlerts || rawVm.globalAlerts) || []).filter(a => a.provider === opts.providerId && !(opts.clearBeforeTimestamp > 0 && a.timestamp <= opts.clearBeforeTimestamp)),
      summary: {
        todayTotal: todaySessions.length,
        todayReady: todaySessions.filter(s => s.status.meetsLocalThreshold).length,
        runningCount: activeSessions.filter(s => s.status.isRunning).length,
        backgroundCount: backgroundSessions.length,
        rescueCount: activeSessions.filter(s => s.status.needsFollowUp).length,
        alertCount: activeSessions.filter(s => s.status.isWarnHandoff || s.status.hasRisk).length,
        activeCount: activeSessions.length,
        archivedCount: archivedSessions.length
      },
      activeSessions, backgroundSessions, archivedSessions
    };
  }

  async function copyTextSafe(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      try {
        await navigator.clipboard.writeText(text);
        return { ok: true };
      } catch {
        // fallback below
      }
    }
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "readonly");
      ta.className = "sr-only-copy";
      document.body.appendChild(ta);
      ta.select();
      const copied = document.execCommand("copy");
      document.body.removeChild(ta);
      if (copied) return { ok: true };
    } catch {
      // fallback to visible drawer
    }
    return { ok: false, text: text };
  }

  function formatRelativeTime(ts) {
    if (!ts) return "—";
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 10) return "刚刚";
    if (diffSec < 60) return diffSec + " 秒前";
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return diffMin + " 分钟前";
    const diffHour = Math.floor(diffMin / 60);
    if (diffHour < 24) return diffHour + " 小时前";
    const d = new Date(ts);
    return d.getMonth() + 1 + "/" + d.getDate() + " " + String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
  }

  function formatTokens(n) {
    const val = Number(n || 0);
    if (val >= 1000000) return (val / 1000000).toFixed(2).replace(/\.00$/, "") + "M";
    if (val >= 1000) return (val / 1000).toFixed(1) + "K";
    return String(val);
  }

  function createSvgElement(tag, attrs) {
    const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      el.setAttribute(k, String(v));
    }
    return el;
  }

  // 请求预算进度；颜色表示交接余量。
  function buildFlightEnvelopeSvg(currentValue, warnAt, dangerAt, maxCap, level) {
    const cap = Math.max(1, maxCap || 100);
    const qPct = 0;
    const wPct = Math.min(100, Math.max(qPct, (warnAt / cap) * 100));
    const dPct = Math.min(100, Math.max(wPct, (dangerAt / cap) * 100));
    const curPct = Math.min(100, Math.max(0, (currentValue / cap) * 100));

    const svg = createSvgElement("svg", {
      class: "envelope-svg",
      viewBox: "0 0 100 10",
      preserveAspectRatio: "none",
      role: "img",
      "aria-label": "会话安全航道进度 " + currentValue + "/" + cap
    });

    svg.appendChild(createSvgElement("rect", { x: 0, y: 0, width: 100, height: 10, class: "svg-track-bg" }));
    svg.appendChild(createSvgElement("rect", { x: qPct, y: 0, width: Math.max(0, wPct - qPct), height: 10, class: "svg-zone-safe" }));
    svg.appendChild(createSvgElement("rect", { x: wPct, y: 0, width: Math.max(0, dPct - wPct), height: 10, class: "svg-zone-warn" }));
    svg.appendChild(createSvgElement("rect", { x: dPct, y: 0, width: Math.max(0, 100 - dPct), height: 10, class: "svg-zone-danger" }));

    if (curPct > 0) {
      svg.appendChild(
        createSvgElement("rect", {
          x: 0,
          y: 2,
          width: Math.max(0.8, curPct),
          height: 6,
          rx: 1,
          class: "svg-bar-" + (level || "normal")
        })
      );
    }

    svg.appendChild(createSvgElement("line", { x1: qPct, y1: 0, x2: qPct, y2: 10, class: "svg-tick" }));
    svg.appendChild(createSvgElement("line", { x1: wPct, y1: 0, x2: wPct, y2: 10, class: "svg-tick" }));
    return svg;
  }

  function buildMiniMeterSvg(current, cap, level) {
    const pct = Math.min(100, Math.max(0, (Number(current || 0) / Math.max(1, cap)) * 100));
    const svg = createSvgElement("svg", {
      class: "mini-meter-svg",
      viewBox: "0 0 100 6",
      preserveAspectRatio: "none"
    });
    svg.appendChild(createSvgElement("rect", { x: 0, y: 0, width: 100, height: 6, class: "svg-track-bg" }));
    if (pct > 0) {
      svg.appendChild(
        createSvgElement("rect", {
          x: 0,
          y: 0,
          width: Math.max(1, pct),
          height: 6,
          class: "svg-bar-" + (level || "normal")
        })
      );
    }
    return svg;
  }

  window.PirtenSharedUI = {
    TEMPLATES: {
      writeHandoff: HANDOFF_WRITE_PROMPT,
      resumeHandoff: HANDOFF_RESUME_PROMPT,
      agentsMd: AGENTS_MD_TEMPLATE
    },
    DEFAULT_OPTS: DEFAULT_OPTS,
    initMagpieBridge: initMagpieBridge,
    savePluginOptions: savePluginOptions,
    startSnapshotPolling: startSnapshotPolling,
    projectViewModelWithOptions: projectViewModelWithOptions,
    copyTextSafe: copyTextSafe,
    formatRelativeTime: formatRelativeTime,
    formatTokens: formatTokens,
    buildFlightEnvelopeSvg: buildFlightEnvelopeSvg,
    buildMiniMeterSvg: buildMiniMeterSvg
  };
})();
