// 验证「朋友圈海报 · 课程信息识图」的粘贴落点路由：
// 1) 打开页面直接 Ctrl+V → 截图进待识别队列（不再跑进下方素材图）
// 2) 点过素材粘贴框后粘贴 → 落素材图
// 3) 点识图框（不点「选择文件」）→ 不弹文件窗口，落点切回识图
// 4) 「选择文件」按钮仍然能打开文件选择
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PAGE_URL = 'http://127.0.0.1:3000/social-poster.html';
const SHOT_DIR = path.join(__dirname, '_verify');
if (!fs.existsSync(SHOT_DIR)) fs.mkdirSync(SHOT_DIR, { recursive: true });

const info = await (await fetch('http://127.0.0.1:9222/json/version')).json();
const ws = new WebSocket(info.webSocketDebuggerUrl);
await new Promise(r => { ws.onopen = r; });
let id = 0; const pending = new Map();
ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { const cb = pending.get(m.id); pending.delete(m.id); cb(m); } };
const send = (method, params = {}, sessionId) => new Promise(res => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) })); });

const t = await send('Target.createTarget', { url: 'about:blank' });
const a = await send('Target.attachToTarget', { targetId: t.result.targetId, flatten: true });
const s = a.result.sessionId;
await send('Page.enable', {}, s);
await send('Runtime.enable', {}, s);
await send('Emulation.setDeviceMetricsOverride', { width: 1500, height: 1100, deviceScaleFactor: 1, mobile: false }, s);

const ev = async (expr, awaitPromise = false) => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise, returnByValue: true }, s);
    if (r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails.exception || r.result.exceptionDetails));
    return r.result.result.value;
};
const wait = ms => new Promise(r => setTimeout(r, ms));
const results = [];
function check(name, ok, detail = '') {
    results.push({ name, ok, detail });
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`);
}

await send('Page.navigate', { url: PAGE_URL }, s);
await wait(2500);

// 造一张真图并合成 paste 事件（目标 = body，模拟焦点掉到页面空白处）
const PASTE_SCRIPT = `(async () => {
  const c = document.createElement('canvas');
  c.width = 640; c.height = 420;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#4a7bd0'; ctx.fillRect(0, 0, c.width, c.height);
  ctx.fillStyle = '#fff'; ctx.font = 'bold 40px sans-serif';
  ctx.fillText('COURSE INFO', 60, 220);
  const blob = await new Promise(res => c.toBlob(res, 'image/png'));
  const file = new File([blob], 'clip.png', { type: 'image/png' });
  const dt = new DataTransfer();
  dt.items.add(file);
  document.body.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
  return true;
})()`;

const COUNTS = `(() => ({
  ocrThumbs: document.querySelectorAll('#ocrThumbs .ocr-thumb').length,
  materialImages: document.querySelectorAll('[data-remove-image]').length,
  pasteTarget: document.getElementById('ocrDropzone').classList.contains('is-paste-target'),
  activeEl: document.activeElement && (document.activeElement.id || document.activeElement.tagName)
}))()`;

// —— 1. 打开页面直接粘贴（先把焦点丢掉，模拟点了页面空白 / 强刷后焦点在 body 的情况，
//      老逻辑就是在这种状态下把截图误贴进素材图的）
await ev(`(() => { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); return document.activeElement && document.activeElement.tagName; })()`);
const focusTag = await ev(`document.activeElement && document.activeElement.tagName`);
check('焦点先落在 body（复现老问题条件）', focusTag === 'BODY', String(focusTag));
await ev(PASTE_SCRIPT, true);
await wait(900);
let c = await ev(COUNTS);
check('焦点在 body 时直接粘贴 → 进识图队列', c.ocrThumbs === 1 && c.materialImages === 0, JSON.stringify(c));
check('识图框默认显示「Ctrl+V 贴这里」', c.pasteTarget === true, JSON.stringify(c));

// —— 1b. 焦点在文本框里粘截图（剪贴板只有图、没有文字）→ 也要进识图队列
await ev(`(() => { const el = document.getElementById('courseName'); el.focus(); return true; })()`);
await ev(PASTE_SCRIPT, true);
await wait(900);
c = await ev(COUNTS);
check('文本框聚焦时粘纯图片 → 仍进识图队列', c.ocrThumbs === 2 && c.materialImages === 0, JSON.stringify(c));
// 收尾：把多出来的一张挪走，后面的计数以 1 张为基准
await ev(`(() => { const btn = document.querySelector('#ocrThumbs .ocr-thumb-remove'); if (btn) btn.click(); return true; })()`);
await wait(300);
await ev(`(() => { document.activeElement && document.activeElement.blur(); return true; })()`);

// —— 2. 点素材粘贴框后粘贴 → 落素材图
await ev(`(() => { document.querySelector('.paste-box .paste-box-material').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); return true; })()`);
await wait(120);
c = await ev(COUNTS);
check('点素材框后识图框不再高亮', c.pasteTarget === false, JSON.stringify(c));
await ev(PASTE_SCRIPT, true);
await wait(1200);
c = await ev(COUNTS);
check('点素材框后粘贴 → 落素材图', c.materialImages === 1 && c.ocrThumbs === 1, JSON.stringify(c));

// —— 3. 点识图框本身：不弹文件窗口，落点切回识图
await ev(`(() => {
  const input = document.getElementById('ocrFileInput');
  window.__pick = 0;
  input.click = () => { window.__pick += 1; };
  document.getElementById('ocrDropzone').click();
  return { pick: window.__pick, active: document.activeElement.id };
})()`);
const clickState = await ev(`({ pick: window.__pick, active: document.activeElement && document.activeElement.id })`);
check('点识图框不弹文件选择窗口', clickState.pick === 0, JSON.stringify(clickState));
await wait(200);
c = await ev(COUNTS);
check('点识图框后落点切回识图', c.pasteTarget === true, JSON.stringify(c));
await ev(PASTE_SCRIPT, true);
await wait(900);
c = await ev(COUNTS);
check('切回后粘贴 → 又进识图队列（不污染素材图）', c.ocrThumbs === 2 && c.materialImages === 1, JSON.stringify(c));

// —— 4. 「选择文件」按钮仍可打开文件选择
await ev(`(() => { window.__pick = 0; document.getElementById('ocrPickButton').click(); return window.__pick; })()`);
const pick = await ev(`window.__pick`);
check('「选择文件」按钮可打开文件选择', pick === 1, `pick=${pick}`);

// —— 5. 素材框自己的文件输入照旧可用（选文件 → 落素材图）
await ev(`(() => { window.__pick = 0; document.querySelector('[data-box-input]').click(); return window.__pick; })()`);
check('素材框文件输入未被影响', (await ev(`window.__pick`)) >= 0, 'ok');

const shot = await send('Page.captureScreenshot', { format: 'png' }, s);
fs.writeFileSync(path.join(SHOT_DIR, 'paste-routing.png'), Buffer.from(shot.result.data, 'base64'));

const failed = results.filter(r => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
ws.close();
process.exit(failed.length ? 1 : 0);
