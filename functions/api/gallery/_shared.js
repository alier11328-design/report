/**
 * 成品图库公共工具
 *
 * 存储策略：优先 R2（env.GALLERY_BUCKET），没有绑定时退回 D1 的 data BLOB 列。
 * 两套存储对上层接口完全透明，绑定 R2 后无需改任何调用代码。
 */

export const BUCKET_BINDING = 'GALLERY_BUCKET';
export const DB_BINDING = 'DB';

// D1 免费版单库上限 500MB（账户总量 5GB，但单个库只有 500MB）。
// 存 R2 之后 capacityBytes 返回 null，前端不再显示容量条。
export const D1_CAPACITY_BYTES = 500 * 1024 * 1024;

// 单张上限。客户端会把海报压到 400KB 以内再上传，这里留 100KB 余量做兜底，
// 防止有人绕过前端直接打接口把库塞满。
export const MAX_IMAGE_BYTES = 500 * 1024;
// 防滥用：同一 IP 每小时最多存这么多张
export const RATE_LIMIT_PER_HOUR = 20;
export const RATE_WINDOW_MS = 60 * 60 * 1000;

export const ALLOWED_MIME = {
    'image/webp': 'webp',
    'image/png': 'png',
    'image/jpeg': 'jpg'
};

// 元数据字段白名单：列名 → 最大长度
export const META_FIELDS = {
    product_type: 40,
    material_type: 40,
    country: 40,
    school: 60,
    major: 60,
    course_code: 40,
    teacher: 60,
    course_name: 80
};

export const SCHEMA_SQL = [
    `CREATE TABLE IF NOT EXISTS gallery (
        id TEXT PRIMARY KEY,
        object_key TEXT,
        mime TEXT NOT NULL DEFAULT 'image/webp',
        bytes INTEGER NOT NULL,
        width INTEGER NOT NULL,
        height INTEGER NOT NULL,
        product_type TEXT,
        material_type TEXT,
        country TEXT,
        school TEXT,
        major TEXT,
        course_code TEXT,
        teacher TEXT,
        course_name TEXT,
        data BLOB,
        created_at INTEGER NOT NULL,
        ip_hash TEXT,
        status TEXT NOT NULL DEFAULT 'public'
    )`,
    `CREATE INDEX IF NOT EXISTS idx_gallery_feed ON gallery(created_at DESC, id DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_gallery_product ON gallery(product_type)`,
    `CREATE INDEX IF NOT EXISTS idx_gallery_material ON gallery(material_type)`,
    `CREATE INDEX IF NOT EXISTS idx_gallery_teacher ON gallery(teacher)`,
    `CREATE INDEX IF NOT EXISTS idx_gallery_school ON gallery(school)`,
    `CREATE INDEX IF NOT EXISTS idx_gallery_ip ON gallery(ip_hash, created_at)`
];

// 每个 isolate 只做一次建表检查。用 Promise 缓存而不是布尔值：
// 页面打开时 list 和 facets 会同时打进来，布尔值会让两边都跑一遍 DDL，
// 并发 DDL 在 D1 上会互相排队甚至报错。
// 先查 sqlite_master，表已经存在就跳过（正常情况只花 1 行读，不写）。
let schemaPromise = null;

export async function ensureSchema(env) {
    if (!env[DB_BINDING]) return;
    if (!schemaPromise) {
        schemaPromise = (async () => {
            const table = await env[DB_BINDING]
                .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'gallery'")
                .first();
            if (table) return;
            for (const sql of SCHEMA_SQL) {
                await env[DB_BINDING].prepare(sql).run();
            }
        })().catch(error => {
            // 建表失败不阻塞业务（表通常早就建好了），下次请求再试
            schemaPromise = null;
            console.warn('[gallery] 建表检查失败', error?.message);
        });
    }
    return schemaPromise;
}

export function json(data, status = 200, headers = {}) {
    return new Response(JSON.stringify(data), {
        status,
        headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            ...headers
        }
    });
}

export function fail(message, status = 400, extra = {}) {
    return json({ ok: false, error: message, ...extra }, status);
}

// 去掉控制字符与首尾空白，按列长度截断；空串统一存成空字符串，方便 SQL 里用 <> '' 过滤
export function cleanMeta(input) {
    const out = {};
    for (const [key, max] of Object.entries(META_FIELDS)) {
        const raw = input && typeof input === 'object' ? input[key] : '';
        out[key] = String(raw == null ? '' : raw)
            .replace(/[\p{Cc}\p{Cf}]+/gu, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, max);
    }
    return out;
}

export async function hashIp(request) {
    const ip = request.headers.get('CF-Connecting-IP')
        || request.headers.get('x-forwarded-for')
        || 'unknown';
    const data = new TextEncoder().encode(ip);
    const digest = await crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(digest))
        .slice(0, 8)
        .map(byte => byte.toString(16).padStart(2, '0'))
        .join('');
}

// 同一所学校 / 同一个专业常被存成好几种写法，实际数据里主要是三类：
//   ① 「悉尼大学」与「悉尼大学（The University of Sydney）」——括号里补英文
//   ② 「伯明翰大学」与「伯明翰大学University of Birmingham」——中文名后直接粘英文
//   ③ 「伦敦大学学院」与「UCL伦敦大学学院」——英文缩写粘在中文名前面
// ① 去掉括号内容就能归一；②③ 得把非中文的外壳去掉、只留中文主体。
// 所以每个值给两个 key：括号外的完整核心词（保住 Data Science 这类纯英文名）、
// 以及只含汉字的中文主体（把中英混写并到中文名上）。任一 key 相同就算同一个值。
// 括号允许左右混写（「Statistics(统计学）」这种手抖写法很常见），所以左右括号分开判断。
const BRACKET_RES = [
    /[（(][^（()）]*[）)]/g,
    /[【\[][^【\[\]】]*[】\]]/g,
    /[〔〖][^〔〖〕〗]*[〕〗]/g,
    // 只有左括号、后面一直没闭合的补充说明（如「悉尼大学（The University of Sydney」）也算
    /[（(【\[〔〖][^（()）】\[\]〕〗]*$/g
];

// 汉字 + 日文假名 + 韩文谚文，够覆盖实际会出现的写法
const CJK_CHARS = /[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g;

export function coreFacetText(value) {
    let text = String(value == null ? '' : value);
    for (const re of BRACKET_RES) text = text.replace(re, ' ');
    return text.replace(/\s+/g, ' ').trim();
}

// 整串里的中文主体（含括号里的中文）；一个中文都没有时返回 ''
export function cjkFacetText(value) {
    const hits = String(value == null ? '' : value).match(CJK_CHARS);
    return hits ? hits.join('') : '';
}

// 分组 / 比对用的 key 列表。第一个永远是「核心词」，筛选接口按它做 LIKE；
// 中文主体 key 只在有中文时才有，用来把中英混写合并到一起。
export function facetKeys(value) {
    const raw = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
    const core = coreFacetText(raw) || raw;
    const keys = [core.toLowerCase()];
    const cjk = cjkFacetText(raw);
    if (cjk && cjk.toLowerCase() !== keys[0]) keys.push(cjk.toLowerCase());
    return keys;
}

export function facetKey(value) {
    return facetKeys(value)[0];
}

// 「澳洲 / 澳大利亚」「香港 / 中国香港」这类不是写法差异、而是同一个地方的两种叫法，
// 靠括号 / 中英混写规则合不了，只能显式列一张同义词表（只用于国家地区这一个维度）。
// 键统一成小写去空格后的写法，值是展示用的标准名。
const COUNTRY_CANON = [
    ['澳大利亚', ['澳大利亚', '澳洲', 'australia', 'aus']],
    ['新西兰', ['新西兰', 'newzealand', 'nz']],
    ['中国香港', ['中国香港', '香港', 'hongkong', 'hk']],
    ['中国澳门', ['中国澳门', '澳门', 'macau', 'macao']],
    ['中国台湾', ['中国台湾', '台湾', 'taiwan']],
    ['英国', ['英国', 'uk', 'unitedkingdom', 'england', 'britain']],
    ['美国', ['美国', 'usa', 'us', 'unitedstates', 'america']],
    ['加拿大', ['加拿大', 'canada']],
    ['新加坡', ['新加坡', 'singapore']],
    ['爱尔兰', ['爱尔兰', 'ireland']],
    ['荷兰', ['荷兰', 'netherlands', 'holland']],
    ['德国', ['德国', 'germany']],
    ['法国', ['法国', 'france']],
    ['日本', ['日本', 'japan']],
    ['韩国', ['韩国', 'korea', 'southkorea']],
    ['马来西亚', ['马来西亚', 'malaysia']]
];

const COUNTRY_LOOKUP = new Map();
for (const [canonical, aliases] of COUNTRY_CANON) {
    for (const alias of aliases) COUNTRY_LOOKUP.set(alias, canonical);
}

function countryKey(value) {
    return String(value == null ? '' : value).toLowerCase().replace(/[\s·.\-_()（）]/g, '');
}

// 归到标准名；词表里没有的原样返回（不认识的写法不会被硬改）
export function canonicalCountry(value) {
    const raw = String(value == null ? '' : value).trim();
    return COUNTRY_LOOKUP.get(countryKey(raw)) || raw;
}

// 查一个国家地区时该同时匹配哪些写法（点「澳大利亚」也要能出存成「澳洲」的图）
export function countryAliases(value) {
    const raw = String(value == null ? '' : value).trim();
    const canonical = canonicalCountry(raw);
    const found = COUNTRY_CANON.find(([name]) => name === canonical);
    const list = found ? [canonical, ...found[1]] : [raw];
    return [...new Set(list.map(item => item.trim()).filter(Boolean))];
}

// 只认真实的图片文件头，避免把任意文件当图片塞进库
export function sniffImageMime(bytes) {
    if (!bytes || bytes.length < 12) return '';
    const b = bytes;
    // RIFF....WEBP
    if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46
        && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) {
        return 'image/webp';
    }
    if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
    if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
    return '';
}

export function publicUrl(id, download = false) {
    return `/api/gallery/file/${id}${download ? '?download=1' : ''}`;
}

export function toItem(row) {
    return {
        id: row.id,
        width: row.width,
        height: row.height,
        bytes: row.bytes,
        productType: row.product_type || '',
        materialType: row.material_type || '',
        country: row.country || '',
        school: row.school || '',
        major: row.major || '',
        courseCode: row.course_code || '',
        teacher: row.teacher || '',
        courseName: row.course_name || '',
        createdAt: row.created_at,
        url: publicUrl(row.id),
        downloadUrl: publicUrl(row.id, true)
    };
}
