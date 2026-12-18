// Cloudflare Pages Functions - 周期反馈「学生表现 + 讲师反馈」识别
// 模型优先级：DASHSCOPE_MODEL_FEEDBACK（只作用于本接口）> DASHSCOPE_MODEL（全局）> 默认值
const BASE_URL = 'https://ark.cn-beijing.volces.com/api/plan/v3';
const MODEL = 'doubao-seed-2-0-mini';

const JSON_ONLY_SYSTEM_PROMPT = [
    '你是一个用于教辅报告生成的后端 AI 助手。',
    '你的任务是根据输入材料输出严格合法的 JSON。',
    '不要输出 Markdown、不要输出代码块、不要输出解释性文字。',
    '如果信息不足，数字字段填 0 或留空字符串，数组留空，但不要编造具体分数、日期、次数或事实。',
    '材料中已经提供的信息必须充分利用，不要用空泛套话代替具体内容。',
    '材料里重复出现的信息（例如每节课都一样的套话）只取一次，其余篇幅留给真正有差异的具体观察。',
    '输出字段必须和用户要求的 JSON 结构一致。',
    '如果提示词里给了参考样例，样例只用于示范写法和口吻，禁止把样例中的具体内容复制进输出。'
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
    const model = env.DASHSCOPE_MODEL_FEEDBACK || env.DASHSCOPE_MODEL || MODEL;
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
    images.slice(0, 16).forEach(url => {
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

function numOrZero(v) {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : 0;
}

export async function onRequestPost(context) {
    const { request, env } = context;
    try {
        const body = await request.json();
        const images = Array.isArray(body.images) ? body.images : [];
        const textBlocks = Array.isArray(body.textBlocks) ? body.textBlocks : [];

        if (!images.length && !textBlocks.length) {
            return createResponse({ error: '请先上传学生表现/讲师反馈的截图或文档' }, 400);
        }

        // mode=extract 只做学生表现识别（不生成讲师反馈）；mode=feedback 生成讲师反馈正文。
        // 默认 feedback，兼容旧调用方。
        const mode = body.mode === 'extract' ? 'extract' : 'feedback';

        const extractPart = `
【学生表现识别】材料通常是一份多页的「课堂反馈」，每页对应一节课。请逐页阅读，找到每页里的「学生学习情况反馈」区块（含"课堂出勤""课程当前掌握程度""本节课是否有作业""上节课作业完成情况""上节课作业正确率"等字段），汇总出三项结构化数据：

1. 作业完成情况 homework：
   - "上节课作业完成情况"字段的值常见为"已完成""未完成""良好"等。
   - completed = 状态为"已完成"/"完成"/"良好"的课次数；"未完成"不计入 completed。
   - total = 明确记录了作业完成情况的课次总数（即"上节课作业完成情况"字段有值的页数；若某页写"本节课是否有作业=否"，该页不计入）。
   - 例：14 页里有 6 页写"已完成"、2 页写"未完成"，其余页该字段为空，则 completed=6, total=8。
   - 找不到任何"上节课作业完成情况"记录时填 completed=0, total=0，不要用"本节课是否有作业"代替，也不要猜测。

2. 作业平均正确率 accuracy：
   - 把所有页面里"上节课作业正确率"字段出现的百分比数字取算术平均，四舍五入成整数（0-100，不带 % 号）。
   - 例：出现的正确率有 80%、90%、85%，则 accuracy=85。
   - 一个百分比都没出现时填 0，不要根据"良好/不错"等文字推测。

3. 课堂出勤 attendance：
   - 逐页核对"课堂出勤"字段。只要材料里写的都是"正常"/"按时出勤"，就必须 normal=true、detail 留空——不要把示例或想象中的异常写进去。
   - 只有当某一页的"课堂出勤"字段原文确实出现"迟到""旷课""缺勤""请假""临时改约"等字样时，才 normal=false，并把原文出现的异常如实写进 detail。
   - 严禁根据课程掌握程度、作业完成情况推测出勤异常；材料没写异常就等于出勤正常。

4. 逐课记录 lessonRecords：
   - 逐页阅读，每一页对应一节课。按页面从上到下的顺序，每一页输出一项，一页都不能跳过、不能合并。
   - 每项都是原始字段的如实转录，不要做任何推断或换算：
     - lesson："课次"字段的数字（如"2"），没有就留空字符串。
     - date："课堂时间"字段里的日期（如"2026-08-11"），没有就留空字符串。
     - hasHomework："本节课是否有作业"字段的原文（常见"是"/"否"），空就留空字符串。
     - prevHomework："上节课作业完成情况"字段的原文（常见"已完成"/"未完成"/"良好"/"良好"等），空就留空字符串。
     - attendance："课堂出勤"字段的原文（常见"正常"，或"有旷课现象"等），空就留空字符串。
   - 例：第 3 页写"课次：3、课堂时间 2026-08-11、本节课是否有作业 是、上节课作业完成情况 未完成、课堂出勤 正常"，则输出 {"lesson":"3","date":"2026-08-11","hasHomework":"是","prevHomework":"未完成","attendance":"正常"}。
   - 注意："上节课作业完成情况"描述的是上一次课的作业，原样填进 prevHomework 即可，不要挪到别的位置、也不要替它判断是哪一节课。

【输出要求】当前模式只输出学生表现，禁止生成讲师反馈正文，feedbackBlocks 必须为空数组 []。`;

        const feedbackPart = `
【讲师反馈生成】针对这名学生写一段综合性的讲师反馈正文。把平时课堂表现、当前辅导进度、课程掌握情况、后续学习建议融合成连贯内容，不要出现这四个小标题。用 feedbackBlocks 数组表示，元素为 { "type": "title"|"body", "text": "..." }：
- type="title" 表示小标题（如"课堂与进度""掌握情况""学习建议"），可写 1-3 个，也可不写；
- type="body" 表示正文段落，每个 body 约 100-220 字。
整体按 title 后跟 body、再 title 再 body 的顺序排列。

讲师反馈写作要求：
1. 只依据我提供的文档，不编造、不补充外部信息。
2. 合并多份文档信息，按时间/课程顺序归纳，不要逐节课罗列。
3. 语言正式、客观、具体，像辅导老师写给家长/学生的阶段反馈。
4. 课程名、章节名、专业术语保留原文，必要时中英对照。
5. 正文用连贯段落，不用表格、不用分点列表、不要写 Markdown 符号。
6. 同一评价点全篇只说一次："积极互动""主动回答问题""及时回应提问""参与讨论""能跟上课堂节奏"说的是同一件事，选一个说法出现一次即可，不要并列成排比。
7. 不要用空泛结论："……到位"（理解到位/掌握到位/基本到位）、"各类/各个/部分/多种"、"记忆模糊"、"符合……要求"都不许用；要写成"在哪个知识点上、表现如何"。
8. 每个动作都要点名：练习、案例、预习内容必须写出具体名称，不许写"后续新知识""相关内容""加强练习"，也不许发明文档里没有的时间安排、频次、题量。
9. 程度副词（全程、始终、一直、整个周期、每节课都）全篇合计最多用一次。
10. 每个 body 段落 100-220 字，超过 240 字不合格，删次要信息而不是硬塞知识点。
11. 讲师反馈内容要基于下面这份已识别好的学生表现数据（homework/accuracy/attendance），不要重新去数次数；材料里每节课重复的套话只取一次。`;

        const taskPrompt = mode === 'extract' ? extractPart : extractPart + feedbackPart;

        const prompt = `
你是一名课程辅导总结助手。请阅读我提供的全部学习相关文档（课堂反馈、作业批改记录、出勤记录、教学记录、聊天记录等），针对同一名学生、同一门课程，完成下面的任务。${taskPrompt}

当前表单上下文（课程名称、学生、讲师、课时等）：
${JSON.stringify(body.context || {}, null, 2)}

${mode === 'extract' ? '已识别的学生表现数据（仅供你校验，不要改动）' : '已识别的学生表现数据（写反馈时直接使用，不要重新统计）'}：
${JSON.stringify(body.performance || {}, null, 2)}

最终只输出下面这个 JSON，字段名固定：
{
  "homework": { "completed": 0, "total": 0 },
  "accuracy": 0,
  "attendance": { "normal": true, "detail": "" },
  "lessonRecords": [ { "lesson": "", "date": "", "hasHomework": "", "prevHomework": "", "attendance": "" } ],
  "feedbackBlocks": [ { "type": "title", "text": "" }, { "type": "body", "text": "" } ]
}
学生表现三项和 lessonRecords 在任何模式下都要输出；feedbackBlocks 在 extract 模式下必须为空数组 []，在 feedback 模式下按讲师反馈写作要求填写。
字段值里不要写 Markdown、不要写 ** 加粗符号。`;

        const result = await callAI({ prompt, images, textBlocks }, env);
        const hw = result.homework && typeof result.homework === 'object' ? result.homework : {};
        const att = result.attendance && typeof result.attendance === 'object' ? result.attendance : {};
        const blocks = Array.isArray(result.feedbackBlocks) ? result.feedbackBlocks
            .filter(b => b && (b.type === 'title' || b.type === 'body') && b.text)
            .map(b => ({ type: b.type, text: String(b.text) })) : [];
        const lessons = Array.isArray(result.lessonRecords) ? result.lessonRecords
            .filter(r => r && typeof r === 'object')
            .map(r => ({
                lesson: typeof r.lesson === 'string' ? r.lesson : (r.lesson != null ? String(r.lesson) : ''),
                date: typeof r.date === 'string' ? r.date : (r.date != null ? String(r.date) : ''),
                hasHomework: typeof r.hasHomework === 'string' ? r.hasHomework : '',
                prevHomework: typeof r.prevHomework === 'string' ? r.prevHomework : '',
                attendance: typeof r.attendance === 'string' ? r.attendance : ''
            })) : [];

        return createResponse({
            data: {
                homework: { completed: numOrZero(hw.completed), total: numOrZero(hw.total) },
                accuracy: numOrZero(result.accuracy),
                attendance: { normal: att.normal !== false, detail: typeof att.detail === 'string' ? att.detail : '' },
                lessonRecords: lessons,
                feedbackBlocks: blocks
            }
        });
    } catch (error) {
        return createResponse({ error: error.message || 'AI 识别失败' }, 500);
    }
}

export async function onRequestOptions() {
    return createResponse({ ok: true });
}
