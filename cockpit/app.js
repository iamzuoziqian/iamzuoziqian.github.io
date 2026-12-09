/* 座舱 HMI 前端逻辑：不依赖框架。
   两个通道：
     - 打字/快捷指令 → POST /api/chat
     - 语音           → 后端常驻唤醒自己识别，前端只轮询事件（/api/wake/events）
   两条通道最终渲染的是同一个 payload，所以「说」和「打字」的结果完全一致。 */

const $ = (id) => document.getElementById(id);
const stage = $('stage');
const feed = $('feed');

let ZONE = 'driver';
const ZONE_CN = { driver: '主驾', passenger: '副驾', rear_left: '左后', rear_right: '右后' };

/* ---------- 舞台缩放 ---------- */
function fit() {
  const s = Math.min(window.innerWidth / 1920, window.innerHeight / 1080);
  stage.style.transform = `scale(${s})`;
  stage.style.marginLeft = `${(window.innerWidth - 1920 * s) / 2}px`;
  stage.style.marginTop = `${(window.innerHeight - 1080 * s) / 2}px`;
}
window.addEventListener('resize', fit);
fit();

function tick() {
  const d = new Date();
  $('clock').textContent = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
tick(); setInterval(tick, 15000);

/* ---------- 车况 ---------- */
const STATE_LABEL = [
  ['空调', (s) => s.ac_on ? `${Math.round(s.ac_temp)}°C · ${s.ac_fan}档` : '关闭', (s) => s.ac_on],
  ['车窗', (s) => `主${s.window_fl}% 副${s.window_fr}%`, (s) => s.window_fl > 0 || s.window_fr > 0],
  ['座椅加热', (s) => s.seat_heat_driver ? `${s.seat_heat_driver}档` : '关闭', (s) => s.seat_heat_driver > 0],
  ['氛围灯', (s) => s.ambient_on ? `${({ warm: '暖', cool: '冷', blue: '蓝', purple: '紫' })[s.ambient_color] || ''} ${s.ambient_brightness}%` : '关闭', (s) => s.ambient_on],
  ['媒体', (s) => s.media_playing ? (s.media_track || '播放中') : '暂停', (s) => s.media_playing],
  ['导航', (s) => s.nav_destination || '未设置', (s) => !!s.nav_destination],
];

function renderState(st) {
  if (!st) return;
  $('gauge-soc').textContent = st.soc;
  $('soc-txt').textContent = `${st.soc}%`;
  $('v-range').textContent = `${st.range_km} km`;
  $('v-cabin').textContent = `${st.cabin_temp} °C`;
  $('v-gear').textContent = st.gear;
  const c = 2 * Math.PI * 50;
  $('ring').setAttribute('stroke-dasharray', c.toFixed(0));
  $('ring').setAttribute('stroke-dashoffset', (c * (1 - st.soc / 100)).toFixed(0));
  $('state-grid').innerHTML = STATE_LABEL.map(([label, fmt, isOn]) => {
    const on = isOn(st);
    return `<div class="st ${on ? 'on' : ''}"><span>${label}</span><b>${fmt(st)}</b></div>`;
  }).join('');
}

/* ---------- 对话渲染 ---------- */
function addUser(text, voice = false) {
  feed.querySelector('.welcome')?.remove();   // 开场引导只在真正空着时出现
  const el = document.createElement('div');
  el.className = 'msg msg-user';
  el.innerHTML = '<div class="bubble"></div>';
  el.querySelector('.bubble').textContent = (voice ? '🎙 ' : '') + text;
  feed.appendChild(el);
  scrollFeed();
}

function addThinking() {
  const el = document.createElement('div');
  el.className = 'msg msg-ai';
  el.innerHTML = `<div class="ai-dot"><i></i></div>
    <div class="ai-body"><div class="thinking"><i></i><i></i><i></i></div></div>`;
  feed.appendChild(el);
  scrollFeed();
  return el;
}

const TOOL_CN = {
  ac_control: '空调控制', window_control: '车窗控制', sunroof_control: '天窗控制',
  trunk_control: '后备箱', seat_heat: '座椅加热', ambient_light: '氛围灯',
  media_control: '媒体播放', volume_control: '音量', navigation: '导航',
  query_vehicle: '车况查询', apply_scene: '场景模式', apply_custom_scene: '我的场景',
  create_scene: '保存场景',
};
const FIELD_CN = {
  on: '开关', temp: '温度', fan: '风量', mode: '模式', power: '电源',
  window_fl: '主驾车窗', window_fr: '副驾车窗', window_rl: '左后车窗', window_rr: '右后车窗',
  sunroof: '天窗', trunk_open: '后备箱',
  seat_heat_driver: '主驾加热', seat_heat_passenger: '副驾加热',
  ambient_on: '氛围灯', color: '颜色', b: '亮度', playing: '播放', track: '曲目',
  volume: '音量', destination: '目的地', eta_min: '预计分钟', soc: '电量', range_km: '续航',
  ac_on: '空调', ac_temp: '温度', ac_fan: '风量', ac_mode: '模式',
  ambient_color: '颜色', ambient_brightness: '亮度',
  nav_destination: '导航', media_track: '曲目', media_playing: '播放',
  cabin_temp: '车内温度', seat_heat_driver: '主驾加热', seat_heat_passenger: '副驾加热',
};
const VALUE_CN = {
  true: '开', false: '关', auto: '自动', face: '吹脸', feet: '吹脚', defrost: '除雾',
  warm: '暖色', cool: '冷色', blue: '蓝色', purple: '紫色', open: '打开', close: '关闭',
  play: '播放', pause: '暂停', next: '下一首', prev: '上一首', driver: '主驾',
  passenger: '副驾', both: '两侧', rest: '小憩', party: '派对', camping: '露营', drive: '驾驶',
};

function fmtEvidence(ev) {
  const one = (o, side) => {
    if (typeof o !== 'object' || o === null) {
      const v = String(o);
      return `${side} <b>${VALUE_CN[v] || v || '—'}</b>`;
    }
    const s = Object.entries(o).map(([k, v]) => {
      const name = FIELD_CN[k] || k;
      const val = VALUE_CN[String(v)] || (v === '' ? '—' : v);
      return `${name} <b>${val}</b>`;
    }).join(' · ');
    return `${side} ${s}`;
  };
  return `${one(ev.before, '动作前')} <span class="arrow-mini">→</span> ${one(ev.after, '动作后')}`;
}

function renderAi(data) {
  const el = document.createElement('div');
  el.className = 'msg msg-ai';

  const execs = (data.steps || []).filter(s => s.tool).map((s) => {
    const ok = s.ok !== false;
    const tag = ok
      ? `<span class="tag tag-ok">${s.tool === 'create_scene' ? '已保存' : '已执行'}</span>`
      : `<span class="tag tag-warn">${s.need_confirm ? '待确认' : '未执行'}</span>`;
    const ev = s.evidence ? `<div class="evidence">${fmtEvidence(s.evidence)}</div>` : '';
    return `<div class="exec">
      <div class="exec-row">
        <div class="exec-name"><span class="bar ${ok ? '' : 'fail'}"></span>${TOOL_CN[s.tool] || s.tool}<code>${s.tool}</code></div>
        ${tag}
      </div>${ev}</div>`;
  }).join('');

  const srcMap = { rule: '规则快路径 · 0 次模型调用', llm: '大模型规划', kb: '内置车书',
                   context: '上下文指代', scene: '我的场景' };
  const srcTag = srcMap[data.source] || `端到端 ${data.latency_ms?.total || 0} ms`;

  el.innerHTML = `<div class="ai-dot"><i></i></div>
    <div class="ai-body">
      <div class="ai-text"></div>
      <div class="ai-meta">
        <span class="tag tag-ghost">${srcTag}</span>
        ${data.zone ? `<span class="tag tag-info">${ZONE_CN[data.zone] || data.zone}</span>` : ''}
        ${data.zone_note ? `<span class="tag tag-ghost">${data.zone_note}</span>` : ''}
        ${data.trace_id ? `<span class="tag tag-ghost">trace ${data.trace_id}</span>` : ''}
      </div>
      ${execs}
    </div>`;
  el.querySelector('.ai-text').textContent = data.reply;

  if (data.scene_suggestion) {
    const box = document.createElement('div');
    box.className = 'card-suggest';
    box.innerHTML = `<p></p><div class="row">
      <button class="mini primary" data-act="yes">存成「${data.scene_suggestion.name}」</button>
      <button class="mini" data-act="no">不用</button></div>`;
    box.querySelector('p').textContent = data.scene_suggestion.text;
    box.querySelector('[data-act=yes]').addEventListener('click', () => send('存'));
    box.querySelector('[data-act=no]').addEventListener('click', () => send('不用'));
    el.querySelector('.ai-body').appendChild(box);
  }

  feed.appendChild(el);
  scrollFeed();
}

function renderCards(data) {
  const box = $('cards');
  if (data.cards && data.cards.length) {
    if (box.querySelector('.empty')) box.innerHTML = '';
    data.cards.forEach((c) => {
      const el = document.createElement('div');
      el.className = 'card';
      el.innerHTML = `<div class="card-top"><span>${c.title}</span><i>${c.type === 'confirm' ? '待确认' : '已核实'}</i></div>
        <b></b><em></em>`;
      el.querySelector('b').textContent = c.value || '—';
      el.querySelector('em').textContent = c.sub || '';
      box.prepend(el);
    });
    while (box.children.length > 3) box.lastElementChild.remove();
  }
  $('trace-tag').textContent = data.trace_id ? `trace ${data.trace_id}` : '—';
}

function scrollFeed() { feed.scrollTop = feed.scrollHeight; }

/* ---------- 发请求 ---------- */
async function send(text, confirm = null) {
  if (!text && !confirm) return;
  if (text) addUser(text);
  const thinking = addThinking();
  try {
    const r = await fetch('/api/chat', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, sid: 'hmi', confirm, zone: ZONE }),
    });
    const data = await r.json();
    thinking.remove();
    renderAi(data);
    renderCards(data);
    renderState(data.state);
    if (data.scene_suggestion) renderScenes();
    if (data.need_confirm) openConfirm(data.need_confirm, text);
    speak(data.reply);
  } catch (e) {
    thinking.remove();
    renderAi({ reply: '服务没连上，检查后端是不是还在跑。', steps: [], source: 'error' });
  }
}

/* ---------- 确认流 ---------- */
let cdTimer = null, pending = null;
function openConfirm(info, originText) {
  pending = { info, originText };
  $('confirm-title').textContent = info.tool === 'trunk_control' ? '开启后备箱' : '执行危险动作';
  $('confirm-sub').textContent = '这一步会改变车外状态，确认周围无人再继续。' +
    `（票据 ${info.ticket_id}，${info.ttl} 秒内有效）`;
  $('confirm-layer').classList.add('show');
  let left = info.ttl || 30;
  $('cd').textContent = left;
  clearInterval(cdTimer);
  cdTimer = setInterval(() => {
    left -= 1;
    $('cd').textContent = Math.max(left, 0);
    if (left <= 0) closeConfirm();
  }, 1000);
}
function closeConfirm() {
  clearInterval(cdTimer);
  $('confirm-layer').classList.remove('show');
}
$('btn-cancel').addEventListener('click', () => { closeConfirm(); pending = null; });
$('btn-confirm').addEventListener('click', () => {
  if (!pending) return;
  const p = pending; closeConfirm(); pending = null;
  send('', { tool: p.info.tool, args: p.info.args, ticket_id: p.info.ticket_id });
});

/* ---------- 播报：先告诉后端"我在说话"，让它别听自己 ---------- */
let audioEl = null, speakTimer = null;

async function setSpeaking(on) {
  try { await fetch('/api/wake/speaking', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ on }),
  }); } catch { /* 忽略 */ }
}

function stopSpeaking() {
  if (audioEl) { audioEl.pause(); audioEl.currentTime = 0; audioEl = null; }
  if (window.speechSynthesis) speechSynthesis.cancel();
  clearTimeout(speakTimer);
  setSpeaking(false);
  $('pill-mode').querySelector('.led').className = 'led led-ok';
}

async function speak(text) {
  if (!text) return;
  await setSpeaking(true);
  try {
    const r = await fetch('/api/tts', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    });
    if (!r.ok) throw new Error('tts');
    const blob = await r.blob();
    audioEl = new Audio(URL.createObjectURL(blob));
    audioEl.addEventListener('ended', () => { stopSpeaking(); });
    audioEl.play().catch(() => stopSpeaking());
  } catch {
    if (window.speechSynthesis) {
      const u = new SpeechSynthesisUtterance(text);
      u.lang = 'zh-CN'; u.rate = 1.05;
      u.onend = () => stopSpeaking();
      speechSynthesis.cancel(); speechSynthesis.speak(u);
    } else {
      stopSpeaking();
    }
  }
}

/* 除了说话插嘴，点屏幕任意处也能停播报（安静环境下更快） */
stage.addEventListener('click', (e) => {
  if (e.target.closest('#mic') || e.target.closest('.zone')) return;
  if (audioEl || (window.speechSynthesis && speechSynthesis.speaking)) stopSpeaking();
});

/* ---------- 语音：常驻引擎 + 事件轮询 ---------- */
let lastSeq = 0, wake = { mic: 'off', level: 0, wakes: 0, utterances: 0, state: 'idle' };

function renderWake(s) {
  wake = { ...wake, ...s };
  const on = s.mic === 'on';
  $('mic').className = `mic-btn ${on ? 'live' : 'off'}`;
  const pill = $('pill-mode');
  let txt = '唤醒待机', cls = 'led-ok';
  if (!on) { txt = '麦克风关闭'; cls = 'led-idle'; }
  else if (s.state === 'listening') { txt = '聆听中'; cls = 'led-live'; }
  else if (s.state === 'awake') { txt = '已唤醒'; cls = 'led-live'; }
  else if (s.state === 'speaking') { txt = '播报中'; cls = 'led-live'; }
  $('mode-txt').textContent = txt;
  pill.querySelector('.led').className = `led ${cls}`;

  $('v-state').textContent = on ? (s.state === 'speaking' ? '播报中' : '常驻监听') : '麦克风已关';
  // 设备全名是「麦克风 (Realtek(R) Audio)」，塞进状态条只会被截成半截括号；
  // 正文只留能指导操作的信息，硬件名放 title 里供排查用
  $('v-sub').textContent = on
    ? `说「${s.wake_word}」唤醒 · 离线识别`
    : '点左侧按钮恢复常驻唤醒';
  $('voice').title = on && s.device ? `采集设备：${s.device}` : '';
  $('v-count').textContent = `唤醒 ${s.wakes || 0} · 识别 ${s.utterances || 0}`;
  const pct = Math.min(100, Math.round((s.level || 0) * 380));
  $('v-meter').style.width = `${Math.max(2, pct)}%`;
  $('v-meter').style.background = (s.level || 0) * 4000 > (s.threshold || 220)
    ? 'var(--jade)' : 'var(--ink-4)';
  // 门限标记跟着噪声底走，让屏幕上"该多大才算人声"看得见
  if (s.threshold) {
    $('v-thr').style.left = `${Math.min(98, Math.round(s.threshold / 3800 * 100))}%`;
  }
  if (s.error) $('hint').textContent = `麦克风不可用：${s.error}；可以直接打字。`;
}

async function pollStatus() {
  try {
    const r = await fetch('/api/wake/status');
    renderWake(await r.json());
  } catch { /* 后端未起 */ }
}

function onWakeEvent(ev) {
  if (ev.type === 'heard') {
    $('v-txt').textContent = `听到：${ev.text}`;
    $('v-txt').classList.remove('wake');
  } else if (ev.type === 'wake') {
    $('v-txt').textContent = `已唤醒「${ev.word}」`;
    $('v-txt').classList.add('wake');
  } else if (ev.type === 'prompt') {
    addUser(ev.text, true);
    const el = document.createElement('div');
    el.className = 'msg msg-ai';
    el.innerHTML = `<div class="ai-dot"><i></i></div>
      <div class="ai-body"><div class="ai-text" style="color:var(--ink-3)"></div></div>`;
    el.querySelector('.ai-text').textContent = `我在（${ev.ttl} 秒内说指令）`;
    feed.appendChild(el); scrollFeed();
    speak(ev.text);
  } else if (ev.type === 'result' && ev.payload) {
    addUser(ev.text, true);
    renderAi(ev.payload);
    renderCards(ev.payload);
    renderState(ev.payload.state);
    if (ev.payload.scene_suggestion) renderScenes();
    speak(ev.payload.reply);
  } else if (ev.type === 'barge_in') {
    // 播报中用户插话：立刻停播报，把这段话让出来。
    // 引擎那边已经切到聆听态，会接着把后面的话识别成新指令。
    stopSpeaking();
    $('v-txt').textContent = `你插话了（${ev.level}），已停播报`;
    $('v-txt').classList.add('wake');
  } else if (ev.type === 'ignored') {
    // 演示态忽略：环境噪音被识别成半句话是离线模型的常态，写进界面只会误导
    if (DEMO) return;
    $('v-txt').textContent = `不是对我说的：${ev.text}`;
    $('v-txt').classList.remove('wake');
  } else if (ev.type === 'dispatch_error') {
    $('hint').textContent = `语音链路出错：${ev.error}`;
  }
}

async function pollEvents() {
  try {
    const r = await fetch(`/api/wake/events?since=${lastSeq}`);
    const d = await r.json();
    (d.events || []).forEach(onWakeEvent);
    if (d.seq) lastSeq = d.seq;
  } catch { /* 忽略 */ }
}

/* ---------- 音区 ---------- */
function setZone(z) {
  ZONE = z;
  $('zone-txt').textContent = ZONE_CN[z] || z;
  document.querySelectorAll('.zone').forEach(b => b.classList.toggle('on', b.dataset.zone === z));
  fetch('/api/wake/zone', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ zone: z }),
  }).catch(() => {});
}
document.querySelectorAll('.zone').forEach(b => b.addEventListener('click', () => setZone(b.dataset.zone)));

/* ---------- 浏览器录音（手机 / 远程访问）----------
   为什么需要这一段：/api/wake/mic 开关的是「服务器那台机器的声卡」。
   手机连过来点它，等于让你对着电脑说话，手机上不会有任何反应 ——
   这不是 bug，是那个接口的语义本来就这么定义的。
   远程访问要的是浏览器自己的麦克风：录成 16k 单声道 PCM 直接送 /api/asr，
   和本地识别走的是同一个 Vosk 模型、同一条意图链路。
   限制：http 页面除 localhost 外浏览器一律不给麦克风权限，所以手机必须走 https。 */
const LOCAL_HOSTS = ['127.0.0.1', 'localhost', '::1', ''];
const HAS_MIC_API = !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
const USE_BROWSER_MIC = HAS_MIC_API && !LOCAL_HOSTS.includes(location.hostname);
const MIC_MAX_S = 30;                 // 单次最长录 30 秒，防止误触按住不放

let recCtx = null, recStream = null, recProc = null, recSrc = null;
let recChunks = [], recActive = false, recSamples = 0;

// 设备采样率不一定是 16k（Safari 常给 44.1k），Vosk 只吃 16k，这里线性插值降采样
function resampleTo16k(f32, srcRate) {
  if (srcRate === 16000) return f32;
  const ratio = srcRate / 16000;
  const out = new Float32Array(Math.floor(f32.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const pos = i * ratio, i0 = Math.floor(pos), i1 = Math.min(i0 + 1, f32.length - 1);
    out[i] = f32[i0] + (f32[i1] - f32[i0]) * (pos - i0);
  }
  return out;
}

async function startRec() {
  if (recActive || !USE_BROWSER_MIC) return;
  try {
    recStream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
  } catch (e) {
    $('hint').textContent = '拿不到麦克风（' + (e.name || 'Error') + '）：需要 https 页面并授权。';
    return;
  }
  const AC = window.AudioContext || window.webkitAudioContext;
  recCtx = new AC();
  recSrc = recCtx.createMediaStreamSource(recStream);
  recProc = recCtx.createScriptProcessor(4096, 1, 1);
  recChunks = []; recSamples = 0;
  recProc.onaudioprocess = (ev) => {
    if (!recActive) return;
    recChunks.push(new Float32Array(ev.inputBuffer.getChannelData(0)));  // 必须复制，缓冲区会被复用
    recSamples += ev.inputBuffer.length;
    if (recSamples > recCtx.sampleRate * MIC_MAX_S) stopRec();
  };
  recSrc.connect(recProc);
  recProc.connect(recCtx.destination);
  recActive = true;
  $('mic').className = 'mic-btn live';
  $('hint').textContent = '正在听… 松开结束';
}

async function stopRec() {
  if (!recActive) return;
  recActive = false;
  const rate = recCtx ? recCtx.sampleRate : 16000;
  try { recProc.disconnect(); recSrc.disconnect(); } catch {}
  try { recStream.getTracks().forEach(t => t.stop()); } catch {}
  try { await recCtx.close(); } catch {}
  recProc = recSrc = recCtx = recStream = null;
  $('mic').className = 'mic-btn off';

  const total = recChunks.reduce((n, c) => n + c.length, 0);
  if (total < rate * 0.4) {
    recChunks = [];
    $('hint').textContent = '太短了，按住多说一会儿。';
    return;
  }
  const all = new Float32Array(total);
  let off = 0;
  for (const c of recChunks) { all.set(c, off); off += c.length; }
  recChunks = [];

  const rs = resampleTo16k(all, rate);
  const pcm16 = new Int16Array(rs.length);
  for (let i = 0; i < rs.length; i++) {
    const s = Math.max(-1, Math.min(1, rs[i]));
    pcm16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }

  $('hint').textContent = '识别中…';
  try {
    const r = await fetch('/api/asr?sr=16000', {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' },
      body: pcm16.buffer,
    });
    if (!r.ok) {
      const d = await r.json().catch(() => ({}));
      throw new Error(d.detail || ('HTTP ' + r.status));
    }
    const d = await r.json();
    if (!d.text) { $('hint').textContent = '没听清，再说一次。'; return; }
    $('hint').textContent = '';
    await send(d.text);
  } catch (e) {
    $('hint').textContent = '识别失败：' + e.message;
  }
}

/* ---------- 麦克风开关 ---------- */
$('mic').addEventListener('click', async () => {
  if (USE_BROWSER_MIC) return;        // 远程访问走下面的「按住说话」
  const turnOn = wake.mic !== 'on';
  try {
    const r = await fetch('/api/wake/mic', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ on: turnOn }),
    });
    const d = await r.json();
    renderWake(d);
    if (!turnOn) $('hint').textContent = '常驻唤醒已停，打字照常可用。';
  } catch (e) {
    $('hint').textContent = '麦克风开关失败，检查后端。';
  }
});

/* ---------- 按住说话（远程访问时替换麦克风按钮的语义）---------- */
if (USE_BROWSER_MIC) {
  const btn = $('mic');
  btn.title = '按住说话';
  btn.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    try { btn.setPointerCapture(e.pointerId); } catch {}
    startRec();
  });
  btn.addEventListener('pointerup', (e) => { e.preventDefault(); stopRec(); });
  btn.addEventListener('pointercancel', () => stopRec());
  if ($('v-sub')) $('v-sub').textContent = '按住麦克风说话，不用打字';
  $('hint').textContent = '按住麦克风说话';
} else if (!HAS_MIC_API && !LOCAL_HOSTS.includes(location.hostname)) {
  // http + 非 localhost：浏览器物理上就不给麦克风，这个绕不过去，只能换 https
  $('hint').textContent = 'http 页面拿不到麦克风，用 https 链接才能说话；也可以直接打字';
}

/* ---------- 总线报文 ---------- */
async function pollFrames() {
  try {
    const r = await fetch('/api/bus/frames?limit=6');
    const d = await r.json();
    // 硬件还是虚拟要说清楚：这条决定了整套东西离真车有多远
    $('bus-tag').textContent = d.backend !== 'can' ? d.backend
      : (d.hardware ? `${d.interface} · 硬件` : `${d.interface} · 虚拟`);
    const rows = (d.frames || []).slice(0, 6).map(f => {
      const bytes = (f.data || '').split(' ').slice(0, 5).join(' ');
      return `<div class="can-row ${f.id === 'SOA' ? 'soa' : ''}">
        <code>${f.id}</code><span>${f.name}</span><em>${bytes}</em></div>`;
    }).join('');
    $('can-list').innerHTML = rows || '<div class="can-row"><code>—</code><span>等待流量</span><em></em></div>';
  } catch { /* 忽略 */ }
}

/* ---------- 诊断（UDS 0x19）---------- */
async function pollDiag() {
  try {
    const r = await fetch('/api/diag');
    const d = await r.json();
    const active = (d.dtcs || []).filter(x => x.failed);
    const el = $('pill-dtc');
    if (!el) return;
    el.classList.toggle('bad', active.length > 0);
    $('dtc-led').className = 'led ' + (active.length ? 'led-bad' : 'led-ok');
    $('dtc-txt').textContent = active.length
      ? `${active[0].code} · ${active.length} 条`
      : (d.dtcs && d.dtcs.length ? `历史 ${d.dtcs.length}` : '无故障');
    el.title = `UDS ${d.ids || '0x7E0 → 0x7E8'} · 会话 ${d.session || '默认'}`;
  } catch { /* 忽略 */ }
}

/* ---------- 场景 ---------- */
const BASE_SUGGEST = ['空调调到 22 度', '主驾车窗开一半', '小憩模式', '电量还剩多少'];
async function renderScenes() {
  let learned = [];
  try {
    const r = await fetch('/api/scenes');
    learned = (await r.json()).scenes || [];
  } catch { /* 忽略 */ }
  const chips = learned.map(s =>
    `<button class="chip chip-scene" data-scene="${s.name}">${s.name}模式`
    + `<s class="del" data-del="${s.name}" title="删除这个场景">×</s></button>`).join('');
  const base = BASE_SUGGEST.map(s => `<button class="chip">${s}</button>`).join('');
  $('suggest').innerHTML = chips + base;
  $('suggest').querySelectorAll('.del').forEach(x => x.addEventListener('click', async (e) => {
    e.stopPropagation();               // 别把「删除」当成「应用」
    const r = await fetch('/api/scenes/delete', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: x.dataset.del }),
    });
    const d = await r.json();
    renderScenes();
    $('hint').textContent = d.ok ? `已删掉「${x.dataset.del}模式」。` : '没找到这个场景。';
  }));
  $('suggest').querySelectorAll('.chip').forEach(b => b.addEventListener('click', (e) => {
    if (e.target.classList.contains('del')) return;
    send(b.dataset.scene ? `${b.dataset.scene}模式` : b.textContent);
  }));
}

/* ---------- 输入 ---------- */
function submit() {
  const v = $('input').value.trim();
  if (!v) return;
  $('input').value = '';
  send(v);
}
$('send').addEventListener('click', submit);
$('input').addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });

$('btn-reset').addEventListener('click', async () => {
  await fetch('/api/reset', { method: 'POST' });
  feed.innerHTML = '';
  lastSeq = 0;
  $('cards').innerHTML = `<div class="empty"><p>说一句话，这里会列出每一步的执行回执</p></div>`;
  boot();
});

/* ---------- 启动 ---------- */
async function boot() {
  await renderScenes();
  setZone(ZONE);
  pollStatus(); pollEvents(); pollFrames();
  setInterval(pollStatus, 600);
  setInterval(pollEvents, 400);
  setInterval(pollFrames, 1500);
  setInterval(pollDiag, 2500);
  pollDiag();
  try {
    const r = await fetch('/api/state');
    const d = await r.json();
    renderState(d.state);
    $('engine-tag').textContent = d.bus && d.bus.hardware
      ? '离线识别 + 硬件 CAN · 断网可用'
      : '离线识别 + 虚拟 CAN · 断网可用';
  } catch { /* 后端未启动 */ }
}
boot();

/* ---------- 演示：?demo=1 走真实语音链路，用于截图与验收 ---------- */
const DEMO = new URLSearchParams(location.search).get('demo');

/* 演示前先把常驻麦克风打开，否则顶栏会显示「麦克风关闭」，与语音链路自相矛盾 */
async function demoWakeOn() {
  try {
    await fetch('/api/wake/mic', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ on: true }),
    });
  } catch { /* 没有麦克风也不影响打字演示 */ }
}

/* ?demo=2：演示习惯学习——同一套动作做两遍，看它自己提议存成场景 */
if (DEMO === '2') {
  (async () => {
    await fetch('/api/reset', { method: 'POST' });
    feed.innerHTML = '';
    $('cards').innerHTML = '';
    lastSeq = 0;
    for (const s of ['空调调到 22 度，导航去公司', '空调调到 22 度，导航去公司']) {
      await send(s);
      await new Promise(r => setTimeout(r, 300));
    }
    await pollFrames();
    await demoWakeOn();
    $('v-txt').textContent = '—';
    document.title = '小舟 HMI · ready';
  })();
} else if (DEMO) {
  (async () => {
    await fetch('/api/reset', { method: 'POST' });
    feed.innerHTML = '';
    $('cards').innerHTML = '';
    lastSeq = 0;

    // 第一句：合成语音 → 常驻引擎 → 唤醒 → 执行（整条链路真的跑一遍）
    await fetch('/api/wake/say', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '小舟小舟，把空调调到二十二度', zone: 'driver', wait: true }),
    });
    await pollEvents();
    await new Promise(r => setTimeout(r, 300));

    // 第二句：副驾音区，验证"同一句话按座位落到不同的窗"
    setZone('passenger');
    await new Promise(r => setTimeout(r, 200));
    await send('打开车窗');
    await new Promise(r => setTimeout(r, 300));
    await send('电量还剩多少');
    await new Promise(r => setTimeout(r, 300));
    await pollFrames();
    // 最后才开常驻麦克风：顶栏显示「常驻监听」，和语音链路一致
    await demoWakeOn();
    $('v-txt').textContent = '—';
    document.title = '小舟 HMI · ready';
  })();
}
