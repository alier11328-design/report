// Cloudflare Pages Functions - 周期反馈「讲师反馈」润色
// 模型优先级：DASHSCOPE_MODEL_FEEDBACK > DASHSCOPE_MODEL > 默认值
const BASE_URL = 'https://ark.cn-beijing.volces.com/api/plan/v3';
const MODEL = 'doubao-seed-2-0-mini';

const JSON_ONLY_SYSTEM_PROMPT = [
    '你是一个用于教辅报告生成的后端 AI 助手。',
    '你的任务是根据输入材料输出严格合法的 JSON。',
    '不要输出 Markdown、不要输出代码块、不要输出解释性文字。',
    '输出字段必须和用户要求的 JSON 结构一致。',
    '润色时禁止编造原文没有的事实、数字、日期、人名或知识点。'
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

    const response = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${apiKey}`
        },
        body: JSON.stringify({
            model, temperature: 0.3,
            messages: [
                { role: 'system', content: JSON_ONLY_SYSTEM_PROMPT },
                { role: 'user', content: prompt }
            ]
        })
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
            .filter(b => b && (b.type === 'title' || b.type === 'body') && typeof b.text === 'string' && b.text.trim())
            .map(b => ({ type: b.type, text: b.text.trim() }));

        if (!blocks.length) {
            return createResponse({ error: '编辑框还没有内容，请先输入讲师反馈再润色' }, 400);
        }

        const prompt = `
你是一位资深的教辅报告文字编辑。下面是一位辅导老师写给家长/学生的阶段性「讲师反馈」，请对其进行润色，让表达更流畅、正式、专业，同时严格保留原文的全部具体信息。

【润色目标】
1. 修正语病、口语化表达、重复啰嗦的句子，让行文更连贯自然。
2. 把空泛、模糊的结论改成更具体的表述，但只能使用原文已有的信息来具体化，不能新增任何原文没有的事实。
3. 保持辅导老师对家长/学生说话的客观、正式口吻。

【严格约束】
1. 原文中的课程名、章节名、专业术语、练习/案例名称、数字、时间、人名一律保留原样，一个都不能删、不能改。
2. 不要新增原文没有的事实、数字、日期、人名、知识点或学习安排。
3. 保持原有的标题/正文结构：title 仍输出为 title，body 仍输出为 body；块的数量和顺序尽量与原文一致。
4. 每个 body 段落的长度与原文相近，不要大幅缩短，也不要膨胀成排比或套话。
5. 不要用"……到位""符合……要求""记忆模糊""各类/各个/多种"这类模糊表述替换具体内容。
6. 同一评价点全篇只说一次："积极互动""主动回答问题""及时回应提问""参与讨论""能跟上课堂节奏"是同一件事，选一个说法即可。
7. 不要 Markdown 符号、不要 ** 加粗标记、不要 HTML 标签、不要表格或分点列表。

当前表单上下文（仅作背景，不要据此新增内容）：
${JSON.stringify(body.context || {}, null, 2)}

待润色的讲师反馈（feedbackBlocks）：
${JSON.stringify(blocks, null, 2)}

输出严格 JSON（字段名固定）：
{
  "feedbackBlocks": [
    { "type": "title", "text": "" },
    { "type": "body", "text": "" }
  ]
}`;

        const result = await callAI(prompt, env);
        const polished = Array.isArray(result.feedbackBlocks) ? result.feedbackBlocks
            .filter(b => b && (b.type === 'title' || b.type === 'body') && b.text && String(b.text).trim())
            .map(b => ({ type: b.type, text: String(b.text).trim() })) : [];

        if (!polished.length) {
            return createResponse({ error: '润色结果为空，请重试' }, 500);
        }

        return createResponse({ data: { feedbackBlocks: polished } });
    } catch (error) {
        return createResponse({ error: error.message || '润色失败' }, 500);
    }
}

export async function onRequestOptions() {
    return createResponse({ ok: true });
}
