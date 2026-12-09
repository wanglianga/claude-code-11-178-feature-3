#!/usr/bin/env node
/*
 * 题 178-3「双屏沟通板」发布版验收套件（Chromium 真实浏览器）
 *
 * 每个视口（390×844、760×844）分别用两个独立 BrowserContext 运行表达者屏与搭档屏：
 *   A. 正式板 V1 有 72 张词卡；放大到 200%（应用内倍率 + 浏览器页面缩放）并滚动后，
 *      用真实触控点按，命中必须是手指下的可见词（核对本屏记录 + 服务端 + 搭档屏）。
 *   B. 按住未松手时切进练习 / 切倍率 / 采用新布局，松开都不发话（跨布局接触取消）。
 *   C. 练习期间操作只写本屏，服务端与搭档屏零新增；可键盘确认但仅计本屏练习记录。
 *   D. 键盘在两种正式布局（V1 / V2）逐个到达末卡，焦点始终对应可见词；
 *      一次键盘确认 → 反馈 ≤ 140ms，新增实际词卡节点 ≤ 12（练习切换重建另计）。
 *   E. 采用 V2（喝水移第 10 张、原位改「太亮」）后回 100%，再发同一个「喝水」，
 *      两屏收到 V1 与 V2 两条，原消息各自保留原词与版次。
 *
 * 运行：node verify/run-checks.mjs
 *   LAB_URL=http://127.0.0.1:PORT  复用已启动服务器
 *   PYTHON_BIN=/opt/python-3.12/bin/python3
 * 产物：reports/verification-report.json、reports/验证报告.md、
 *       reports/server-requests.jsonl、reports/screenshots/*.png
 */
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const REPORT_DIR = join(ROOT, 'reports');
const SHOT_DIR = join(REPORT_DIR, 'screenshots');
mkdirSync(SHOT_DIR, { recursive: true });
const SERVER_LOG = join(REPORT_DIR, 'server-requests.jsonl');
rmSync(SERVER_LOG, { force: true });

let chromium;
try {
  ({ chromium } = await import('playwright'));
} catch {
  ({ chromium } = await import('/opt/node-22/lib/node_modules/playwright/index.mjs'));
}

const LATENCY_BUDGET_MS = 140;
const NODE_BUDGET = 12;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 真实 CDP 触控：坐标与 Playwright touchscreen.tap 一致（布局视口 client 像素）。
async function realTouch(cdp, type, x, y) {
  const points = type === 'touchEnd' ? [] : [{ x, y, radiusX: 6, radiusY: 6, force: 1, id: 1 }];
  await cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points });
}
async function tap(cdp, page, index) {
  const info = await visibleCenter(page, index);
  if (!info.ok) throw new Error(`tile ${index} not visible: ${JSON.stringify(info)}`);
  const pt = await page.evaluate((i) => {
    const el = document.getElementById('tiles').children[i];
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }, index);
  await realTouch(cdp, 'touchStart', pt.x, pt.y);
  await sleep(12);
  await realTouch(cdp, 'touchEnd', pt.x, pt.y);
  const shown = await page.evaluate((i) => {
    const el = document.getElementById('tiles').children[i];
    return { text: el.textContent, index: i };
  }, index);
  return { text: shown.text, index: shown.index, x: pt.x, y: pt.y };
}

const report = {
  question_id: '178-3',
  startedAt: new Date().toISOString(),
  durationMs: 0,
  server: {},
  browser: {},
  viewports: {},
  checks: [],
  measurements: {},
  consoleErrors: [],
};

let passCount = 0;
let failCount = 0;
function check(id, name, ok, detail = '') {
  const c = { id, name, ok: !!ok, detail: detail === undefined ? '' : String(detail) };
  report.checks.push(c);
  if (c.ok) passCount += 1; else failCount += 1;
  console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${id}  ${name}${detail ? `  | ${detail}` : ''}`);
  return c;
}

/* ---------------- 服务器 ---------------- */
let serverProc = null;
let base = process.env.LAB_URL || '';
if (!base) {
  const py = process.env.PYTHON_BIN || '/opt/python-3.12/bin/python3';
  serverProc = spawn(py, [join(ROOT, 'lab.py'), join(ROOT, 'dist'), '--host', '127.0.0.1', '--port', '0', '--log', SERVER_LOG], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  serverProc.stderr.on('data', (d) => { serverErr += String(d); });
  base = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server start timeout: ' + serverErr)), 10000);
    serverProc.stdout.on('data', (d) => {
      const m = String(d).match(/http:\/\/127\.0\.0\.1:\d+/);
      if (m) { clearTimeout(timer); resolve(m[0]); }
    });
    serverProc.on('exit', (code) => { clearTimeout(timer); reject(new Error(`server exited ${code}: ${serverErr}`)); });
  });
}
let serverErr = '';
if (typeof serverErr === 'undefined') serverErr = '';
report.server = { base };

async function serverMessages(pair) {
  const res = await fetch(`${base}/board/messages?pair=${encodeURIComponent(pair)}`);
  if (!res.ok) throw new Error(`GET /board/messages ${res.status}`);
  return (await res.json()).messages;
}
async function serverVersion(pair) {
  const res = await fetch(`${base}/board/state?pair=${encodeURIComponent(pair)}`);
  return (await res.json()).version;
}
async function waitServerCount(pair, n, timeout = 4000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const ms = await serverMessages(pair);
    if (ms.length >= n) return ms;
    await sleep(25);
  }
  throw new Error(`server message count stuck (want ${n})`);
}

/* ---------------- 页面助手 ---------------- */
const HOST = (pair) => `${base}/?pair=${encodeURIComponent(pair)}`;
const PEER = (pair) => `${base}/?peer&pair=${encodeURIComponent(pair)}`;

async function boardState(page) {
  return page.evaluate(() => ({
    version: window.__board.version,
    practicing: window.__board.practicing,
    zoom: window.__board.zoom,
    epoch: window.__board.epoch,
    tick: window.__board.tick,
    sent: window.__board.sent.map((r) => ({ word: r.word, index: r.index, version: r.version, layout: r.layout, failed: !!r.failed })),
    practice: window.__board.practice.slice(),
    words: window.__board.words,
  }));
}
async function tileCount(page) {
  return page.evaluate(() => document.getElementById('tiles').children.length);
}
async function cardTexts(page) {
  return page.evaluate(() => Array.from(document.getElementById('tiles').children).map((b) => b.textContent));
}
async function waitTick(page, n, timeout = 3000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const st = await boardState(page);
    if (st.tick >= n) return st;
    await sleep(20);
  }
  throw new Error(`tick stuck (want ${n})`);
}
async function waitSentCount(page, n, timeout = 4000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const st = await boardState(page);
    if (st.sent.length >= n) return st;
    await sleep(20);
  }
  throw new Error(`sent count stuck (want ${n})`);
}
async function peerMessageCount(page) {
  return page.evaluate(() => (document.getElementById('messages') || { children: [] }).children.length);
}
async function waitPeerCount(page, n, timeout = 4000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    if (await peerMessageCount(page) >= n) return;
    await sleep(25);
  }
  throw new Error(`peer message count stuck (want ${n})`);
}
async function peerMessages(page) {
  return page.evaluate(() => Array.from(document.getElementById('messages').children).map((li) => ({
    badge: li.querySelector('.vbadge')?.textContent,
    word: li.querySelector('.word')?.textContent,
    pos: li.querySelector('.pos')?.textContent,
    meta: li.querySelector('.meta')?.textContent,
  })));
}

/** 让第 index 张卡在滚动框与视口内可见，返回其在布局 CSS 像素坐标系里的中心。 */
async function visibleCenter(page, index) {
  const info = await page.evaluate((i) => {
    const scroll = document.getElementById('scroll');
    const el = document.getElementById('tiles').children[i];
    if (!el) return { ok: false, reason: 'no tile' };
    scroll.scrollLeft = Math.max(0, el.offsetLeft - (scroll.clientWidth - el.offsetWidth) / 2);
    scroll.scrollTop = Math.max(0, el.offsetTop - (scroll.clientHeight - el.offsetHeight) / 2);
    let s = scroll.getBoundingClientRect();
    if (s.top < 0 || s.bottom > innerHeight) window.scrollBy(0, s.top - 80);
    s = scroll.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    const vv = window.visualViewport;
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    const inScroll = x > s.left && x < s.right && y > s.top && y < s.bottom;
    const inView = x > 0 && x < innerWidth && y > 0 && y < innerHeight;
    const inVisual = !vv || (x > vv.offsetLeft && x < vv.offsetLeft + vv.width && y > vv.offsetTop && y < vv.offsetTop + vv.height);
    return { ok: inScroll && inView && inVisual, x, y, inScroll, inView, inVisual, text: el.textContent, index: i, rect: { left: r.left, top: r.top, width: r.width, height: r.height }, scale: vv ? vv.scale : 1 };
  }, index);
  return info;
}

/** 松手/按下时，手指坐标下实际可见的卡（用来核对“实际命中”）。 */
async function elementAt(page, x, y) {
  return page.evaluate(({ x, y }) => {
    const el = document.elementFromPoint(x, y);
    const card = el && el.closest ? el.closest('#tiles button.card') : null;
    return card ? { text: card.textContent, index: Number(card.dataset.index), clientX: x, clientY: y } : { clientX: x, clientY: y, card: null };
  }, { x, y });
}

async function holdStart(cdp, page, index) {
  const info = await visibleCenter(page, index);
  if (!info.ok) throw new Error(`tile ${index} not visible: ${JSON.stringify(info)}`);
  const pt = await page.evaluate((i) => {
    const el = document.getElementById('tiles').children[i];
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, text: el.textContent, index: i };
  }, index);
  await realTouch(cdp, 'touchStart', pt.x, pt.y);
  return pt;
}
async function holdEnd(cdp) {
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

/** 键盘确认：测量 从 Enter 到 反馈（#status 文本变化）的页面时钟毫秒，及 #tiles 新增卡节点。 */
async function installConfirmProbe(page) {
  await page.evaluate(() => {
    window.__probe = { t0: null, t1: null, addedCards: 0, addedAny: 0, mo: null };
    const obs = new MutationObserver((muts) => {
      for (const m of muts) {
        for (const n of m.addedNodes) {
          window.__probe.addedAny += 1;
          if (n.nodeType === 1 && n.classList && n.classList.contains('card')) window.__probe.addedCards += 1;
        }
      }
    });
    obs.observe(document.getElementById('tiles'), { childList: true, subtree: true });
    window.__probe.mo = obs;
    const status = document.getElementById('status');
    const sob = new MutationObserver(() => {
      if (window.__probe.t0 != null && window.__probe.t1 == null) window.__probe.t1 = performance.now();
    });
    sob.observe(status, { childList: true, characterData: true, subtree: true });
    if (!window.__probe.capture) {
      window.__probe.capture = true;
      document.addEventListener('keydown', (e) => {
        if ((e.key === 'Enter' || e.key === ' ') && window.__probe.t0 == null) window.__probe.t0 = performance.now();
      }, true);
    }
  });
}
async function readConfirmProbe(page) {
  return page.evaluate(() => ({
    latency: window.__probe.t0 != null && window.__probe.t1 != null ? +(window.__probe.t1 - window.__probe.t0).toFixed(2) : null,
    addedCards: window.__probe.addedCards,
    addedAny: window.__probe.addedAny,
    status: document.getElementById('status').textContent,
    focused: document.activeElement ? document.activeElement.textContent : null,
  }));
}

/** 用真实 CDP Tab 从首卡逐个到末卡，记录每步焦点文本与可见性。 */
async function traverseByTab(page, expectedWords, cdp) {
  await page.locator('#tiles button').first().focus();
  const trace = [];
  const first = await page.evaluate(() => ({
    text: document.activeElement.textContent,
    index: Number(document.activeElement.dataset.index),
    inTiles: !!(document.activeElement.closest && document.activeElement.closest('#tiles')),
    visible: (() => {
      const el = document.activeElement; const r = el.getBoundingClientRect();
      const s = document.getElementById('scroll').getBoundingClientRect(); const vv = window.visualViewport;
      return r.bottom > Math.max(s.top, 0) && r.top < Math.min(s.bottom, innerHeight)
        && r.right > Math.max(s.left, 0) && r.left < Math.min(s.right, innerWidth)
        && (r.bottom > vv.offsetTop && r.top < vv.offsetTop + vv.height
            && r.right > vv.offsetLeft && r.left < vv.offsetLeft + vv.width);
    })(),
  }));
  trace.push(first);
  for (let i = 1; i < expectedWords.length; i += 1) {
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', windowsVirtualKeyCode: 9, key: 'Tab', code: 'Tab' });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: 9, key: 'Tab', code: 'Tab' });
    const step = await page.evaluate(() => ({
      text: document.activeElement.textContent,
      index: Number(document.activeElement.dataset.index),
      inTiles: !!(document.activeElement.closest && document.activeElement.closest('#tiles')),
      visible: (() => {
        const el = document.activeElement; const r = el.getBoundingClientRect();
        const s = document.getElementById('scroll').getBoundingClientRect(); const vv = window.visualViewport;
        return r.bottom > Math.max(s.top, 0) && r.top < Math.min(s.bottom, innerHeight)
          && r.right > Math.max(s.left, 0) && r.left < Math.min(s.right, innerWidth)
          && (r.bottom > vv.offsetTop && r.top < vv.offsetTop + vv.height
              && r.right > vv.offsetLeft && r.left < vv.offsetLeft + vv.width);
      })(),
    }));
    trace.push(step);
  }
  return trace;
}

function traceCheck(trace, expectedWords, label) {
  let bad = [];
  for (let i = 0; i < expectedWords.length; i += 1) {
    const t = trace[i] || {};
    if (!t.inTiles && i !== 0) bad.push(`#${i} 焦点不在词卡`);
    else if (t.text !== expectedWords[i]) bad.push(`#${i} 期望「${expectedWords[i]}」实为「${t.text}」(index ${t.index})`);
    else if (t.visible === false) bad.push(`#${i} 焦点卡不可见`);
  }
  return { ok: bad.length === 0, detail: bad.length ? `${label}: ${bad.slice(0, 6).join('；')}${bad.length > 6 ? `…共 ${bad.length} 处` : ''}` : `${label}: ${expectedWords.length} 步焦点均对应可见词，末卡「${expectedWords.at(-1)}」` };
}

async function pressEnter(page, cdp) {
  await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', windowsVirtualKeyCode: 13, key: 'Enter', code: 'Enter', text: '\r' });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: 13, key: 'Enter', code: 'Enter' });
}

/* ---------------- 主流程 ---------------- */
const browser = await chromium.launch();
const browserVersion = browser.version();
const consoleErrors = [];
const viewports = [
  { width: 390, height: 844, pair: 'v390' },
  { width: 760, height: 844, pair: 'v760' },
];

try {
  for (const vp of viewports) {
    const tag = `${vp.width}x${vp.height}`;
    const pair = vp.pair;
    console.log(`\n===== 视口 ${tag}（配对 ${pair}） =====`);
    report.viewports[tag] = { pair };

    const hostCtx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, hasTouch: true, isMobile: false });
    const peerCtx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, hasTouch: true });
    const host = await hostCtx.newPage();
    const peer = await peerCtx.newPage();
    for (const [name, page] of [['host', host], ['peer', peer]]) {
      page.on('console', (m) => {
        if (m.type() === 'error') consoleErrors.push({ viewport: tag, screen: name, text: m.text() });
      });
      page.on('pageerror', (e) => consoleErrors.push({ viewport: tag, screen: name, text: `pageerror: ${e.message}` }));
    }
    const hostCdp = await hostCtx.newCDPSession(host);
    const peerCdp = await peerCtx.newCDPSession(peer);

    await host.goto(HOST(pair));
    await peer.goto(PEER(pair));
    await host.waitForSelector('#tiles button');
    await peer.waitForSelector('#tiles button');
    await sleep(150);

    const measurements = (report.viewports[tag].measurements = {});

    // ---- 初始布局 ----
    let st = await boardState(host);
    const words = st.words;
    check(`${tag}.count`, '正式板 V1 有 72 张词卡', (await tileCount(host)) === 72, `count=${await tileCount(host)}`);
    check(`${tag}.words`, 'V1 词位：喝水第2张，太亮尚未出现', words[1] === '喝水' && !words.includes('太亮'), `w1=${words[1]}, w10=${words[9]}`);

    // ---- 键盘 V1：逐个到达末卡 ----
    const v1Trace = await traverseByTab(host, words, hostCdp);
    const [v1Step] = await Promise.all([measureTraversal(v1Trace, words, 'V1 正式布局')]);
    check(`${tag}.kbd.v1.traverse`, 'V1 键盘逐个到达末卡，焦点对应可见词', v1Step.ok, v1Step.detail);
    measurements.v1TraversalSteps = v1Trace.length;
    measurements.v1LastFocus = v1Trace.at(-1).text;

    // ---- 键盘 V1 确认末卡：计时 + 节点增量 ----
    await installConfirmProbe(host);
    const beforeSent = (await boardState(host)).sent.length;
    await pressEnter(host, hostCdp);
    await host.waitForFunction((n) => window.__board.sent.length > n, beforeSent);
    const probeV1 = await readConfirmProbe(host);
    measurements.keyboardConfirmV1 = probeV1;
    check(`${tag}.kbd.v1.latency`, 'V1 键盘确认至反馈 ≤140ms', probeV1.latency != null && probeV1.latency <= LATENCY_BUDGET_MS, `${probeV1.latency}ms`);
    check(`${tag}.kbd.v1.nodes`, 'V1 键盘确认新增实际词卡节点 ≤12', probeV1.addedCards <= NODE_BUDGET, `addedCards=${probeV1.addedCards}, addedAny=${probeV1.addedAny}`);
    check(`${tag}.kbd.v1.focus`, '确认后焦点仍在原末卡且反馈对应末卡词', probeV1.focused === words.at(-1) && probeV1.status.includes(words.at(-1)), `focus=${probeV1.focused}, status=${probeV1.status}`);
    await waitServerCount(pair, 1);
    let srv = await serverMessages(pair);
    check(`${tag}.kbd.v1.sent`, 'V1 键盘确认末卡正确送达（词/位/版次）', srv.at(-1).word === '词卡 72' && srv.at(-1).index === 71 && srv.at(-1).version === 1, JSON.stringify(srv.at(-1)));
    await waitPeerCount(peer, 1);
    check(`${tag}.kbd.v1.peer`, '搭档屏收到 V1 末卡原词', (await peerMessages(peer)).at(-1).word === '词卡 72', JSON.stringify((await peerMessages(peer)).at(-1)));

    // ---- A. 200% 放大 + 滚动后真实触控 ----
    await host.click('#zoom');
    check(`${tag}.zoom`, '应用内放大到 200%', (await boardState(host)).zoom === 2);
    measurements.appZoom = (await boardState(host)).zoom;
    await host.evaluate(() => {
      const s = document.getElementById('scroll');
      s.scrollLeft = s.scrollWidth - s.clientWidth; // 滚到最右
      window.scrollBy(0, 120);
    });
    await sleep(60);
    const tap1 = await tap(hostCdp, host, 1); // 喝水，第 2 张
    await waitSentCount(host, 2);
    st = await boardState(host);
    check(`${tag}.touch.zoom.喝水`, '200%+滚动后真实触控命中「喝水」第2张', st.sent.at(-1).word === '喝水' && st.sent.at(-1).index === 1, `hit=${tap1.text}@${tap1.index}, sent=${JSON.stringify(st.sent.at(-1))}`);
    // 实际命中核对：该点 elementFromPoint 就是喝水
    const hit1 = await elementAt(host, tap1.x, tap1.y);
    check(`${tag}.touch.zoom.actual`, '触控点实际元素即「喝水」第2张', hit1 && hit1.text === '喝水' && hit1.index === 1, JSON.stringify(hit1));
    await waitServerCount(pair, 2);
    srv = await serverMessages(pair);
    check(`${tag}.touch.zoom.server`, '服务端第 2 条为 V1 喝水 index1', srv.at(-1).word === '喝水' && srv.at(-1).index === 1 && srv.at(-1).layout === 'V1', JSON.stringify(srv.at(-1)));
    await waitPeerCount(peer, 2);
    check(`${tag}.touch.zoom.peer`, '搭档屏第 2 条为 V1 喝水（第2张）', (await peerMessages(peer)).at(-1).word === '喝水' && (await peerMessages(peer)).at(-1).pos === '第 2 张', JSON.stringify((await peerMessages(peer)).at(-1)));

    // 滚到中间列，点第 12 张
    await tap(hostCdp, host, 11);
    await waitSentCount(host, 3);
    st = await boardState(host);
    check(`${tag}.touch.zoom.mid`, '滚动后真实触控命中第12张「词卡 12」', st.sent.at(-1).word === '词卡 12' && st.sent.at(-1).index === 11, JSON.stringify(st.sent.at(-1)));
    await waitServerCount(pair, 3);
    await waitPeerCount(peer, 3);
    check(`${tag}.touch.zoom.mid.peer`, '搭档屏收到第12张原词', (await peerMessages(peer)).at(-1).word === '词卡 12', JSON.stringify((await peerMessages(peer)).at(-1)));

    // 末卡：需同时横向+纵向滚动
    await tap(hostCdp, host, 71);
    await waitSentCount(host, 4);
    st = await boardState(host);
    check(`${tag}.touch.zoom.last`, '滚动到末卡后真实触控命中「词卡 72」', st.sent.at(-1).word === '词卡 72' && st.sent.at(-1).index === 71, JSON.stringify(st.sent.at(-1)));
    await waitServerCount(pair, 4);
    await waitPeerCount(peer, 4);

    // 浏览器页面缩放 200%（CDP 真实页面缩放），滚回顶部后点第 1 张可见卡
    await hostCdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 2 });
    await visibleCenter(host, 0);
    await sleep(60);
    await host.evaluate(() => { window.scrollTo(0, 0); const s = document.getElementById('scroll'); s.scrollLeft = 0; s.scrollTop = 0; });
    await tap(hostCdp, host, 0); // 你好 第 1 张
    await waitSentCount(host, 5);
    st = await boardState(host);
    measurements.browserPageScale = await host.evaluate(() => window.visualViewport.scale);
    check(`${tag}.touch.pagescale`, '浏览器 200% 页面缩放下触控命中「你好」第1张', st.sent.at(-1).word === '你好' && st.sent.at(-1).index === 0, `hit=${JSON.stringify(st.sent.at(-1))}, vvScale=${measurements.browserPageScale}`);
    await waitServerCount(pair, 5);
    await waitPeerCount(peer, 5);
    await hostCdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1 });
    await host.click('#zoom'); // 回 100%
    check(`${tag}.zoom.back`, '回到 100%', (await boardState(host)).zoom === 1);

    // ---- B. 跨布局的未完成接触 ----
    await host.evaluate(() => { window.scrollTo(0, 0); });
    const baseline = (await boardState(host)).sent.length;
    const baseServer = (await serverMessages(pair)).length;

    let h1 = await holdStart(hostCdp, host, 1); // 按住喝水
    await host.click('#swap');                 // 未松手切进练习
    await holdEnd(hostCdp);
    await sleep(150);
    st = await boardState(host);
    check(`${tag}.hold.practice`, '按住未松手切进练习：旧屏半次操作取消不发话', st.sent.length === baseline && (await serverMessages(pair)).length === baseServer, `status=${await host.textContent('#status')}, ${h1.text}@${h1.index}`);

    let h2 = await holdStart(hostCdp, host, 2); // 练习布局按住继续
    await host.click('#zoom');                   // 切倍率
    await holdEnd(hostCdp);
    await sleep(150);
    check(`${tag}.hold.zoom`, '按住未松手切倍率：接触取消不发话', (await boardState(host)).sent.length === baseline && (await serverMessages(pair)).length === baseServer, `status=${await host.textContent('#status')}`);

    // 拖动超过阈值也不发话
    await host.click('#zoom'); // 回到 100%
    const h3 = await holdStart(hostCdp, host, 3);
    await realTouch(hostCdp, 'touchMove', h3.x + 60, h3.y);
    await realTouch(hostCdp, 'touchMove', h3.x + 130, h3.y);
    await holdEnd(hostCdp);
    await sleep(150);
    check(`${tag}.hold.drag`, '拖动超过阈值：取消不发话', (await boardState(host)).sent.length === baseline, `status=${await host.textContent('#status')}`);

    // ---- C. 练习期间只在本屏 ----
    st = await boardState(host);
    check(`${tag}.practice.enter`, '当前在练习预览', st.practicing === true, `badge=${await host.textContent('#view-badge')}`);
    const pWords = st.words;
    check(`${tag}.practice.layout`, '练习布局：第2张「太亮」，第10张「喝水」', pWords[1] === '太亮' && pWords[9] === '喝水' && pWords.length === 72, `w2=${pWords[1]}, w10=${pWords[9]}`);
    check(`${tag}.practice.page`, '练习布局有 72 张词卡', (await tileCount(host)) === 72, `count=${await tileCount(host)}`);

    const practiceBaseline = (await boardState(host)).practice.length;
    const tick0 = (await boardState(host)).tick;
    // 练习中触控两张
    await tap(hostCdp, host, 1);
    await waitTick(host, tick0 + 1);
    await tap(hostCdp, host, 9);
    await waitTick(host, tick0 + 2);
    st = await boardState(host);
    const practiceAdded = st.practice.length - practiceBaseline;
    check(`${tag}.practice.touch`, '练习触控只记本屏（太亮/喝水）', practiceAdded >= 2 && st.practice.at(-1).word === '喝水' && st.practice.at(-1).index === 9, JSON.stringify(st.practice.slice(-2)));
    check(`${tag}.practice.after.touch`, '练习触控未发任何正式消息', st.sent.length === baseline && (await serverMessages(pair)).length === baseServer, `sent=${st.sent.length}, srv=${(await serverMessages(pair)).length}`);
    check(`${tag}.practice.peer`, '练习期间搭档屏 0 新增', (await peerMessageCount(peer)) === 5, `peer=${await peerMessageCount(peer)}`);

    // 练习键盘：逐个到达末卡 + 确认（计时/节点；重建另计，这里测确认本身）
    const pTrace = await traverseByTab(host, pWords, hostCdp);
    const pStep = measureTraversal(pTrace, pWords, '练习布局');
    check(`${tag}.kbd.practice.traverse`, '练习布局键盘逐个到达末卡，焦点对应可见词', pStep.ok, pStep.detail);
    await installConfirmProbe(host);
    const pSentBefore = (await boardState(host)).sent.length;
    const pTick0 = (await boardState(host)).practice.length;
    await pressEnter(host, hostCdp);
    await host.waitForFunction((n) => window.__board.practice.length > n, pTick0);
    const pProbe = await readConfirmProbe(host);
    measurements.keyboardConfirmPractice = pProbe;
    check(`${tag}.kbd.practice.latency`, '练习键盘确认至反馈 ≤140ms', pProbe.latency != null && pProbe.latency <= LATENCY_BUDGET_MS, `${pProbe.latency}ms`);
    check(`${tag}.kbd.practice.nodes`, '练习键盘确认新增实际词卡节点 ≤12', pProbe.addedCards <= NODE_BUDGET, `addedCards=${pProbe.addedCards}`);
    check(`${tag}.kbd.practice.nosend`, '练习键盘确认只记练习、不发正式消息', (await boardState(host)).sent.length === pSentBefore && (await serverMessages(pair)).length === baseServer, `status=${pProbe.status}`);
    measurements.practiceSwitchRebuild = 72; // 切换/采用重建属“练习切换本身另计”

    // ---- D. 采用 V2（按住未松手时采用 → 取消接触） ----
    let h4 = await holdStart(hostCdp, host, 9); // 按住练习中的喝水
    await host.click('#adopt');                  // 未松手确认采用
    await holdEnd(hostCdp);
    await sleep(200);
    st = await boardState(host);
    check(`${tag}.adopt.hold`, '按住未松手采用新布局：本次接触取消不发话', st.version === 2 && st.sent.length === baseline && (await serverMessages(pair)).length === baseServer, `status=${await host.textContent('#status')}, v=${st.version}`);
    check(`${tag}.adopt.badge`, '采用后为正式板 V2（100%）', (await host.textContent('#view-badge')).includes('V2'), await host.textContent('#view-badge'));
    const v2Words = st.words;
    check(`${tag}.adopt.layout`, 'V2：第2张「太亮」、第10张「喝水」，共 72 张', v2Words[1] === '太亮' && v2Words[9] === '喝水' && v2Words.length === 72 && (await tileCount(host)) === 72, `w2=${v2Words[1]}, w10=${v2Words[9]}`);

    // 搭档屏同步 V2 布局与已收到消息保留原词版次
    await peer.waitForFunction(() => window.__board.version === 2, null, { timeout: 3000 });
    check(`${tag}.adopt.peer.sync`, '搭档屏同步到 V2 布局', (await boardState(peer)).version === 2, `peer v=${(await boardState(peer)).version}`);
    const peerTiles = await cardTexts(peer);
    check(`${tag}.adopt.peer.tiles`, '搭档屏 V2 词位：太亮@2、喝水@10', peerTiles[1] === '太亮' && peerTiles[9] === '喝水', `w2=${peerTiles[1]}, w10=${peerTiles[9]}`);
    const pMsgsBefore = await peerMessages(peer);
    check(`${tag}.adopt.peer.keep`, '搭档原有消息保留原词与版次（无新增）', (await peerMessageCount(peer)) === 5 && pMsgsBefore[0].word === '词卡 72' && pMsgsBefore[1].word === '喝水' && pMsgsBefore[1].badge === 'V1', JSON.stringify(pMsgsBefore.slice(0, 2)));

    // ---- E. 回 100% 后再发同一个「喝水」：两屏收到两个版本 ----
    await host.evaluate(() => { window.scrollTo(0, 0); const s = document.getElementById('scroll'); s.scrollTop = 0; });
    const v2Tap = await tap(hostCdp, host, 9); // V2 喝水 第 10 张
    await waitSentCount(host, baseline + 1);
    st = await boardState(host);
    check(`${tag}.v2.send`, 'V2 真实触控命中「喝水」第10张（版次 V2）', st.sent.at(-1).word === '喝水' && st.sent.at(-1).index === 9 && st.sent.at(-1).version === 2, JSON.stringify(st.sent.at(-1)));
    const v2Hit = await elementAt(host, v2Tap.x, v2Tap.y);
    check(`${tag}.v2.actual`, '触控点实际元素即 V2「喝水」第10张', v2Hit && v2Hit.text === '喝水' && v2Hit.index === 9, JSON.stringify(v2Hit));
    await waitServerCount(pair, baseServer + 1);
    srv = await serverMessages(pair);
    check(`${tag}.v2.server`, '服务端新增 V2 喝水第10张', srv.at(-1).word === '喝水' && srv.at(-1).index === 9 && srv.at(-1).version === 2, JSON.stringify(srv.at(-1)));
    await waitPeerCount(peer, 6);
    const both = (await peerMessages(peer)).filter((m) => m.word === '喝水');
    check(`${tag}.v2.peer.both`, '搭档屏收到两条「喝水」且各带 V1/V2 与位置', both.length === 2 && both.some((m) => m.badge === 'V1' && m.pos === '第 2 张') && both.some((m) => m.badge === 'V2' && m.pos === '第 10 张'), JSON.stringify(both));
    check(`${tag}.v2.peer.keep.first`, '先前的 V1 原消息仍是喝水/第2张（新词卡未改写）', both[0].word === '喝水' && both[0].pos === '第 2 张' && both[0].badge === 'V1', JSON.stringify(both[0]));
    measurements.finalPeerMessages = await peerMessageCount(peer);

    // ---- 键盘 V2：逐个到达末卡 + 确认（计时/节点） ----
    const v2Trace = await traverseByTab(host, v2Words, hostCdp);
    const v2Step = measureTraversal(v2Trace, v2Words, 'V2 正式布局');
    check(`${tag}.kbd.v2.traverse`, 'V2 键盘逐个到达末卡，焦点对应可见词', v2Step.ok, v2Step.detail);
    await installConfirmProbe(host);
    const prevSent = (await boardState(host)).sent.length;
    await pressEnter(host, hostCdp);
    await host.waitForFunction((n) => window.__board.sent.length > n, prevSent);
    const probeV2 = await readConfirmProbe(host);
    measurements.keyboardConfirmV2 = probeV2;
    check(`${tag}.kbd.v2.latency`, 'V2 键盘确认至反馈 ≤140ms', probeV2.latency != null && probeV2.latency <= LATENCY_BUDGET_MS, `${probeV2.latency}ms`);
    check(`${tag}.kbd.v2.nodes`, 'V2 键盘确认新增实际词卡节点 ≤12', probeV2.addedCards <= NODE_BUDGET, `addedCards=${probeV2.addedCards}`);
    check(`${tag}.kbd.v2.focus`, '确认后焦点仍在末卡且反馈对应末卡词', probeV2.focused === v2Words.at(-1) && probeV2.status.includes(v2Words.at(-1)), `focus=${probeV2.focused}, status=${probeV2.status}`);
    await waitServerCount(pair, baseServer + 2);
    srv = await serverMessages(pair);
    check(`${tag}.kbd.v2.sent`, 'V2 键盘确认末卡正确送达', srv.at(-1).word === '词卡 72' && srv.at(-1).index === 71 && srv.at(-1).version === 2, JSON.stringify(srv.at(-1)));
    await waitPeerCount(peer, 7);

    // ---- 搭档屏只读：触控 / 键盘都不发话 ----
    const peerServerBefore = (await serverMessages(pair)).length;
    await peer.click('#zoom');
    await peer.evaluate(() => { window.scrollTo(0, 0); const s = document.getElementById('scroll'); s.scrollLeft = s.scrollWidth - s.clientWidth; });
    await tap(peerCdp, peer, 9); // V2 喝水（搭档屏只读）
    await sleep(150);
    const pStatus = await peer.textContent('#status');
    check(`${tag}.peer.touch.readonly`, '搭档屏放大+滚动触控命中可见词但只读不发话', pStatus.includes('喝水') && (await serverMessages(pair)).length === peerServerBefore, `status=${pStatus}`);
    await peer.click('#zoom');
    const peerTrace = await traverseByTab(peer, v2Words, peerCdp);
    const peerStep = measureTraversal(peerTrace, v2Words, '搭档屏 V2');
    check(`${tag}.peer.kbd.traverse`, '搭档屏键盘逐个到达末卡，焦点对应可见词', peerStep.ok, peerStep.detail);
    await installConfirmProbe(peer);
    await pressEnter(peer, peerCdp);
    await sleep(120);
    const peerProbe = await readConfirmProbe(peer);
    check(`${tag}.peer.kbd.readonly`, '搭档屏键盘确认只读不发话', (await serverMessages(pair)).length === peerServerBefore && peerProbe.status.includes('只读'), `status=${peerProbe.status}`);

    // 放大到 200% 截图，直观展示放大后的可见词卡与命中结果
    await host.click('#zoom');
    await peer.click('#zoom');
    await sleep(100);
    await host.screenshot({ path: join(SHOT_DIR, `host-${tag}.png`), fullPage: true });
    await peer.screenshot({ path: join(SHOT_DIR, `peer-${tag}.png`), fullPage: true });

    report.viewports[tag].final = {
      hostSent: (await boardState(host)).sent.length,
      peerMessages: await peerMessageCount(peer),
      serverMessages: (await serverMessages(pair)).length,
      serverVersion: await serverVersion(pair),
    };
    await hostCtx.close();
    await peerCtx.close();
  }
} catch (err) {
  check('runtime', '验收流程异常', false, err && err.stack ? err.stack.split('\n').slice(0, 6).join(' | ') : String(err));
} finally {
  await browser.close().catch(() => {});
  if (serverProc) serverProc.kill('SIGTERM');
}

function measureTraversal(trace, expected, label) {
  return traceCheck(trace, expected, label);
}

report.durationMs = Date.now() - Date.parse(report.startedAt);
report.summary = { total: passCount + failCount, passed: passCount, failed: failCount };
report.consoleErrors = consoleErrors.filter((e) => !/AudioContext|clip-2\.wav/.test(e.text));
report.generatedAt = new Date().toISOString();

mkdirSync(REPORT_DIR, { recursive: true });
report.browser = { name: 'chromium', version: browserVersion };
writeFileSync(join(REPORT_DIR, 'verification-report.json'), JSON.stringify(report, null, 2));
writeFileSync(join(REPORT_DIR, '验证报告.md'), renderMarkdown(report));

function renderMarkdown(r) {
  const lines = [];
  lines.push(`# 双屏沟通板（题 178-3）验收报告`);
  lines.push('');
  lines.push(`- 生成时间：${r.generatedAt}`);
  lines.push(`- 服务器：${r.server.base}`);
  lines.push(`- 结果：**${r.summary.passed}/${r.summary.total} 通过**，失败 ${r.summary.failed}，耗时 ${(r.durationMs / 1000).toFixed(1)}s`);
  lines.push(`- 视口：390×844、760×844（Chromium ${r.browser.version || ''}，Playwright 独立 BrowserContext，双屏分别运行）`);
  lines.push('');
  lines.push('## 1. 断言明细');
  lines.push('');
  lines.push('| # | 结果 | 断言 | 实测 |');
  lines.push('| --- | --- | --- | --- |');
  r.checks.forEach((c, i) => {
    lines.push(`| ${i + 1} | ${c.ok ? 'PASS' : 'FAIL'} | ${c.id} ${c.name} | ${String(c.detail).replace(/\|/g, '\\|').slice(0, 160)} |`);
  });
  lines.push('');
  lines.push('## 2. 两种视口的键盘 / 确认测量');
  lines.push('');
  lines.push('| 视口 | 布局 | 键盘确认反馈(ms) | 新增词卡节点 | 末卡焦点 |');
  lines.push('| --- | --- | --- | --- | --- |');
  for (const [tag, v] of Object.entries(r.viewports)) {
    const m = v.measurements || {};
    lines.push(`| ${tag} | V1 | ${m.keyboardConfirmV1?.latency ?? '-'} | ${m.keyboardConfirmV1?.addedCards ?? '-'} | ${m.v1LastFocus ?? '-'} |`);
    lines.push(`| ${tag} | 练习 | ${m.keyboardConfirmPractice?.latency ?? '-'} | ${m.keyboardConfirmPractice?.addedCards ?? '-'} | - |`);
    lines.push(`| ${tag} | V2 | ${m.keyboardConfirmV2?.latency ?? '-'} | ${m.keyboardConfirmV2?.addedCards ?? '-'} | - |`);
  }
  lines.push('');
  lines.push('## 3. 两屏最终记录');
  lines.push('');
  lines.push('| 视口 | 本屏已发 | 搭档屏收到 | 服务端记录 | 服务端版次 |');
  lines.push('| --- | --- | --- | --- | --- |');
  for (const [tag, v] of Object.entries(r.viewports)) {
    const f = v.final || {};
    lines.push(`| ${tag} | ${f.hostSent ?? '-'} | ${f.peerMessages ?? '-'} | ${f.serverMessages ?? '-'} | ${f.serverVersion ?? '-'} |`);
  }
  lines.push('');
  lines.push('## 4. 控制台');
  lines.push('');
  lines.push(r.consoleErrors.length ? '```\n' + JSON.stringify(r.consoleErrors, null, 2) + '\n```' : '无未预期错误。');
  lines.push('');
  return lines.join('\n');
}

console.log(`\n===== ${passCount}/${passCount + failCount} 通过，失败 ${failCount} =====`);
process.exit(failCount ? 1 : 0);
