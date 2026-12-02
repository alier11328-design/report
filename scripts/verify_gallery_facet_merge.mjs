// 验证「成品图库」筛选项合并：同一个学校 / 专业的不同写法（括号补英文、中文后直接粘英文、
// 英文缩写粘在中文前、国家地区同义叫法）都算同一个选项，且筛选时几种写法都能查出来。
// 本地图库是 .gallery-data/index.json，脚本自己插入测试数据、跑完恢复原状，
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
// 前 4 条测「括号补英文」，后 4 条测「不带括号的中英混写」和「国家地区同义叫法」；
// 学校名用「测试大学 / 测试学院」这种不会和真实数据撞车的词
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
    withMeta(4, { school: '墨尔本大学', major: 'Data Science（数据科学）' }),
    withMeta(5, { school: '测试大学', major: '测试物理学' }),
    withMeta(6, { school: '测试大学Test University', major: '测试物理学' }),
    withMeta(7, { school: '测试学院', major: 'Physics（测试物理学）' }),
    withMeta(8, { school: 'UCL测试学院', major: '测试物理学', country: '澳洲' }),
    withMeta(9, { school: '测试大学', major: '测试物理学', country: '澳大利亚' }),
    // 老师名是「英文名.中文名+老师」，英文部分是区分同名者的关键，不能被合并
    withMeta(10, { teacher: 'Amy.测试老师' }),
    withMeta(11, { teacher: 'Ben.测试老师' })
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
    // 数量随本地图库内容变化，不写死数字：断言「筛选项的计数」与「实际筛出来的张数」一致，
    // 再断言「带括号的几种写法」筛出来的张数也完全一样
    const statFacet = facets.major.find(x => x.value === 'Statistics');
    const statCount = async value => (await get(`/api/gallery/list?limit=60&major=${encodeURIComponent(value)}`)).items.length;
    check('专业：全角 / 半角括号混写也能合并',
        Boolean(statFacet) && statFacet.count === await statCount('Statistics') && statFacet.count >= 3, major.join(' | '));

    // —— 中文名后直接粘英文（没有括号）
    check('学校：中文名后直接粘英文 → 并进中文名选项',
        facets.school.some(x => x.value === '测试大学' && x.count === 3)
        && !facets.school.some(x => x.value.includes('Test University')), school.join(' | '));
    // —— 英文缩写粘在中文名前面
    check('学校：英文缩写 + 中文名 → 并进中文名选项',
        facets.school.some(x => x.value === '测试学院' && x.count === 2)
        && !facets.school.some(x => x.value.includes('UCL')), school.join(' | '));
    check('专业：英文名带中文括号 → 并进中文名选项',
        facets.major.some(x => x.value === '测试物理学' && x.count === 5)
        && !facets.major.some(x => x.value.includes('Physics')), major.join(' | '));

    // —— 国家地区同义叫法（澳洲 / 澳大利亚）
    const country = facets.country.map(x => `${x.value}(${x.count})`);
    check('国家地区：澳洲并入澳大利亚', !facets.country.some(x => x.value === '澳洲'), country.join(' | '));
    const byCountry = async value => (await get(`/api/gallery/list?limit=60&country=${encodeURIComponent(value)}`)).items.length;
    const au = await byCountry('澳大利亚');
    check('国家地区：点「澳大利亚」也能出存成「澳洲」的图', au > 0 && au === await byCountry('澳洲'), `${au} 张`);

    // —— 老师名不能被「只留中文」误合并（Nimo.张老师 / Andy.Zhang.张老师 是两个人）
    const teacher = facets.teacher.map(x => `${x.value}(${x.count})`);
    check('老师：同姓不同英文名不会被并成一个人',
        facets.teacher.filter(x => x.value === 'Amy.测试老师').length === 1
        && facets.teacher.filter(x => x.value === 'Ben.测试老师').length === 1
        && !facets.teacher.some(x => x.value === '测试老师'), teacher.join(' | '));

    const byTeacher = async value => (await get(`/api/gallery/list?limit=60&teacher=${encodeURIComponent(value)}`)).items.length;
    check('老师：筛「Amy.测试老师」不会带出同姓的 Ben',
        (await byTeacher('Amy.测试老师')) === 1 && (await byTeacher('Ben.测试老师')) === 1);

    const bySchool = async value => (await get(`/api/gallery/list?limit=60&school=${encodeURIComponent(value)}`)).items.length;
    check('筛选「悉尼大学」→ 两种写法的图都出来', (await bySchool('悉尼大学')) === 3);
    check('筛选「悉尼大学（The University of Sydney）」→ 同样都出来', (await bySchool('悉尼大学（The University of Sydney）')) === 3);
    check('直接搜英文名也能命中', (await bySchool('The University of Sydney')) === 2);
    check('点「测试大学」→ 连「测试大学Test University」一起出来', (await bySchool('测试大学')) === 3);
    check('贴带英文的全名也能命中只写中文的那些',
        (await bySchool('测试大学Test University')) === 3 && (await bySchool('UCL测试学院')) === 2);
    check('专业筛选同样跨写法命中',
        (await statCount('Statistics（统计学）')) === (await statCount('Statistics'))
        && (await statCount('Statistics(统计学）')) === (await statCount('Statistics')));
    const codeHits = JSON.parse(original || '[]')
        .filter(r => String(r.course_code || '').includes(String(base.course_code || ''))).length;
    check('课程代码筛选未被影响',
        // 测试数据都复用了基准那条图的课程代码，所以命中数 = 原有同码图 + 插入的条数
        (await get('/api/gallery/list?limit=60&code=STATS101')).items.length === codeHits + injected.length
        && (await get('/api/gallery/list?limit=60&code=NOPE999')).items.length === 0);
} finally {
    restore();
}

const bad = results.filter(x => !x).length;
console.log(`\n${results.length - bad}/${results.length} 通过`);
process.exit(bad ? 1 : 0);
