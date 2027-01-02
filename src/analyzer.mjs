/**
 * Pirten 开发者计划监控核心纯函数分析引擎
 *
 * 设计准则：
 * 1. 100% 旁路只读：只读取请求/响应结构与响应头提取统计量，绝不修改原对象，绝不落盘原始代码或密钥。
 * 2. 官方口径对齐：历史助手轮次不含本次回复，工具调用不另加轮数；非自动调用按会话跨日累计（含在途预占）。
 * 3. 三线 85% 预警与响应头联动：GPT（85 次调用 / 85 轮助手 / 212.5K tokens）与 Gemini（119 次调用 / 119 轮助手 / 850K tokens）按模型分别套用，并优先响应 X-Pirten-Handoff-Status。
 */

import crypto from "node:crypto";

export const MODEL_PROFILES = Object.freeze({
  gpt: Object.freeze({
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
  }),
  gemini: Object.freeze({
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
  })
});

export const PAYLOAD_MAX_BYTES = 32 * 1024 * 1024;
export const PAYLOAD_WARN_BYTES = Math.floor(PAYLOAD_MAX_BYTES * 0.85);
export const SAFETY_REJECTION_WINDOW_MS = 10 * 60_000;
export const SAFETY_REJECTION_THRESHOLD = 3;

export const DEFAULT_OPTIONS = Object.freeze({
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
  autoMergeSubagents: true
});

export function normalizeOptions(raw = {}) {
  const num = (val, fallback, min = 1) => {
    const parsed = Number(val);
    return Number.isFinite(parsed) && parsed >= min ? parsed : fallback;
  };
  const opts = {
    providerId: String(raw.providerId ?? DEFAULT_OPTIONS.providerId).trim().toLowerCase() || "pirten",
    targetModel: String(raw.targetModel ?? DEFAULT_OPTIONS.targetModel).trim().toLowerCase() || "gpt-6.3-astra",
    geminiModel: String(raw.geminiModel ?? DEFAULT_OPTIONS.geminiModel).trim().toLowerCase() || "gemini-4-neon-high",
    warnCalls: num(raw.warnCalls, DEFAULT_OPTIONS.warnCalls),
    dangerCalls: num(raw.dangerCalls, DEFAULT_OPTIONS.dangerCalls),
    maxCalls: num(raw.maxCalls, DEFAULT_OPTIONS.maxCalls),
    warnTurns: num(raw.warnTurns, DEFAULT_OPTIONS.warnTurns),
    dangerTurns: num(raw.dangerTurns, DEFAULT_OPTIONS.dangerTurns),
    maxTurns: num(raw.maxTurns, DEFAULT_OPTIONS.maxTurns),
    minUserTurns: num(raw.minUserTurns, DEFAULT_OPTIONS.minUserTurns),
    minQualifyRounds: num(raw.minQualifyRounds, DEFAULT_OPTIONS.minQualifyRounds),
    warnTokens: num(raw.warnTokens, DEFAULT_OPTIONS.warnTokens, 1000),
    dangerTokens: num(raw.dangerTokens, DEFAULT_OPTIONS.dangerTokens, 1000),
    maxTokens: num(raw.maxTokens, DEFAULT_OPTIONS.maxTokens, 1000),
    idleRescueMinutes: num(raw.idleRescueMinutes, DEFAULT_OPTIONS.idleRescueMinutes, 1),
    desktopNotifications: raw.desktopNotifications !== false,
    autoMergeSubagents: raw.autoMergeSubagents !== false,
    archivedSessions: Array.isArray(raw.archivedSessions) ? raw.archivedSessions.map(String) : [],
    splitSessionIds: Array.isArray(raw.splitSessionIds) ? raw.splitSessionIds.map(String) : [],
    mergeSessionMap:
      raw.mergeSessionMap && typeof raw.mergeSessionMap === "object" && !Array.isArray(raw.mergeSessionMap)
        ? { ...raw.mergeSessionMap }
        : {},
    clearBeforeTimestamp: Number.isFinite(Number(raw.clearBeforeTimestamp)) ? Number(raw.clearBeforeTimestamp) : 0
  };
  opts.warnCalls = Math.min(opts.warnCalls, opts.maxCalls);
  opts.dangerCalls = Math.min(opts.maxCalls, Math.max(opts.dangerCalls, opts.warnCalls));
  opts.warnTurns = Math.min(opts.warnTurns, opts.maxTurns);
  opts.dangerTurns = Math.min(opts.maxTurns, Math.max(opts.dangerTurns, opts.warnTurns));
  opts.warnTokens = Math.min(opts.warnTokens, opts.maxTokens);
  opts.dangerTokens = Math.min(opts.maxTokens, Math.max(opts.dangerTokens, opts.warnTokens));
  return opts;
}

export function isGeminiModelName(modelName = "", options = {}) {
  const opts = normalizeOptions(options);
  const lower = String(modelName || "").trim().toLowerCase();
  if (!lower) return false;
  return Boolean((opts.geminiModel && lower.includes(opts.geminiModel)) || lower.includes("gemini-4-neon"));
}

export function isSupportedPirtenModel(modelName = "", options = {}) {
  const opts = normalizeOptions(options);
  const lower = String(modelName || "").trim().toLowerCase();
  if (!lower) return false;
  return lower.includes(opts.targetModel) || isGeminiModelName(lower, opts);
}

export function resolveSessionLimits(session = {}, options = {}) {
  const opts = normalizeOptions(options);
  const isGemini = isGeminiModelName(session.primaryModel, opts);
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

export function createInitialState(now = Date.now()) {
  return {
    version: 1,
    createdAt: now,
    updatedAt: now,
    globalAlerts: [],
    safetyRejections: [],
    sessions: {},
    rawToRoot: {},
    inFlightRequests: {}
  };
}

/**
 * 提取模型与供应商标识
 */
export function parseModelRoute(body = {}, ctx = {}) {
  const rawCtxModel = String(ctx?.model ?? "").trim();
  const rawBodyModel = String(body?.model ?? "").trim();
  const chosen = rawCtxModel || rawBodyModel;
  let providerFromModel = "";
  let bareModel = chosen;

  if (chosen.includes("/")) {
    const slashIdx = chosen.indexOf("/");
    providerFromModel = chosen.slice(0, slashIdx).trim().toLowerCase();
    bareModel = chosen.slice(slashIdx + 1).trim();
  } else if (rawBodyModel.includes("/")) {
    const slashIdx = rawBodyModel.indexOf("/");
    providerFromModel = rawBodyModel.slice(0, slashIdx).trim().toLowerCase();
  }

  const explicitProvider = String(ctx?.provider ?? ctx?.vendor ?? "").trim().toLowerCase();
  const accountId = String(ctx?.account ?? "").trim().toLowerCase();
  const accountProvider = accountId.split(/[/:]/, 1)[0];
  const provider = explicitProvider || providerFromModel || accountProvider;

  return {
    rawModel: chosen || rawBodyModel,
    bareModel: bareModel.toLowerCase(),
    provider,
    routeSource: explicitProvider ? "context" : providerFromModel ? "model_prefix" : accountProvider ? "account" : "unknown"
  };
}

function sessionRootForProvider(state, rawKey, provider) {
  if (!rawKey) return "";
  const scoped = `${provider}/${rawKey}`;
  for (const id of [state.rawToRoot?.[scoped], scoped, state.rawToRoot?.[rawKey], rawKey]) {
    if (id && state.sessions?.[id]?.provider === provider) return id;
  }
  return "";
}

function ownSessionId(state, rawKey, provider) {
  const scoped = `${provider}/${rawKey}`;
  if (state.sessions[scoped]) return scoped;
  return state.sessions[rawKey] && state.sessions[rawKey].provider !== provider ? scoped : rawKey;
}

function setSessionMapping(state, rawKey, root, provider) {
  state.rawToRoot[`${provider}/${rawKey}`] = root;
  const old = state.rawToRoot[rawKey];
  if (!old || state.sessions[old]?.provider === provider) state.rawToRoot[rawKey] = root;
}

/**
 * 判断请求是否需要纳入 Pirten 监控范围
 */
export function classifyTrafficRelevance(body = {}, ctx = {}, state, options) {
  const opts = normalizeOptions(options);
  const route = parseModelRoute(body, ctx);
  const explicitKey = extractExplicitSessionKey(body, ctx);
  const knownRoot = sessionRootForProvider(state || {}, explicitKey, opts.providerId);
  const isKnownPirtenSession = Boolean(knownRoot);

  const isAutoReview =
    route.bareModel.includes("codex-auto-review") ||
    route.rawModel.toLowerCase().includes("codex-auto-review");

  const isPirtenTraffic = route.provider === opts.providerId;

  return {
    relevant: isPirtenTraffic || isKnownPirtenSession,
    isPirtenTraffic,
    isAutoReview,
    isKnownPirtenSession,
    route,
    explicitKey
  };
}

/**
 * 从 ctx 或 body 中提取客户端显式携带的会话 ID
 */
export function extractExplicitSessionKey(body = {}, ctx = {}) {
  const candidates = [
    ctx?.session,
    ctx?.headers?.["session-id"],
    ctx?.headers?.["session_id"],
    ctx?.headers?.["x-magpie-session"],
    ctx?.headers?.["x-session-id"],
    body?.session_id,
    body?.conversation_id,
    body?.prompt_cache_key,
    body?.metadata?.session_id,
    body?.metadata?.conversation_id
  ];

  for (const item of candidates) {
    if (typeof item === "string" && item.trim().length > 0) {
      return item.trim();
    }
  }
  return "";
}

/**
 * 识别并剥离 Codex CLI / Desktop 自动注入的环境、权限与 AGENTS.md 包装块，
 * 避免把系统注入块误算成真人用户对话轮次。
 */
const SYNTHETIC_XML_BLOCKS = [
  /<environment_context\b[\s\S]*?<\/environment_context>/gi,
  /<permissions\s+instructions\b[\s\S]*?<\/permissions\s+instructions>/gi,
  /<permissions_instructions\b[\s\S]*?<\/permissions_instructions>/gi,
  /<user_instructions\b[\s\S]*?<\/user_instructions>/gi,
  /<INSTRUCTIONS\b[\s\S]*?<\/INSTRUCTIONS>/g,
  /<system-reminder\b[\s\S]*?<\/system-reminder>/gi,
  /<collaboration_mode\b[\s\S]*?<\/collaboration_mode>/gi,
  /<app-context\b[\s\S]*?<\/app-context>/gi,
  /<subagent_notification\b[\s\S]*?<\/subagent_notification>/gi,
  /<turn_aborted\b[\s\S]*?<\/turn_aborted>/gi
];

export function stripCodexSyntheticEnvelopes(text = "") {
  if (typeof text !== "string" || !text) return "";
  let cleaned = text;
  for (const pattern of SYNTHETIC_XML_BLOCKS) {
    cleaned = cleaned.replace(pattern, " ");
  }
  cleaned = cleaned.replace(/^\s*#\s*AGENTS\.md\s+instructions\b[^\r\n]*(?:\r?\n|$)/i, "");
  // 附件元数据与实际请求位于同一条 Desktop 消息中。
  if (/^\s*#\s*Files mentioned by the user:/i.test(cleaned)) {
    const request = /^##\s*My request:\s*$/im.exec(cleaned);
    if (request) cleaned = cleaned.slice(request.index + request[0].length);
  }
  cleaned = cleaned.replace(/^\s*User:\s*/i, "");
  return cleaned.trim();
}

/**
 * 从单条 content（字符串或数组）提取可读文本
 */
export function extractContentText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const part of content) {
      if (typeof part === "string") {
        parts.push(part);
      } else if (part && typeof part === "object") {
        if (typeof part.text === "string") parts.push(part.text);
        else if (typeof part.input_text === "string") parts.push(part.input_text);
        else if (typeof part.output_text === "string") parts.push(part.output_text);
        else if (typeof part.content === "string") parts.push(part.content);
      }
    }
    return parts.join("\n");
  }
  if (content && typeof content === "object" && typeof content.text === "string") {
    return content.text;
  }
  return "";
}

/**
 * 估算文本 Token 数量（ASCII/代码约 3.8 字符/token，中日韩字符约 1.5 字符/token，偏保守从紧估算）
 */
export function estimateTextTokens(text = "") {
  if (!text) return 0;
  let cjkCount = 0;
  let otherCount = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x2e80 && code <= 0x9fff) {
      cjkCount++;
    } else {
      otherCount++;
    }
  }
  return Math.ceil(cjkCount / 1.45 + otherCount / 3.75);
}

const TOOL_CALL_ITEM_TYPES = new Set([
  "function_call",
  "custom_tool_call",
  "local_shell_call",
  "web_search_call",
  "file_search_call",
  "computer_call",
  "mcp_call"
]);

const TOOL_OUTPUT_ITEM_TYPES = new Set([
  "function_call_output",
  "custom_tool_call_output",
  "local_shell_call_output",
  "computer_call_output",
  "mcp_call_output"
]);

function getHeaderIgnoreCase(headers, targetName) {
  if (!headers || typeof headers !== "object") return "";
  const lowerTarget = String(targetName || "").toLowerCase();
  if (typeof headers.get === "function") {
    const val = headers.get(lowerTarget) ?? headers.get(targetName);
    return typeof val === "string" ? val.trim() : "";
  }
  for (const [key, val] of Object.entries(headers)) {
    if (String(key).toLowerCase() === lowerTarget) {
      if (Array.isArray(val)) return String(val[0] ?? "").trim();
      return typeof val === "string" ? val.trim() : "";
    }
  }
  return "";
}

function extractGeminiPartsText(parts) {
  if (!Array.isArray(parts)) return "";
  const chunks = [];
  for (const part of parts) {
    if (!part || typeof part !== "object") continue;
    if (typeof part.text === "string" && !part.thought) chunks.push(part.text);
  }
  return chunks.join("\n");
}

function hasGeminiAttachment(parts) {
  return Array.isArray(parts) && parts.some(part =>
    part && (part.inlineData || part.inline_data || part.fileData || part.file_data)
  );
}

/**
 * 解析 /v1/responses、/v1/chat/completions 或 Gemini /v1beta 请求体中的轮次、文本与上下文估算
 */
const UNFINISHED_STATUSES = new Set(["failed", "incomplete", "cancelled", "canceled", "in_progress", "queued"]);
const SAFETY_FINISH_REASONS = new Set(["content_filter", "safety", "prohibited_content", "recitation", "blocklist", "spii"]);

function hasAttachment(content) {
  return Array.isArray(content) && content.some(part =>
    part && ["input_image", "image_url", "input_file"].includes(part.type)
  );
}

function estimateAttachmentBytes(content) {
  if (!Array.isArray(content)) return 0;
  let bytes = 0;
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    if (typeof part.image_url === "string") bytes += part.image_url.length;
    else if (typeof part.image_url?.url === "string") bytes += part.image_url.url.length;
    if (typeof part.file_data === "string") bytes += part.file_data.length;
    if (typeof part.inlineData?.data === "string") bytes += part.inlineData.data.length;
    if (typeof part.inline_data?.data === "string") bytes += part.inline_data.data.length;
  }
  return bytes;
}

export function parseRequestPayload(body = {}) {
  const isGeminiFormat = !Array.isArray(body.input) && !Array.isArray(body.messages) && Array.isArray(body.contents);
  const instructionsText = typeof body.instructions === "string"
    ? body.instructions
    : typeof body.systemInstruction === "string"
      ? body.systemInstruction
      : extractGeminiPartsText(body.systemInstruction?.parts || body.system_instruction?.parts);
  const items = isGeminiFormat
    ? body.contents
    : typeof body.input === "string"
      ? [{ role: "user", content: body.input }]
      : Array.isArray(body.input) ? body.input : Array.isArray(body.messages) ? body.messages : [];
  let humanUserTurns = 0;
  let rawUserItems = 0;
  let assistantMessages = 0;
  let toolCallItems = 0;
  let toolOutputItems = 0;
  let historyConservativeRounds = 0;
  let firstHumanPrompt = "";
  let latestHumanPrompt = "";
  let compactionEvidence = null;
  let inModelGenerationBlock = false;
  let lastItemKind = "none";
  let attachmentBytes = 0;
  const textAccumulator = [instructionsText];

  function observeGeneration() {
    if (!inModelGenerationBlock) historyConservativeRounds++;
    inModelGenerationBlock = true;
  }

  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const type = String(item.type ?? "").toLowerCase();
    const role = String(item.role ?? "").toLowerCase();

    if (isGeminiFormat && Array.isArray(item.parts)) {
      attachmentBytes += estimateAttachmentBytes(item.parts);
      const partText = extractGeminiPartsText(item.parts);
      if (partText) textAccumulator.push(partText);
      const fnCalls = item.parts.filter(p => p && (p.functionCall || p.function_call));
      const fnResponses = item.parts.filter(p => p && (p.functionResponse || p.function_response));
      for (const p of fnCalls) {
        const fc = p.functionCall || p.function_call;
        textAccumulator.push(`${fc?.name ?? ""} ${JSON.stringify(fc?.args ?? "")}`);
      }
      for (const p of fnResponses) {
        const fr = p.functionResponse || p.function_response;
        textAccumulator.push(`${fr?.name ?? ""} ${JSON.stringify(fr?.response ?? "")}`);
      }
      if (role === "model" || role === "assistant") {
        if (partText.trim()) assistantMessages++;
        if (partText.trim() || fnCalls.length) observeGeneration();
        toolCallItems += fnCalls.length;
        lastItemKind = fnCalls.length ? "tool_call" : "assistant";
      } else {
        inModelGenerationBlock = false;
        if (fnResponses.length > 0) {
          toolOutputItems += fnResponses.length;
          lastItemKind = "tool_output";
        }
        const cleaned = stripCodexSyntheticEnvelopes(partText);
        if (cleaned || hasGeminiAttachment(item.parts)) {
          rawUserItems++;
          humanUserTurns++;
          const prompt = cleaned || "图片或附件反馈";
          if (!firstHumanPrompt) firstHumanPrompt = prompt;
          latestHumanPrompt = prompt;
          if (/^\/compact(?:\s+[^\n]*)?$/i.test(cleaned) && !compactionEvidence) compactionEvidence = "command";
          lastItemKind = "user";
        }
      }
      continue;
    }

    attachmentBytes += estimateAttachmentBytes(item.content);
    const text = extractContentText(item.content ?? item);
    if (text) textAccumulator.push(text);

    if (type === "compaction") {
      compactionEvidence = "structured";
      inModelGenerationBlock = false;
    } else if (TOOL_CALL_ITEM_TYPES.has(type)) {
      textAccumulator.push(`${item.name ?? ""} ${typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments ?? item.input ?? "")}`);
      if (UNFINISHED_STATUSES.has(item.status)) continue;
      toolCallItems++;
      observeGeneration();
      lastItemKind = "tool_call";
    } else if (TOOL_OUTPUT_ITEM_TYPES.has(type) || role === "tool" || role === "function") {
      toolOutputItems++;
      inModelGenerationBlock = false;
      if (item.output) textAccumulator.push(typeof item.output === "string" ? item.output : extractContentText(item.output));
      lastItemKind = "tool_output";
    } else if (type === "reasoning") {
      const summary = extractContentText(item.summary);
      if (summary) textAccumulator.push(summary);
    } else if (role === "assistant") {
      if (UNFINISHED_STATUSES.has(item.status)) continue;
      const calls = Array.isArray(item.tool_calls) ? item.tool_calls : [];
      if (text.trim()) assistantMessages++;
      if (text.trim() || calls.length) observeGeneration();
      toolCallItems += calls.length;
      for (const call of calls) textAccumulator.push(`${call.function?.name ?? ""} ${call.function?.arguments ?? ""}`);
      lastItemKind = calls.length ? "tool_call" : "assistant";
    } else if (role === "system" || role === "developer") {
      inModelGenerationBlock = false;
    } else if (role === "user" || (!role && type === "input_text")) {
      rawUserItems++;
      inModelGenerationBlock = false;
      const cleaned = stripCodexSyntheticEnvelopes(text);
      if (cleaned || hasAttachment(item.content)) {
        humanUserTurns++;
        const prompt = cleaned || "图片或附件反馈";
        if (!firstHumanPrompt) firstHumanPrompt = prompt;
        latestHumanPrompt = prompt;
        if (/^\/compact(?:\s+[^\n]*)?$/i.test(cleaned) && !compactionEvidence) compactionEvidence = "command";
      }
      lastItemKind = "user";
    }
  }

  const toolsJson = Array.isArray(body.tools) ? JSON.stringify(body.tools) : "";
  const fullScannableText = textAccumulator.filter(Boolean).join("\n");
  const estimatedPayloadBytes = Buffer.byteLength(fullScannableText, "utf8") + Buffer.byteLength(toolsJson, "utf8") + attachmentBytes;
  return {
    protocol: isGeminiFormat ? "gemini" : Array.isArray(body.messages) ? "chat" : "responses",
    instructionsText, humanUserTurns, rawUserItems, assistantMessages,
    toolCallItems, toolOutputItems, historyConservativeRounds,
    historyStrictTurns: assistantMessages + toolCallItems,
    totalItems: items.length, firstHumanPrompt, latestHumanPrompt,
    compactionEvidence, isIncremental: Boolean(body.previous_response_id),
    estimatedChars: fullScannableText.length + toolsJson.length,
    estimatedPayloadBytes,
    estimatedInputTokens: estimateTextTokens(fullScannableText) + Math.ceil(toolsJson.length / 4.2),
    lastItemKind, fullScannableText
  };
}

/** 成功完成且有可观察输出的响应才计入本地回合；同时提取服务端交接响应头、429 与安全拒绝信号。 */
export function parseResponsePayload(reply = {}, ctx = {}) {
  const response = reply?.response ?? reply ?? {};
  const httpStatus = Number(ctx.status ?? reply?.status_code ?? (response.error ? 500 : 200));
  const finishReason = String(
    response.choices?.[0]?.finish_reason ??
    response.candidates?.[0]?.finishReason ??
    response.candidates?.[0]?.finish_reason ??
    ""
  ).toLowerCase();
  const blockReason = String(
    response.promptFeedback?.blockReason ??
    response.prompt_feedback?.block_reason ??
    ""
  ).toLowerCase();
  const errorText = [
    response.error?.code,
    response.error?.type,
    response.error?.message,
    typeof response.error === "string" ? response.error : ""
  ].filter(Boolean).join(" ");
  const isSafetyRejection =
    SAFETY_FINISH_REASONS.has(finishReason) ||
    Boolean(blockReason) ||
    /\b(?:content_filter|content_policy|safety|policy_violation|safety_refusal)\b/i.test(errorText) ||
    /安全拒绝|安全策略/.test(errorText);

  const isError = ctx.success === false || Boolean(response.error) ||
    (Number.isFinite(httpStatus) && httpStatus >= 400) ||
    UNFINISHED_STATUSES.has(response.status) ||
    ["length", "max_tokens", "content_filter", "safety", "prohibited_content", "recitation"].includes(finishReason) ||
    Boolean(blockReason);

  const usage = response.usage ?? reply?.usage;
  const geminiUsage = response.usageMetadata ?? reply?.usageMetadata;
  const input = Number(usage?.input_tokens ?? usage?.prompt_tokens ?? geminiUsage?.promptTokenCount ?? 0);
  const output = Number(usage?.output_tokens ?? usage?.completion_tokens ?? geminiUsage?.candidatesTokenCount ?? 0);

  const serverHandoffStatus = (
    getHeaderIgnoreCase(ctx?.responseHeaders, "x-pirten-handoff-status") ||
    getHeaderIgnoreCase(reply?.headers, "x-pirten-handoff-status") ||
    getHeaderIgnoreCase(ctx?.headers, "x-pirten-handoff-status")
  ).toLowerCase();

  let emittedAssistantMsg = 0;
  let emittedToolCalls = 0;
  if (!isError && Array.isArray(response.output)) {
    for (const item of response.output) {
      if (!item || UNFINISHED_STATUSES.has(item.status)) continue;
      if (TOOL_CALL_ITEM_TYPES.has(item.type)) emittedToolCalls++;
      else if ((item.type === "message" || item.role === "assistant") && extractContentText(item.content).trim()) emittedAssistantMsg++;
    }
  } else if (!isError && Array.isArray(response.choices)) {
    const message = response.choices[0]?.message;
    if (message) {
      emittedToolCalls = Array.isArray(message.tool_calls) ? message.tool_calls.length : 0;
      if (extractContentText(message.content).trim()) emittedAssistantMsg++;
    }
  } else if (!isError && Array.isArray(response.candidates)) {
    const parts = response.candidates[0]?.content?.parts;
    if (Array.isArray(parts)) {
      for (const part of parts) {
        if (!part || typeof part !== "object") continue;
        if (part.functionCall || part.function_call) emittedToolCalls++;
        else if (typeof part.text === "string" && !part.thought && part.text.trim()) emittedAssistantMsg++;
      }
    }
  }
  const emittedAny = !isError && (emittedAssistantMsg > 0 || emittedToolCalls > 0);
  return {
    httpStatus: Number.isFinite(httpStatus) ? httpStatus : 200,
    isError,
    is503: httpStatus === 503,
    is429: httpStatus === 429,
    isSafetyRejection,
    serverHandoffStatus,
    actualInputTokens: Number.isFinite(input) && input > 0 ? input : 0,
    actualOutputTokens: Number.isFinite(output) && output > 0 ? output : 0,
    emittedAssistantMsg, emittedToolCalls,
    emittedConservativeRound: emittedAny ? 1 : 0,
    emittedStrictTurns: emittedAny ? emittedAssistantMsg + emittedToolCalls : 0,
    endedWithToolCall: emittedAny && emittedToolCalls > 0
  };
}

/**
 * 常见明文密钥与私钥内存扫描（绝不返回或记录匹配的明文值，只返回脱敏类别名称）
 */
const SECRET_PATTERNS = [
  {
    kind: "PEM 私钥",
    regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----/
  },
  {
    kind: "GitHub Token",
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{35,}\b/
  },
  {
    kind: "AWS Access Key",
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/
  },
  {
    kind: "API Key (sk-*)",
    regex: /\bsk-(?:proj-|live-|ant-[A-Za-z0-9-]+-)?[A-Za-z0-9_-]{24,}\b/,
    validate(match) {
      const tail = match.replace(/^sk-(?:proj-|live-|ant-[A-Za-z0-9-]+-)?/, "");
      // 排除 sk-xxxxxxxxxxxxxxxxxxxx / sk-1234567890... 等示例占位符
      if (/^([xX0*._-])\1{7,}/.test(tail)) return false;
      if (/^(?:your|test|demo|mock|fake|example|dummy|placeholder)/i.test(tail)) return false;
      const uniqueChars = new Set(tail).size;
      return uniqueChars >= 6;
    }
  },
  {
    kind: "Google API Key",
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/
  },
  {
    kind: "Slack Token",
    regex: /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/
  }
];

export function scanForPlaintextSecrets(text = "") {
  if (typeof text !== "string" || !text) return [];
  const detectedKinds = [];
  for (const rule of SECRET_PATTERNS) {
    const match = rule.regex.exec(text);
    if (match) {
      if (typeof rule.validate === "function" && !rule.validate(match[0])) {
        continue;
      }
      detectedKinds.push(rule.kind);
    }
  }
  return detectedKinds;
}

/**
 * 窗口短标题脱敏与截断（默认前 30 个 Unicode 字符，绝不暴露路径用户名、邮箱或密钥）
 */
export function sanitizeWindowTitle(rawPrompt = "", maxChars = 30) {
  if (typeof rawPrompt !== "string" || !rawPrompt.trim()) {
    return "未命名会话";
  }
  let text = rawPrompt
    // 抹除 PEM 块
    .replace(/-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g, "[私钥已脱敏]")
    // 抹除常见 Key / Token
    .replace(/\b(?:sk|ghp|gho|ghu|ghs|ghr|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{12,}\b/g, "***")
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "***")
    // 抹除邮箱
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[邮箱]")
    // 抹除带用户名的本地绝对路径 (Windows & Unix)
    .replace(/[A-Za-z]:\\Users\\[^\\\s"']+(?:\\[^\\\s"']*)+/gi, "[本地路径]")
    .replace(/\/(?:Users|home)\/[^/\s"']+(?:\/[^/\s"']*)+/g, "[本地路径]")
    // 压缩空白符
    .replace(/\s+/g, " ")
    .trim();

  if (!text) return "未命名会话";
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  return `${chars.slice(0, maxChars).join("")}…`;
}

/**
 * 判断首句是否为标准 HANDOFF.md 交接续接指令（豁免重复题目告警，兼容新版具体开场白写法）
 */
export function isHandoffContinuationPrompt(prompt = "") {
  if (typeof prompt !== "string" || !prompt.trim()) return false;
  const trimmed = prompt.trim();
  return (
    /(?:先|请先|请)?(?:阅读|读取|读一下|读|查看|参考)\s*`?HANDOFF\.md`?/i.test(trimmed) ||
    /`?HANDOFF\.md`?\s*(?:继续|接手|续接)/.test(trimmed) ||
    /\bread\s+`?HANDOFF\.md`?/i.test(trimmed)
  );
}

/**
 * 生成不可逆脱敏二元分词哈希桶（用于跨窗口重复题目相似度比对，不存储原句）
 */
export function buildPromptFingerprint(prompt = "") {
  const normalized = String(prompt ?? "")
    .toLowerCase()
    .replace(/[`*_~>#\-.,!?;:()[\]{}"'，。！？；：（）【】《》“”‘’\s]+/g, "");
  if (normalized.length < 8) {
    return { exactHash: "", shingles: [] };
  }
  const exactHash = crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 16);
  const chars = Array.from(normalized).slice(0, 240);
  const shingleSet = new Set();
  for (let i = 0; i < chars.length - 1; i++) {
    const bigram = chars[i] + chars[i + 1];
    // 使用短哈希映射为 16-bit 整数桶，无法反推原文
    const h = crypto.createHash("md5").update(bigram).digest();
    shingleSet.add(h.readUInt16BE(0));
    if (shingleSet.size >= 64) break;
  }
  return {
    exactHash,
    shingles: Array.from(shingleSet)
  };
}

export function computeFingerprintSimilarity(fpA, fpB) {
  if (!fpA?.exactHash || !fpB?.exactHash) return 0;
  if (fpA.exactHash === fpB.exactHash) return 1;
  const a = new Set(fpA.shingles ?? []);
  const b = new Set(fpB.shingles ?? []);
  if (a.size < 5 || b.size < 5) return 0;
  let intersection = 0;
  for (const item of a) {
    if (b.has(item)) intersection++;
  }
  const union = a.size + b.size - intersection;
  return union > 0 ? intersection / union : 0;
}

/**
 * 判断新出现的会话特征是否为 Codex 内部派出的子代理
 */
export function detectSubagentCharacteristics(parsedPayload, body = {}, ctx = {}) {
  return {
    explicitParentId: String(ctx.parentSession ?? ctx.headers?.["x-parent-session-id"] ??
      body.metadata?.parent_session_id ?? body.metadata?.parent_thread_id ?? "").trim()
  };
}

export function classifySessionKind(prompt = "") {
  return /^Consolidate the supplied rollo/i.test(prompt.trim()) ? "background_memory" : "conversation";
}

/**
 * 为无显式 session-id 的主会话生成基于首句指纹的稳定兜底会话键
 */
function buildFallbackSessionKey(parsedPayload, now) {
  if (parsedPayload.firstHumanPrompt) {
    const hash = crypto
      .createHash("sha256")
      .update(parsedPayload.firstHumanPrompt)
      .digest("hex")
      .slice(0, 12);
    return `anon_${hash}`;
  }
  return `anon_${now}`;
}

function addAlertOnce(session, alert) {
  const exists = session.alerts.some(
    (a) => a.code === alert.code && (alert.dedupeKey ? a.dedupeKey === alert.dedupeKey : true)
  );
  if (!exists) {
    session.alerts.push(alert);
    return true;
  }
  return false;
}

function createSessionRecord(id, parsed, route, now, isHandoff) {
  return {
    id,
    shortId: id.slice(-8),
    title: sanitizeWindowTitle(parsed.firstHumanPrompt),
    kind: classifySessionKind(parsed.firstHumanPrompt),
    countSource: parsed.isIncremental ? "unverified" : "request_history",
    createdAt: now,
    lastActivityAt: now,
    provider: route.provider || "pirten",
    routeSource: route.routeSource || "unknown",
    primaryModel: route.bareModel || "gpt-6.3-astra",
    isHandoffContinuation: isHandoff,
    promptFingerprint: isHandoff ? { exactHash: "", shingles: [] } : buildPromptFingerprint(parsed.firstHumanPrompt),

    // 请求尝试预算：含正常请求、重试、中断与已关联子代理。
    mainCalls: 0,
    subagentCalls: 0,
    totalCalls: 0,
    retryOrErrorCalls: 0,
    interruptedCalls: 0,
    inFlightCount: 0,

    // 可见用户消息、保守完成回合（历史助手轮次，工具调用不另加轮数）与辅助工具计数。
    userTurns: parsed.isIncremental ? 0 : parsed.humanUserTurns,
    conservativeRounds: parsed.isIncremental ? 0 : parsed.historyConservativeRounds,
    strictTurns: parsed.isIncremental ? 0 : parsed.historyStrictTurns,
    toolCallCount: parsed.isIncremental ? 0 : parsed.toolCallItems,
    toolOutputCount: parsed.isIncremental ? 0 : parsed.toolOutputItems,

    // 上下文 Token 与服务端交接响应头指标
    inputTokens: parsed.estimatedInputTokens,
    tokenSource: "estimated",
    lastActualInputTokens: 0,
    lastCalibratedEstimate: 0,
    outputTokensTotal: 0,
    serverHandoffStatus: "",
    serverHandoffUpdatedAt: 0,

    lastEndedWithToolCall: false,

    // 子代理明细表：{ [rawChildId]: { id, title, calls, firstSeenAt, lastSeenAt, autoDetected } }
    subagents: {},

    // 本地风险与预警事件。
    alerts: [],
    notifiedKeys: [],
    archived: false
  };
}

/**
 * 计算会话实时健康度与阶段状态（供面板与弹窗消费）
 */
export function evaluateSessionStatus(session, options = {}, now = Date.now()) {
  const opts = normalizeOptions(options);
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

/**
 * 处理网关 onRequest 事件（纯状态演进，返回新通知列表，绝不改动原请求 body）
 */
export function recordGatewayRequest(state, body = {}, ctx = {}, rawOptions = {}, now = Date.now()) {
  const opts = normalizeOptions(rawOptions);
  const relevance = classifyTrafficRelevance(body, ctx, state, opts);
  const notifications = [];

  if (!relevance.relevant) {
    return { tracked: false, requestId: null, notifications };
  }

  if (!relevance.isPirtenTraffic) {
    if (!relevance.route.provider) return { tracked: false, requestId: null, notifications };
    const id = sessionRootForProvider(state, relevance.explicitKey, opts.providerId);
    const session = state.sessions[id];
    session.mixedProviderHistory = true;
    session.countSource = "unverified";
    const alert = {
      code: "MODEL_SWITCH", level: "warn", title: "会话提供商发生变化",
      dedupeKey: relevance.route.provider,
      message: `当前请求提供商为 ${relevance.route.provider}，未计入 ${opts.providerId} 的请求统计。`,
      timestamp: now
    };
    if (addAlertOnce(session, alert)) notifications.push({ key: `${id}:PROVIDER_SWITCH:${relevance.route.provider}`, level: "warn", title: alert.title, body: alert.message });
    state.updatedAt = now;
    return { tracked: true, requestId: null, notifications };
  }

  state.updatedAt = now;
  const parsed = parseRequestPayload(body);
  const explicitKey = relevance.explicitKey;
  const rawKey = explicitKey || buildFallbackSessionKey(parsed, now);

  // 1. 检测全局/会话级 codex-auto-review 暗坑
  if (relevance.isAutoReview) {
    const alertObj = {
      code: "AUTO_REVIEW_DETECTED",
      provider: opts.providerId,
      level: "danger",
      title: "检测到禁用模型 codex-auto-review",
      message: "请在 ~/.codex/config.toml 顶层配置 approvals_reviewer = \"user\"，停用自动审批模型。",
      timestamp: now
    };
    const alreadyGlobal = state.globalAlerts.some((a) => a.code === "AUTO_REVIEW_DETECTED");
    if (!alreadyGlobal) {
      state.globalAlerts.push(alertObj);
      notifications.push({
        key: "global:AUTO_REVIEW_DETECTED",
        level: "danger",
        title: "Pirten 模型提醒：codex-auto-review",
        body: alertObj.message
      });
    }
    // 若关联了已知会话，也计入该会话调用与告警
    const mappedRoot = sessionRootForProvider(state, rawKey, opts.providerId);
    if (!mappedRoot) {
      return { tracked: true, requestId: null, notifications };
    }
  }

  // 2. 决定该请求归属于独立主会话还是某个活跃主会话的子代理
  const ownId = ownSessionId(state, rawKey, opts.providerId);
  let rootSessionId = ownId;
  let isSubagentRequest = false;
  const isForcedSplit = opts.splitSessionIds.includes(rawKey) || opts.splitSessionIds.includes(ownId);
  const manualParentId = opts.mergeSessionMap[ownId] || opts.mergeSessionMap[rawKey];
  const mappedRoot = sessionRootForProvider(state, rawKey, opts.providerId);
  if (!isForcedSplit && manualParentId && state.sessions[manualParentId]?.provider === opts.providerId) {
    rootSessionId = manualParentId;
    isSubagentRequest = true;
  } else if (!isForcedSplit && mappedRoot && mappedRoot !== ownId) {
    rootSessionId = mappedRoot;
    isSubagentRequest = true;
  } else if (!isForcedSplit && !state.sessions[ownId] && opts.autoMergeSubagents) {
    const { explicitParentId } = detectSubagentCharacteristics(parsed, body, ctx);
    const parentRoot = sessionRootForProvider(state, explicitParentId, opts.providerId);
    if (explicitParentId && parentRoot && parentRoot !== ownId) {
      rootSessionId = parentRoot;
      isSubagentRequest = true;
    }
  }

  // 3. 获取或创建主会话记录
  if (!state.sessions[rootSessionId]) {
    const isHandoff = isHandoffContinuationPrompt(parsed.firstHumanPrompt);
    state.sessions[rootSessionId] = createSessionRecord(
      rootSessionId,
      parsed,
      relevance.route,
      now,
      isHandoff
    );
    state.sessions[rootSessionId].clientSessionId = rawKey;
    setSessionMapping(state, rootSessionId, rootSessionId, opts.providerId);

    // 检查多 Agent 重复题目派发（规则 2，自动豁免 HANDOFF.md 交接续接）
    if (!isHandoff && state.sessions[rootSessionId].kind === "conversation" && state.sessions[rootSessionId].promptFingerprint.exactHash) {
      for (const other of Object.values(state.sessions)) {
        if (other.id === rootSessionId) continue;
        if (now - other.createdAt > 24 * 3600_000) continue;
        const sim = computeFingerprintSimilarity(
          state.sessions[rootSessionId].promptFingerprint,
          other.promptFingerprint
        );
        if (sim >= 0.82) {
          addAlertOnce(state.sessions[rootSessionId], {
            code: "DUPLICATE_PROMPT",
            level: "warn",
            dedupeKey: other.id,
            title: "疑似重复派发相同题目",
            message: `首句任务与窗口「${other.title}」相似度 ${Math.round(sim * 100)}%，同题达计奖上限后不再加分（合格会话仍可分别计入通过率与分档）。`,
            timestamp: now
          });
          notifications.push({
            key: `${rootSessionId}:DUPLICATE_PROMPT`,
            level: "warn",
            title: "Pirten 重复派发提醒",
            body: `新窗口「${state.sessions[rootSessionId].title}」与已有窗口题目高度雷同。`
          });
          break;
        }
      }
    }
  }

  const session = state.sessions[rootSessionId];
  setSessionMapping(state, rawKey, rootSessionId, opts.providerId);
  session.lastActivityAt = now;
  // 4. 处理同一会话此前尚未收到 onResponse 就被客户端中断并发起新请求的情况
  for (const [reqId, flight] of Object.entries(state.inFlightRequests)) {
    if (flight.rawKey === rawKey && flight.provider === opts.providerId) {
      session.interruptedCalls += 1;
      if (session.subagents[rawKey]) session.subagents[rawKey].interruptedCalls = (session.subagents[rawKey].interruptedCalls || 0) + 1;
      session.inFlightCount = Math.max(0, session.inFlightCount - 1);
      delete state.inFlightRequests[reqId];
    }
  }

  // 请求开始时登记尝试，供交接预警使用。
  session.totalCalls += 1;
  session.inFlightCount += 1;

  if (isSubagentRequest) {
    session.subagentCalls += 1;
    const prevSub = session.subagents[rawKey];
    session.subagents[rawKey] = {
      id: rawKey,
      shortId: rawKey.slice(-8),
      title: prevSub?.title && prevSub.title !== "未命名会话"
        ? prevSub.title
        : sanitizeWindowTitle(parsed.firstHumanPrompt || "内部子代理任务"),
      calls: (prevSub?.calls ?? 0) + 1,
      firstSeenAt: prevSub?.firstSeenAt ?? now,
      lastSeenAt: now,
      manualMerged: Boolean(manualParentId),
      parentId: manualParentId || detectSubagentCharacteristics(parsed, body, ctx).explicitParentId || prevSub?.parentId || rootSessionId,
      retryOrErrorCalls: prevSub?.retryOrErrorCalls || 0,
      interruptedCalls: prevSub?.interruptedCalls || 0,
      userTurns: parsed.humanUserTurns, conservativeRounds: parsed.historyConservativeRounds,
      strictTurns: parsed.historyStrictTurns, toolCallCount: parsed.toolCallItems,
      inputTokens: Math.max(prevSub?.inputTokens || 0, parsed.estimatedInputTokens),
      outputTokensTotal: prevSub?.outputTokensTotal || 0
    };
  } else {
    session.mainCalls += 1;
    session.lastRequestShape = {
      protocol: parsed.protocol || (Array.isArray(body.messages) ? "chat" : "responses"),
      items: parsed.totalItems,
      rawUserItems: parsed.rawUserItems,
      userMessages: parsed.humanUserTurns,
      assistantItems: parsed.assistantMessages,
      toolCalls: parsed.toolCallItems,
      toolOutputs: parsed.toolOutputItems,
      incremental: parsed.isIncremental
    };
    if (!parsed.isIncremental && parsed.firstHumanPrompt) {
      session.title = sanitizeWindowTitle(parsed.firstHumanPrompt);
      session.kind = classifySessionKind(parsed.firstHumanPrompt);
    }

    if (parsed.compactionEvidence) {
      const structured = parsed.compactionEvidence === "structured";
      const alert = {
        code: structured ? "COMPACTION_OBSERVED" : "COMPACTION_REQUESTED",
        level: "warn",
        title: structured ? "检测到压缩条目" : "检测到压缩指令",
        message: structured
          ? "客户端提交了结构化 compaction 条目，请核对客户端的压缩操作。"
          : "用户输入包含独立的 /compact 指令，请核对客户端操作。",
        timestamp: now
      };
      if (addAlertOnce(session, alert)) {
        notifications.push({ key: `${rootSessionId}:${alert.code}`, level: "warn", title: alert.title, body: alert.message });
      }
    }

    if (parsed.estimatedPayloadBytes >= PAYLOAD_WARN_BYTES) {
      const sizeMiB = (parsed.estimatedPayloadBytes / (1024 * 1024)).toFixed(1);
      const overMax = parsed.estimatedPayloadBytes >= PAYLOAD_MAX_BYTES;
      const alert = {
        code: "PAYLOAD_SIZE_WARN",
        level: overMax ? "danger" : "warn",
        title: overMax ? "单次请求体疑似超过 32 MiB 上限" : "单次请求体接近 32 MiB 上限",
        message: `当前估算请求体约 ${sizeMiB} MiB（网关上限 32 MiB），请避免继续塞入大文件或超长日志。`,
        timestamp: now
      };
      if (addAlertOnce(session, alert)) {
        notifications.push({ key: `${rootSessionId}:PAYLOAD_SIZE_WARN`, level: alert.level, title: alert.title, body: alert.message });
      }
    }

    // 完整请求重新校准当前可见历史，增量请求在已知历史上累计。
    if (!parsed.isIncremental) {
      session.incrementalBase = null;
      session.userTurns = parsed.humanUserTurns;
      session.conservativeRounds = parsed.historyConservativeRounds;
      session.strictTurns = parsed.historyStrictTurns;
      session.toolCallCount = parsed.toolCallItems;
      session.toolOutputCount = parsed.toolOutputItems;
      session.countSource = session.mixedProviderHistory ? "unverified" : "request_history";
    } else {
      if (session.incrementalBase?.responseId !== body.previous_response_id) {
        session.incrementalBase = {
          responseId: body.previous_response_id,
          userTurns: session.userTurns,
          conservativeRounds: session.conservativeRounds,
          strictTurns: session.strictTurns,
          toolCallCount: session.toolCallCount,
          toolOutputCount: session.toolOutputCount || 0
        };
      }
      const base = session.incrementalBase;
      session.userTurns = base.userTurns + parsed.humanUserTurns;
      session.conservativeRounds = base.conservativeRounds + parsed.historyConservativeRounds;
      session.strictTurns = base.strictTurns + parsed.historyStrictTurns;
      session.toolCallCount = base.toolCallCount + parsed.toolCallItems;
      session.toolOutputCount = (base.toolOutputCount || 0) + parsed.toolOutputItems;
    }

    // 校准或更新输入上下文 Token
    if (session.lastActualInputTokens > 0 && session.lastCalibratedEstimate > 0) {
      const delta = Math.max(0, parsed.estimatedInputTokens - session.lastCalibratedEstimate);
      session.inputTokens = Math.max(session.inputTokens, session.lastActualInputTokens + delta);
      session.tokenSource = "calibrated";
    } else {
      session.inputTokens = Math.max(session.inputTokens, parsed.estimatedInputTokens);
    }
  }

  // 6. 检测会话中途切换模型（规则 3）或混入 codex-auto-review（规则 4）
  const bareModel = relevance.route.bareModel;
  const isSupported = isSupportedPirtenModel(bareModel, opts);
  const switchedMidSession = Boolean(
    bareModel &&
    session.primaryModel &&
    bareModel !== session.primaryModel &&
    !bareModel.includes(session.primaryModel) &&
    !session.primaryModel.includes(bareModel)
  );
  if (relevance.isAutoReview) {
    addAlertOnce(session, {
      code: "AUTO_REVIEW_DETECTED",
      level: "danger",
      title: "会话混入 codex-auto-review 请求",
      message: "请在 ~/.codex/config.toml 顶层设置 approvals_reviewer = \"user\"。",
      timestamp: now
    });
  } else if (bareModel && (!isSupported || switchedMidSession)) {
    const reasonText = !isSupported
      ? `检测到模型「${relevance.route.rawModel}」（允许模型为 ${opts.targetModel} / ${opts.geminiModel}），请核对会话路由。`
      : `会话中途从「${session.primaryModel}」切换为「${relevance.route.rawModel}」，请勿在同一会话中途换模型。`;
    const added = addAlertOnce(session, {
      code: "MODEL_SWITCH",
      level: "danger",
      dedupeKey: relevance.route.rawModel,
      title: !isSupported ? "会话请求了非目标模型" : "会话中途切换了模型",
      message: reasonText,
      timestamp: now
    });
    if (added) {
      notifications.push({
        key: `${rootSessionId}:MODEL_SWITCH:${relevance.route.rawModel}`,
        level: "danger",
        title: "Pirten 路由变化提醒",
        body: `窗口「${session.title}」请求了模型 ${relevance.route.rawModel}！`
      });
    }
  }

  // 7. 内存扫描明文密钥格式（规则 5：只记脱敏告警类型，绝不存密钥原文）
  const secretKinds = scanForPlaintextSecrets(parsed.fullScannableText);
  for (const kind of secretKinds) {
    const added = addAlertOnce(session, {
      code: "SECRET_DETECTED",
      level: "danger",
      dedupeKey: kind,
      title: `疑似混入明文凭证：${kind}`,
      message: `在第 ${session.totalCalls} 次调用的上下文中检测到疑似真实「${kind}」格式特征（插件未保存原文），请核查 .env / 日志并及时轮换密钥。`,
      timestamp: now
    });
    if (added) {
      notifications.push({
        key: `${rootSessionId}:SECRET_DETECTED:${kind}`,
        level: "danger",
        title: `Pirten 安全告警：疑似泄露 ${kind}`,
        body: `窗口「${session.title}」第 ${session.totalCalls} 次请求疑似包含明文 ${kind}！`
      });
    }
  }

  // 8. 记录在途请求句柄，供 onResponse 关联
  const requestId = `req_${now}_${Math.random().toString(36).slice(2, 8)}`;
  state.inFlightRequests[requestId] = {
    requestId,
    rootSessionId,
    provider: opts.providerId,
    rawKey,
    isSubagent: isSubagentRequest,
    startedAt: now,
    estimatedInputTokens: parsed.estimatedInputTokens,
    mainSequence: session.mainCalls,
    historyConservativeRounds: parsed.isIncremental ? session.conservativeRounds : parsed.historyConservativeRounds,
    historyStrictTurns: parsed.isIncremental ? session.strictTurns : parsed.historyStrictTurns,
    historyToolCalls: parsed.isIncremental ? session.toolCallCount : parsed.toolCallItems
  };

  // 9. 检查是否触发 78~80 交接预警或 88+ 紧急红线通知
  collectThresholdNotifications(session, opts, now, notifications);

  return {
    tracked: true,
    requestId,
    rootSessionId,
    isSubagentRequest,
    notifications
  };
}

/**
 * 处理网关 onResponse 事件（校准真实 usage.input_tokens、完成当轮回复计数、识别 503 异常）
 */
export function recordGatewayResponse(
  state,
  reply = {},
  ctx = {},
  rawOptions = {},
  now = Date.now(),
  explicitRequestId = null
) {
  const opts = normalizeOptions(rawOptions);
  const notifications = [];

  // 匹配对应的在途请求
  let flight = explicitRequestId ? state.inFlightRequests[explicitRequestId] : null;
  if (explicitRequestId && !flight) return { tracked: false, notifications };
  if (!flight) {
    const explicitKey = extractExplicitSessionKey({}, ctx);
    if (!explicitKey) return { tracked: false, notifications };
    const matching = Object.values(state.inFlightRequests)
      .filter((f) => f.rawKey === explicitKey)
      .sort((a, b) => b.startedAt - a.startedAt);
    flight = matching[0] ?? null;
  }

  if (!flight) {
    return { tracked: false, notifications };
  }

  delete state.inFlightRequests[flight.requestId];
  const session = state.sessions[flight.rootSessionId];
  if (!session) {
    return { tracked: false, notifications };
  }

  state.updatedAt = now;
  session.lastActivityAt = now;
  session.inFlightCount = Math.max(0, session.inFlightCount - 1);

  const parsedReply = parseResponsePayload(reply, ctx);

  // 优先捕获服务端 X-Pirten-Handoff-Status 响应头（即使响应报错也记录）
  if (parsedReply.serverHandoffStatus === "warn" || parsedReply.serverHandoffStatus === "rotate_required") {
    session.serverHandoffStatus = parsedReply.serverHandoffStatus;
    session.serverHandoffUpdatedAt = now;
    const isRotate = parsedReply.serverHandoffStatus === "rotate_required";
    addAlertOnce(session, {
      code: isRotate ? "SERVER_ROTATE_REQUIRED" : "SERVER_HANDOFF_WARN",
      level: isRotate ? "danger" : "warn",
      title: isRotate ? "服务端要求立即换新会话" : "服务端发出交接预警",
      message: isRotate
        ? "收到 X-Pirten-Handoff-Status: rotate_required，请立即停止本会话并新开会话续接。"
        : "收到 X-Pirten-Handoff-Status: warn，请尽快收尾当前最小改动并写入 HANDOFF.md。",
      timestamp: now
    });
  }

  // 追踪上游安全拒绝（10 分钟内达 3 次会暂挂 10 分钟，禁止原样重发）
  if (parsedReply.isSafetyRejection) {
    if (!Array.isArray(state.safetyRejections)) state.safetyRejections = [];
    state.safetyRejections.push({ provider: opts.providerId, timestamp: now });
    state.safetyRejections = state.safetyRejections.filter(
      item => item && now - item.timestamp <= SAFETY_REJECTION_WINDOW_MS
    );
    const recentCount = state.safetyRejections.filter(item => item.provider === opts.providerId).length;
    const reachedThreshold = recentCount >= SAFETY_REJECTION_THRESHOLD;
    const safetyAlert = {
      code: "SAFETY_REJECTION",
      level: reachedThreshold ? "danger" : "warn",
      dedupeKey: `safety_${recentCount}`,
      title: reachedThreshold ? "上游安全拒绝已达暂挂红线" : "检测到上游安全拒绝",
      message: `近 10 分钟内已发生 ${recentCount}/${SAFETY_REJECTION_THRESHOLD} 次安全拒绝（达 3 次将暂挂 10 分钟），请修改内容，不要原样重发。`,
      timestamp: now
    };
    if (addAlertOnce(session, safetyAlert)) {
      notifications.push({
        key: `${session.id}:SAFETY_REJECTION:${recentCount}`,
        level: safetyAlert.level,
        title: `Pirten 安全拒绝提醒（${recentCount}/3）`,
        body: safetyAlert.message
      });
    }
    if (reachedThreshold) {
      const globalSafety = {
        code: "SAFETY_SUSPEND_RISK",
        provider: opts.providerId,
        level: "danger",
        title: "上游安全拒绝 10 分钟内已达 3 次",
        message: "账号可能触发 10 分钟暂挂，请暂停重试并检查提示词/输出，切勿原样重发。",
        timestamp: now
      };
      if (!state.globalAlerts.some(a => a.code === "SAFETY_SUSPEND_RISK" && a.provider === opts.providerId && now - a.timestamp <= SAFETY_REJECTION_WINDOW_MS)) {
        state.globalAlerts.push(globalSafety);
      }
    }
  }

  if (parsedReply.isError) {
    session.retryOrErrorCalls += 1;
    if (flight.isSubagent && session.subagents[flight.rawKey]) session.subagents[flight.rawKey].retryOrErrorCalls = (session.subagents[flight.rawKey].retryOrErrorCalls || 0) + 1;
    if (parsedReply.is429) {
      addAlertOnce(session, {
        code: "UPSTREAM_429",
        level: "info",
        dedupeKey: `429_${session.retryOrErrorCalls}`,
        title: "上游返回 429（繁忙/限流，已计入请求尝试）",
        message: `繁忙时请优先续聊已有会话，新开会话请退避重试（累计异常 ${session.retryOrErrorCalls} 次）。`,
        timestamp: now
      });
    } else if (parsedReply.is503) {
      addAlertOnce(session, {
        code: "UPSTREAM_503",
        level: "info",
        dedupeKey: `503_${session.retryOrErrorCalls}`,
        title: "上游返回 503（已计入请求尝试）",
        message: `已发生 ${session.retryOrErrorCalls} 次异常/503 调用，请注意预留收尾余量。`,
        timestamp: now
      });
    }
    collectThresholdNotifications(session, opts, now, notifications);
    return { tracked: true, rootSessionId: session.id, notifications };
  }

  session.outputTokensTotal += parsedReply.actualOutputTokens;

  if (!flight.isSubagent && flight.mainSequence === session.mainCalls) {
    // 主会话真实 Token 校准
    if (parsedReply.actualInputTokens > 0) {
      session.lastActualInputTokens = parsedReply.actualInputTokens;
      session.lastCalibratedEstimate = flight.estimatedInputTokens;
      session.inputTokens = Math.max(session.inputTokens, parsedReply.actualInputTokens);
      session.tokenSource = "actual";
    }

    // 加上刚刚成功完成的这一轮模型生成
    session.conservativeRounds = Math.max(
      session.conservativeRounds,
      flight.historyConservativeRounds + parsedReply.emittedConservativeRound
    );
    session.strictTurns = Math.max(
      session.strictTurns,
      flight.historyStrictTurns + parsedReply.emittedStrictTurns
    );
    session.toolCallCount = Math.max(
      session.toolCallCount,
      flight.historyToolCalls + parsedReply.emittedToolCalls
    );
    session.lastEndedWithToolCall = parsedReply.endedWithToolCall;
  }
  if (flight.isSubagent && session.subagents[flight.rawKey]) {
    const sub = session.subagents[flight.rawKey];
    sub.conservativeRounds = flight.historyConservativeRounds + parsedReply.emittedConservativeRound;
    sub.strictTurns = flight.historyStrictTurns + parsedReply.emittedStrictTurns;
    sub.toolCallCount = flight.historyToolCalls + parsedReply.emittedToolCalls;
    sub.outputTokensTotal = (sub.outputTokensTotal || 0) + parsedReply.actualOutputTokens;
    sub.inputTokens = Math.max(sub.inputTokens || 0, parsedReply.actualInputTokens);
  }

  collectThresholdNotifications(session, opts, now, notifications);

  return {
    tracked: true,
    rootSessionId: session.id,
    notifications
  };
}

function collectThresholdNotifications(session, opts, now, notifications) {
  const evalResult = evaluateSessionStatus(session, opts, now);
  const limits = evalResult.limits;

  if (evalResult.isDangerLimit && !session.notifiedKeys.includes("LIMIT_DANGER")) {
    session.notifiedKeys.push("LIMIT_DANGER");
    const isRotate = evalResult.serverHandoffStatus === "rotate_required";
    notifications.push({
      key: `${session.id}:LIMIT_DANGER`,
      level: "danger",
      title: isRotate
        ? "🔴 Pirten 交接红线：服务端要求立即换新会话"
        : `🔴 Pirten 交接提醒：接近 ${limits.maxCalls} 次/${Math.round(limits.maxTokens / 1000)}K 上限`,
      body: `窗口「${session.title}」当前 ${evalResult.handoffReasons.join("，")}，请立即停止新任务并写 HANDOFF.md 换新会话！`
    });
  } else if (evalResult.isWarnHandoff && !session.notifiedKeys.includes("HANDOFF_WARN")) {
    session.notifiedKeys.push("HANDOFF_WARN");
    notifications.push({
      key: `${session.id}:HANDOFF_WARN`,
      level: "warn",
      title: "🟡 Pirten 交接预警：已达 85% 预警线",
      body: `窗口「${session.title}」已达 ${evalResult.handoffReasons.join("，")}，可点击监控台一键复制 HANDOFF.md 收尾指令。`
    });
  }
}

function transferPendingRequests(state, from, to, shouldMove) {
  for (const flight of Object.values(state.inFlightRequests)) {
    if (flight.rootSessionId !== from.id || !shouldMove(flight)) continue;
    flight.rootSessionId = to.id;
    flight.isSubagent = flight.rawKey !== (to.clientSessionId || to.id);
    if (!flight.isSubagent) flight.mainSequence = to.mainCalls;
    from.inFlightCount = Math.max(0, from.inFlightCount - 1);
    to.inFlightCount++;
  }
}

/**
 * 应用来自前端 magpie.options 的用户管理操作（归档、清空历史、手动拆分/归并子代理）
 */
export function applyUserOptionMutations(state, rawOptions = {}, now = Date.now()) {
  const opts = normalizeOptions(rawOptions);

  // 1. 按时间戳清空历史
  if (opts.clearBeforeTimestamp > 0) {
    for (const [id, session] of Object.entries(state.sessions)) {
      if (session.provider === opts.providerId && session.lastActivityAt <= opts.clearBeforeTimestamp && session.inFlightCount === 0) {
        delete state.sessions[id];
      }
    }
    for (const [rawId, rootId] of Object.entries(state.rawToRoot)) {
      if (!state.sessions[rootId]) {
        delete state.rawToRoot[rawId];
      }
    }
    state.globalAlerts = state.globalAlerts.filter((a) => a.provider !== opts.providerId || a.timestamp > opts.clearBeforeTimestamp);
  }

  // 2. 同步归档标记
  const archivedSet = new Set(opts.archivedSessions);
  for (const session of Object.values(state.sessions)) {
    session.archived = archivedSet.has(session.id);
  }

  // 拆分一个子代理时，其下级代理与在途请求一起转移。
  for (const childId of opts.splitSessionIds) {
    const parentId = sessionRootForProvider(state, childId, opts.providerId);
    const parent = state.sessions[parentId];
    const childInfo = parent?.subagents?.[childId];
    if (!parent || parent.provider !== opts.providerId || parentId === childId || !childInfo) continue;
    const branch = new Set([childId]);
    let expanded = true;
    while (expanded) {
      expanded = false;
      for (const sub of Object.values(parent.subagents)) {
        if (!branch.has(sub.id) && branch.has(sub.parentId)) { branch.add(sub.id); expanded = true; }
      }
    }
    const promotedId = ownSessionId(state, childId, opts.providerId);
    const promoted = createSessionRecord(promotedId, {
      firstHumanPrompt: childInfo.title,
      humanUserTurns: childInfo.userTurns || 0,
      historyConservativeRounds: childInfo.conservativeRounds || 0,
      historyStrictTurns: childInfo.strictTurns || 0,
      toolCallItems: childInfo.toolCallCount || 0,
      estimatedInputTokens: childInfo.inputTokens || 0,
      totalItems: 0, estimatedChars: 0
    }, { provider: parent.provider, bareModel: parent.primaryModel }, childInfo.firstSeenAt || now, false);
    promoted.countSource = childInfo.conservativeRounds === undefined ? "unverified" : "request_history";
    promoted.clientSessionId = childId;
    promoted.mainCalls = childInfo.calls;
    promoted.archived = archivedSet.has(childId);
    promoted.lastActivityAt = childInfo.lastSeenAt;
    for (const id of branch) {
      const sub = parent.subagents[id];
      promoted.totalCalls += sub.calls;
      promoted.retryOrErrorCalls += sub.retryOrErrorCalls || 0;
      promoted.interruptedCalls += sub.interruptedCalls || 0;
      promoted.outputTokensTotal += sub.outputTokensTotal || 0;
      if (id !== childId) { promoted.subagents[id] = sub; promoted.subagentCalls += sub.calls; }
      setSessionMapping(state, id, promotedId, opts.providerId);
      delete parent.subagents[id];
    }
    parent.totalCalls = Math.max(parent.mainCalls, parent.totalCalls - promoted.totalCalls);
    parent.subagentCalls = Math.max(0, parent.subagentCalls - promoted.totalCalls);
    parent.retryOrErrorCalls = Math.max(0, parent.retryOrErrorCalls - promoted.retryOrErrorCalls);
    parent.interruptedCalls = Math.max(0, parent.interruptedCalls - promoted.interruptedCalls);
    parent.outputTokensTotal = Math.max(0, parent.outputTokensTotal - promoted.outputTokensTotal);
    state.sessions[promotedId] = promoted;
    transferPendingRequests(state, parent, promoted, flight => branch.has(flight.rawKey));
  }

  for (const [childId, targetParentId] of Object.entries(opts.mergeSessionMap)) {
    const child = state.sessions[childId];
    const parent = state.sessions[targetParentId];
    if (!child || !parent || childId === targetParentId || opts.splitSessionIds.includes(childId) ||
      child.provider !== parent.provider || parent.provider !== opts.providerId) continue;
    parent.subagentCalls += child.totalCalls;
    parent.totalCalls += child.totalCalls;
    parent.retryOrErrorCalls += child.retryOrErrorCalls;
    parent.interruptedCalls += child.interruptedCalls;
    parent.outputTokensTotal += child.outputTokensTotal;
    const descendants = Object.values(child.subagents || {});
    const total = key => descendants.reduce((sum, sub) => sum + (sub[key] || 0), 0);
    const childKey = child.clientSessionId || childId;
    parent.subagents[childKey] = {
      id: childKey, shortId: child.shortId, title: child.title,
      parentId: targetParentId, calls: child.mainCalls,
      firstSeenAt: child.createdAt, lastSeenAt: child.lastActivityAt,
      manualMerged: true, userTurns: child.userTurns,
      conservativeRounds: child.conservativeRounds, strictTurns: child.strictTurns,
      toolCallCount: child.toolCallCount, inputTokens: child.inputTokens,
      retryOrErrorCalls: Math.max(0, child.retryOrErrorCalls - total("retryOrErrorCalls")),
      interruptedCalls: Math.max(0, child.interruptedCalls - total("interruptedCalls")),
      outputTokensTotal: Math.max(0, child.outputTokensTotal - total("outputTokensTotal"))
    };
    for (const sub of descendants) {
      parent.subagents[sub.id] = { ...sub, parentId: sub.parentId || childKey };
      setSessionMapping(state, sub.id, targetParentId, opts.providerId);
    }
    setSessionMapping(state, childKey, targetParentId, opts.providerId);
    transferPendingRequests(state, child, parent, () => true);
    delete state.sessions[childId];
  }

  state.updatedAt = now;
}

/**
 * 构建供前端 UI 面板（侧边栏主页面 + pirten 供应商卡片）渲染的只读视图模型
 */
export function buildDashboardViewModel(state, rawOptions = {}, now = Date.now()) {
  const opts = normalizeOptions(rawOptions);
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  const todayStartMs = startOfToday.getTime();

  const allSessions = Object.values(state.sessions || {})
    .map((session) => {
      const status = evaluateSessionStatus(session, opts, now);
      return {
        id: session.id,
        shortId: session.shortId,
        clientSessionId: session.clientSessionId || session.id,
        title: session.title,
        kind: session.kind || classifySessionKind(session.title),
        countSource: session.countSource || "unverified",
        mixedProviderHistory: Boolean(session.mixedProviderHistory),
        createdAt: session.createdAt,
        lastActivityAt: session.lastActivityAt,
        provider: session.provider,
        routeSource: session.routeSource || "legacy",
        primaryModel: session.primaryModel,
        isHandoffContinuation: session.isHandoffContinuation,
        mainCalls: session.mainCalls,
        subagentCalls: session.subagentCalls,
        totalCalls: session.totalCalls,
        retryOrErrorCalls: session.retryOrErrorCalls,
        interruptedCalls: session.interruptedCalls,
        inFlightCount: session.inFlightCount,
        userTurns: session.userTurns,
        conservativeRounds: session.conservativeRounds,
        strictTurns: session.strictTurns,
        toolCallCount: session.toolCallCount,
        toolOutputCount: session.toolOutputCount || 0,
        inputTokens: session.inputTokens,
        tokenSource: session.tokenSource,
        outputTokensTotal: session.outputTokensTotal,
        serverHandoffStatus: session.serverHandoffStatus || "",
        serverHandoffUpdatedAt: session.serverHandoffUpdatedAt || 0,
        subagents: Object.values(session.subagents || {}).sort((a, b) => b.lastSeenAt - a.lastSeenAt),
        alerts: session.alerts.slice().sort((a, b) => b.timestamp - a.timestamp),
        archived: Boolean(session.archived),
        status
      };
    })
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt);

  const scopedSessions = allSessions.filter(s => s.provider === opts.providerId);
  const conversations = scopedSessions.filter(s => s.kind !== "background_memory");
  const todaySessions = conversations.filter(s => s.createdAt >= todayStartMs || s.lastActivityAt >= todayStartMs);
  const todayReady = todaySessions.filter(s => s.status.meetsLocalThreshold).length;
  const activeSessions = conversations.filter(s => !s.archived);
  const backgroundSessions = scopedSessions.filter(s => s.kind === "background_memory" && !s.archived);
  const archivedSessions = scopedSessions.filter(s => s.archived);
  const rescueSessions = activeSessions.filter(s => s.status.needsFollowUp);
  const alertSessionsCount = activeSessions.filter(s => s.status.isWarnHandoff || s.status.hasRisk).length;

  return {
    generatedAt: now,
    options: {
      providerId: opts.providerId,
      targetModel: opts.targetModel,
      geminiModel: opts.geminiModel,
      warnCalls: opts.warnCalls,
      dangerCalls: opts.dangerCalls,
      maxCalls: opts.maxCalls,
      warnTurns: opts.warnTurns,
      dangerTurns: opts.dangerTurns,
      maxTurns: opts.maxTurns,
      minUserTurns: opts.minUserTurns,
      minQualifyRounds: opts.minQualifyRounds,
      warnTokens: opts.warnTokens,
      dangerTokens: opts.dangerTokens,
      maxTokens: opts.maxTokens,
      idleRescueMinutes: opts.idleRescueMinutes,
      desktopNotifications: opts.desktopNotifications,
      autoMergeSubagents: opts.autoMergeSubagents
    },
    sessions: allSessions,
    allGlobalAlerts: state.globalAlerts || [],
    globalAlerts: (state.globalAlerts || []).filter(a => a.provider === opts.providerId).sort((a, b) => b.timestamp - a.timestamp),
    summary: {
      todayTotal: todaySessions.length,
      todayReady,
      runningCount: activeSessions.filter(s => s.status.isRunning).length,
      backgroundCount: backgroundSessions.length,
      rescueCount: rescueSessions.length,
      alertCount: alertSessionsCount,
      activeCount: activeSessions.length,
      archivedCount: archivedSessions.length
    },
    activeSessions,
    backgroundSessions,
    archivedSessions
  };
}
