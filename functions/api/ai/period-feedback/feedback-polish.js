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
你是一位资深的教辅报告文字编辑。下面是一位辅导老师写给家长/学生的阶段性「讲师反馈」草稿，通常是口语化、零散的想法。请把它改写成一段正式、流畅、专业的书面报告文字，可以直接放进报告里给家长/学生阅读。

【改写方式】
1. 口语转书面：把口语、碎片化的说法改成规范的书面语。例如："还差一章就讲完了"→"还剩下最后一章待讲授"；"就是final复习了"→"进入期末 Final 总复习阶段"；"像课后的作业正确率都可以达到80%左右"→"课后作业正确率能够稳定维持在 80% 左右"。忽略"润色一下"这类指令性词语，不要写进结果。
2. 逻辑重组：按"课程进度 → 学生掌握情况 → 待定事项/影响因素 → 后续规划安排"的顺序组织内容，让行文层次清晰、衔接自然；不必拘泥于原文的语序。
3. 适度展开：在忠实原文信息的前提下，可以补充过渡句、衔接语和合理的方向性延伸（例如后续安排的目的、等待期间的措施），让内容更完整连贯，篇幅可以比原文略长。
4. 口吻：客观、正式、面向家长与学生，避免第一人称和聊天式语气。

【参考范例】
输入："目前学生还差一章就讲完了，就可以开始总复习了，就是final复习了。但是他的期末时间还没有确定。目前同学掌握的情况还不错，像课后的作业正确率都可以达到80%左右。"
输出："目前本学期的课程内容还剩下最后一章待讲授，完成该章节后即可进入期末 Final 总复习阶段。从现阶段的学习情况来看，学生整体掌握情况较为不错，课后作业正确率能够稳定维持在 80% 左右，对于已学知识点的理解和运用表现较好。由于学生的期末考试时间暂时还没有确定，后续的复习节奏与课时安排需要等考试时间确认后再进行针对性规划；在等待期间，会继续推进剩余章节的教学，同时保持日常练习与知识巩固，为后续期末复习做好铺垫。"
范例要点：把每个零散信息点都展开成完整正式的表述；"时间未定"要写出它对后续安排的影响以及等待期间的应对；"掌握情况不错"要补一句具体支撑；润色后篇幅明显长于原文是正常的、期望的，不要压缩回去。

【严格约束】
1. 原文中的数字、百分比、时间、课程名、章节名、专业术语必须原样保留，一个都不能删改。
2. 不得编造原文没有的具体事实、数字、日期、人名、课程名或知识点；但基于原文已有信息（如"还有一章未讲完""考试时间未定"）推导出的后续安排、复习节奏、等待期间的应对措施，属于合理展开，应当写出来，不算编造。
3. 原文提到的全部要点（课程进度、掌握情况、正确率、考试时间、后续安排等）都要覆盖，不能遗漏。
4. 不要 Markdown 符号、不要 ** 加粗标记、不要 HTML 标签、不要表格或分点编号列表。

【结构】
保持 title / body 块结构；原文只有 body 时只输出一个 body，不要新增 title 块或小标题。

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
