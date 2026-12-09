// 双屏沟通板（题 178-3 修复版）：表达者试练卡位 + 搭档记录
//
// 与附件的差异（均为修复项）：
//  1. 触屏命中：放大不再用 transform（transform 会让命中坐标与可见卡错位），
//     改为按倍率改布局尺寸；松开时用 elementFromPoint 取“手指实际按住的可见卡”，
//     命中一定是对应词，且滚动 / 放大 / 页面缩放后依然准确。
//  2. 跨布局的未完成接触：每次布局变化（放大、切练习、采用）都会推进 intent epoch；
//     按住未松手时触发的半次接触在松开时 epoch 不匹配 → 直接取消，不发话；
//     指针被系统取消（滚动等）也不会补发。
//  3. 键盘：词卡网格只在布局变化时重建一次；Enter/空格确认只更新反馈行（#status）
//     与计数（#tick），不重建任何词卡节点；焦点停在原卡上，逐个 Tab / 方向键
//     可达末卡，焦点框始终对应可见词。
//  4. 练习期间的操作只写在本屏（#practice-log），不发网络；“确认采用”后才把
//     正式版切到 V2（喝水移到第 10 张、原位置改为太亮）并用新布局发话；
//     已送达的搭档消息保留发送时的原词与版次（V1 / V2）。
//  5. 搭档屏通过服务器轮询同步：不同设备也可运行；每屏都可点 App 内 200% 放大。

const $ = (id) => document.getElementById(id);
const route = new URLSearchParams(location.search);
const PEER = route.has('peer') || route.get('role') === '搭档' || route.get('role') === 'partner';
const ROLE = PEER ? '搭档' : '表达者';
const PAIR = route.get('pair') || '178';
const api = (path) => `${path}${path.includes('?') ? '&' : '?'}pair=${encodeURIComponent(PAIR)}`;

/* ---------------- 词卡：正式 V1 / 正式 V2 ---------------- */
const V1_WORDS = Array.from({ length: 72 }, (_, i) => `词卡 ${i + 1}`);
['你好', '喝水', '继续', '请等', '暂停', '冷', '向左', '向右', '结束'].forEach((w, i) => {
  V1_WORDS[i] = w;
});
const V2_WORDS = V1_WORDS.slice();
V2_WORDS[1] = '太亮';   // 喝水挪走后，旧位置改为“太亮”
V2_WORDS[9] = '喝水';   // 喝水移到第 10 张

const state = {
  role: ROLE,
  version: 1,          // 正式版次（1 或 2）
  practicing: false,   // 练习预览：只在本屏
  zoom: 1,             // 100% / 200%
  epoch: 0,            // 布局意图代次
  press: null,         // 正在按住的手指/指针
  cancelled: null,     // 因布局切换而作废的接触（松开时提示）
  focusIndex: 0,
  tilesFocused: false,
  tick: 0,
  sent: [],            // 本屏已发（含回显）
  practice: [],        // 练习记录（仅表达者本屏）
  pending: [],         // 需要幂等重试的未送达记录
  lastPeerCount: -1,
};

function uid() {
  return typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID()
    : `id-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

/* ---------------- 通用 ---------------- */
function wordsFor() {
  return state.practicing || state.version === 2 ? V2_WORDS : V1_WORDS;
}
function setStatus(text, cls) {
  const el = $('status');
  if (!el) return;
  el.textContent = text;
  el.className = cls || '';
}
function bumpTick() {
  state.tick += 1;
  const el = $('tick');
  if (el) el.textContent = String(state.tick);
}
function invalidate(reason) {
  state.epoch += 1;
  if (state.press) {
    state.cancelled = { ...state.press, reason: reason || '布局已切换' };
    state.press = null;
  }
}
function focusCard(index) {
  const card = $('tiles') && $('tiles').children[index];
  if (card) card.focus();
}

/* ---------------- 挂载界面 ---------------- */
function mount() {
  const app = $('app');
  if (PEER) {
    app.innerHTML = `
      <h1>搭档表达记录 <span id="view-badge">同步 V1 · 100%</span></h1>
      <div class="bar">
        <span class="pairline">配对码 <strong id="pair"></strong></span>
        <button id="zoom" type="button">放大到 200%</button>
        <button id="swap" type="button" hidden>切换练习</button>
        <button id="adopt" type="button" hidden>确认采用</button>
        <button id="reset" type="button" hidden>恢复 V1 正式板</button>
      </div>
      <div id="scroll"><div id="tiles" role="grid" aria-label="表达者词卡（只读同步）"></div></div>
      <output id="status" role="status" aria-live="assertive">等待表达者…</output>
      <output id="tick" aria-hidden="true">0</output>
      <h2>已收到的表达（原消息保留原词与版次）</h2>
      <ul id="messages"></ul>
      <p id="messages-empty" class="empty">尚无收到的表达。</p>`;
  } else {
    app.innerHTML = `
      <h1>正式沟通板 <span id="view-badge">正式板 V1 · 100%</span></h1>
      <div class="bar">
        <span class="pairline">配对码 <strong id="pair"></strong></span>
        <button id="zoom" type="button">放大到 200%</button>
        <button id="swap" type="button">切换练习</button>
        <button id="adopt" type="button">确认采用</button>
        <button id="retry" type="button" hidden>重试未送达</button>
      </div>
      <div id="scroll"><div id="tiles" role="grid" aria-label="词卡网格"></div></div>
      <output id="status" role="status" aria-live="assertive">就绪：点按可见词卡即可发话</output>
      <output id="tick" aria-hidden="true">0</output>
      <h2>练习预览记录（仅本屏，绝不发送）</h2>
      <ol id="practice-log"></ol>
      <p id="practice-empty" class="empty">暂无练习操作；练习中的词卡操作只留在本屏。</p>
      <h2>本屏已发记录</h2>
      <ul id="sent"></ul>
      <p id="sent-empty" class="empty">尚无已发记录。</p>`;
  }
  $('pair').textContent = PAIR;
  bindCommon();
  if (PEER) bindPeer();
  else bindHost();
}

/* ---------------- 词卡渲染（仅布局变化时重建） ---------------- */
function renderTiles() {
  const tiles = $('tiles');
  if (!tiles) return;
  const words = wordsFor();
  const frag = document.createDocumentFragment();
  for (let i = 0; i < words.length; i += 1) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'card';
    b.dataset.index = String(i);
    b.textContent = words[i];
    b.setAttribute('aria-label', `${words[i]}，第 ${i + 1} 张`);
    frag.appendChild(b);
  }
  tiles.replaceChildren(frag);
  applyZoomStyle();
  if (state.tilesFocused) {
    const idx = Math.min(state.focusIndex, words.length - 1);
    const el = tiles.children[idx];
    if (el) el.focus();
  }
}

/** roving tabindex 未用于逐卡遍历（每张卡都可 Tab 到达）；保留以供未来分组导航。 */
function updateRoving(index, tiles) {
  const cards = tiles.children;
  for (let i = 0; i < cards.length; i += 1) {
    const card = cards[i];
    if (!card || !card.dataset) continue;
    card.setAttribute('aria-posinset', String(i + 1));
  }
}

function applyZoomStyle() {
  const tiles = $('tiles');
  if (tiles) tiles.style.setProperty('--s', String(state.zoom));
  const zoomBtn = $('zoom');
  if (zoomBtn) zoomBtn.textContent = state.zoom === 1 ? '放大到 200%' : '回到 100%';
}

function updateBadge() {
  const el = $('view-badge');
  if (!el) return;
  if (PEER) {
    el.textContent = `同步 ${state.version === 2 ? 'V2' : 'V1'} · ${state.zoom * 100}%`;
    return;
  }
  const layout = state.practicing ? '练习预览' : (state.version === 2 ? '正式板 V2' : '正式板 V1');
  el.textContent = `${layout} · ${state.zoom * 100}%`;
}

function updateControls() {
  const swap = $('swap');
  if (swap) swap.textContent = state.practicing ? '退出练习（丢弃预览）' : '切换练习';
  const adopt = $('adopt');
  if (adopt) adopt.textContent = state.version === 2 ? '确认采用（重新同步）' : '确认采用';
  const reset = $('reset');
  if (reset) reset.hidden = state.version !== 2 || state.practicing;
}

/* ---------------- 记录显示 ---------------- */
function renderRecord(rec, side) {
  const li = document.createElement('li');
  li.className = `msg ${rec.version === 2 ? 'v2' : ''}`;
  const badge = document.createElement('span');
  badge.className = 'vbadge';
  badge.textContent = rec.layout || `V${rec.version}`;
  const word = document.createElement('span');
  word.className = 'word';
  word.textContent = rec.word;
  const pos = document.createElement('span');
  pos.className = 'pos';
  pos.textContent = `第 ${Number(rec.index) + 1} 张`;
  const meta = document.createElement('span');
  meta.className = 'meta';
  if (side === 'peer') {
    const now = wordsFor()[rec.index];
    meta.textContent = `收到的原词与版次保持不变；本屏该位置现为「${now}」`;
  } else {
    meta.textContent = rec.failed ? '联机失败，可重试' : (rec.seq ? `服务端序号 #${rec.seq}` : '提交中…');
  }
  li.append(badge, word, pos, meta);
  li.dataset.hitWord = rec.word;
  li.dataset.hitIndex = String(rec.index);
  li.dataset.layout = rec.layout || `V${rec.version}`;
  return li;
}

function renderSent() {
  const ul = $('sent');
  if (!ul) return;
  const items = state.sent.map((rec) => renderRecord(rec, 'host'));
  ul.replaceChildren(...items);
  const empty = $('sent-empty');
  if (empty) empty.hidden = state.sent.length > 0;
}

function renderMessages(records) {
  const ul = $('messages');
  if (!ul) return;
  const items = records.map((rec) => renderRecord(rec, 'peer'));
  ul.replaceChildren(...items);
  const empty = $('messages-empty');
  if (empty) empty.hidden = records.length > 0;
  if (records.length) {
    const last = records[records.length - 1];
    setStatus(`收到 ${last.layout || 'V' + last.version} · ${last.word}（第 ${Number(last.index) + 1} 张）`, 'ok');
  }
}

/* ---------------- 练习 / 正式发话 ---------------- */
function recordPractice(word, index) {
  state.practice.push({ word, index, zoom: state.zoom });
  bumpTick();
  const ol = $('practice-log');
  if (ol) {
    const li = document.createElement('li');
    li.textContent = `${word}（第 ${index + 1} 张，${state.zoom * 100}%）`;
    ol.appendChild(li);
  }
  const empty = $('practice-empty');
  if (empty) empty.hidden = true;
  setStatus(`练习预览 · ${word}（未发话，仅本屏）`, '');
}

function sendWord(word, index, version) {
  bumpTick();
  const rec = {
    id: uid(),
    pair: PAIR,
    from: ROLE,
    word,
    index,
    version,
    layout: version === 2 ? 'V2' : 'V1',
    at: new Date().toISOString(),
  };
  state.sent.push(rec);
  renderSent();
  // 同步反馈（键盘确认到这里的可见变化就是延迟主体，通常 < 5ms）
  setStatus(`表达 ${rec.layout} · ${word}（第 ${index + 1} 张）`, '');
  postRecord(rec);
}

async function postRecord(rec) {
  try {
    const res = await fetch(api('/board/send'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(rec),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    rec.seq = data.seq;
    rec.failed = false;
    renderSent();
    if (state.sent.indexOf(rec) === state.sent.length - 1) {
      setStatus(`已送达 #${data.seq} · ${rec.layout} · ${rec.word}`, 'ok');
    }
  } catch (err) {
    rec.failed = true;
    renderSent();
    if (!state.pending.some((x) => x.id === rec.id)) state.pending.push(rec);
    const retry = $('retry');
    if (retry) retry.hidden = false;
    setStatus(`未送达（已保留本屏）· ${rec.layout} · ${rec.word}，可点“重试未送达”`, 'warn');
  }
}

function commit(index) {
  const words = wordsFor();
  const word = words[index];
  if (!word) return;
  // 键盘确认同样作废任何正在进行的触控（旧屏半次接触绝不补发）
  invalidate('确认时布局已切换');
  if (state.practicing) recordPractice(word, index);
  else sendWord(word, index, state.version);
}

/* ---------------- 触屏：按下记录、松开按“手指下的可见卡”命中 ---------------- */
function onPointerDown(e) {
  const card = e.target && e.target.closest ? e.target.closest('button.card') : null;
  if (!card || !$('tiles') || !$('tiles').contains(card)) return;
  const index = Number(card.dataset.index);
  state.press = {
    pointerId: e.pointerId,
    index,
    x: e.clientX,
    y: e.clientY,
    epoch: state.epoch,
  };
  if (PEER) {
    setStatus(`只读预览：${card.textContent}`, '');
    return;
  }
  setStatus(`${state.practicing ? '练习·' : ''}按住 ${card.textContent}（松开确认）`, '');
}

function onPointerUp(e) {
  const press = state.press;
  if (press) {
    if (press.pointerId !== e.pointerId) return;
    state.press = null;
    resolvePress(press, e);
    return;
  }
  if (state.cancelled && state.cancelled.pointerId === e.pointerId) {
    const info = state.cancelled;
    state.cancelled = null;
    setStatus(`按住未松手时${info.reason || '切换了布局'}：本次接触已取消，未发话`, 'warn');
  }
}

function resolvePress(press, e) {
  if (press.epoch !== state.epoch) {
    setStatus('布局已切换：本次接触已取消，未发话', 'warn');
    return;
  }
  if (Math.hypot(e.clientX - press.x, e.clientY - press.y) > 8) {
    setStatus('移动超过阈值，已取消，未发话', '');
    return;
  }
  if (PEER) {
    const hit = document.elementFromPoint(e.clientX, e.clientY);
    const card = hit && hit.closest ? hit.closest('button.card') : null;
    if (card && $('tiles').contains(card)) {
      const idx = Number(card.dataset.index);
      setStatus(`搭档屏只读：${card.textContent}（第 ${idx + 1} 张）不会发话`, 'warn');
    } else {
      setStatus('搭档屏只读：不会发话', 'warn');
    }
    return;
  }
  // 权威命中：手指松开处实际可见的词卡（与放大倍率 / 滚动 / 页面缩放无关）
  const hit = document.elementFromPoint(e.clientX, e.clientY);
  const card = hit && hit.closest ? hit.closest('button.card') : null;
  if (!card || !$('tiles').contains(card)) {
    setStatus('松开位置不在词卡上，未发话', '');
    return;
  }
  const index = Number(card.dataset.index);
  const word = wordsFor()[index];
  if (!word) return;
  if (state.practicing) recordPractice(word, index);
  else sendWord(word, index, state.version);
}

/* ---------------- 键盘：逐卡到达，确认不改动词卡节点 ---------------- */
function bindKeyboard() {
  const tiles = $('tiles');
  if (!tiles) return;
  tiles.addEventListener('focusin', (e) => {
    const card = e.target.closest ? e.target.closest('button.card') : null;
    if (!card) return;
    state.tilesFocused = true;
    state.focusIndex = Number(card.dataset.index);
    updateRoving(state.focusIndex, tiles);
    card.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  });
  tiles.addEventListener('keydown', (e) => {
    const card = e.target.closest ? e.target.closest('button.card') : null;
    if (!card) return;
    if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
      if (e.repeat) return;
      e.preventDefault();
      e.stopPropagation();
      if (PEER) {
        setStatus('搭档屏只读：不会发话', 'warn');
        return;
      }
      commit(Number(card.dataset.index));
      return;
    }
    const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: 8, ArrowUp: -8 }[e.key];
    if (step) {
      const next = Number(card.dataset.index) + step;
      if (next >= 0 && next < wordsFor().length) {
        e.preventDefault();
        focusCard(next);
      }
    }
    if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      focusCard(e.key === 'Home' ? 0 : wordsFor().length - 1);
    }
  });
}

/* ---------------- 绑定 ---------------- */
function bindCommon() {
  window.addEventListener('pointerup', onPointerUp, true);
  window.addEventListener('pointercancel', (e) => {
    if (state.press && state.press.pointerId === e.pointerId) {
      state.press = null;
      setStatus('触摸被系统取消（滚动等），未发话', '');
    }
    if (state.cancelled && state.cancelled.pointerId === e.pointerId) state.cancelled = null;
  }, true);
  const tiles = $('tiles');
  if (tiles) tiles.addEventListener('pointerdown', onPointerDown);
  bindKeyboard();

  $('zoom').addEventListener('click', () => {
    invalidate('切换了放大倍率');
    state.zoom = state.zoom === 1 ? 2 : 1;
    applyZoomStyle();
    updateBadge();
    setStatus(`已切换到 ${state.zoom * 100}% 放大`, '');
  });
  // 输入焦点离开词卡后取消“重建时恢复焦点”，避免后续布局切换抢走输入框焦点
  document.addEventListener('focusout', (e) => {
    if (e.target && e.target.closest && e.target.closest('#tiles') && !(e.relatedTarget && e.relatedTarget.closest && e.relatedTarget.closest('#tiles'))) {
      state.tilesFocused = false;
      const tiles = $('tiles');
      if (tiles) updateRoving(0, tiles);  // 焦点离开后复位，下次 Tab 从首卡开始
    }
  });
}

function bindHost() {
  $('swap').addEventListener('click', () => {
    invalidate('切进/退出练习');
    state.practicing = !state.practicing;
    renderTiles();
    updateBadge();
    updateControls();
    if (state.practicing) {
      setStatus('练习预览：操作只留在本屏；确认采用后才用新布局发话', '');
    } else {
      setStatus(`已退出练习，回到${state.version === 2 ? ' V2' : ' V1'} 正式板`, '');
    }
  });
  $('adopt').addEventListener('click', async () => {
    invalidate('采用新布局');
    if (!state.practicing && state.version === 1) {
      setStatus('请先切进练习预览，再确认采用', 'warn');
      return;
    }
    if (state.version === 1) {
      state.practicing = false;
      state.version = 2;
      renderTiles();
      updateBadge();
      updateControls();
      setStatus('已采用 V2：喝水移到第 10 张，原位置改为“太亮”', 'ok');
    }
    try {
      const res = await fetch(api('/board/adopt'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ version: 2, pair: PAIR }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch (err) {
      setStatus('本屏已采用 V2；同步搭档屏失败，可再点“确认采用”重试', 'warn');
    }
  });
  $('retry').addEventListener('click', () => {
    const list = state.pending.splice(0);
    const retry = $('retry');
    if (retry) retry.hidden = true;
    list.forEach((rec) => {
      delete rec.failed;
      postRecord(rec);
    });
  });
  const reset = $('reset');
  if (reset) {
    reset.addEventListener('click', async () => {
      invalidate('恢复 V1 布局');
      state.practicing = false;
      state.version = 1;
      renderTiles();
      updateBadge();
      updateControls();
      setStatus('已恢复 V1：喝水回到第 2 张；已送达消息仍保留各自的版次', 'ok');
      try {
        await fetch(api('/board/adopt'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ version: 1, pair: PAIR }),
        });
      } catch (err) {
        setStatus('本屏已恢复 V1；同步搭档屏失败', 'warn');
      }
    });
  }
}

function bindPeer() {
  // 搭档屏只读：词卡仅用于同步布局 / 键盘浏览，不发送
  // （校验复用同一套 pointer / keydown，PEER 分支只提示）
}

/* ---------------- 搭档轮询：同步版次与收到的消息 ---------------- */
async function pollPeer() {
  try {
    const [st, ms] = await Promise.all([
      fetch(api('/board/state')).then((r) => r.json()),
      fetch(api('/board/messages')).then((r) => r.json()),
    ]);
    if (st && Number(st.version) && Number(st.version) !== state.version) {
      state.version = Number(st.version);
      if (!state.practicing) renderTiles();
      updateBadge();
    }
    const records = (ms && ms.messages) || [];
    if (records.length !== state.lastPeerCount) {
      state.lastPeerCount = records.length;
      renderMessages(records);
    }
  } catch (err) {
    /* 轮询失败保持现状；下一轮重试 */
  }
}

/* ---------------- 启动 ---------------- */
mount();
renderTiles();
updateBadge();
updateControls();
applyZoomStyle();
if (PEER) {
  setStatus('等待表达者…', '');
  pollPeer();
  setInterval(pollPeer, 120);
} else {
  setStatus('就绪：点按可见词卡即可发话', '');
}

// 供自动化 / 自检读取的状态快照
window.__board = {
  get role() { return state.role; },
  get pair() { return PAIR; },
  get version() { return state.version; },
  get practicing() { return state.practicing; },
  get zoom() { return state.zoom; },
  get epoch() { return state.epoch; },
  get tick() { return state.tick; },
  get sent() { return state.sent; },
  get practice() { return state.practice; },
  get words() { return wordsFor().slice(); },
};
