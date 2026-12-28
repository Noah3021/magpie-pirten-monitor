/*
 * 前端共享桥接、主题同步、无网络沙箱轮询与本地选项即时投影层
 * 严格兼容 Magpie CSP：无 fetch/XHR、无内联脚本、无内联 style 属性
 */

(function () {
  const HANDOFF_WRITE_PROMPT =
    "当前会话已接近 80 轮 / 180K tokens 安全交接点。请立即停止开启新的重构或扩展任务，将手头正在进行的最小改动收尾到可编译/可定位状态，并在项目根目录创建或覆盖写入 `HANDOFF.md`，必须完整包含以下 5 节（严禁写入任何真实 API Key、Token 或私钥）：\n\n" +
    "1. **当前总目标与验收标准**（一句话说明最终要做成什么、怎么算通过）\n" +
    "2. **已完成改动清单**（精确列出改过的文件路径、关键函数/符号与改动要点）\n" +
    "3. **已运行验证与真实结果**（已执行的命令、通过项、当前仍存在的失败点与原样报错摘要）\n" +
    "4. **未完成事项与下一步第一条指令**（按顺序写明新会话接手后立刻要做的 1~3 步）\n" +
    "5. **关键约束与已排雷结论**（明确不能碰的边界、已经试过但行不通的方案）\n\n" +
    "写完 `HANDOFF.md` 后请立即停下并告知我开新会话续接，不要再继续执行后续步骤。";

  const HANDOFF_RESUME_PROMPT = "阅读 HANDOFF.md 继续执行";

  const AGENTS_MD_TEMPLATE =
    "# 高通过率与多 Agent 避坑规则 + 78~80 轮自动交接规则（Codex CLI / AGENTS.md）\n\n" +
    "用 Codex CLI / 桌面版在 free.pirten.com 开发时，从分工到测试都遵守以下 6 条规则。长任务接近 78~80 轮时，自动写好 `HANDOFF.md` 并提醒用户开新会话。\n\n" +
    "## 高通过率与多 Agent 避坑硬规则（6 条）\n\n" +
    "1. **在同一会话里完成开发和验证**。每个独立会话都要完成真实的端到端编程任务，从改代码到跑测试。至少 2 轮用户对话，助手回复和工具调用合计至少 15 轮。单轮问答、只查一行或不用工具的短活并入主会话，不要单独开会话或刻意凑轮数。\n" +
    "2. **多 Agent 不重复派发**。并行时，每个会话负责独立的模块或子任务，范围互不重叠。不要把同一道题或完全相同的提示词发到多个会话反复跑。重复任务不计入通过奖励。\n" +
    "3. **不压缩上下文，不中途换模型**。关闭客户端的自动压缩，也不要手动压缩（`/compact`）。同一会话不要切到非本站模型继续开发。\n" +
    "4. **用官方编程客户端接入**。选用 Codex CLI、Claude Code、OpenCode 或 Cline。支持 Responses 的客户端请用 `/v1/responses`。新版 Codex 用户请在 `~/.codex/config.toml` 顶层设置 `approvals_reviewer = \"user\"`，改由用户审批，停用本站未开放的自动审批模型 `codex-auto-review`。\n" +
    "5. **保护密钥、凭据和私有代码**。提示词、命令行输出、日志、单元测试和交接文件中严禁出现真实 API Key、Token、PEM 私钥、个人敏感信息、公司私仓代码或公司和客户的保密资料。\n" +
    "6. **提前交接，别误点撤回**。接近 78~80 轮或上下文接近 180K~200K tokens 时，按下方流程写好 `HANDOFF.md`，提醒用户开新会话，避开 100 次调用上限。在「我的质量」页，撤回标有「不重复计奖」的合格会话不影响通过率。撤回其他已通过或待定的会话会记为未通过，拉低通过率。\n\n" +
    "## 78~80 轮自动交接硬规则\n\n" +
    "1. **触发交接时机（满足任一条件即执行）**：当前会话助手/工具轮次达到 **78~80 轮**，或输入上下文接近 **180K~200K tokens**。\n" +
    "2. **交接动作**：将当前最小改动收尾，在项目根目录写入包含「当前总目标与验收标准、已完成改动清单、已运行验证与真实结果、未完成事项与下一步第一条指令、关键约束与已排雷结论」5 节的 `HANDOFF.md` 后停下，并提醒用户新开会话发送 `阅读 HANDOFF.md 继续执行`。\n";

  const DEFAULT_OPTS = {
    providerId: "pirten",
    targetModel: "gpt-6.3-astra",
    warnCalls: 78,
    dangerCalls: 88,
    maxCalls: 100,
    warnTurns: 78,
    dangerTurns: 85,
    minUserTurns: 2,
    minQualifyRounds: 15,
    warnTokens: 180000,
    dangerTokens: 200000,
    maxTokens: 250000,
    idleRescueMinutes: 15,
    desktopNotifications: true,
    autoMergeSubagents: true,
    archivedSessions: [],
    splitSessionIds: [],
    mergeSessionMap: {},
    clearBeforeTimestamp: 0
  };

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

  // 将用户在前端保存的阈值/归档/清空动作立即投影到当前快照视图模型，无需等待下一次 API 请求才生效
  function projectViewModelWithOptions(rawVm, rawOpts) {
    const opts = Object.assign({}, DEFAULT_OPTS, rawVm && rawVm.options ? rawVm.options : {}, rawOpts || {});
    const now = Date.now();
    const clearBefore = Number(opts.clearBeforeTimestamp || 0);
    const archivedSet = new Set(Array.isArray(opts.archivedSessions) ? opts.archivedSessions : []);

    const sourceList = []
      .concat((rawVm && rawVm.activeSessions) || [])
      .concat((rawVm && rawVm.archivedSessions) || []);

    const seen = new Set();
    const recomputed = [];

    for (const item of sourceList) {
      if (!item || !item.id || seen.has(item.id)) continue;
      seen.add(item.id);
      if (clearBefore > 0 && item.lastActivityAt <= clearBefore && !item.inFlightCount) {
        continue;
      }

      const archived = archivedSet.has(item.id);
      const isQualified =
        item.userTurns >= opts.minUserTurns && item.conservativeRounds >= opts.minQualifyRounds;
      const missingUserTurns = Math.max(0, opts.minUserTurns - item.userTurns);
      const missingRounds = Math.max(0, opts.minQualifyRounds - item.conservativeRounds);
      const idleMs = Math.max(0, now - item.lastActivityAt);
      const isIdleUnqualified =
        !archived &&
        !isQualified &&
        item.totalCalls > 0 &&
        !item.inFlightCount &&
        idleMs >= opts.idleRescueMinutes * 60000;

      const alerts = Array.isArray(item.alerts) ? item.alerts : [];
      const hasViolation = alerts.some(function (a) {
        return ["COMPACTION_SUSPECTED", "MODEL_SWITCH", "AUTO_REVIEW_DETECTED", "SECRET_DETECTED"].indexOf(a.code) !== -1;
      });

      const isDangerLimit =
        item.totalCalls >= opts.dangerCalls ||
        item.strictTurns >= opts.dangerTurns ||
        item.inputTokens >= opts.dangerTokens;

      const isWarnHandoff =
        item.totalCalls >= opts.warnCalls ||
        item.strictTurns >= opts.warnTurns ||
        item.inputTokens >= opts.warnTokens;

      let level = "normal";
      let badgeText = "开发中（待满 " + opts.minQualifyRounds + " 轮）";
      if (hasViolation || isDangerLimit) {
        level = "danger";
        badgeText = isDangerLimit ? "立即停手写 HANDOFF.md" : "存在违规风险";
      } else if (isWarnHandoff) {
        level = "warn";
        badgeText = "已到交接预警线";
      } else if (isIdleUnqualified) {
        level = "rescue";
        badgeText = "未满 " + opts.minQualifyRounds + " 轮闲置（差 " + (missingRounds || missingUserTurns) + " 轮）";
      } else if (isQualified) {
        level = "qualified";
        badgeText = "已稳妥合格";
      }

      recomputed.push(
        Object.assign({}, item, {
          archived: archived,
          status: {
            level: level,
            badgeText: badgeText,
            isQualified: isQualified,
            missingUserTurns: missingUserTurns,
            missingRounds: missingRounds,
            isIdleUnqualified: isIdleUnqualified,
            idleMinutes: Math.floor(idleMs / 60000),
            isWarnHandoff: isWarnHandoff,
            isDangerLimit: isDangerLimit,
            hasViolation: hasViolation
          }
        })
      );
    }

    recomputed.sort(function (a, b) {
      return b.lastActivityAt - a.lastActivityAt;
    });

    const startOfToday = new Date(now);
    startOfToday.setHours(0, 0, 0, 0);
    const todayStartMs = startOfToday.getTime();

    const todaySessions = recomputed.filter(function (s) {
      return s.createdAt >= todayStartMs || s.lastActivityAt >= todayStartMs;
    });
    const todayQualified = todaySessions.filter(function (s) {
      return s.status.isQualified && !s.status.hasViolation;
    }).length;
    const todayJudged = todaySessions.filter(function (s) {
      return s.archived || s.status.isQualified || s.status.isIdleUnqualified || s.status.hasViolation;
    });
    const complianceRate =
      todayJudged.length > 0 ? Math.round((todayQualified / todayJudged.length) * 100) : 100;

    const activeSessions = recomputed.filter(function (s) {
      return !s.archived;
    });
    const archivedSessions = recomputed.filter(function (s) {
      return s.archived;
    });

    const globalAlerts = ((rawVm && rawVm.globalAlerts) || []).filter(function (a) {
      return !(clearBefore > 0 && a.timestamp <= clearBefore);
    });

    return {
      generatedAt: (rawVm && rawVm.generatedAt) || now,
      options: opts,
      globalAlerts: globalAlerts,
      summary: {
        todayTotal: todaySessions.length,
        todayQualified: todayQualified,
        complianceRate: complianceRate,
        rescueCount: activeSessions.filter(function (s) {
          return s.status.isIdleUnqualified;
        }).length,
        alertCount: activeSessions.filter(function (s) {
          return s.status.isWarnHandoff || s.status.isDangerLimit || s.status.hasViolation;
        }).length,
        activeCount: activeSessions.length,
        archivedCount: archivedSessions.length
      },
      activeSessions: activeSessions,
      archivedSessions: archivedSessions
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

  // 构建 0 -> 15(合格) -> 78(交接) -> 100(封顶) 双边界安全航道 SVG（无任何内联 style 属性）
  function buildFlightEnvelopeSvg(currentValue, minQualify, warnAt, maxCap, level) {
    const cap = Math.max(1, maxCap || 100);
    const qPct = Math.min(100, Math.max(0, (minQualify / cap) * 100));
    const wPct = Math.min(100, Math.max(qPct, (warnAt / cap) * 100));
    const dPct = Math.min(100, Math.max(wPct, 88));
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
