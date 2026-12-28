/*
 * pirten 供应商详情页嵌入式摘要卡片渲染脚本
 */

(function () {
  const UI = window.PirtenSharedUI;
  let rawSnapshot = window.__PIRTEN_LIVE_STATE__ || null;
  let userOptions = Object.assign({}, UI.DEFAULT_OPTS);

  function el(id) {
    return document.getElementById(id);
  }

  function renderPanel() {
    const vm = UI.projectViewModelWithOptions(rawSnapshot, userOptions);
    el("panelStatQualified").textContent = vm.summary.todayQualified + " / " + vm.summary.todayTotal;
    el("panelStatRate").textContent = vm.summary.complianceRate + "%";
    el("panelStatRescue").textContent = String(vm.summary.rescueCount);
    el("panelStatAlert").textContent = String(vm.summary.alertCount);

    const box = el("panelLatestBox");
    box.textContent = "";

    if (vm.activeSessions.length === 0) {
      const meta = document.createElement("div");
      meta.className = "session-meta";
      meta.textContent = "暂无正在运行的 Pirten 会话（完整详情与历史列表可在左侧栏「Pirten 监控台」查看）。";
      box.appendChild(meta);
      return;
    }

    const latest = vm.activeSessions[0];
    const card = document.createElement("div");
    card.className = "session-card";
    card.setAttribute("data-level", latest.status.level);

    const head = document.createElement("div");
    head.className = "session-head";

    const titleWrap = document.createElement("div");
    titleWrap.className = "session-title-wrap";
    const title = document.createElement("strong");
    title.textContent = "最近活跃窗口：「" + latest.title + "」";
    const pill = document.createElement("span");
    pill.className = "status-pill";
    pill.setAttribute("data-level", latest.status.level);
    pill.textContent = latest.status.badgeText;
    titleWrap.appendChild(title);
    titleWrap.appendChild(pill);
    head.appendChild(titleWrap);

    const nums = document.createElement("span");
    nums.className = "session-meta";
    nums.textContent =
      "总调用 " +
      latest.totalCalls +
      "/100 · 用户 " +
      latest.userTurns +
      "/2 · 保守 " +
      latest.conservativeRounds +
      "/15 回合 · 上下文 " +
      UI.formatTokens(latest.inputTokens);
    head.appendChild(nums);
    card.appendChild(head);

    const envBox = document.createElement("div");
    envBox.className = "envelope-box";
    envBox.appendChild(
      UI.buildFlightEnvelopeSvg(
        Math.max(latest.totalCalls, latest.strictTurns),
        vm.options.minQualifyRounds,
        vm.options.warnCalls,
        vm.options.maxCalls,
        latest.status.level
      )
    );
    card.appendChild(envBox);
    box.appendChild(card);
  }

  el("panelBtnCopyHandoff").addEventListener("click", async function () {
    const res = await UI.copyTextSafe(UI.TEMPLATES.writeHandoff);
    const notice = el("panelCopyNotice");
    if (res.ok) {
      notice.textContent = "已复制「催写 5 小节 HANDOFF.md」收尾指令";
      notice.classList.remove("hidden");
      setTimeout(function () {
        notice.classList.add("hidden");
      }, 2800);
    }
  });

  renderPanel();

  UI.initMagpieBridge(function (savedOpts) {
    userOptions = Object.assign({}, userOptions, savedOpts);
    renderPanel();
  });

  UI.startSnapshotPolling(function (freshData) {
    rawSnapshot = freshData;
    renderPanel();
  }, 2500);
})();
