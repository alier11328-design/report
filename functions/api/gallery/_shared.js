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

// 同一所学校 / 同一个专业常被存成几种写法：「悉尼大学」与「悉尼大学（The University of Sydney）」。
// 这里把括号里的补充说明（中英文括号都算）去掉，得到「核心词」：
// 筛选项按核心词分组合并，筛选时也用核心词比对，两种写法都能命中同一批图。
// 括号允许左右混写（「Statistics(统计学）」这种手抖写法很常见），所以左右括号分开判断。
const BRACKET_RES = [
    /[（(][^（()）]*[）)]/g,
    /[【\[][^【\[\]】]*[】\]]/g,
    /[〔〖][^〔〖〕〗]*[〕〗]/g,
    // 只有左括号、后面一直没闭合的补充说明（如「悉尼大学（The University of Sydney」）也算
    /[（(【\[〔〖][^（()）】\[\]〕〗]*$/g
];

export function coreFacetText(value) {
    let text = String(value == null ? '' : value);
    for (const re of BRACKET_RES) text = text.replace(re, ' ');
    return text.replace(/\s+/g, ' ').trim();
}

// 分组 / 比对用的 key：核心词小写（核心词为空时退回原值，避免把「（仅括号）」这类值合并成空）
export function facetKey(value) {
    const core = coreFacetText(value);
    const base = core || String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
    return base.toLowerCase();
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
