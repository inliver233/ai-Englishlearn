import { z } from 'zod';

// Kimi/OpenAI/Anthropic 配置（兼容 OPENAI_* 与 ANTHROPIC_* 命名）
const API_KEY = process.env.OPENAI_API_KEY || process.env.ANTHROPIC_API_KEY || '';
const RAW_BASE_URL = process.env.OPENAI_BASE_URL || process.env.ANTHROPIC_BASE_URL || 'https://api.kimi.com/coding/';
// 确保以 / 结尾，避免 URL 拼接错误
const BASE_URL = RAW_BASE_URL.endsWith('/') ? RAW_BASE_URL : RAW_BASE_URL + '/';
const MODEL = process.env.OPENAI_MODEL || process.env.ANTHROPIC_MODEL || 'kimi-k2.5';
// 单次调用超时：默认 180 秒（Kimi k2.5 生成长内容比较慢）
const TIMEOUT_MS = parseInt(
  process.env.AI_TIMEOUT_MS || process.env.AI_TIMEOUT_MS_COMPLEX || '180000'
);
// 最大重试次数：默认 0（Kimi 慢不是瞬时错误，重试只会让前端更快超时）
const MAX_RETRIES = parseInt(process.env.AI_MAX_RETRIES || '0');

// 协议选择：AI_PROVIDER=anthropic 或设置了 ANTHROPIC_API_KEY 则走 Anthropic 格式
const IS_ANTHROPIC =
  (process.env.AI_PROVIDER || '').toLowerCase() === 'anthropic' ||
  !!process.env.ANTHROPIC_API_KEY;

// Claude 在 JSON 字符串内部经常误用未转义的英文双引号，给含 JSON 的 system 追加规则
const JSON_QUOTE_HINT = `

**严格的 JSON 输出规则（非常重要）**：
1. 必须返回合法的 JSON，可以被 JSON.parse() 直接解析。
2. 字符串值内部如果需要引用任何内容，一律使用中文全角引号「」或单引号 ' ，**禁止使用英文双引号** " 。
3. 不要在字符串值内部使用反斜杠以外的转义序列。
4. 不要在 JSON 末尾或对象/数组末尾添加尾逗号。
5. 只输出 JSON 本体，可选地包裹在 \`\`\`json ... \`\`\` 代码块中，不要在 JSON 前后添加任何解释文字。`;

// 将 OpenAI 风格 messages 转成 Anthropic 风格 { system, messages }
function convertMessagesToAnthropic(openaiMessages: any[]): {
  system: string | undefined;
  messages: any[];
} {
  let system: string | undefined;
  const messages: any[] = [];

  for (const msg of openaiMessages) {
    if (msg.role === 'system') {
      let sys = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content);
      // 如果 system 要求返回 JSON，追加严格引号规则
      if (/JSON/i.test(sys) || /\{[\s\S]*:/m.test(sys)) {
        sys += JSON_QUOTE_HINT;
      }
      system = sys;
      continue;
    }

    // 处理多模态内容
    if (Array.isArray(msg.content)) {
      const content = msg.content.map((part: any) => {
        if (part.type === 'text') {
          return { type: 'text', text: part.text };
        }
        if (part.type === 'image_url') {
          const url: string = part.image_url?.url || '';
          // data URI 格式: data:image/jpeg;base64,XXX
          const match = url.match(/^data:([^;]+);base64,(.+)$/);
          if (match) {
            return {
              type: 'image',
              source: {
                type: 'base64',
                media_type: match[1],
                data: match[2],
              },
            };
          }
          // 外链图片 Anthropic 不支持，退化成文字说明
          return { type: 'text', text: `[image: ${url}]` };
        }
        return part;
      });
      messages.push({ role: msg.role, content });
    } else {
      messages.push({ role: msg.role, content: msg.content });
    }
  }

  return { system, messages };
}

// 带超时的 fetch 函数
async function fetchWithTimeout(
  url: string,
  options: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal,
    });
    return response;
  } finally {
    clearTimeout(timeoutId);
  }
}

// 通用 AI 请求函数（带重试机制）
async function callAI(
  messages: any[],
  responseFormat?: { type: string },
  maxTokens: number = 4000,
  retries: number = MAX_RETRIES
): Promise<string> {
  const url = IS_ANTHROPIC
    ? `${BASE_URL}v1/messages`
    : `${BASE_URL}chat/completions`;
  let lastError: Error | undefined;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      let requestBody: any;
      let requestHeaders: Record<string, string>;

      if (IS_ANTHROPIC) {
        const { system, messages: anthropicMessages } = convertMessagesToAnthropic(messages);
        requestBody = {
          model: MODEL,
          max_tokens: maxTokens,
          ...(system && { system }),
          messages: anthropicMessages,
          temperature: 0.7,
        };
        requestHeaders = {
          'Content-Type': 'application/json',
          'x-api-key': API_KEY,
          'anthropic-version': '2023-06-01',
          // 部分中转站同时接受 Bearer
          'Authorization': `Bearer ${API_KEY}`,
        };
      } else {
        requestBody = {
          model: MODEL,
          messages,
          temperature: 0.7,
          max_tokens: maxTokens,
          ...(responseFormat && { response_format: responseFormat }),
        };
        requestHeaders = {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${API_KEY}`,
        };
      }

      const response = await fetchWithTimeout(
        url,
        {
          method: 'POST',
          headers: requestHeaders,
          body: JSON.stringify(requestBody),
        },
        TIMEOUT_MS
      );

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`AI API error: ${response.status} - ${errorText}`);
      }

      const data: any = await response.json();
      let content: string | undefined;

      if (IS_ANTHROPIC) {
        // Anthropic 返回: { content: [{ type: 'text', text: '...' }] }
        content = data.content?.[0]?.text;
      } else {
        // OpenAI 返回: { choices: [{ message: { content: '...' } }] }
        content = data.choices?.[0]?.message?.content;
      }

      if (!content) {
        throw new Error('AI 返回空内容');
      }

      return content;
    } catch (error: any) {
      lastError = error;

      // 如果是最后一次尝试，直接抛出错误
      if (attempt === retries) {
        break;
      }

      // 检查是否是可重试的错误
      const isRetryable =
        error.name === 'AbortError' || // 超时
        error.message?.includes('ECONNRESET') ||
        error.message?.includes('ETIMEDOUT') ||
        error.message?.includes('fetch failed') ||
        (error.message?.includes('AI API error') &&
          (error.message?.includes('429') || // 速率限制
            error.message?.includes('502') || // 网关错误
            error.message?.includes('503') || // 服务不可用
            error.message?.includes('504'))); // 网关超时

      if (!isRetryable) {
        throw error;
      }

      // 指数退避重试：1s, 2s
      const delay = Math.pow(2, attempt) * 1000;
      console.log(`[AI] 请求失败，${delay}ms 后重试 (${attempt + 1}/${retries})...`);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }

  throw lastError || new Error('AI 请求失败');
}

// 尝试修复常见 JSON 问题
function tryFixJson(text: string): string {
  let fixed = text;
  // 去掉行尾单行注释
  fixed = fixed.replace(/\/\/[^\n]*/g, '');
  // 去掉多行注释
  fixed = fixed.replace(/\/\*[\s\S]*?\*\//g, '');
  // 去掉对象/数组结尾的尾逗号：, } 或 , ]
  fixed = fixed.replace(/,(\s*[}\]])/g, '$1');
  // 替换中文全角引号为转义的英文引号（仅在字符串值内，保守起见只替换成 \u201c/\u201d 的纯字面）
  // 注意：中文引号本身在 JSON 字符串里是合法的 Unicode，但 Claude 可能在字符串里直接写英文双引号导致断字符串
  return fixed;
}

// JSON 提取工具
function extractJson(text: string): any {
  const attempts: string[] = [];

  // 1. 直接解析
  attempts.push(text);

  // 2. 从 ```json ... ``` 代码块中提取
  const codeBlockMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (codeBlockMatch) {
    attempts.push(codeBlockMatch[1]);
  }

  // 3. 从第一个 { 到最后一个 } 切出来
  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    attempts.push(text.substring(firstBrace, lastBrace + 1));
  }

  for (const raw of attempts) {
    // 先尝试原始解析
    try {
      return JSON.parse(raw);
    } catch {}
    // 再尝试修复后解析
    try {
      return JSON.parse(tryFixJson(raw));
    } catch {}
  }

  console.error('[AI] 无法解析 JSON，原始响应长度=', text.length);
  console.error('[AI] 前 2000 字符：\n', text.slice(0, 2000));
  console.error('[AI] 后 1000 字符：\n', text.slice(-1000));
  throw new Error('无法从响应中提取 JSON');
}

export class AIService {
  // 生成单词释义
  static async defineWord(term: string) {
    const messages = [
      {
        role: 'system',
        content: `你是一个英语词典助手。请为给定的英语单词或短语生成中文释义和拓展信息。

请以 JSON 格式返回，结构如下：
{
  "definitions": [
    {
      "word": "原词",
      "partOfSpeech": "词性 (noun/verb/adjective/adverb/phrase等)",
      "definition": "中文释义",
      "enrichment": {
        "collocations": ["常见搭配1", "常见搭配2"],
        "synonyms": ["同义词1", "同义词2"],
        "antonyms": ["反义词1", "反义词2"],
        "examples": [
          { "en": "英文例句", "zh": "中文翻译" }
        ],
        "usageZh": "用法说明（80字以内）",
        "difficulty": "难度 (easy/medium/hard)"
      }
    }
  ]
}

对于多词性单词，返回多个 definition 对象。`,
      },
      {
        role: 'user',
        content: `请为 "${term}" 生成释义和拓展信息`,
      },
    ];

    const response = await callAI(messages, undefined, 2000);
    const result = extractJson(response);

    // 验证返回格式
    if (!result.definitions || !Array.isArray(result.definitions)) {
      throw new Error('AI 返回格式不正确');
    }

    return result;
  }

  // 图片识别单词
  static async extractWordsFromImage(imageBase64: string) {
    const messages = [
      {
        role: 'system',
        content: `你是一个图像文字识别助手。请识别图片中的英语单词，并为每个单词生成中文释义和拓展信息。

请以 JSON 格式返回：
{
  "words": [
    {
      "word": "识别出的单词",
      "partOfSpeech": "词性",
      "definition": "中文释义",
      "enrichment": {
        "collocations": ["搭配1", "搭配2", "搭配3"],
        "examples": [{ "en": "例句", "zh": "翻译" }],
        "usageZh": "用法说明"
      }
    }
  ]
}

最多返回 6 个单词，优先选择图片中最清晰、最重要的词汇。`,
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: '请识别图片中的英语单词：' },
          { type: 'image_url', image_url: { url: imageBase64 } },
        ],
      },
    ];

    const response = await callAI(messages, undefined, 2500);
    const result = extractJson(response);

    if (!result.words || !Array.isArray(result.words)) {
      throw new Error('AI 返回格式不正确');
    }

    return result;
  }

  // 生成练习题
  static async generatePractice(
    words: { word: string; definition: string; partOfSpeech: string }[],
    questionCount: number = 10,
    allowedTypes: ('mcq' | 'fill_blank' | 'reorder')[] = ['mcq', 'fill_blank', 'reorder']
  ) {
    const wordsText = words.map(w => `${w.word} (${w.partOfSpeech}): ${w.definition}`).join('\n');

    const messages = [
      {
        role: 'system',
        content: `你是一个英语练习题生成助手。请基于给定的单词列表生成练习题。

题型说明：
1. mcq (选择题): 单句填空，A/B/C/D 选项，测试词义和用法
2. fill_blank (填空题): 句子挖空，填写单词正确形式
3. reorder (重组题): 打乱单词顺序，要求重组为正确句子

请以 JSON 格式返回：
{
  "questions": [
    {
      "type": "mcq|fill_blank|reorder",
      "targetWord": "目标单词",
      "promptZh": "题干中文（仅mcq需要）",
      "promptEn": "题干英文",
      "options": ["A选项", "B选项", "C选项", "D选项"], // mcq only
      "correctAnswer": "正确答案",
      "answer": "标准答案（与correctAnswer相同，兼容性）",
      "explanation": "答案解析",
      "analysis": "详细分析（与explanation相同，兼容性）",
      "grammar": "语法讲解",
      "usage": "词汇用法讲解",
      "fragments": ["单词1", "单词2", "单词3"] // reorder only
    }
  ]
}

共生成 ${questionCount} 道题，题型从 [${allowedTypes.join(', ')}] 中随机选择。`,
      },
      {
        role: 'user',
        content: `请基于以下单词生成练习题：\n${wordsText}`,
      },
    ];

    const response = await callAI(messages, undefined, 3500);
    const result = extractJson(response);

    if (!result.questions || !Array.isArray(result.questions)) {
      throw new Error('AI 返回格式不正确');
    }

    // 字段映射：把 AI 返回的字段转成前端 practice-view.tsx 期望的结构
    // 前端需要：mcq -> answerIndex(number); fill_blank -> acceptableAnswers[]; reorder -> parts[] + correctOrder[]
    const shuffleArray = <T,>(arr: T[]): T[] => {
      const a = [...arr];
      for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
      }
      return a;
    };

    result.questions = result.questions.map((q: any) => {
      const base = {
        type: q.type,
        targetWord: q.targetWord || '',
        promptZh: q.promptZh,
        promptEn: q.promptEn || '',
        explanation: q.explanation || q.analysis || '',
        analysis: q.analysis || q.explanation || '',
        grammar: q.grammar || '',
        usage: q.usage || '',
      };

      if (q.type === 'mcq') {
        const options: string[] = Array.isArray(q.options) ? q.options : [];
        let answerIndex = options.findIndex((o) => o === q.correctAnswer || o === q.answer);
        if (answerIndex < 0) answerIndex = 0;
        return { ...base, options, answerIndex };
      }

      if (q.type === 'fill_blank') {
        const ans = q.correctAnswer || q.answer || '';
        const acceptableAnswers = Array.isArray(q.acceptableAnswers) && q.acceptableAnswers.length > 0
          ? q.acceptableAnswers
          : [ans].filter(Boolean);
        return { ...base, acceptableAnswers };
      }

      if (q.type === 'reorder') {
        // 取正确答案切词作为"正确序列"
        const correctSentence: string = q.correctAnswer || q.answer || '';
        const correctWords = correctSentence.split(/\s+/).filter(Boolean);

        // fragments 作为 parts；如果 AI 没给或长度不对，就用正确序列打乱
        let parts: string[] = Array.isArray(q.fragments) && q.fragments.length >= 4
          ? q.fragments
          : shuffleArray(correctWords);

        if (parts.length < 4 && correctWords.length >= 4) {
          parts = shuffleArray(correctWords);
        }

        // correctOrder: correctWords 中每个词在 parts 里的位置
        const usedIndices = new Set<number>();
        const correctOrder: number[] = correctWords.map((cw) => {
          for (let i = 0; i < parts.length; i++) {
            if (!usedIndices.has(i) && parts[i] === cw) {
              usedIndices.add(i);
              return i;
            }
          }
          // 找不到对应词则退化为顺序索引
          return -1;
        });

        // 如果 correctOrder 有 -1 说明切词不对应，退化：用 parts 顺序
        if (correctOrder.some((i) => i < 0) || correctOrder.length < 4) {
          // 强制用 parts 本身为正确顺序（先让前端不崩）
          const fallbackParts = parts.length >= 4 ? parts : [...parts, ...Array(4 - parts.length).fill('')];
          return {
            ...base,
            parts: fallbackParts,
            correctOrder: fallbackParts.map((_, i) => i),
          };
        }

        return { ...base, parts, correctOrder };
      }

      return q;
    });

    return result;
  }

  // 生成故事
  static async generateStory(
    words: { word: string; definition: string }[]
  ) {
    const wordsText = words.map(w => `${w.word}: ${w.definition}`).join('\n');

    const messages = [
      {
        role: 'system',
        content: `你是一个英语故事生成助手。请基于给定的单词列表编写一个有趣的故事，帮助学习者记忆这些单词。

请以 JSON 格式返回：
{
  "title": "故事标题",
  "story": "英文故事正文",
  "translation": "中文翻译"
}

要求：
1. 故事长度适中，约 200-400 词
2. 自然地融入给定的单词
3. 情节有趣，易于理解
4. 提供流畅的中文翻译`,
      },
      {
        role: 'user',
        content: `请基于以下单词生成故事：\n${wordsText}`,
      },
    ];

    const response = await callAI(messages, undefined, 3500);
    const result = extractJson(response);

    if (!result.title || !result.story || !result.translation) {
      throw new Error('AI 返回格式不正确');
    }

    return result;
  }

  // 作文批改
  static async reviewEssay(title: string | undefined, essay: string) {
    const messages = [
      {
        role: 'system',
        content: `你是一个雅思写作 Task 2 批改专家。请对作文进行全面批改和评分。

请以 JSON 格式返回：
{
  "scores": {
    "tr": "任务回应分数 (0-9)",
    "cc": "连贯与衔接分数 (0-9)",
    "lr": "词汇资源分数 (0-9)",
    "gra": "语法范围与准确性分数 (0-9)",
    "overall": "总分 (0-9)",
    "cefr": "CEFR等级 (A1-C2)"
  },
  "issues": [
    {
      "type": "grammar|spelling|vocabulary|logic|coherence",
      "severity": "high|medium|low",
      "message": "问题描述",
      "original": "原文片段",
      "suggestion": "修改建议",
      "corrected": "修正后的句子"
    }
  ],
  "revisedTextEn": "优化后的完整作文（英文）",
  "revisedTextZh": "优化后作文的中文翻译",
  "keyChanges": [
    {
      "before": "修改前",
      "after": "修改后",
      "explanation": "修改原因"
    }
  ]
}

请给出详细、建设性的反馈。`,
      },
      {
        role: 'user',
        content: `题目：${title || '无'}\n\n作文：\n${essay}`,
      },
    ];

    const response = await callAI(messages, undefined, 4500);
    const result = extractJson(response);

    // 字段映射：把 AI 返回的旧字段结构映射为前端 ReviewEssayOutputSchema 期望的结构
    const toBand = (v: any): number => {
      const n = Number(v);
      if (!Number.isFinite(n)) return 0;
      // 限制到 0-9，保留 0.5 精度
      return Math.max(0, Math.min(9, Math.round(n * 2) / 2));
    };

    const rawScores = result.scores || {};
    const taskResponse = toBand(rawScores.taskResponse ?? rawScores.tr);
    const coherenceCohesion = toBand(rawScores.coherenceCohesion ?? rawScores.cc);
    const lexicalResource = toBand(rawScores.lexicalResource ?? rawScores.lr);
    const grammaticalRangeAccuracy = toBand(
      rawScores.grammaticalRangeAccuracy ?? rawScores.gra
    );
    const overallBand = toBand(
      rawScores.overallBand ?? rawScores.overall ??
      (taskResponse + coherenceCohesion + lexicalResource + grammaticalRangeAccuracy) / 4
    );

    const validCefr = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'];
    const cefrRaw = String(rawScores.cefr || '').toUpperCase();
    const cefr = validCefr.includes(cefrRaw) ? cefrRaw : 'B1';

    const issueCategoryMap: Record<string, string> = {
      grammar: 'grammar',
      spelling: 'spelling',
      vocabulary: 'word_choice',
      word_choice: 'word_choice',
      logic: 'coherence',
      coherence: 'coherence',
      task_response: 'task_response',
      punctuation: 'punctuation',
      style: 'style',
    };

    const issues = Array.isArray(result.issues)
      ? result.issues.map((iss: any) => ({
          category: issueCategoryMap[String(iss.category || iss.type || '').toLowerCase()] || 'other',
          original: iss.original || undefined,
          suggestion: iss.suggestion || iss.corrected || '',
          explanationZh: iss.explanationZh || iss.message || '',
          exampleEn: iss.exampleEn || undefined,
          exampleZh: iss.exampleZh || undefined,
          severity: (['low', 'medium', 'high'].includes(iss.severity) ? iss.severity : undefined),
        }))
      : [];

    const beforeAfter = Array.isArray(result.beforeAfter)
      ? result.beforeAfter
      : Array.isArray(result.keyChanges)
      ? result.keyChanges.map((kc: any) => ({
          before: kc.before || '',
          after: kc.after || '',
          reasonZh: kc.reasonZh || kc.explanation || undefined,
        }))
      : [];

    return {
      kind: 'ielts_task2_review',
      overallBand,
      scores: {
        taskResponse,
        coherenceCohesion,
        lexicalResource,
        grammaticalRangeAccuracy,
        overallBand,
      },
      level: {
        cefr,
        commentZh: result.level?.commentZh || undefined,
      },
      summaryZh: result.summaryZh || `总分 ${overallBand}，CEFR ${cefr}。已完成详细批改，请查看问题清单与修订版。`,
      strengthsZh: Array.isArray(result.strengthsZh) ? result.strengthsZh : undefined,
      weaknessesZh: Array.isArray(result.weaknessesZh) ? result.weaknessesZh : undefined,
      issues,
      beforeAfter: beforeAfter.length > 0 ? beforeAfter : undefined,
      revisedTextEn: result.revisedTextEn || '',
    };
  }

  // 文章分析
  static async studyArticle(article: string, generateQuestions: boolean = false) {
    const messages = [
      {
        role: 'system',
        content: `你是一个英语阅读教学助手。请对文章进行深度分析，帮助学习者理解。

请以 JSON 格式返回：
{
  "structure": {
    "paragraphs": [
      {
        "index": 段落序号,
        "mainIdea": "段落主旨",
        "role": "段落角色（引入/论证/举例/总结等）",
        "relationToPrevious": "与前文逻辑关系"
      }
    ]
  },
  "syntax": {
    "highlights": [
      {
        "sentence": "例句",
        "analysis": "句法分析（从句/时态/语态等）"
      }
    ]
  },
  "difficultSentences": [
    {
      "original": "原句",
      "breakdown": "结构拆解",
      "simplified": "简化表达",
      "rewrite": "重写示范"
    }
  ],
  "keyVocabulary": [
    {
      "word": "单词/短语",
      "meaning": "中文释义",
      "usage": "用法提示"
    }
  ],
  "questions": [ // 仅在 generateQuestions 为 true 时
    {
      "question": "题目",
      "options": ["A选项", "B选项", "C选项", "D选项"],
      "correctAnswer": "A/B/C/D",
      "explanation": "解析",
      "location": "定位依据"
    }
  ]
}

${generateQuestions ? '请生成 5 道中国考试风格的选择题。' : ''}`,
      },
      {
        role: 'user',
        content: `请分析以下文章：\n\n${article}`,
      },
    ];

    const response = await callAI(messages, undefined, 4500);
    const result = extractJson(response);

    // 字段映射：把 AI 返回结构映射为前端 StudyArticleOutputSchema 期望的结构
    const rawStructure = result.structure || {};
    const rawParagraphs = Array.isArray(rawStructure.paragraphs) ? rawStructure.paragraphs : [];
    const paragraphs = rawParagraphs.map((p: any, idx: number) => ({
      index: typeof p.index === 'number' && p.index > 0 ? p.index : idx + 1,
      mainIdeaZh: p.mainIdeaZh || p.mainIdea || '',
      roleZh: p.roleZh || p.role || undefined,
      logicToPrevZh: p.logicToPrevZh || p.relationToPrevious || undefined,
    }));

    // 关系 relations: 从 paragraphs 的 logicToPrevZh 推断
    const relations = paragraphs
      .slice(1)
      .map((p: any, i: number) =>
        p.logicToPrevZh
          ? { from: i + 1, to: i + 2, relationZh: p.logicToPrevZh }
          : null
      )
      .filter(Boolean);

    const structure = {
      overallMainIdeaZh:
        rawStructure.overallMainIdeaZh ||
        rawStructure.mainIdea ||
        paragraphs[0]?.mainIdeaZh ||
        '（AI 未提供整体主旨）',
      outlineZh: rawStructure.outlineZh || undefined,
      paragraphs: paragraphs.length > 0 ? paragraphs : [{ index: 1, mainIdeaZh: '（无）' }],
      relations: relations.length > 0 ? relations : undefined,
    };

    const rawSyntax = result.syntax || {};
    const rawHighlights = Array.isArray(rawSyntax.highlights) ? rawSyntax.highlights : [];
    const highlights = rawHighlights.map((h: any) => ({
      sentenceEn: h.sentenceEn || h.sentence || '',
      pointsZh: Array.isArray(h.pointsZh)
        ? h.pointsZh
        : (typeof h.analysis === 'string' ? [h.analysis] : (typeof h.pointsZh === 'string' ? [h.pointsZh] : ['（无分析）'])),
    })).filter((h: any) => h.sentenceEn);

    const syntax = {
      overviewZh: rawSyntax.overviewZh || rawSyntax.overview || '（AI 未提供整体句法概述）',
      highlights: highlights.length > 0 ? highlights : undefined,
    };

    const rawHard = Array.isArray(result.hardSentences)
      ? result.hardSentences
      : Array.isArray(result.difficultSentences)
      ? result.difficultSentences
      : [];
    const hardSentences = rawHard.map((s: any) => ({
      originalEn: s.originalEn || s.original || '',
      translationZh: s.translationZh || undefined,
      coreStructureEn: s.coreStructureEn || undefined,
      tenseVoiceZh: s.tenseVoiceZh || undefined,
      clauses: Array.isArray(s.clauses) ? s.clauses : undefined,
      explanationZh: s.explanationZh || s.breakdown || undefined,
      simplifiedEn: s.simplifiedEn || s.simplified || undefined,
      rebuiltEn: s.rebuiltEn || s.rewrite || undefined,
    })).filter((s: any) => s.originalEn);

    const rawKeywords = Array.isArray(result.keywords)
      ? result.keywords
      : Array.isArray(result.keyVocabulary)
      ? result.keyVocabulary
      : [];
    const keywords = rawKeywords.map((k: any) => ({
      term: k.term || k.word || '',
      pos: k.pos || k.partOfSpeech || undefined,
      meaningZh: k.meaningZh || k.meaning || '',
      noteZh: k.noteZh || k.usage || undefined,
      exampleEn: k.exampleEn || undefined,
    })).filter((k: any) => k.term);

    const phrases = Array.isArray(result.phrases)
      ? result.phrases.map((ph: any) => ({
          phrase: ph.phrase || '',
          meaningZh: ph.meaningZh || ph.meaning || '',
          noteZh: ph.noteZh || ph.note || undefined,
          exampleEn: ph.exampleEn || undefined,
        })).filter((ph: any) => ph.phrase)
      : undefined;

    // 问题：correctAnswer "A"/"B"/"C"/"D" → answerIndex 0-3
    const letterToIndex = (letter: string): number => {
      const m = String(letter || '').trim().toUpperCase().match(/^([A-D])/);
      return m ? m[1].charCodeAt(0) - 65 : 0;
    };

    const rawQuestions = Array.isArray(result.questions) ? result.questions : [];
    const questions = rawQuestions.map((q: any) => {
      const options = Array.isArray(q.options) ? q.options.slice(0, 4) : [];
      // 如果选项不足 4 个，补足
      while (options.length < 4) options.push(`选项${options.length + 1}`);

      let answerIndex = 0;
      if (typeof q.answerIndex === 'number') {
        answerIndex = q.answerIndex;
      } else if (typeof q.correctAnswer === 'string') {
        // 可能是字母 A/B/C/D 或直接是选项文本
        const byLetter = letterToIndex(q.correctAnswer);
        const byText = options.findIndex((o: string) => o === q.correctAnswer);
        answerIndex = byText >= 0 ? byText : byLetter;
      }
      answerIndex = Math.max(0, Math.min(3, answerIndex));

      return {
        questionEn: q.questionEn || q.question || '',
        options,
        answerIndex,
        analysisZh: q.analysisZh || q.explanation || '',
        locate: q.locate || (q.location ? { quoteEn: q.location } : undefined),
      };
    }).filter((q: any) => q.questionEn);

    return {
      kind: 'article_study',
      titleEn: result.titleEn || undefined,
      structure,
      syntax,
      hardSentences,
      keywords,
      phrases,
      questions: questions.length > 0 ? questions : undefined,
    };
  }

  // 口语对话
  static async speakingChat(params: {
    scenario?: string;
    userTextEn: string;
    history?: Array<{ role: 'user' | 'assistant'; contentEn: string }>;
    targetLevel?: string;
  }) {
    const { scenario, userTextEn, history, targetLevel } = params;

    const historyText = (history || [])
      .slice(-12)
      .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${String(m.contentEn || '').trim()}`)
      .filter((s) => s.trim())
      .join('\n');

    const messages = [
      {
        role: 'system',
        content: `你是一个友好的英语对话伙伴和严格的口语教练，帮助中国学习者提高英语口语。

重要约束：
- 你没有访问用户音频的权限，只能基于转写文本进行反馈
- 对话回复语言：英语
- 教练/反馈语言：简体中文
- 助手回复要自然简短（1-3句话），像真实对话一样
- 给出实用的纠正建议，而非泛泛的表扬

目标水平：${targetLevel || 'B1'}`,
      },
      {
        role: 'user',
        content: `场景：${scenario || '日常对话'}

对话历史：
${historyText || '（无）'}

用户说的话（英语转写）：
${userTextEn.trim()}

请完成以下两件事：
1) 作为助手用英语回复（1-3句话），自然地继续对话
2) 基于文本评估用户的表达，用简体中文给出反馈：
   - 指出 1-4 个关键问题（语法/用词/流利度/连贯性）
   - 提供更自然的纠正版本（英语）
   - 给出 1-2 条实用建议

请以 JSON 格式返回：
{
  "assistantReplyEn": "助手回复（英语）",
  "feedbackZh": "反馈（简体中文）",
  "correctedUserEn": "纠正后的用户表达（英语，可选）",
  "issues": [
    {"type": "grammar|word_choice|fluency|coherence|other", "original": "原文", "suggestion": "建议", "reasonZh": "原因（中文）"}
  ],
  "scoreOverall": 75
}`,
      },
    ];

    const response = await callAI(messages, undefined, 1500);
    const result = extractJson(response);

    return {
      kind: 'speaking_chat',
      assistantReplyEn: result.assistantReplyEn || 'Could you say that again?',
      feedbackZh: result.feedbackZh || '（AI 未返回反馈）',
      correctedUserEn: result.correctedUserEn,
      issues: result.issues || [],
      scoreOverall: typeof result.scoreOverall === 'number' ? result.scoreOverall : undefined,
    };
  }
}
