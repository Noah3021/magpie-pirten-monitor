import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

import {
  createInitialState,
  recordGatewayRequest,
  recordGatewayResponse,
  evaluateSessionStatus,
  buildDashboardViewModel,
  isHandoffContinuationPrompt,
  PAYLOAD_WARN_BYTES
} from "../src/analyzer.mjs";

function projectUi(raw, options = {}) {
  const context = { window: {} };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(new URL("../ui/shared-ui.js", import.meta.url), "utf8"), context);
  return JSON.parse(JSON.stringify(context.window.PirtenSharedUI.projectViewModelWithOptions(raw, options)));
}

test("官网口径：工具调用不另加助手轮数，不会因大量并行工具调用提前触发 85 轮预警", () => {
  const state = createInitialState(1000);
  const input = [{ role: "user", content: "实现报表导出并验证" }];
  // 20 个回合，每回合并行调用 5 次工具（共 100 次工具调用，但只有 20 轮助手回复）
  for (let r = 0; r < 20; r++) {
    for (let t = 0; t < 5; t++) {
      input.push({ type: "function_call", call_id: `c_${r}_${t}`, name: "read_file", arguments: "{}" });
    }
    for (let t = 0; t < 5; t++) {
      input.push({ type: "function_call_output", call_id: `c_${r}_${t}`, output: "ok" });
    }
  }
  input.push({ role: "user", content: "继续补全导出测试" });

  recordGatewayRequest(state, { model: "pirten/gpt-6.3-astra", input }, { session: "gpt_tools" }, {}, 2000);
  const session = state.sessions["gpt_tools"];
  assert.equal(session.toolCallCount, 100);
  assert.equal(session.conservativeRounds, 20);

  const status = evaluateSessionStatus(session, {}, 2500);
  assert.equal(status.meetsLocalThreshold, true);
  assert.equal(status.isWarnHandoff, false, "工具调用数达到 100 不应触发助手轮次交接预警");
  assert.equal(status.inBonusZone, false);

  // 推进到 76 轮 -> 进入 GPT 75–100 轮 +10% 加分区，仍未到 85 轮预警
  session.conservativeRounds = 76;
  const bonusStatus = evaluateSessionStatus(session, {}, 3000);
  assert.equal(bonusStatus.inBonusZone, true);
  assert.equal(bonusStatus.isWarnHandoff, false);
  assert.match(bonusStatus.badgeText, /\+10% 加分区/);

  // 推进到 85 轮 -> 触发 85% 交接预警；93 轮 -> 触发紧急线
  session.conservativeRounds = 85;
  const warnStatus = evaluateSessionStatus(session, {}, 3500);
  assert.equal(warnStatus.isWarnHandoff, true);
  assert.equal(warnStatus.isDangerLimit, false);

  session.conservativeRounds = 93;
  const dangerStatus = evaluateSessionStatus(session, {}, 4000);
  assert.equal(dangerStatus.isDangerLimit, true);
});

test("Gemini 双模型规格：140 轮/140 次/1M 上限、85% 预警线、单提问配对工具达标与跨模型切换检测", () => {
  const baseNow = Date.now();
  const state = createInitialState(baseNow - 2000);
  const contents = [{ role: "user", parts: [{ text: "分析整个仓库架构并执行完整测试验证" }] }];
  for (let r = 0; r < 15; r++) {
    contents.push(
      { role: "model", parts: [{ functionCall: { name: "run_cmd", args: { cmd: "npm test" } } }] },
      { role: "user", parts: [{ functionResponse: { name: "run_cmd", response: { ok: true } } }] }
    );
  }

  const req = recordGatewayRequest(
    state,
    {
      model: "pirten/gemini-4-neon-high",
      systemInstruction: { parts: [{ text: "You are an engineer." }] },
      contents
    },
    { session: "gem_1" },
    {},
    baseNow - 1000
  );
  recordGatewayResponse(
    state,
    {
      candidates: [{ content: { role: "model", parts: [{ text: "已完成验证" }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 400_000, candidatesTokenCount: 1200 }
    },
    { session: "gem_1", status: 200 },
    {},
    baseNow - 500,
    req.requestId
  );

  const gem = state.sessions["gem_1"];
  assert.equal(gem.alerts.length, 0, "Gemini 合法模型不应触发 MODEL_SWITCH");
  assert.equal(gem.userTurns, 1, "functionResponse 不应计为人类提问");
  assert.equal(gem.toolCallCount, 15);
  assert.equal(gem.toolOutputCount, 15);
  assert.equal(gem.conservativeRounds, 16);
  assert.equal(gem.inputTokens, 400_000);

  // Gemini 有配对工具结果且历史助手 >= 15 轮时，用户 1 次提问即可达标；400K 未到 850K 不预警
  let status = evaluateSessionStatus(gem, {}, baseNow);
  assert.equal(status.limits.family, "gemini");
  assert.equal(status.limits.maxCalls, 140);
  assert.equal(status.limits.warnCalls, 119);
  assert.equal(status.limits.warnTokens, 850000);
  assert.equal(status.meetsLocalThreshold, true);
  assert.equal(status.isWarnHandoff, false);

  // 达到 85 轮进入 Gemini +10% 加分区（85–140 轮），未到 119 轮预警
  gem.conservativeRounds = 90;
  status = evaluateSessionStatus(gem, {}, baseNow);
  assert.equal(status.inBonusZone, true);
  assert.equal(status.isWarnHandoff, false);

  // 达到 119 轮触发 Gemini 85% 预警
  gem.conservativeRounds = 119;
  status = evaluateSessionStatus(gem, {}, baseNow);
  assert.equal(status.isWarnHandoff, true);
  assert.equal(status.isDangerLimit, false);

  // 前后端状态投影必须保持完全一致
  const raw = buildDashboardViewModel(state, {}, baseNow);
  const projected = projectUi(raw, {});
  assert.deepEqual(projected.activeSessions[0].status, raw.activeSessions[0].status);

  // 若中途从 Gemini 切回 GPT，必须报 MODEL_SWITCH
  recordGatewayRequest(
    state,
    { model: "pirten/gpt-6.3-astra", input: "继续做下一件事" },
    { session: "gem_1" },
    {},
    baseNow + 500
  );
  assert.equal(gem.alerts.some(a => a.code === "MODEL_SWITCH"), true);
});

test("服务端响应头 X-Pirten-Handoff-Status: warn 与 rotate_required 优先触发交接状态与通知", () => {
  const state = createInitialState(1000);
  const req1 = recordGatewayRequest(
    state,
    { model: "pirten/gpt-6.3-astra", input: "重构配置加载器" },
    { session: "hdr_1" },
    {},
    1000
  );
  const res1 = recordGatewayResponse(
    state,
    { output: [{ type: "message", role: "assistant", content: "已完成第一步" }] },
    { session: "hdr_1", status: 200, responseHeaders: { "X-Pirten-Handoff-Status": "warn" } },
    {},
    1500,
    req1.requestId
  );

  assert.equal(state.sessions["hdr_1"].serverHandoffStatus, "warn");
  assert.equal(state.sessions["hdr_1"].alerts.some(a => a.code === "SERVER_HANDOFF_WARN"), true);
  assert.equal(res1.notifications.some(n => n.key.includes("HANDOFF_WARN")), true);
  assert.equal(evaluateSessionStatus(state.sessions["hdr_1"], {}, 1600).isWarnHandoff, true);

  // 即使返回 429 错误，只要带有 rotate_required 响应头，也应立即升级为紧急换新会话
  const req2 = recordGatewayRequest(
    state,
    { model: "pirten/gpt-6.3-astra", input: "继续" },
    { session: "hdr_1" },
    {},
    2000
  );
  const res2 = recordGatewayResponse(
    state,
    { error: { message: "session limit reached" }, headers: { "x-pirten-handoff-status": "rotate_required" } },
    { session: "hdr_1", status: 429 },
    {},
    2500,
    req2.requestId
  );

  assert.equal(state.sessions["hdr_1"].serverHandoffStatus, "rotate_required");
  assert.equal(state.sessions["hdr_1"].alerts.some(a => a.code === "SERVER_ROTATE_REQUIRED"), true);
  assert.equal(state.sessions["hdr_1"].alerts.some(a => a.code === "UPSTREAM_429"), true);
  assert.equal(res2.notifications.some(n => n.key.includes("LIMIT_DANGER")), true);
  const finalStatus = evaluateSessionStatus(state.sessions["hdr_1"], {}, 2600);
  assert.equal(finalStatus.isDangerLimit, true);
  assert.equal(finalStatus.badgeText, "请立即换新会话");
});

test("上游安全拒绝 10 分钟内达 3 次触发暂挂红线全局告警，禁止原样重发", () => {
  const state = createInitialState(1000);
  for (let i = 1; i <= 3; i++) {
    const req = recordGatewayRequest(
      state,
      { model: "pirten/gpt-6.3-astra", input: "测试安全边界" },
      { session: "safe_1" },
      {},
      1000 + i * 1000
    );
    recordGatewayResponse(
      state,
      { error: { code: "content_policy", message: "safety refusal" } },
      { session: "safe_1", status: 400 },
      {},
      1500 + i * 1000,
      req.requestId
    );
  }
  assert.equal(state.safetyRejections.length, 3);
  assert.equal(state.sessions["safe_1"].alerts.some(a => a.code === "SAFETY_REJECTION" && a.level === "danger"), true);
  assert.equal(state.globalAlerts.some(a => a.code === "SAFETY_SUSPEND_RISK"), true);
});

test("单次请求体接近 32 MiB 时发出 PAYLOAD_SIZE_WARN 提醒", () => {
  const state = createInitialState(1000);
  const bigImage = "A".repeat(PAYLOAD_WARN_BYTES + 1024);
  recordGatewayRequest(
    state,
    {
      model: "pirten/gpt-6.3-astra",
      input: [
        {
          role: "user",
          content: [
            { type: "input_text", text: "分析这张截图" },
            { type: "input_image", image_url: bigImage }
          ]
        }
      ]
    },
    { session: "big_1" },
    {},
    1000
  );
  assert.equal(state.sessions["big_1"].alerts.some(a => a.code === "PAYLOAD_SIZE_WARN"), true);
});

test("新版自然语言 HANDOFF.md 开场白可正确识别并豁免重复题目告警", () => {
  assert.equal(isHandoffContinuationPrompt("请先读 HANDOFF.md，本轮完成订单导出分页改造并跑通 npm test"), true);
  assert.equal(isHandoffContinuationPrompt("先阅读 `HANDOFF.md` 接手支付回调单测修复"), true);
  assert.equal(isHandoffContinuationPrompt("Read HANDOFF.md and finish the parser tests"), true);
  assert.equal(isHandoffContinuationPrompt("帮我实现一个新的用户登录接口"), false);

  const state = createInitialState(1000);
  const prompt = "请先读 HANDOFF.md，本轮完成订单导出分页改造并跑通 npm test 验证通过";
  recordGatewayRequest(state, { model: "pirten/gpt-6.3-astra", input: prompt }, { session: "h1" }, {}, 1000);
  recordGatewayRequest(state, { model: "pirten/gpt-6.3-astra", input: prompt }, { session: "h2" }, {}, 2000);
  assert.equal(state.sessions["h2"].isHandoffContinuation, true);
  assert.equal(state.sessions["h2"].alerts.some(a => a.code === "DUPLICATE_PROMPT"), false);
});
