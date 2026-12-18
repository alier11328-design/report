// Cloudflare Pages Functions - 周期反馈排课
const BASE_URL = 'https://ark.cn-beijing.volces.com/api/plan/v3';
const MODEL = 'doubao-seed-2-0-mini';

const JSON_ONLY_SYSTEM_PROMPT = [
    '你是一个用于教辅报告生成的后端 AI 助手。',
    '你的任务是根据输入材料输出严格合法的 JSON。',
    '不要输出 Markdown、不要输出代码块、不要输出解释性文字。',
    '如果信息不足，可以留空字符串、空数组，但不要编造具体分数、日期、课时或事实。',
    '输出字段必须和用户要求的 JSON 结构一致。'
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

async function callAI({ prompt, images = [], textBlocks = [] }, env) {
    const apiKey = env.DASHSCOPE_API_KEY;
    const model = env.DASHSCOPE_MODEL || MODEL;
    const baseUrl = env.DASHSCOPE_BASE_URL || BASE_URL;
    if (!apiKey) throw new Error('缺少 DASHSCOPE_API_KEY 环境变量');

    const textParts = [prompt];
    if (textBlocks.length > 0) {
        textParts.push('\n\n以下是上传文档提取的文本内容：');
        textBlocks.forEach((block, idx) => {
            textParts.push(`\n【文档${idx + 1}：${block.name || '未命名'}】\n${block.content || ''}`);
        });
    }

    const content = [{ type: 'text', text: textParts.join('\n') }];
    images.slice(0, 12).forEach(url => {
        if (typeof url === 'string' && url.startsWith('data:image/')) {
            content.push({ type: 'image_url', image_url: { url } });
        }
    });

    const response = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${apiKey}`
        },
        body: JSON.stringify({
            model, temperature: 0.2,
            messages: [
                { role: 'system', content: JSON_ONLY_SYSTEM_PROMPT },
                { role: 'user', content }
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
        const images = Array.isArray(body.images) ? body.images : [];
        const textBlocks = Array.isArray(body.textBlocks) ? body.textBlocks : [];

        if (!images.length && !textBlocks.length) {
            return createResponse({ error: '请先上传排课截图或PDF文件' }, 400);
        }

        const prompt = `
请从这些「课堂信息」表格截图中逐行提取排课记录，返回 JSON：
{
  "rows": [{ "courseName": "", "startTime": "", "endTime": "", "duration": "" }]
}

截图表格的列通常为：ID、名称、预计开始、预计结束、预计时长、实际开始、实际结束、实际时长、学生出勤。
每一行对应一条排课记录，逐行一一对应提取，不要漏行、不要合并、不要新增。

字段取值规则（务必严格遵守）：
1. courseName（课堂名称）：必须取该行「名称」列的内容并原样填写。「名称」列通常是课次编号数字，如 5、4、3、2、1、10、15。绝对不要用订单号、课程信息、文件名或下方上下文里的课程名（例如 "Economics for Business"、"Consumer Behaviour"）来填这个字段。每行都取它自己那一行的「名称」值，所以不同行的 courseName 应该不同。注意区分：ID 列是很长的数字串（如 34729288655318），「名称」列是 1~15 这样的短课次号，不要取 ID。
2. startTime（开始时间）：取该行「实际开始」列的日期+时间，如 "26-08-06 15:29"。不要用「预计开始」列。
3. endTime（结束时间）：取该行「实际结束」列的日期+时间，如 "26-08-06 17:00"。不要用「预计结束」列。
4. duration（上课时长）：取该行「实际时长」列，如 "1hr28.27min"。不要用「预计时长」列。
5. 若某行的「实际开始/实际结束/实际时长」为空（未开始的课次），跳过该行，不要输出。

当前表单上下文（仅供参考，绝不能用其中的课程名替换截图「名称」列的值）：
${JSON.stringify(body.context || {}, null, 2)}

再次强调：courseName 就是每行「名称」列的原文（课次编号），不是课程名；时间一律用实际列。
输出严格 JSON，识别不到的字符串字段留空字符串。`;

        const result = await callAI({ prompt, images, textBlocks }, env);
        return createResponse({ data: { rows: Array.isArray(result.rows) ? result.rows : [] } });
    } catch (error) {
        return createResponse({ error: error.message || 'AI 识别失败' }, 500);
    }
}

export async function onRequestOptions() {
    return createResponse({ ok: true });
}
