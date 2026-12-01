// 验证「成品图库」筛选项合并：同一学校 / 专业写成带不带英文括号都算同一个选项，
// 且筛选时两种写法都能查出来。
// 本地图库是 .gallery-data/index.json，脚本自己插入 4 条测试数据、跑完恢复原状，
// 因此在任何一台机器的本地服务上都能直接跑：node scripts/verify_gallery_facet_merge.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INDEX_FILE = path.join(__dirname, '..', '.gallery-data', 'index.json');
const BASE = 'http://127.0.0.1:3000';

const original = fs.existsSync(INDEX_FILE) ? fs.readFileSync(INDEX_FILE, 'utf8') : '[]';
const restore = () => { try { fs.writeFileSync(INDEX_FILE, original); } catch {} };

// —— 插入测试数据（复用已有那条图的图片文件，只改文字元数据）
const rows = JSON.parse(original || '[]');
if (!rows.length) {
    console.error('本地图库还没有任何数据，先随便存一张图再来跑这个脚本（图片文件会被复用）');
    process.exit(2);
}
const base = rows[0];
const withMeta = (i, meta) => ({ ...base, id: `facet-test-${i}`, created_at: base.created_at + i * 1000, ...meta });
const injected = [
    withMeta(1, { school: '悉尼大学', major: 'Statistics（统计学）' }),
    withMeta(2, { school: '悉尼大学（The University of Sydney）', major: 'Statistics（统计学）' }),
    withMeta(3, { school: '悉尼大学（The University of Sydney）', major: 'Statistics' }),
    withMeta(4, { school: '墨尔本大学', major: 'Data Science（数据科学）' })
];
fs.writeFileSync(INDEX_FILE, JSON.stringify([...rows, ...injected], null, 1));
await new Promise(r => setTimeout(r, 400));   // 等本地服务的 mtime 缓存失效

const results = [];
const check = (name, ok, detail = '') => {
    results.push(ok);
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`);
};

const get = async url => {
    const res = await fetch(BASE + url);
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(JSON.stringify(data));
    return data;
};

try {
    const facets = await get('/api/gallery/facets');
    const school = facets.school.map(x => `${x.value}(${x.count})`);
    const major = facets.major.map(x => `${x.value}(${x.count})`);

    check('学校：带英文括号的写法并入同一个选项',
        facets.school.some(x => x.value === '悉尼大学' && x.count === 3), school.join(' | '));
    check('学校：不会出现「悉尼大学（The University of Sydney）」这个独立选项',
        !facets.school.some(x => x.value.includes('The University of Sydney')), school.join(' | '));
    check('专业：全角 / 半角括号混写也能合并',
        facets.major.some(x => x.value === 'Statistics' && x.count === 4), major.join(' | '));

    const bySchool = async value => (await get(`/api/gallery/list?limit=60&school=${encodeURIComponent(value)}`)).items.length;
    check('筛选「悉尼大学」→ 两种写法的图都出来', (await bySchool('悉尼大学')) === 3);
    check('筛选「悉尼大学（The University of Sydney）」→ 同样都出来', (await bySchool('悉尼大学（The University of Sydney）')) === 3);
    check('直接搜英文名也能命中', (await bySchool('The University of Sydney')) === 2);
    check('专业筛选同样跨写法命中', (await get('/api/gallery/list?limit=60&major=Statistics')).items.length === 4);
    check('课程代码筛选未被影响',
        (await get('/api/gallery/list?limit=60&code=STATS101')).items.length === 5
        && (await get('/api/gallery/list?limit=60&code=NOPE999')).items.length === 0);
} finally {
    restore();
}

const bad = results.filter(x => !x).length;
console.log(`\n${results.length - bad}/${results.length} 通过`);
process.exit(bad ? 1 : 0);
