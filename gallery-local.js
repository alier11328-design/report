/**
 * 本地开发用的成品图库实现
 *
 * 线上跑的是 functions/api/gallery/*（Cloudflare D1 + 可选 R2）。
 * 本地没有 D1，这里用「索引 JSON + 图片文件」模拟等价行为，
 * 接口路径、参数、返回结构、错误码都保持一致，方便本地完整调试。
 *
 * 数据落在 .gallery-data/，已在 .gitignore 中忽略。
 */
import fs from 'node:fs';
import path from 'node:path';
import multer from 'multer';
import crypto from 'node:crypto';

const MAX_IMAGE_BYTES = 500 * 1024;
// 本地默认按线上的 500MB 模拟；用 GALLERY_CAPACITY_BYTES 可以调小，方便测「库满了」的表现
const D1_CAPACITY_BYTES = Number(process.env.GALLERY_CAPACITY_BYTES) || 500 * 1024 * 1024;
const RATE_LIMIT_PER_HOUR = 20;
const RATE_WINDOW_MS = 60 * 60 * 1000;
const MAX_SIDE = 4000;
const MIN_SIDE = 200;

// 容量提示用：不到 1MB 时显示 KB
function formatSize(bytes) {
    const n = Math.max(0, Number(bytes) || 0);
    return n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)}MB` : `${Math.round(n / 1024)}KB`;
}

// 同一所学校 / 同一个专业常被存成好几种写法，实际数据里主要是三类：
//   ① 「悉尼大学」与「悉尼大学（The University of Sydney）」——括号里补英文
//   ② 「伯明翰大学」与「伯明翰大学University of Birmingham」——中文名后直接粘英文
//   ③ 「伦敦大学学院」与「UCL伦敦大学学院」——英文缩写粘在中文名前面
// 与线上 functions/api/gallery/_shared.js 的规则保持一致：每个值给两个 key
// （括号外的完整核心词 / 只含汉字的中文主体），任一 key 相同就算同一个值。
// 左右括号允许混写（「Statistics(统计学）」这种手抖写法很常见）。
const BRACKET_RES = [
    /[（(][^（()）]*[）)]/g,
    /[【\[][^【\[\]】]*[】\]]/g,
    /[〔〖][^〔〖〕〗]*[〕〗]/g,
    /[（(【\[〔〖][^（()）】\[\]〕〗]*$/g
];

// 汉字 + 日文假名 + 韩文谚文
const CJK_CHARS = /[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g;

function coreFacetText(value) {
    let text = String(value == null ? '' : value);
    for (const re of BRACKET_RES) text = text.replace(re, ' ');
    return text.replace(/\s+/g, ' ').trim();
}

function cjkFacetText(value) {
    const hits = String(value == null ? '' : value).match(CJK_CHARS);
    return hits ? hits.join('') : '';
}

function facetKeys(value) {
    const raw = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
    const core = coreFacetText(raw) || raw;
    const keys = [core.toLowerCase()];
    const cjk = cjkFacetText(raw);
    if (cjk && cjk.toLowerCase() !== keys[0]) keys.push(cjk.toLowerCase());
    return keys;
}

// 「澳洲 / 澳大利亚」「香港 / 中国香港」这类同义叫法，靠括号 / 中英混写规则合不了，
// 与线上 _shared.js 用同一张同义词表（只用于国家地区这一维度）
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

function canonicalCountry(value) {
    const raw = String(value == null ? '' : value).trim();
    return COUNTRY_LOOKUP.get(countryKey(raw)) || raw;
}

function countryAliases(value) {
    const raw = String(value == null ? '' : value).trim();
    const canonical = canonicalCountry(raw);
    const found = COUNTRY_CANON.find(([name]) => name === canonical);
    const list = found ? [canonical, ...found[1]] : [raw];
    return [...new Set(list.map(item => item.trim()).filter(Boolean))];
}

// 合并后这一组该叫什么名字：必须是组内每个写法的原文子串（筛选按 LIKE 原文匹配，
// 名字不是子串就会漏图），满足条件后取最长的；一个都不满足时退回最多的写法。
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

// 把同一实体的多个写法合并成一个选项（并查集：任一 key 相同即同一组），次数累加。
// useCjk = false 时只用完整核心词（老师名是「英文名.中文名」，英文部分是区分同名者的关键）
function mergeFacetRows(rows, useCjk = true) {
    const entries = [];
    for (const row of rows) {
        const value = String(row?.value || '').trim();
        if (!value) continue;
        const keys = facetKeys(value);
        entries.push({ value, count: Number(row?.count ?? row?.c) || 0, keys: useCjk ? keys : keys.slice(0, 1) });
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

const META_FIELDS = {
    product_type: 40,
    material_type: 40,
    country: 40,
    school: 60,
    major: 60,
    course_code: 40,
    teacher: 60,
    course_name: 80
};

function cleanMeta(input) {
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

function sniffImageMime(buffer) {
    if (!buffer || buffer.length < 12) return '';
    if (buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46
        && buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50) return 'image/webp';
    if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'image/png';
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
    return '';
}

const EXT = { 'image/webp': 'webp', 'image/png': 'png', 'image/jpeg': 'jpg' };

export function registerGalleryRoutes(app, rootDir) {
    const DATA_DIR = path.join(rootDir, '.gallery-data');
    const IMAGE_DIR = path.join(DATA_DIR, 'images');
    const INDEX_FILE = path.join(DATA_DIR, 'index.json');
    fs.mkdirSync(IMAGE_DIR, { recursive: true });

    let cache = null;
    let cacheMtime = 0;
    const load = () => {
        // 跟着文件修改时间走：手工改过 index.json 也会立即生效，不用重启服务
        let mtime = 0;
        try { mtime = fs.statSync(INDEX_FILE).mtimeMs; } catch { mtime = 0; }
        if (cache && mtime === cacheMtime) return cache;
        try {
            cache = JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8'));
            if (!Array.isArray(cache)) cache = [];
        } catch {
            cache = [];
        }
        cacheMtime = mtime;
        return cache;
    };
    const persist = () => {
        const tmp = `${INDEX_FILE}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(load(), null, 0));
        fs.renameSync(tmp, INDEX_FILE);
    };

    const galleryUpload = multer({
        storage: multer.memoryStorage(),
        // 留出 2 倍空间，让超限的文件能走到下面的体积检查，
        // 由我们自己返回「超过多少 KB」的中文提示，而不是 multer 的英文报错
        limits: { fileSize: MAX_IMAGE_BYTES * 2, files: 1 }
    });

    const item = row => ({
        id: row.id,
        width: row.width,
        height: row.height,
        bytes: row.bytes,
        productType: row.product_type,
        materialType: row.material_type,
        country: row.country,
        school: row.school,
        major: row.major,
        courseCode: row.course_code,
        teacher: row.teacher,
        courseName: row.course_name,
        createdAt: row.created_at,
        url: `/api/gallery/file/${row.id}`,
        downloadUrl: `/api/gallery/file/${row.id}?download=1`
    });

    app.post('/api/gallery/upload', galleryUpload.single('file'), (req, res) => {
        try {
            const file = req.file;
            if (!file) return res.status(400).json({ ok: false, error: '没有收到图片文件。' });
            if (file.size > MAX_IMAGE_BYTES) {
                return res.status(413).json({ ok: false, error: `图片超过 ${Math.round(MAX_IMAGE_BYTES / 1024)}KB 上限。` });
            }
            const mime = sniffImageMime(file.buffer);
            if (!mime) return res.status(415).json({ ok: false, error: '只接受 WebP / PNG / JPEG 图片。' });

            let metaRaw = {};
            try { metaRaw = JSON.parse(String(req.body.meta || '{}')); } catch { metaRaw = {}; }
            const meta = cleanMeta(metaRaw);
            const width = Math.round(Number(metaRaw.width) || 0);
            const height = Math.round(Number(metaRaw.height) || 0);
            if (width < MIN_SIDE || width > MAX_SIDE || height < MIN_SIDE || height > MAX_SIDE) {
                return res.status(400).json({ ok: false, error: '图片尺寸不在合理范围内。' });
            }

            const rows = load();
            // 与线上一致：D1 单库 500MB，满了给能看懂的错误而不是一句英文
            const used = rows.reduce((sum, r) => sum + (Number(r.bytes) || 0), 0);
            if (D1_CAPACITY_BYTES - used < file.size) {
                return res.status(507).json({
                    ok: false,
                    error: `图库空间不足：已用 ${formatSize(used)} / ${formatSize(D1_CAPACITY_BYTES)}，`
                        + `剩余 ${formatSize(Math.max(0, D1_CAPACITY_BYTES - used))}，`
                        + `放不下这张 ${formatSize(file.size)} 的图。`
                        + '请先删掉一些旧图，或开通 R2 对象存储扩容。'
                });
            }
            const since = Date.now() - RATE_WINDOW_MS;
            const ip = req.ip || 'local';
            const recent = rows.filter(r => r.ip === ip && r.created_at > since).length;
            if (recent >= RATE_LIMIT_PER_HOUR) {
                return res.status(429).json({ ok: false, error: `一小时内最多存 ${RATE_LIMIT_PER_HOUR} 张，请稍后再试。` });
            }

            const id = crypto.randomUUID();
            const ext = EXT[mime];
            fs.writeFileSync(path.join(IMAGE_DIR, `${id}.${ext}`), file.buffer);

            const row = {
                id,
                mime,
                ext,
                bytes: file.size,
                width,
                height,
                ...meta,
                created_at: Date.now(),
                ip
            };
            rows.push(row);
            persist();
            res.status(201).json({ ok: true, item: item(row), remaining: RATE_LIMIT_PER_HOUR - recent - 1 });
        } catch (error) {
            console.error('[local gallery upload]', error);
            res.status(500).json({ ok: false, error: `保存失败：${error.message}` });
        }
    });

    app.get('/api/gallery/list', (req, res) => {
        try {
            const q = req.query;
            const limit = Math.min(60, Math.max(1, Number(q.limit) || 24));
            let rows = load().slice().sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? 1 : -1));

            const text = key => String(q[key] || '').trim();
            const product = text('product');
            const material = text('material');
            if (product) rows = rows.filter(r => r.product_type === product);
            if (material) rows = rows.filter(r => r.material_type === material);

            const fuzzy = ['country', 'school', 'major', 'teacher', 'course'];
            for (const key of fuzzy) {
                const text = String(q[key] || '').trim();
                if (!text) continue;
                const column = key === 'course' ? 'course_name' : key;
                // 查询词按筛选项同一套规则拆成 1~2 个 key（完整核心词 / 中文主体），任一命中即算：
                // 搜「悉尼大学」能命中带英文括号的写法，贴带英文缩写的全名也能命中只写中文的那些图。
                // 国家地区额外带上同义写法；老师只用完整核心词（英文名是区分同名者的关键）
                let keys;
                if (key === 'country') keys = countryAliases(text).map(item => item.toLowerCase());
                else if (key === 'teacher') keys = [facetKeys(text)[0]].filter(Boolean);
                else keys = facetKeys(text).filter(Boolean);
                if (!keys.length) continue;
                rows = rows.filter(r => {
                    const cell = String(r[column] || '').toLowerCase();
                    return keys.some(needle => cell.includes(needle));
                });
            }
            const code = String(q.code || '').trim().toLowerCase();
            if (code) rows = rows.filter(r => String(r.course_code || '').toLowerCase().includes(code));

            let start = 0;
            const cursor = String(q.cursor || '');
            const match = /^(\d+)_(.+)$/.exec(cursor);
            if (match) {
                const createdAt = Number(match[1]);
                const id = match[2];
                const index = rows.findIndex(r => r.created_at === createdAt && r.id === id);
                start = index >= 0 ? index + 1 : 0;
            }

            const page = rows.slice(start, start + limit);
            const hasMore = rows.length > start + limit;
            const last = page[page.length - 1];
            res.json({
                ok: true,
                items: page.map(item),
                hasMore,
                nextCursor: hasMore && last ? `${last.created_at}_${last.id}` : ''
            });
        } catch (error) {
            console.error('[local gallery list]', error);
            res.status(500).json({ ok: false, error: `读取图库失败：${error.message}` });
        }
    });

    app.get('/api/gallery/facets', (_req, res) => {
        try {
            const rows = load();
            const bucket = (key, canonicalize, useCjk = true) => {
                const map = new Map();
                for (const row of rows) {
                    // 国家地区先归到标准名（澳洲 → 澳大利亚），再走写法合并
                    const value = canonicalize ? canonicalize(row[key]) : row[key];
                    if (!value) continue;
                    map.set(value, (map.get(value) || 0) + 1);
                }
                // 与线上 facets 一致：先把同义写法（带 / 不带英文括号、中英混写）合并再排序
                return mergeFacetRows([...map.entries()].map(([value, count]) => ({ value, count })), useCjk);
            };
            res.json({
                ok: true,
                total: rows.length,
                // 与线上 facet 返回保持一致：D1 单库上限 500MB
                usedBytes: rows.reduce((sum, r) => sum + (r.bytes || 0), 0),
                capacityBytes: D1_CAPACITY_BYTES,
                product: bucket('product_type', null, false),
                material: bucket('material_type', null, false),
                teacher: bucket('teacher', null, false).slice(0, 100),
                school: bucket('school').slice(0, 100),
                major: bucket('major').slice(0, 100),
                country: bucket('country', canonicalCountry)
            });
        } catch (error) {
            console.error('[local gallery facets]', error);
            res.status(500).json({ ok: false, error: `读取筛选项失败：${error.message}` });
        }
    });

    app.delete('/api/gallery/file/:id', (req, res) => {
        try {
            const rows = load();
            const index = rows.findIndex(r => r.id === req.params.id);
            if (index < 0) return res.status(404).json({ ok: false, error: '这张图不存在，可能已经删掉了。' });
            const [row] = rows.splice(index, 1);
            persist();
            try { fs.unlinkSync(path.join(IMAGE_DIR, `${row.id}.${row.ext}`)); } catch {}
            res.json({ ok: true, id: row.id });
        } catch (error) {
            console.error('[local gallery delete]', error);
            res.status(500).json({ ok: false, error: `删除失败：${error.message}` });
        }
    });

    app.get('/api/gallery/file/:id', (req, res) => {
        try {
            const row = load().find(r => r.id === req.params.id);
            if (!row) return res.status(404).json({ ok: false, error: '这张图不存在或已被移除。' });
            const filePath = path.join(IMAGE_DIR, `${row.id}.${row.ext}`);
            if (!fs.existsSync(filePath)) return res.status(404).json({ ok: false, error: '图片文件已丢失。' });

            res.setHeader('Content-Type', row.mime);
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
            res.setHeader('ETag', `"${row.id}"`);
            res.setHeader('X-Content-Type-Options', 'nosniff');
            if (req.query.download === '1') {
                const base = [row.product_type, row.course_name || row.course_code]
                    .filter(Boolean).join('_').replace(/[\\/:*?"<>|\s]+/g, '-').slice(0, 48) || '万能班长成品图';
                const filename = `${base}.${row.ext}`;
                res.setHeader('Content-Disposition',
                    `attachment; filename="poster.${row.ext}"; filename*=UTF-8''${encodeURIComponent(filename)}`);
            }
            fs.createReadStream(filePath).pipe(res);
        } catch (error) {
            console.error('[local gallery file]', error);
            res.status(500).json({ ok: false, error: `读取图片失败：${error.message}` });
        }
    });
}
