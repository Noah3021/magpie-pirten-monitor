/**
 * Pirten 开发者计划监控核心纯函数分析引擎
 *
 * 设计准则：
 * 1. 100% 旁路只读：只读取请求/响应结构提取统计量，绝不修改原对象，绝不落盘原始代码或密钥。
 * 2. 下限从严：合格判定按「真实用户对话 ≥ 2 轮」且「保守有效模型回合 ≥ 15 轮」（单回合多工具调用只算 1 回合）。
 * 3. 上限从紧：交接预警按「总调用次数(含503重试/中断/子代理) ≥ 78」、「助手+工具明细轮次 ≥ 78」、「输入上下文 ≥ 180K」三线谁先撞线谁先报警。
 */

import crypto from "node:crypto";

export const DEFAULT_OPTIONS = Object.freeze({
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
  autoMergeSubagents: true
});

export function normalizeOptions(raw = {}) {
  const num = (val, fallback, min = 1) => {
    const parsed = Number(val);
    return Number.isFinite(parsed) && parsed >= min ? parsed : fallback;
  };
  return {
    providerId: String(raw.providerId ?? DEFAULT_OPTIONS.providerId).trim().toLowerCase() || "pirten",
    targetModel: String(raw.targetModel ?? DEFAULT_OPTIONS.targetModel).trim().toLowerCase() || "gpt-6.3-astra",
    warnCalls: num(raw.warnCalls, DEFAULT_OPTIONS.warnCalls),
    dangerCalls: num(raw.dangerCalls, DEFAULT_OPTIONS.dangerCalls),
    maxCalls: num(raw.maxCalls, DEFAULT_OPTIONS.maxCalls),
    warnTurns: num(raw.warnTurns, DEFAULT_OPTIONS.warnTurns),
    dangerTurns: num(raw.dangerTurns, DEFAULT_OPTIONS.dangerTurns),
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
}

export function createInitialState(now = Date.now()) {
  return {
    version: 1,
    createdAt: now,
    updatedAt: now,
    globalAlerts: [],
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
  const provider = explicitProvider || providerFromModel || (accountId.startsWith("pirten") ? "pirten" : "");

  return {
    rawModel: chosen || rawBodyModel,
    bareModel: bareModel.toLowerCase(),
    provider
  };
}

/**
 * 判断请求是否需要纳入 Pirten 监控范围
 */
export function classifyTrafficRelevance(body = {}, ctx = {}, state, options) {
  const opts = normalizeOptions(options);
  const route = parseModelRoute(body, ctx);
  const explicitKey = extractExplicitSessionKey(body, ctx);
  const isKnownPirtenSession = Boolean(
    explicitKey && (state?.sessions?.[explicitKey] || state?.rawToRoot?.[explicitKey])
  );

  const isAutoReview =
    route.bareModel.includes("codex-auto-review") ||
    route.rawModel.toLowerCase().includes("codex-auto-review");

  const matchesProvider =
    route.provider === opts.providerId ||
    route.rawModel.toLowerCase().startsWith(`${opts.providerId}/`);

  const matchesTargetModel =
    route.bareModel === opts.targetModel ||
    route.bareModel.includes(opts.targetModel);

  const isPirtenTraffic = matchesProvider || matchesTargetModel;

  return {
    relevant: isPirtenTraffic || isAutoReview || isKnownPirtenSession,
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
  /<subagent_notification\b[\s\S]*?<\/subagent_notification>/gi
];

export function stripCodexSyntheticEnvelopes(text = "") {
  if (typeof text !== "string" || !text) return "";
  let cleaned = text;
  for (const pattern of SYNTHETIC_XML_BLOCKS) {
    cleaned = cleaned.replace(pattern, " ");
  }
  // Codex 有时将 AGENTS.md 作为独立首条 user 消息注入：# AGENTS.md instructions for ...
  if (/^\s*#\s*AGENTS\.md\s+instructions\b/i.test(cleaned) && /<\/INSTRUCTIONS>\s*$/i.test(text.trim())) {
    return "";
  }
  if (/^\s*#\s*AGENTS\.md\s+instructions\s+for\b/i.test(cleaned) && !cleaned.includes("\n\nUser:")) {
    // 若整条消息纯粹是 AGENTS.md 引导块
    const lines = cleaned.trim().split(/\r?\n/);
    if (lines.length >= 2 && /^#\s*AGENTS\.md\s+instructions\b/i.test(lines[0])) {
      return "";
    }
  }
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

/**
 * 解析 /v1/responses 或 /v1/chat/completions 请求体中的轮次、文本与上下文估算
 */
export function parseRequestPayload(body = {}) {
  const instructionsText = typeof body?.instructions === "string" ? body.instructions : "";
  let humanUserTurns = 0;
  let rawUserItems = 0;
  let assistantMessages = 0;
  let toolCallItems = 0;
  let toolOutputItems = 0;
  let historyConservativeRounds = 0;
  let totalItems = 0;
  let firstHumanPrompt = "";
  let latestHumanPrompt = "";
  let hasCompactionMarker = false;
  let inModelGenerationBlock = false;
  let lastItemKind = "none";

  const textAccumulator = [instructionsText];

  const observeCompactionText = (txt) => {
    if (!txt) return;
    if (
      /(?:^|\s)\/compact(?:\s|$)/i.test(txt) ||
      /<compact_summary\b/i.test(txt) ||
      /conversation\s+was\s+compacted/i.test(txt) ||
      /上下文已(?:被)?压缩/.test(txt)
    ) {
      hasCompactionMarker = true;
    }
  };

  observeCompactionText(instructionsText);

  if (typeof body?.input === "string") {
    totalItems = 1;
    rawUserItems = 1;
    textAccumulator.push(body.input);
    observeCompactionText(body.input);
    const cleaned = stripCodexSyntheticEnvelopes(body.input);
    if (cleaned) {
      humanUserTurns = 1;
      firstHumanPrompt = cleaned;
      latestHumanPrompt = cleaned;
    }
    lastItemKind = "user";
  } else if (Array.isArray(body?.input)) {
    const items = body.input;
    totalItems = items.length;

    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const type = String(item.type ?? "").toLowerCase();
      const role = String(item.role ?? "").toLowerCase();

      if (TOOL_CALL_ITEM_TYPES.has(type)) {
        toolCallItems++;
        if (!inModelGenerationBlock) {
          historyConservativeRounds++;
          inModelGenerationBlock = true;
        }
        const argText =
          typeof item.arguments === "string"
            ? item.arguments
            : typeof item.input === "string"
              ? item.input
              : JSON.stringify(item.arguments ?? item.input ?? "");
        textAccumulator.push(`${item.name ?? ""} ${argText}`);
        lastItemKind = "tool_call";
        continue;
      }

      if (TOOL_OUTPUT_ITEM_TYPES.has(type)) {
        toolOutputItems++;
        inModelGenerationBlock = false;
        const outText =
          typeof item.output === "string" ? item.output : extractContentText(item.output);
        textAccumulator.push(outText);
        lastItemKind = "tool_output";
        continue;
      }

      if (type === "reasoning") {
        // reasoning 属于同一个助手生成回合的思考块，不单独多算回合
        const summaryText = extractContentText(item.summary ?? item.content);
        if (summaryText) textAccumulator.push(summaryText);
        continue;
      }

      if (role === "assistant") {
        assistantMessages++;
        if (!inModelGenerationBlock) {
          historyConservativeRounds++;
          inModelGenerationBlock = true;
        }
        const txt = extractContentText(item.content);
        textAccumulator.push(txt);
        observeCompactionText(txt);
        // 若同一轮回复还带了 OpenAI chat 风格的 item.tool_calls
        if (Array.isArray(item.tool_calls) && item.tool_calls.length > 0) {
          toolCallItems += item.tool_calls.length;
          for (const tc of item.tool_calls) {
            textAccumulator.push(`${tc?.function?.name ?? ""} ${tc?.function?.arguments ?? ""}`);
          }
          lastItemKind = "tool_call";
        } else {
          lastItemKind = "assistant";
        }
        continue;
      }

      if (role === "tool") {
        toolOutputItems++;
        inModelGenerationBlock = false;
        textAccumulator.push(extractContentText(item.content));
        lastItemKind = "tool_output";
        continue;
      }

      if (role === "system" || role === "developer") {
        inModelGenerationBlock = false;
        const txt = extractContentText(item.content);
        textAccumulator.push(txt);
        observeCompactionText(txt);
        continue;
      }

      if (role === "user" || (!role && type === "input_text")) {
        rawUserItems++;
        inModelGenerationBlock = false;
        const rawTxt = role === "user" ? extractContentText(item.content) : extractContentText(item);
        textAccumulator.push(rawTxt);
        observeCompactionText(rawTxt);
        const cleaned = stripCodexSyntheticEnvelopes(rawTxt);
        if (cleaned) {
          humanUserTurns++;
          if (!firstHumanPrompt) firstHumanPrompt = cleaned;
          latestHumanPrompt = cleaned;
        }
        lastItemKind = "user";
      }
    }
  } else if (Array.isArray(body?.messages)) {
    // 兼容 /v1/chat/completions 协议
    const messages = body.messages;
    totalItems = messages.length;
    for (const msg of messages) {
      if (!msg || typeof msg !== "object") continue;
      const role = String(msg.role ?? "").toLowerCase();
      const txt = extractContentText(msg.content);
      textAccumulator.push(txt);
      observeCompactionText(txt);

      if (role === "system" || role === "developer") {
        inModelGenerationBlock = false;
      } else if (role === "user") {
        rawUserItems++;
        inModelGenerationBlock = false;
        const cleaned = stripCodexSyntheticEnvelopes(txt);
        if (cleaned) {
          humanUserTurns++;
          if (!firstHumanPrompt) firstHumanPrompt = cleaned;
          latestHumanPrompt = cleaned;
        }
        lastItemKind = "user";
      } else if (role === "assistant") {
        const hasToolCalls = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
        if (txt || !hasToolCalls) {
          assistantMessages++;
        }
        if (!inModelGenerationBlock) {
          historyConservativeRounds++;
          inModelGenerationBlock = true;
        }
        if (hasToolCalls) {
          toolCallItems += msg.tool_calls.length;
          for (const tc of msg.tool_calls) {
            textAccumulator.push(`${tc?.function?.name ?? ""} ${tc?.function?.arguments ?? ""}`);
          }
          lastItemKind = "tool_call";
        } else {
          lastItemKind = "assistant";
        }
      } else if (role === "tool" || role === "function") {
        toolOutputItems++;
        inModelGenerationBlock = false;
        lastItemKind = "tool_output";
      }
    }
  }

  const toolsJson = Array.isArray(body?.tools) ? JSON.stringify(body.tools) : "";
  const joinedConversationText = textAccumulator.filter(Boolean).join("\n");
  const estimatedChars = joinedConversationText.length + toolsJson.length;
  const estimatedInputTokens =
    estimateTextTokens(joinedConversationText) + Math.ceil(toolsJson.length / 4.2);

  return {
    instructionsText,
    humanUserTurns,
    rawUserItems,
    assistantMessages,
    toolCallItems,
    toolOutputItems,
    historyConservativeRounds,
    historyStrictTurns: assistantMessages + toolCallItems,
    totalItems,
    firstHumanPrompt,
    latestHumanPrompt,
    hasCompactionMarker,
    estimatedChars,
    estimatedInputTokens,
    lastItemKind,
    fullScannableText: joinedConversationText
  };
}

/**
 * 解析响应对象中的 usage Token 与本次输出包含的回复/工具调用信息
 */
export function parseResponsePayload(reply = {}, ctx = {}) {
  const httpStatus = Number(ctx?.status ?? reply?.status_code ?? (reply?.error ? 500 : 200));
  const isError =
    Boolean(reply?.error) ||
    (Number.isFinite(httpStatus) && httpStatus >= 400);

  const usage = reply?.usage ?? reply?.response?.usage ?? null;
  const actualInputTokens = Number(
    usage?.input_tokens ?? usage?.prompt_tokens ?? 0
  );
  const actualOutputTokens = Number(
    usage?.output_tokens ?? usage?.completion_tokens ?? 0
  );

  let emittedAssistantMsg = 0;
  let emittedToolCalls = 0;

  const outputItems = Array.isArray(reply?.output)
    ? reply.output
    : Array.isArray(reply?.response?.output)
      ? reply.response.output
      : null;

  if (outputItems) {
    for (const item of outputItems) {
      if (!item || typeof item !== "object") continue;
      const type = String(item.type ?? "").toLowerCase();
      if (TOOL_CALL_ITEM_TYPES.has(type)) {
        emittedToolCalls++;
      } else if (type === "message" || String(item.role ?? "").toLowerCase() === "assistant") {
        emittedAssistantMsg++;
      }
    }
  } else if (Array.isArray(reply?.choices)) {
    const msg = reply.choices[0]?.message ?? reply.choices[0]?.delta;
    if (msg) {
      if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        emittedToolCalls += msg.tool_calls.length;
      }
      if (msg.content) {
        emittedAssistantMsg += 1;
      }
    }
  } else if (!isError && reply && typeof reply === "object" && Object.keys(reply).length > 0) {
    // 若流式汇总只给了非空成功完成通知
    emittedAssistantMsg = 1;
  }

  const emittedAny = !isError && (emittedAssistantMsg > 0 || emittedToolCalls > 0 || actualOutputTokens > 0);

  return {
    httpStatus: Number.isFinite(httpStatus) ? httpStatus : 200,
    isError,
    is503: httpStatus === 503,
    actualInputTokens: Number.isFinite(actualInputTokens) && actualInputTokens > 0 ? actualInputTokens : 0,
    actualOutputTokens: Number.isFinite(actualOutputTokens) && actualOutputTokens > 0 ? actualOutputTokens : 0,
    emittedAssistantMsg,
    emittedToolCalls,
    emittedConservativeRound: emittedAny ? 1 : 0,
    emittedStrictTurns: emittedAny ? Math.max(1, emittedAssistantMsg + emittedToolCalls) : 0,
    endedWithToolCall: emittedToolCalls > 0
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
 * 判断首句是否为标准 HANDOFF.md 交接续接指令（豁免重复题目告警）
 */
export function isHandoffContinuationPrompt(prompt = "") {
  if (typeof prompt !== "string" || !prompt.trim()) return false;
  const trimmed = prompt.trim();
  return (
    /阅读\s*`?HANDOFF\.md`?/i.test(trimmed) ||
    /read\s+`?HANDOFF\.md`?\s+(?:and\s+)?continue/i.test(trimmed) ||
    /^`?HANDOFF\.md`?\s*继续/.test(trimmed)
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
export function detectSubagentCharacteristics(parsedPayload, body = {}, ctx = {}, explicitKey = "") {
  const combinedSys = `${parsedPayload.instructionsText}\n${parsedPayload.firstHumanPrompt.slice(0, 400)}`;
  const callerHint = String(ctx?.caller ?? ctx?.headers?.["x-codex-subagent"] ?? "").toLowerCase();
  const explicitParentId = String(
    ctx?.parentSession ??
      ctx?.headers?.["x-parent-session-id"] ??
      body?.metadata?.parent_session_id ??
      body?.metadata?.parent_thread_id ??
      ""
  ).trim();

  const hasExplicitSubagentPrompt =
    /\byou\s+are\s+a\s+(?:[a-z_-]+\s+){0,2}(?:sub-?agent|worker\s+agent|delegated\s+agent)\b/i.test(combinedSys) ||
    /\bsubagent_type\b|\bspawn_agent\b|<subagent\b|\bparent_thread_id\b|\bagent_role\b/i.test(combinedSys) ||
    /子代理|作为子任务代理|由主代理派发/.test(combinedSys) ||
    callerHint.includes("subagent");

  // 无显式 session-id 的并发单轮辅助请求，才按无状态辅助调用归并；
  // 带了全新独立 session-id 的普通对话窗口（无子代理特征），即使另一窗口正在运行也视为用户新建的独立窗口！
  const isStatelessHelper = !explicitKey && parsedPayload.humanUserTurns <= 1;

  return {
    hasExplicitSubagentPrompt,
    explicitParentId,
    isStatelessHelper,
    callerHint
  };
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

/**
 * 查找当前正在活跃（请求进行中，或刚处于工具调用循环内 < 45 秒）的主会话
 */
function findActiveParentCandidate(state, excludeId, now) {
  const candidates = Object.values(state.sessions).filter((s) => {
    if (!s || s.id === excludeId || s.archived) return false;
    if (s.inFlightCount > 0) return true;
    if (s.lastEndedWithToolCall && now - s.lastActivityAt <= 45_000) return true;
    return false;
  });
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  return candidates[0];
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
    createdAt: now,
    lastActivityAt: now,
    provider: route.provider || "pirten",
    primaryModel: route.bareModel || "gpt-6.3-astra",
    isHandoffContinuation: isHandoff,
    promptFingerprint: isHandoff ? { exactHash: "", shingles: [] } : buildPromptFingerprint(parsed.firstHumanPrompt),

    // 调用次数指标（上限 100 次：含正常 + 503重试 + 中断 + 子代理）
    mainCalls: 0,
    subagentCalls: 0,
    totalCalls: 0,
    retryOrErrorCalls: 0,
    interruptedCalls: 0,
    inFlightCount: 0,

    // 对话轮次指标（下限从严 vs 上限从紧）
    userTurns: parsed.humanUserTurns,
    conservativeRounds: parsed.historyConservativeRounds,
    strictTurns: parsed.historyStrictTurns,
    toolCallCount: parsed.toolCallItems,

    // 上下文 Token 指标
    inputTokens: parsed.estimatedInputTokens,
    tokenSource: "estimated",
    lastActualInputTokens: 0,
    lastCalibratedEstimate: 0,
    outputTokensTotal: 0,

    // 反压缩追踪基线
    peakMainItems: parsed.totalItems,
    peakMainChars: parsed.estimatedChars,
    lastEndedWithToolCall: false,

    // 子代理明细表：{ [rawChildId]: { id, title, calls, firstSeenAt, lastSeenAt, autoDetected } }
    subagents: {},

    // 违规与预警事件列表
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
  const isQualified =
    session.userTurns >= opts.minUserTurns &&
    session.conservativeRounds >= opts.minQualifyRounds;

  const missingUserTurns = Math.max(0, opts.minUserTurns - session.userTurns);
  const missingRounds = Math.max(0, opts.minQualifyRounds - session.conservativeRounds);

  const idleMs = Math.max(0, now - session.lastActivityAt);
  const isIdleUnqualified =
    !session.archived &&
    !isQualified &&
    session.totalCalls > 0 &&
    session.inFlightCount === 0 &&
    idleMs >= opts.idleRescueMinutes * 60_000;

  const hasViolation = session.alerts.some((a) =>
    ["COMPACTION_SUSPECTED", "MODEL_SWITCH", "AUTO_REVIEW_DETECTED", "SECRET_DETECTED"].includes(a.code)
  );

  const isDangerLimit =
    session.totalCalls >= opts.dangerCalls ||
    session.strictTurns >= opts.dangerTurns ||
    session.inputTokens >= opts.dangerTokens;

  const isWarnHandoff =
    session.totalCalls >= opts.warnCalls ||
    session.strictTurns >= opts.warnTurns ||
    session.inputTokens >= opts.warnTokens;

  const handoffReasons = [];
  if (session.totalCalls >= opts.warnCalls) {
    handoffReasons.push(`总调用 ${session.totalCalls}/${opts.maxCalls}`);
  }
  if (session.strictTurns >= opts.warnTurns) {
    handoffReasons.push(`助手+工具轮次 ${session.strictTurns}`);
  }
  if (session.inputTokens >= opts.warnTokens) {
    handoffReasons.push(`上下文 ${Math.round(session.inputTokens / 1000)}K tokens`);
  }

  let level = "normal";
  let badgeText = "开发中（待满 15 轮）";
  if (hasViolation || isDangerLimit) {
    level = "danger";
    badgeText = isDangerLimit ? "立即停手写 HANDOFF.md" : "存在违规风险";
  } else if (isWarnHandoff) {
    level = "warn";
    badgeText = "已到 78~80 交接预警线";
  } else if (isIdleUnqualified) {
    level = "rescue";
    badgeText = `未满 15 轮闲置中（差 ${missingRounds || missingUserTurns} 轮）`;
  } else if (isQualified) {
    level = "qualified";
    badgeText = "已稳妥合格";
  }

  return {
    level,
    badgeText,
    isQualified,
    missingUserTurns,
    missingRounds,
    isIdleUnqualified,
    idleMinutes: Math.floor(idleMs / 60_000),
    isWarnHandoff,
    isDangerLimit,
    hasViolation,
    handoffReasons,
    callsPercent: Math.min(100, Math.round((session.totalCalls / opts.maxCalls) * 100)),
    turnsPercent: Math.min(100, Math.round((session.strictTurns / opts.warnTurns) * 100)),
    tokensPercent: Math.min(100, Math.round((session.inputTokens / opts.maxTokens) * 100))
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

  state.updatedAt = now;
  const parsed = parseRequestPayload(body);
  const explicitKey = relevance.explicitKey;
  const rawKey = explicitKey || buildFallbackSessionKey(parsed, now);

  // 1. 检测全局/会话级 codex-auto-review 暗坑
  if (relevance.isAutoReview) {
    const alertObj = {
      code: "AUTO_REVIEW_DETECTED",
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
        title: "Pirten 违规暗坑告警：codex-auto-review",
        body: alertObj.message
      });
    }
    // 若关联了已知会话，也计入该会话调用与告警
    const mappedRoot = state.rawToRoot[rawKey] || (state.sessions[rawKey] ? rawKey : null);
    if (!mappedRoot) {
      return { tracked: true, requestId: null, notifications };
    }
  }

  // 2. 决定该请求归属于独立主会话还是某个活跃主会话的子代理
  let rootSessionId = rawKey;
  let isSubagentRequest = false;
  const isForcedSplit = opts.splitSessionIds.includes(rawKey);
  const manualParentId = opts.mergeSessionMap[rawKey];

  if (manualParentId && state.sessions[manualParentId]) {
    rootSessionId = manualParentId;
    isSubagentRequest = true;
  } else if (!isForcedSplit && state.rawToRoot[rawKey] && state.rawToRoot[rawKey] !== rawKey && state.sessions[state.rawToRoot[rawKey]]) {
    // 此前已识别为子代理；但若它后续出现了第 2 轮真人追问且无显式子代理系统词，自动升级回独立窗口
    const subCheck = detectSubagentCharacteristics(parsed, body, ctx, explicitKey);
    if (parsed.humanUserTurns >= 2 && !subCheck.hasExplicitSubagentPrompt && !subCheck.explicitParentId) {
      rootSessionId = rawKey;
      isSubagentRequest = false;
      delete state.rawToRoot[rawKey];
    } else {
      rootSessionId = state.rawToRoot[rawKey];
      isSubagentRequest = true;
    }
  } else if (!isForcedSplit && !state.sessions[rawKey] && opts.autoMergeSubagents) {
    const subCheck = detectSubagentCharacteristics(parsed, body, ctx, explicitKey);
    if (subCheck.explicitParentId && state.sessions[subCheck.explicitParentId]) {
      rootSessionId = subCheck.explicitParentId;
      isSubagentRequest = true;
      state.rawToRoot[rawKey] = rootSessionId;
    } else {
      const parentCandidate = findActiveParentCandidate(state, rawKey, now);
      if (
        parentCandidate &&
        (subCheck.hasExplicitSubagentPrompt || subCheck.isStatelessHelper)
      ) {
        rootSessionId = parentCandidate.id;
        isSubagentRequest = true;
        state.rawToRoot[rawKey] = rootSessionId;
      }
    }
  }

  // 3. 获取或创建主会话记录
  let isBrandNewRoot = false;
  if (!state.sessions[rootSessionId]) {
    isBrandNewRoot = true;
    const isHandoff = isHandoffContinuationPrompt(parsed.firstHumanPrompt);
    state.sessions[rootSessionId] = createSessionRecord(
      rootSessionId,
      parsed,
      relevance.route,
      now,
      isHandoff
    );
    state.rawToRoot[rootSessionId] = rootSessionId;

    // 检查多 Agent 重复题目派发（规则 2，自动豁免 HANDOFF.md 交接续接）
    if (!isHandoff && state.sessions[rootSessionId].promptFingerprint.exactHash) {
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
            message: `首句任务与窗口「${other.title}」相似度 ${Math.round(sim * 100)}%，重复任务可能被判“不重复计奖”。`,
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
  session.lastActivityAt = now;
  if (opts.archivedSessions.includes(rootSessionId)) {
    session.archived = false;
  }

  // 4. 处理同一会话此前尚未收到 onResponse 就被客户端中断并发起新请求的情况
  for (const [reqId, flight] of Object.entries(state.inFlightRequests)) {
    if (flight.rawKey === rawKey && !flight.isSubagent) {
      session.interruptedCalls += 1;
      session.inFlightCount = Math.max(0, session.inFlightCount - 1);
      delete state.inFlightRequests[reqId];
    }
  }

  // 5. 累加 100 次上限调用计数（在 onRequest 即刻计入，确保 503 重试、中断、子代理零漏算）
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
      manualMerged: Boolean(manualParentId)
    };
  } else {
    session.mainCalls += 1;
    if ((session.title === "未命名会话" || !session.title) && parsed.firstHumanPrompt) {
      session.title = sanitizeWindowTitle(parsed.firstHumanPrompt);
    }

    // 更新主线程轮次（取最大值保证单调不退，但同时做压缩缩水检测）
    if (!isBrandNewRoot) {
      const shrankItems =
        session.peakMainItems >= 6 &&
        parsed.totalItems > 0 &&
        parsed.totalItems < session.peakMainItems - 1;
      const shrankChars =
        session.peakMainChars >= 12_000 &&
        parsed.estimatedChars > 0 &&
        parsed.estimatedChars < session.peakMainChars * 0.72;

      if (parsed.hasCompactionMarker || shrankItems || shrankChars) {
        const added = addAlertOnce(session, {
          code: "COMPACTION_SUSPECTED",
          level: "danger",
          title: "疑似触发上下文压缩 (/compact)",
          message: parsed.hasCompactionMarker
            ? "请求中检测到上下文压缩标记，违反规则第 3 条（不压缩上下文）。"
            : `主会话历史从 ${session.peakMainItems} 条 / ${Math.round(session.peakMainChars / 1000)}K 字符骤降至 ${parsed.totalItems} 条 / ${Math.round(parsed.estimatedChars / 1000)}K 字符，疑似发生自动压缩。`,
          timestamp: now
        });
        if (added) {
          notifications.push({
            key: `${rootSessionId}:COMPACTION_SUSPECTED`,
            level: "danger",
            title: "Pirten 违规告警：上下文疑似被压缩",
            body: `窗口「${session.title}」历史上下文大幅缩水，请检查是否误触压缩！`
          });
        }
      }
    } else if (parsed.hasCompactionMarker) {
      addAlertOnce(session, {
        code: "COMPACTION_SUSPECTED",
        level: "danger",
        title: "疑似触发上下文压缩 (/compact)",
        message: "请求中检测到上下文压缩标记，违反规则第 3 条。",
        timestamp: now
      });
    }

    session.peakMainItems = Math.max(session.peakMainItems, parsed.totalItems);
    session.peakMainChars = Math.max(session.peakMainChars, parsed.estimatedChars);
    session.userTurns = Math.max(session.userTurns, parsed.humanUserTurns);
    session.conservativeRounds = Math.max(session.conservativeRounds, parsed.historyConservativeRounds);
    session.strictTurns = Math.max(session.strictTurns, parsed.historyStrictTurns);
    session.toolCallCount = Math.max(session.toolCallCount, parsed.toolCallItems);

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
  if (relevance.isAutoReview) {
    addAlertOnce(session, {
      code: "AUTO_REVIEW_DETECTED",
      level: "danger",
      title: "会话混入 codex-auto-review 请求",
      message: "请在 ~/.codex/config.toml 顶层设置 approvals_reviewer = \"user\"。",
      timestamp: now
    });
  } else if (
    relevance.route.bareModel &&
    !relevance.route.bareModel.includes(opts.targetModel)
  ) {
    const added = addAlertOnce(session, {
      code: "MODEL_SWITCH",
      level: "danger",
      dedupeKey: relevance.route.rawModel,
      title: "会话中途切换了非目标模型",
      message: `检测到模型「${relevance.route.rawModel}」（目标模型为 ${opts.targetModel}），违反规则第 3 条。`,
      timestamp: now
    });
    if (added) {
      notifications.push({
        key: `${rootSessionId}:MODEL_SWITCH:${relevance.route.rawModel}`,
        level: "danger",
        title: "Pirten 违规告警：中途切换模型",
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
    rawKey,
    isSubagent: isSubagentRequest,
    startedAt: now,
    estimatedInputTokens: parsed.estimatedInputTokens,
    historyConservativeRounds: parsed.historyConservativeRounds,
    historyStrictTurns: parsed.historyStrictTurns,
    historyToolCalls: parsed.toolCallItems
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
  if (!flight) {
    const explicitKey = extractExplicitSessionKey({}, ctx);
    const matching = Object.values(state.inFlightRequests)
      .filter((f) => (explicitKey ? f.rawKey === explicitKey : true))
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

  if (parsedReply.isError) {
    session.retryOrErrorCalls += 1;
    if (parsedReply.is503) {
      addAlertOnce(session, {
        code: "UPSTREAM_503",
        level: "info",
        dedupeKey: `503_${session.retryOrErrorCalls}`,
        title: "上游返回 503（已计入 100 次调用总额）",
        message: `已发生 ${session.retryOrErrorCalls} 次异常/503 调用，请注意预留收尾余量。`,
        timestamp: now
      });
    }
    collectThresholdNotifications(session, opts, now, notifications);
    return { tracked: true, rootSessionId: session.id, notifications };
  }

  session.outputTokensTotal += parsedReply.actualOutputTokens;

  if (!flight.isSubagent) {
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

  collectThresholdNotifications(session, opts, now, notifications);

  return {
    tracked: true,
    rootSessionId: session.id,
    notifications
  };
}

function collectThresholdNotifications(session, opts, now, notifications) {
  const evalResult = evaluateSessionStatus(session, opts, now);

  if (evalResult.isDangerLimit && !session.notifiedKeys.includes("LIMIT_DANGER")) {
    session.notifiedKeys.push("LIMIT_DANGER");
    notifications.push({
      key: `${session.id}:LIMIT_DANGER`,
      level: "danger",
      title: "🔴 Pirten 紧急停手警告：逼近 100 次/250K 硬上限！",
      body: `窗口「${session.title}」当前 ${evalResult.handoffReasons.join("，")}，请立即停止新任务并写 HANDOFF.md！`
    });
  } else if (evalResult.isWarnHandoff && !session.notifiedKeys.includes("HANDOFF_WARN")) {
    session.notifiedKeys.push("HANDOFF_WARN");
    notifications.push({
      key: `${session.id}:HANDOFF_WARN`,
      level: "warn",
      title: "🟡 Pirten 交接预警：已达 78~80 安全交接点",
      body: `窗口「${session.title}」已达 ${evalResult.handoffReasons.join("，")}，可点击监控台一键复制 HANDOFF.md 收尾指令。`
    });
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
      if (session.lastActivityAt <= opts.clearBeforeTimestamp && session.inFlightCount === 0) {
        delete state.sessions[id];
      }
    }
    for (const [rawId, rootId] of Object.entries(state.rawToRoot)) {
      if (!state.sessions[rootId]) {
        delete state.rawToRoot[rawId];
      }
    }
    state.globalAlerts = state.globalAlerts.filter((a) => a.timestamp > opts.clearBeforeTimestamp);
  }

  // 2. 同步归档标记
  const archivedSet = new Set(opts.archivedSessions);
  for (const session of Object.values(state.sessions)) {
    session.archived = archivedSet.has(session.id);
  }

  // 3. 处理用户在面板点击「拆分为独立窗口」的子代理
  for (const childId of opts.splitSessionIds) {
    const parentId = state.rawToRoot[childId];
    if (parentId && parentId !== childId && state.sessions[parentId]?.subagents?.[childId]) {
      const subInfo = state.sessions[parentId].subagents[childId];
      const parent = state.sessions[parentId];
      parent.subagentCalls = Math.max(0, parent.subagentCalls - subInfo.calls);
      parent.totalCalls = Math.max(parent.mainCalls, parent.totalCalls - subInfo.calls);
      delete parent.subagents[childId];

      if (!state.sessions[childId]) {
        const promoted = createSessionRecord(
          childId,
          {
            firstHumanPrompt: subInfo.title,
            humanUserTurns: 1,
            historyConservativeRounds: subInfo.calls,
            historyStrictTurns: subInfo.calls,
            toolCallItems: 0,
            estimatedInputTokens: 0,
            totalItems: 1,
            estimatedChars: 0
          },
          { provider: parent.provider, bareModel: parent.primaryModel },
          subInfo.firstSeenAt || now,
          false
        );
        promoted.mainCalls = subInfo.calls;
        promoted.totalCalls = subInfo.calls;
        promoted.lastActivityAt = subInfo.lastSeenAt || now;
        state.sessions[childId] = promoted;
      }
      state.rawToRoot[childId] = childId;
    }
  }

  // 4. 处理用户在面板点击「手动归并入主窗口」的独立会话
  for (const [childId, targetParentId] of Object.entries(opts.mergeSessionMap)) {
    if (
      childId !== targetParentId &&
      state.sessions[childId] &&
      state.sessions[targetParentId] &&
      !opts.splitSessionIds.includes(childId)
    ) {
      const child = state.sessions[childId];
      const parent = state.sessions[targetParentId];
      parent.subagentCalls += child.totalCalls;
      parent.totalCalls += child.totalCalls;
      parent.subagents[childId] = {
        id: childId,
        shortId: child.shortId,
        title: child.title,
        calls: child.totalCalls,
        firstSeenAt: child.createdAt,
        lastSeenAt: child.lastActivityAt,
        manualMerged: true
      };
      // 若该被合并窗口自己还挂着子代理，一并转入目标主窗口
      for (const [grandId, grandSub] of Object.entries(child.subagents || {})) {
        parent.subagents[grandId] = grandSub;
        state.rawToRoot[grandId] = targetParentId;
      }
      state.rawToRoot[childId] = targetParentId;
      delete state.sessions[childId];
    }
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
        title: session.title,
        createdAt: session.createdAt,
        lastActivityAt: session.lastActivityAt,
        provider: session.provider,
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
        inputTokens: session.inputTokens,
        tokenSource: session.tokenSource,
        outputTokensTotal: session.outputTokensTotal,
        subagents: Object.values(session.subagents || {}).sort((a, b) => b.lastSeenAt - a.lastSeenAt),
        alerts: session.alerts.slice().sort((a, b) => b.timestamp - a.timestamp),
        archived: Boolean(session.archived),
        status
      };
    })
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt);

  const todaySessions = allSessions.filter((s) => s.createdAt >= todayStartMs || s.lastActivityAt >= todayStartMs);
  const todayQualified = todaySessions.filter((s) => s.status.isQualified && !s.status.hasViolation).length;
  const todayFinishedOrIdle = todaySessions.filter(
    (s) => s.archived || s.status.isQualified || s.status.isIdleUnqualified || s.status.hasViolation
  );
  const complianceRate =
    todayFinishedOrIdle.length > 0
      ? Math.round((todayQualified / todayFinishedOrIdle.length) * 100)
      : todaySessions.length > 0
        ? 100
        : 100;

  const activeSessions = allSessions.filter((s) => !s.archived);
  const archivedSessions = allSessions.filter((s) => s.archived);
  const rescueSessions = activeSessions.filter((s) => s.status.isIdleUnqualified);
  const alertSessionsCount = activeSessions.filter(
    (s) => s.status.isWarnHandoff || s.status.isDangerLimit || s.status.hasViolation
  ).length;

  return {
    generatedAt: now,
    options: {
      providerId: opts.providerId,
      targetModel: opts.targetModel,
      warnCalls: opts.warnCalls,
      dangerCalls: opts.dangerCalls,
      maxCalls: opts.maxCalls,
      warnTurns: opts.warnTurns,
      dangerTurns: opts.dangerTurns,
      minUserTurns: opts.minUserTurns,
      minQualifyRounds: opts.minQualifyRounds,
      warnTokens: opts.warnTokens,
      dangerTokens: opts.dangerTokens,
      maxTokens: opts.maxTokens,
      idleRescueMinutes: opts.idleRescueMinutes,
      desktopNotifications: opts.desktopNotifications,
      autoMergeSubagents: opts.autoMergeSubagents
    },
    globalAlerts: (state.globalAlerts || []).slice().sort((a, b) => b.timestamp - a.timestamp),
    summary: {
      todayTotal: todaySessions.length,
      todayQualified,
      complianceRate,
      rescueCount: rescueSessions.length,
      alertCount: alertSessionsCount,
      activeCount: activeSessions.length,
      archivedCount: archivedSessions.length
    },
    activeSessions,
    archivedSessions
  };
}
