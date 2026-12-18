// Cloudflare Pages Functions - 周期反馈内容
// 模型优先级：DASHSCOPE_MODEL_FEEDBACK（只作用于本接口）> DASHSCOPE_MODEL（全局）> 默认值
// 评语是最吃模型能力的接口，可单独升级到 doubao-seed-2-0-pro；代价是耗时约 6.7 倍、成本约 5 倍。
const BASE_URL = 'https://ark.cn-beijing.volces.com/api/plan/v3';
const MODEL = 'doubao-seed-2-0-mini';

const JSON_ONLY_SYSTEM_PROMPT = [
    '你是一个用于教辅报告生成的后端 AI 助手。',
    '你的任务是根据输入材料输出严格合法的 JSON。',
    '不要输出 Markdown、不要输出代码块、不要输出解释性文字。',
    '如果信息不足，可以留空字符串、空数组，但不要编造具体分数、日期、课时或事实。',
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
            return createResponse({ error: '请先上传反馈截图或PDF文件' }, 400);
        }

        const prompt = `
你是一名课程辅导总结助手。请阅读我提供的全部学习相关文档（课堂反馈、教学记录、作业批改、聊天记录等），针对同一名学生、同一门课程，生成一份阶段性总结。
最终只输出以下四个板块，顺序和标题必须固定，不要添加前言、结语、解释或额外标题：

**平时课堂表现**
用一段话总结：多次课的互动是否稳定、是否主动回答提问、能否跟着推导、对旧知识/复习内容的记忆、课堂节奏适应情况等。

**当前辅导进度**
用一段话总结：已辅导次数/课次、按课程顺序推进到第几周/第几讲、覆盖的核心章节与知识点、是否包含复习串讲、期中/期末时间与备考方向确认情况等。以文档中最后一次课或最新日期为"当前"节点。

**课程掌握情况**
用一段话总结：哪些基础框架和知识点掌握扎实；薄弱环节集中在哪些细节记忆、判断、分录书写、计算、报表编制或刷题不足；结合具体知识点说明。建议按"掌握较好：……；薄弱环节：……"组织。

**后续学习建议**
用一段话给出可执行建议：优先补哪些练习和错题、重点复习哪些章节、需要背诵/记忆什么、如何刷题、预习什么、关注哪些考试通知等。按优先级写。

写作要求：
1. 只依据我提供的文档，不编造、不补充外部信息。
2. 合并多份文档信息，按时间/课程顺序归纳，不要逐节课罗列。
3. 每个板块约 100-220 字。
4. 语言正式、客观、具体，像辅导老师写给家长/学生的阶段反馈。
5. 课程名、章节名、专业术语保留原文，必要时中英对照。
6. 若同一学生姓名/课程名写法不一致，按主要写法统一；若有多名学生或多门课程，按"学生+课程"分别输出四板块。
7. 正文用连贯段落，不用表格、不用分点列表。
8. 文档未体现的信息不要写；信息不足时概括已有内容，不虚构。
9. 请严格保持四个板块，每个板块只写一段话，不要分点，不要表格。

【补充约束（针对"套话、模板腔"）】
10. 同一个评价点全篇只说一次："积极互动""主动回答问题""及时回应提问""参与讨论""能跟上课堂节奏"说的是同一件事，选一个说法出现一次即可，**不要在同一句或同一段里并列成排比**。模板化的整体判断只占开头一句，其余篇幅换成真正有差异的观察——哪次课、哪个知识点、具体什么表现（例如"第三周调整分录能区分 prepayments 与 accruals 的适用场景"）。
11. 不要写空泛结论："……到位"（理解到位/掌握到位/基本到位）、"各类/各个/部分/多种"、"记忆模糊"（未点名是哪些）、"符合/匹配……要求"都不许用。要写成"在哪个知识点上、表现如何"，例如"两种存货系统的核心差异、Inventory error 的影响推导能独立完成"。
12. 每个动作都要点名：练习、案例、预习内容必须写出具体名称（如 Moodle 第 5 周 practice questions、bank reconciliation 额外练习题、第六章剩余的财务报表比率分析），不许写"后续新知识""相关内容""加强练习"；也不许发明文档里没有的时间安排、频次、题量。
13. 程度副词（全程、始终、一直、整个周期、每节课都）四个板块合计最多用一次。
14. 每个板块 100-220 字，超过 240 字不合格，删次要信息而不是硬塞知识点。

【输出形式】
上面四个板块依次对应下面 JSON 的四个字段，请用 JSON 输出（字段名固定为英文，字段值就是各板块的正文）：
{
  "performance": "平时课堂表现的正文",
  "progress": "当前辅导进度的正文",
  "mastery": "课程掌握情况的正文",
  "suggestion": "后续学习建议的正文"
}
字段值内只写一段连贯的话：不要写板块标题、不要写 ** 加粗、不要编号、不要分点、不要换行。

输出前自检，不满足就地改写：
a) 同一评价点是否被换措辞重复了（尤其"平时课堂表现"段开头）；
b) 是否出现"……到位""各类/各个""记忆模糊""符合……要求"这类空话；
c) 是否所有动作都点名了具体对象，没有"后续新知识"这类模糊表述；
d) 是否有板块超过 240 字。

当前表单上下文（课程名称、学生、讲师、课时等；其中 performance/progress/mastery/suggestion 是上一版结果，请忽略，一律以本次文档为准）：
${JSON.stringify(body.context || {}, null, 2)}
`;

        const result = await callAI({ prompt, images, textBlocks }, env);
        return createResponse({
            data: {
                performance: result.performance || '',
                progress: result.progress || '',
                mastery: result.mastery || '',
                suggestion: result.suggestion || ''
            }
        });
    } catch (error) {
        return createResponse({ error: error.message || 'AI 识别失败' }, 500);
    }
}

export async function onRequestOptions() {
    return createResponse({ ok: true });
}
