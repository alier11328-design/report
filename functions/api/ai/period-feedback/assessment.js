// Cloudflare Pages Functions - 周期反馈「考核项进度」识别
const BASE_URL = 'https://ark.cn-beijing.volces.com/api/plan/v3';
const MODEL = 'doubao-seed-2-0-mini';

const JSON_ONLY_SYSTEM_PROMPT = [
    '你是一个用于教辅报告生成的后端 AI 助手。',
    '你的任务是根据输入材料输出严格合法的 JSON。',
    '不要输出 Markdown、不要输出代码块、不要输出解释性文字。',
    '如果信息不足，字符串字段留空、数字填 0、数组留空，但不要编造具体分数、日期、权重或事实。',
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

// 计算当前已获得总分 = Σ(得分百分制数值 × 权重比例)。未出分的项按 0 计。
function computeEarnedTotal(items) {
    let sum = 0;
    for (const it of items) {
        const score = parseFloat(it.score);
        if (!Number.isFinite(score)) continue;
        const w = parseFloat(String(it.weight || '').replace('%', ''));
        if (!Number.isFinite(w)) continue;
        sum += score * (w / 100);
    }
    return Math.round(sum * 100) / 100;
}

export async function onRequestPost(context) {
    const { request, env } = context;
    try {
        const body = await request.json();
        const images = Array.isArray(body.images) ? body.images : [];
        const textBlocks = Array.isArray(body.textBlocks) ? body.textBlocks : [];

        if (!images.length && !textBlocks.length) {
            return createResponse({ error: '请先上传考核项进度截图或文档' }, 400);
        }

        const prompt = `
请从这些考核项进度截图或文档中，提取每一个考核项（assignment），返回 JSON。

每个考核项包含以下字段：
- status: 状态，只能是"已完成"、"进行中"或"锁定中"三者之一。根据截图里的状态徽章判断；若没有徽章但有分数则视为"已完成"，若有明确 DDL 且无分数则视为"进行中"，其余视为"锁定中"。
- weight: 权重百分比字符串，例如 "15%"、"5%"。没有就留空字符串。
- name: 考核项名称，例如 "Quiz 1-In-person written or creative task"、"Final exam-Written exam"。保留原文。
- taskType: 任务种类，例如 "weekly quiz/homework"、"Essay/report/portfolio/assignment"、"Exam"。没有就留空字符串。
- ddl: 官方截止时间原文，例如 "2026-09-09 23:59:00(week6)"。没有具体时间但写了周次就保留周次，例如 "(week6)"。没有就留空字符串。
- score: 分数。已出分就填数字字符串，例如 "95"；没出分就留空字符串 ""。绝对不要把"未出分"当成具体分数编造。
- fileCount: 任务文件数量，整数。没有就填 0。

当前表单上下文：
${JSON.stringify(body.context || {}, null, 2)}

要求：
1. 逐项提取，一项都不能漏；保留原始名称、权重、DDL、状态的写法。
2. 不要编造材料里没有的分数、日期、权重或数量。
3. 按截图里从上到下的顺序输出。

输出严格 JSON：
{
  "items": [
    {
      "status": "已完成",
      "weight": "15%",
      "name": "",
      "taskType": "",
      "ddl": "",
      "score": "",
      "fileCount": 0
    }
  ]
}`;

        const result = await callAI({ prompt, images, textBlocks }, env);
        const rawItems = Array.isArray(result.items) ? result.items : [];
        const items = rawItems.filter(it => it && typeof it === 'object').map(it => {
            let status = typeof it.status === 'string' ? it.status.trim() : '';
            if (!['已完成', '进行中', '锁定中'].includes(status)) {
                status = (parseFloat(it.score) >= 0 && String(it.score).trim() !== '') ? '已完成' : '锁定中';
            }
            const fc = Number(it.fileCount);
            return {
                status,
                weight: typeof it.weight === 'string' ? it.weight : (it.weight != null ? String(it.weight) : ''),
                name: typeof it.name === 'string' ? it.name : '',
                taskType: typeof it.taskType === 'string' ? it.taskType : '',
                ddl: typeof it.ddl === 'string' ? it.ddl : '',
                score: (it.score != null && String(it.score).trim() !== '') ? String(it.score) : '',
                fileCount: Number.isFinite(fc) && fc >= 0 ? Math.round(fc) : 0
            };
        });

        return createResponse({
            data: {
                items,
                earnedTotal: computeEarnedTotal(items)
            }
        });
    } catch (error) {
        return createResponse({ error: error.message || 'AI 识别失败' }, 500);
    }
}

export async function onRequestOptions() {
    return createResponse({ ok: true });
}
