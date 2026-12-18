// Cloudflare Pages Functions - 周期反馈「报告基本信息」识别
const BASE_URL = 'https://ark.cn-beijing.volces.com/api/plan/v3';
const MODEL = 'doubao-seed-2-0-mini';

const JSON_ONLY_SYSTEM_PROMPT = [
    '你是一个用于教辅报告生成的后端 AI 助手。',
    '你的任务是根据输入材料输出严格合法的 JSON。',
    '不要输出 Markdown、不要输出代码块、不要输出解释性文字。',
    '如果信息不足，字符串字段留空、数字字段留空字符串，绝对不要编造姓名、订单号、课程名、课时数或任何事实。',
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

// 数字字段清洗：只保留合法非负数，找不到就留空字符串（让前端保持未填状态）
function cleanNumber(value) {
    if (value == null) return '';
    const s = String(value).trim().replace(/小时|课时|h$/i, '').trim();
    if (!s) return '';
    const n = parseFloat(s);
    if (!Number.isFinite(n) || n < 0) return '';
    return String(Math.round(n * 100) / 100);
}

function cleanString(value) {
    if (value == null) return '';
    const s = String(value).trim();
    // 拒绝把占位符当成真实信息
    if (/^(例如|示例|样例)[:：]?/.test(s)) return '';
    return s;
}

// 讲师姓名只显示到姓：保留英文前缀（如 "Nimo."）+ 中文姓氏首字（如 "张"），去掉名字其余部分
// Nimo.张晓萱 -> Nimo.张 ；张晓萱 -> 张 ；Nimo -> Nimo
function cleanTeacherName(value) {
    const s = cleanString(value);
    if (!s) return '';
    const enMatch = s.match(/^([A-Za-z][A-Za-z.\s]*?)(?=[\u4e00-\u9fa5]|$)/);
    const en = enMatch ? enMatch[1].trim() : '';
    const zhMatch = s.match(/([\u4e00-\u9fa5]+)/);
    const zhSurname = zhMatch ? zhMatch[1].charAt(0) : '';
    if (!en && !zhSurname) return s;
    return en + zhSurname;
}

// 分钟换算成小时：上课时长(min) / 60，保留两位小数
function minutesToHours(value) {
    const n = parseFloat(cleanNumber(value));
    if (!Number.isFinite(n) || n <= 0) return '';
    return String(Math.round((n / 60) * 100) / 100);
}

export async function onRequestPost(context) {
    const { request, env } = context;
    try {
        const body = await request.json();
        const images = Array.isArray(body.images) ? body.images : [];
        const textBlocks = Array.isArray(body.textBlocks) ? body.textBlocks : [];

        if (!images.length && !textBlocks.length) {
            return createResponse({ error: '请先上传基本信息截图或文档' }, 400);
        }

        const prompt = `
请从上传的截图或文档中，提取以下报告基本信息，返回 JSON。

字段说明：
- studentName: 学生姓名，例如 "黄奔涵"。只填材料里明确出现的真实姓名。
- orderNumber: 订单号 / 订单编号。注意：在这类截图里，订单号通常就是**页面最顶部标题栏的那一整串文字**（可能含下划线、中文、英文、#、点号等），例如 "x__2_包课辅导#Economics for Business_PH.Tilley_Nina"。必须把顶部标题栏里除右侧绿色状态标签（如"已排课"）之外的**完整标题文字**原样作为订单号输出，不要截断、不要改写、不要只取其中一段。若材料中另有明确的"订单号/订单编号"字段则以该字段为准。
- courseName: 课程名称，例如 "Consumer Behaviour"。保留原文（含英文）。
- teacherName: 讲师 / 老师姓名。**只输出英文前缀（含点号）+ 中文姓氏第一个字**，名字其余部分不要输出。例如材料里是 "Nimo.张晓萱"，输出 "Nimo.张"；是 "张晓萱" 输出 "张"；是纯英文名 "Nimo" 则原样输出 "Nimo"。
- usedHours: 已消耗课时（小时数），只填数字，例如 12.5。若材料中给出的是"上课时长(min)"这类**分钟**数，必须换算成小时：分钟数 ÷ 60，保留两位小数（例如 893.08 分钟 → 14.88）。
- totalHours: 总课时（小时数），只填数字，例如 20。材料里的"课程版本 20H"中的 20 即总课时。
- usedMinutes: 【仅供换算校验】材料中"上课时长(min)"的**原始分钟数字**（例如 893.08）。若材料给的是小时或没有分钟字段则留空。这个字段不会展示给用户，只用于服务端复核课时换算。

当前表单中已有的值（仅作参考，不要因为这里有值就从这里抄回去；识别不到就留空）：
${JSON.stringify(body.context || {}, null, 2)}

要求：
1. 只提取材料中明确写出的信息，不要根据例子、placeholder、推测或常识编造。
2. 输入框的灰色提示文字（如"例如：黄奔涵"、"订单编号"、"0.00"、"20"）不是真实信息，必须留空。
3. 课时数必须是材料中明确写出的数字，不要把订单号、日期、分数误当成课时。
4. 字符串字段保留原文，不要翻译、不要改写姓名和课程名。

输出严格 JSON（识别不到的字段留空字符串）：
{
  "studentName": "",
  "orderNumber": "",
  "courseName": "",
  "teacherName": "",
  "usedHours": "",
  "totalHours": "",
  "usedMinutes": ""
}`;

        const result = await callAI({ prompt, images, textBlocks }, env);
        const data = result && typeof result === 'object' ? result : {};

        // 已消耗课时：优先用服务端按原始分钟数换算（更可靠），其次用模型给的小时数
        const hoursFromMinutes = minutesToHours(data.usedMinutes);
        const usedHours = hoursFromMinutes || cleanNumber(data.usedHours);

        return createResponse({
            data: {
                studentName: cleanString(data.studentName),
                orderNumber: cleanString(data.orderNumber),
                courseName: cleanString(data.courseName),
                teacherName: cleanTeacherName(data.teacherName),
                usedHours,
                totalHours: cleanNumber(data.totalHours)
            }
        });
    } catch (error) {
        return createResponse({ error: error.message || 'AI 识别失败' }, 500);
    }
}

export async function onRequestOptions() {
    return createResponse({ ok: true });
}
