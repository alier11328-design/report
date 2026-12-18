// Cloudflare Pages Functions - 周期反馈「讲师反馈」格式润色
// AI 在理解文本的基础上挑 2-3 处重点，返回原文连续片段供前端定位标注（与 server.js 同构）
const BASE_URL = 'https://ark.cn-beijing.volces.com/api/plan/v3';
const MODEL = 'doubao-seed-2-0-mini';

const JSON_ONLY_SYSTEM_PROMPT = [
    '你是一个用于教辅报告生成的后端 AI 助手。',
    '你的任务是根据输入材料输出严格合法的 JSON。',
    '不要输出 Markdown、不要输出代码块、不要输出解释性文字。',
    '输出字段必须和用户要求的 JSON 结构一致。',
    '返回的原文片段必须与输入原文一字不差，且连续出现。'
].join('');

function createResponse(data, status = 200) {
    return new Response(JSON.stringify(data), {
        status,
        headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, Authorization'
        }
    });
}

function extractJsonObject(text) {
    if (!text) throw new Error('AI 未返回内容');
    const trimmed = text.trim();
    try {
        return JSON.parse(trimmed);
    } catch {
        const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
        if (fenceMatch) return JSON.parse(fenceMatch[1].trim());
        const firstBrace = trimmed.indexOf('{');
        const lastBrace = trimmed.lastIndexOf('}');
        if (firstBrace >= 0 && lastBrace > firstBrace) {
            return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
        }
        throw new Error('无法解析 AI 返回的 JSON');
    }
}

async function callAI(prompt, env) {
    const apiKey = env.DASHSCOPE_API_KEY;
    const model = env.DASHSCOPE_MODEL_FEEDBACK || env.DASHSCOPE_MODEL || MODEL;
    const baseUrl = env.DASHSCOPE_BASE_URL || BASE_URL;
    if (!apiKey) throw new Error('缺少 DASHSCOPE_API_KEY 环境变量');

    const requestParams = {
        model, temperature: 0.2,
        messages: [
            { role: 'system', content: JSON_ONLY_SYSTEM_PROMPT },
            { role: 'user', content: prompt }
        ]
    };
    // 关思考，避免 Cloudflare 边缘 100s 超时
    const isVolces = /volces\.com/i.test(String(baseUrl));
    if (isVolces) requestParams.thinking = { type: 'disabled' };
    else requestParams.enable_thinking = false;

    const response = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${apiKey}`
        },
        body: JSON.stringify(requestParams)
    });

    if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`AI API 错误 (${response.status}): ${errorText}`);
    }

    const data = await response.json();
    const text = data.choices?.[0]?.message?.content || '';
    return extractJsonObject(text);
}

export async function onRequestPost(context) {
    const { request, env } = context;
    try {
        const body = await request.json();
        const rawBlocks = Array.isArray(body.blocks) ? body.blocks : [];
        const blocks = rawBlocks
            .filter(b => b && typeof b.text === 'string' && b.text.trim())
            .map(b => ({ type: b.type === 'title' ? 'title' : 'body', text: b.text.trim() }));

        if (!blocks.length) {
            return createResponse({ error: '编辑框还没有内容，请先输入讲师反馈再进行格式润色' }, 400);
        }

        const prompt = `
你是教辅报告的排版编辑。下面是一段已经写好的「讲师反馈」正文。请通读并理解内容，从中挑出最值得突出的 2~3 处重点，用于加粗或标红，让家长一眼抓住关键信息。

【挑选规则】
1. 全文只挑 2~3 处，宁少勿多，绝不能满屏都是重点。没有合适的话可以只挑 1 处。
2. 挑完整的短语或短句，不要只挑两三个字。例如挑"学生整体掌握情况较为不错"而不是"掌握"；挑关键数字"80%"这种本身就短的单位可以单独挑。
3. 优先考虑这几类：
   - 一句核心评价或结论（学生表现、掌握情况）→ style 用 "bold"
   - 关键数字、百分比、课时、正确率 → style 用 "red"
   - 最重要的一个风险或待办结论（如时间未定、需要针对性规划）→ style 用 "both"（加粗且标红），全文最多一处
4. text 必须是下面原文中一字不差连续出现的一段文字，用于程序精确定位；不要改写、不要加标点、不要合并不相邻的文字。
5. 不要标：阶段词（目前/现阶段/接下来）、单纯的时间词、连接词、人名、课程名、章节名。
6. 每处重点互不重叠。style 只能是 "bold"、"red"、"both" 三者之一。

待标注的讲师反馈（feedbackBlocks）：
${JSON.stringify(blocks, null, 2)}

输出严格 JSON（字段名固定）：
{
  "highlights": [
    { "text": "原文连续片段", "style": "bold" },
    { "text": "原文连续片段", "style": "red" }
  ]
}`;

        const result = await callAI(prompt, env);
        const highlights = Array.isArray(result.highlights) ? result.highlights
            .filter(h => h && typeof h.text === 'string' && h.text.trim() && ['bold', 'red', 'both'].includes(h.style))
            .slice(0, 3)
            .map(h => ({ text: h.text.trim(), style: h.style })) : [];

        if (!highlights.length) {
            return createResponse({ error: '格式润色结果为空，请重试' }, 500);
        }

        return createResponse({ data: { highlights } });
    } catch (error) {
        return createResponse({ error: error.message || '格式润色失败' }, 500);
    }
}

export async function onRequestOptions() {
    return createResponse({ ok: true });
}
