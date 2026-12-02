/**
 * GET /api/gallery/facets
 * 返回筛选栏要用的候选项（产品类型 / 素材类型 / 老师 / 学校 / 专业 / 国家地区）。
 * 聚合要扫全表，所以结果缓存 60 秒，避免每次打开页面都烧 D1 行读额度。
 *
 * 注意：不能把 6 个 GROUP BY 拼成一条 UNION ALL —— D1 对 compound SELECT 的项数
 * 有上限（会报 too many terms in compound SELECT），必须拆成多条独立查询，
 * 用 batch() 一次发过去（只算一次请求，且 D1 内部串行执行）。
 */
import {
    DB_BINDING, BUCKET_BINDING, D1_CAPACITY_BYTES, ensureSchema, json, fail,
    coreFacetText, cjkFacetText, facetKeys, canonicalCountry
} from './_shared.js';

const KIND_COLUMNS = [
    ['product', 'product_type', false],
    ['material', 'material_type', false],
    // 老师名是「英文名.中文名+老师」，英文部分是区分同一个姓的人的关键，
    // 去掉英文会把「Nimo.张老师」和「Andy.Zhang.张老师」并成一个人，所以不启用中文主体 key
    ['teacher', 'teacher', false],
    ['school', 'school', true],
    ['major', 'major', true],
    ['country', 'country', true]
];

// 单个维度的候选值上限，避免老师/学校太多把下拉撑爆
const MAX_OPTIONS = 100;

/**
 * 合并后这一组该叫什么名字。
 * 硬要求：展示名必须是组内每个写法的原文子串 —— 筛选接口是按 LIKE 原文匹配的，
 * 名字只要有一处不是子串，点这个选项就会漏图。
 * 满足条件后取最长的那个（越长信息越全），同长度取次数多的。
 * 一个都不满足时（如「The University of Sydney」与「悉尼大学」互不为子串）退回最多的写法。
 */
function pickFacetName(members) {
    if (members.length === 1) return members[0].value;
    const lowered = members.map(member => member.value.toLowerCase());
    const candidates = new Map();
    for (const member of members) {
        for (const name of [coreFacetText(member.value), cjkFacetText(member.value)]) {
            if (!name || candidates.has(name)) continue;
            const needle = name.toLowerCase();
            if (!lowered.every(value => value.includes(needle))) continue;
            candidates.set(name, members.reduce(
                (sum, item) => sum + (item.value.toLowerCase().includes(needle) ? item.count : 0), 0
            ));
        }
    }
    const pool = [...candidates.entries()];
    if (!pool.length) {
        return [...members]
            .sort((a, b) => b.count - a.count || a.value.length - b.value.length || a.value.localeCompare(b.value))
            [0].value;
    }
    pool.sort((a, b) => b[0].length - a[0].length || b[1] - a[1] || a[0].localeCompare(b[0]));
    return pool[0][0];
}

/**
 * 把「同一个人 / 同一所学校 / 同一个专业的不同写法」合并成一个选项。
 * 例：悉尼大学(3 张) + 悉尼大学（The University of Sydney）(5 张) → 悉尼大学(8 张)
 *     伯明翰大学(9 张) + 伯明翰大学University of Birmingham(3 张) → 伯明翰大学(12 张)
 * 不同写法之间只要有一个 key 相同（完整核心词 / 中文主体）就归为一组，
 * 所以用并查集：A 和 B 因中文主体相同合并、B 和 C 因完整核心词相同合并时，三者会成一整组。
 * useCjk = false 时只用完整核心词（老师这类「英文名.中文名」的维度必须关掉）。
 */
export function mergeFacetRows(rows, useCjk = true) {
    const entries = [];
    for (const row of rows) {
        const value = String(row?.value || '').trim();
        if (!value) continue;
        const keys = facetKeys(value);
        entries.push({ value, count: Number(row?.c) || 0, keys: useCjk ? keys : keys.slice(0, 1) });
    }
    if (!entries.length) return [];

    const parent = entries.map((_, index) => index);
    const find = index => (parent[index] === index ? index : (parent[index] = find(parent[index])));
    const union = (a, b) => {
        const rootA = find(a);
        const rootB = find(b);
        if (rootA !== rootB) parent[rootB] = rootA;
    };
    const owner = new Map();
    entries.forEach((entry, index) => {
        for (const key of entry.keys) {
            if (owner.has(key)) union(owner.get(key), index);
            else owner.set(key, index);
        }
    });

    const groups = new Map();
    entries.forEach((entry, index) => {
        const root = find(index);
        if (!groups.has(root)) groups.set(root, []);
        groups.get(root).push(entry);
    });

    const out = [];
    for (const members of groups.values()) {
        out.push({
            value: pickFacetName(members),
            count: members.reduce((sum, member) => sum + member.count, 0)
        });
    }
    return out.sort((a, b) => b.count - a.count || a.value.localeCompare(b.value, 'zh-Hans-CN'));
}

export async function onRequestGet(context) {
    const { env } = context;

    try {
        if (!env[DB_BINDING]) return fail('图库数据库尚未绑定。', 503);
        await ensureSchema(env);

        const statements = KIND_COLUMNS.map(([, column]) => env[DB_BINDING].prepare(
            `SELECT ${column} AS value, COUNT(*) AS c FROM gallery WHERE ${column} <> '' GROUP BY ${column}`
        ));
        statements.push(env[DB_BINDING].prepare("SELECT COUNT(*) AS c FROM gallery WHERE status = 'public'"));
        statements.push(env[DB_BINDING].prepare('SELECT SUM(bytes) AS used FROM gallery'));

        const results = await env[DB_BINDING].batch(statements);

        const payload = {
            ok: true,
            total: results[KIND_COLUMNS.length]?.results?.[0]?.c || 0,
            usedBytes: results[KIND_COLUMNS.length + 1]?.results?.[0]?.used || 0,
            // 存 D1 时单库上限 500MB；绑了 R2 就不受这个限制
            capacityBytes: env[BUCKET_BINDING] ? null : D1_CAPACITY_BYTES
        };

        KIND_COLUMNS.forEach(([kind, , useCjk], index) => {
            let rows = results[index]?.results || [];
            if (kind === 'country') {
                // 国家地区先按同义词表归到标准名（澳洲 → 澳大利亚），再走写法合并
                const canonical = new Map();
                for (const row of rows) {
                    const name = canonicalCountry(row.value);
                    if (!name) continue;
                    canonical.set(name, (canonical.get(name) || 0) + (Number(row.c) || 0));
                }
                rows = [...canonical.entries()].map(([value, c]) => ({ value, c }));
            }
            // 先合并同义写法，再排序截断（合并后条数会变少，排序也要跟着重算）
            payload[kind] = mergeFacetRows(rows, useCjk).slice(0, MAX_OPTIONS);
        });

        return json(payload, 200, {
            // 聚合要扫全表，缓存短一点：新老师/新学校一分钟内能出现
            'Cache-Control': 'public, max-age=0, s-maxage=60'
        });
    } catch (error) {
        console.error('[gallery facets]', error);
        return fail(`读取筛选项失败：${error?.message || '请稍后重试'}`, 500);
    }
}
