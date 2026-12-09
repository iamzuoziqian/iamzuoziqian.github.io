/*!
 * 小舟座舱 · 在线演示的本地 mock 层
 * ---------------------------------------------------------------------------
 * 为什么需要这个文件：
 *   完整版小舟座舱是 FastAPI + 离线语音模型的后端服务，GitHub Pages 只能托管
 *   静态文件、跑不了 Python。这里拦截全部 /api/* 请求，用预置数据把整套 HMI
 *   跑起来，让访客能看到真实交互形态（状态栏、CAN 报文、意图执行、二次确认）。
 *
 * 与真实版本的差别（页面上已标注）：
 *   1. 对话回复由本地规则匹配生成，不调用大模型
 *   2. 车辆状态是模拟值，不对接真实 CAN 总线
 *   3. 语音识别不可用，需用键盘输入
 * ---------------------------------------------------------------------------
 */
(function () {
  'use strict';

  /* ===================== 车辆状态（模拟） ===================== */
  var STATE = {
    ac_on: true, ac_temp: 22.0, ac_fan: 3, ac_mode: 'auto',
    window_fl: 0, window_fr: 0, window_rl: 0, window_rr: 0, sunroof: 0,
    trunk_open: false,
    seat_heat_driver: 0, seat_heat_passenger: 0,
    ambient_on: true, ambient_color: '冰蓝', ambient_brightness: 40,
    media_playing: false, media_track: '', volume: 35,
    nav_destination: '',
    soc: 68, range_km: 412, cabin_temp: 23.5,
    speed: 0, gear: 'P', odometer: 18642,
    tire_pressure: { '左前': 2.4, '右前': 2.4, '左后': 2.3, '右后': 2.3 }
  };

  /* ===================== CAN 报文（模拟） ===================== */
  var FRAMES = [];
  function pushFrame(id, name, changes) {
    var parts = [];
    for (var k in changes) {
      if (Object.prototype.hasOwnProperty.call(changes, k)) parts.push(k + '=' + changes[k]);
    }
    FRAMES.unshift({
      ts: Date.now() / 1000,
      id: id,
      name: name,
      data: parts.join(' '),
      decoded: changes
    });
    if (FRAMES.length > 12) FRAMES.pop();
  }
  pushFrame('0x1A0', 'VCU_STATUS', { Soc: 68, RangeKm: 412, Speed: 0, Gear: 'P' });
  pushFrame('0x2B0', 'HVAC_STATUS', { HvacPower: 1, HvacTempSet: 22.0, HvacFanLevel: 3 });
  pushFrame('0x3C0', 'BCM_STATUS', { WindowFL: 0, WindowFR: 0, SunroofPos: 0, TrunkState: 0 });

  /* ===================== 场景（模拟） ===================== */
  var SCENES = [
    { name: '上班通勤', steps: [{ tool: 'ac_control', args: { temp: 24 } }, { tool: 'navigation', args: { dest: '公司' } }], uses: 12, created: '2026-11-28' },
    { name: '夜间回家', steps: [{ tool: 'seat_heat', args: { driver: 2 } }, { tool: 'ambient_light', args: { color: '暖橙', b: 55 } }], uses: 7, created: '2026-11-30' }
  ];

  /* ===================== 工具函数 ===================== */
  var traceSeq = 4100;
  function nextTrace() { traceSeq += 1; return 'tr-' + traceSeq; }

  function num(text, def) {
    var m = String(text).match(/(\d+(?:\.\d+)?)/);
    return m ? parseFloat(m[1]) : def;
  }

  function snap() {
    var o = {};
    for (var k in STATE) {
      if (Object.prototype.hasOwnProperty.call(STATE, k)) o[k] = STATE[k];
    }
    o.tire_pressure = {};
    for (var t in STATE.tire_pressure) {
      if (Object.prototype.hasOwnProperty.call(STATE.tire_pressure, t)) {
        o.tire_pressure[t] = STATE.tire_pressure[t];
      }
    }
    return o;
  }

  /* ===================== 意图规则 ===================== */
  /* 返回 {reply, steps, cards, source, need_confirm, scene_suggestion} */
  function handleChat(text, confirm) {
    var t = String(text || '').trim();
    var source = 'rule';
    var steps = [], cards = [], need = null, suggest = null, reply = '';

    /* ---- 二次确认的应答 ---- */
    if (confirm) {
      if (confirm.yes) {
        STATE.trunk_open = true;
        pushFrame('0x3C0', 'BCM_STATUS', { TrunkState: 1 });
        steps.push({ tool: 'trunk_control', ok: true, args: { open: true } });
        return {
          reply: '后备箱已开启，注意后方来车。关闭时说一句「关后备箱」就行。',
          steps: steps, cards: cards, source: source, trace_id: nextTrace()
        };
      }
      return { reply: '好的，已取消，没有执行。', steps: [], cards: [], source: source, trace_id: nextTrace() };
    }

    /* ---- 空调 ---- */
    if (/空调|温度|暖和|凉快|制冷|制热/.test(t)) {
      var temp = num(t, STATE.ac_temp);
      if (temp > 30) temp = 30;
      if (temp < 16) temp = 16;
      var beforeAc = { temp: STATE.ac_temp, fan: STATE.ac_fan };
      STATE.ac_on = true;
      STATE.ac_temp = temp;
      pushFrame('0x2B0', 'HVAC_STATUS', { HvacPower: 1, HvacTempSet: temp, HvacFanLevel: STATE.ac_fan });
      steps.push({
        tool: 'ac_control', ok: true, args: { on: true, temp: temp },
        evidence: { temp: temp, fan: STATE.ac_fan }, _prev: beforeAc
      });
      cards.push({ title: '设定温度', value: temp.toFixed(1) + ' °C', sub: '回读自 HvacTempSet' });
      reply = '空调已调到 ' + temp + ' 度，风量 ' + STATE.ac_fan + ' 档。';
    }
    /* ---- 车窗 ---- */
    else if (/车窗|窗户|开窗|关窗/.test(t)) {
      var open = !/关|闭合/.test(t);
      var sigMap = { window_fl: 'WindowFL', window_fr: 'WindowFR', window_rl: 'WindowRL', window_rr: 'WindowRR' };
      var which = /副驾|右前/.test(t) ? 'window_fr' : (/左后/.test(t) ? 'window_rl' : (/右后/.test(t) ? 'window_rr' : 'window_fl'));
      var prevWin = {}; var ch = {};
      prevWin[which] = STATE[which];
      STATE[which] = open ? 100 : 0;
      ch[sigMap[which]] = STATE[which];
      pushFrame('0x3C0', 'BCM_STATUS', ch);
      steps.push({
        tool: 'window_control', ok: true, args: { [which]: STATE[which] },
        evidence: { [which]: STATE[which] + '%' }, _prev: prevWin
      });
      reply = open ? '车窗已降下。' : '车窗已升起。';
    }
    /* ---- 后备箱：危险动作，走二次确认 ---- */
    else if (/后备箱|尾门/.test(t)) {
      need = { tool: 'trunk_control', ticket_id: 'TCK-' + Math.floor(Math.random() * 900000 + 100000), ttl: 30 };
      steps.push({ tool: 'trunk_control', ok: false, need_confirm: true, args: { open: true } });
      reply = '开后备箱会改变车外状态，需要你确认一次。周围没人再点确认。';
    }
    /* ---- 电量 / 续航 ---- */
    else if (/电量|续航|还能跑|剩多少|充电/.test(t)) {
      steps.push({
        tool: 'query_vehicle', ok: true, args: { fields: ['soc', 'range_km'] },
        evidence: { soc: STATE.soc, range_km: STATE.range_km }, _prev: {}
      });
      cards.push({ title: '电池电量', value: STATE.soc + ' %', sub: '字段 Soc' });
      cards.push({ title: '剩余续航', value: STATE.range_km + ' km', sub: '字段 RangeKm' });
      reply = '电量 ' + STATE.soc + '%，还能跑 ' + STATE.range_km + ' 公里。按你平常通勤二十公里算，够用一周多。';
    }
    /* ---- 故障诊断 ---- */
    else if (/故障|诊断|报码|DTC|车况/.test(t)) {
      steps.push({
        tool: 'query_vehicle', ok: true, args: { fields: ['dtc'] },
        evidence: { dtc: '无故障' }, _prev: {}
      });
      cards.push({ title: '故障码扫描', value: '无故障', sub: 'UDS 0x19 · 0x7E0 → 0x7E8' });
      cards.push({ title: '胎压', value: '2.4 / 2.4 / 2.3 / 2.3', sub: '左前 / 右前 / 左后 / 右后' });
      reply = '全车扫了一遍，没有故障码。胎压四轮都在正常区间，最低 2.3，最高 2.4。';
    }
    /* ---- 导航 ---- */
    else if (/导航|去公司|去|回家/.test(t)) {
      var dest = /公司/.test(t) ? '公司' : (/回家|家/.test(t) ? '家' : t.replace(/导航|去|到/g, '').trim() || '目的地');
      STATE.nav_destination = dest;
      steps.push({
        tool: 'navigation', ok: true, args: { dest: dest },
        evidence: { nav_destination: dest }, _prev: { nav_destination: '未设置' }
      });
      cards.push({ title: '导航目的地', value: dest, sub: '字段 NavDest' });
      reply = '已规划到' + dest + '的路线，全程大约十八分钟，路上有点堵。';
    }
    /* ---- 座椅加热 ---- */
    else if (/座椅|坐垫|加热/.test(t)) {
      var lv = num(t, 2);
      if (lv > 3) lv = 3;
      STATE.seat_heat_driver = lv;
      pushFrame('0x2B0', 'HVAC_STATUS', { SeatHeatDrv: lv });
      steps.push({
        tool: 'seat_heat', ok: true, args: { driver: lv },
        evidence: { seat_heat_driver: lv + ' 档' }, _prev: { seat_heat_driver: '0 档' }
      });
      cards.push({ title: '主驾加热', value: lv + ' 档', sub: '字段 SeatHeatDrv' });
      reply = '主驾座椅加热开到 ' + lv + ' 档，大概三分钟能感觉到。';
    }
    /* ---- 氛围灯 ---- */
    else if (/氛围灯|灯光|颜色/.test(t)) {
      STATE.ambient_on = true;
      STATE.ambient_brightness = 55;
      pushFrame('0x2B0', 'HVAC_STATUS', { AmbientOn: 1, AmbientBright: 55 });
      steps.push({
        tool: 'ambient_light', ok: true, args: { on: true, b: 55 },
        evidence: { ambient_brightness: '55%' }, _prev: { ambient_brightness: '40%' }
      });
      reply = '氛围灯调亮了，亮度 55%。';
    }
    /* ---- 媒体 ---- */
    else if (/音乐|放首歌|歌|播放|新闻/.test(t)) {
      STATE.media_playing = true;
      STATE.media_track = '早间新闻';
      steps.push({
        tool: 'media_control', ok: true, args: { playing: true, track: '早间新闻' },
        evidence: { media_playing: '早间新闻' }, _prev: { media_playing: '关闭' }
      });
      reply = '好的，给你放早间新闻。';
    }
    /* ---- 场景 ---- */
    else if (/上班|通勤/.test(t)) {
      STATE.ac_temp = 24; STATE.nav_destination = '公司';
      steps.push({
        tool: 'apply_scene', ok: true, args: { name: '上班通勤' },
        evidence: { temp: 24, nav_destination: '公司' }, _prev: { temp: 22, nav_destination: '未设置' }
      });
      reply = '调好了：空调 24 度，导航到公司。';
    }
    /* ---- 兜底 ---- */
    else {
      source = 'kb';
      reply = '这句话在演示版里没有对应的执行规则。可以试试「空调调到 22 度」「电量还剩多少」' +
              '「打开车窗」「开后备箱」「有没有故障码」——完整版接的是本地大模型，能处理自由表达。';
    }

    /* 证据字段规范：界面要求 {before, after} 做「动作前 → 动作后」对比，
       这里把简写形式补齐，否则会渲染出 undefined。 */
    steps.forEach(function (s) {
      var e = s.evidence;
      if (e && typeof e === 'object' && !('before' in e) && !('after' in e)) {
        s.evidence = { before: s._prev || {}, after: e };
        delete s._prev;
      }
    });

    return {
      reply: reply, steps: steps, cards: cards, source: source,
      trace_id: nextTrace(), need_confirm: need, scene_suggestion: suggest,
      latency_ms: { total: 8 + Math.floor(Math.random() * 20) }
    };
  }

  /* ===================== 接口路由 ===================== */
  function route(path, init, url) {
    var method = (init && init.method) || 'GET';
    var body = {};
    if (init && init.body) {
      try { body = JSON.parse(init.body); } catch (e) { body = {}; }
    }

    switch (path) {
      case '/api/state':
        return { state: snap(), gear: STATE.gear, bus: hardless() };

      case '/api/wake/status':
        return {
          engine: 'vosk-offline', wake_word: '小舟', variants: ['小舟', '小舟小舟'],
          mic: 'off', device: null, error: null, state: 'idle', level: 0,
          noise: 0, peak: 0, threshold: 80, zone: 'driver',
          utterances: 0, wakes: 0, ignored: 0,
          last_text: '', last_wake_text: '', uptime_s: 0, model_ready: true
        };

      case '/api/wake/events':
        return { events: [], seq: 0 };

      case '/api/bus/frames':
        return {
          backend: 'loopback', frames: FRAMES.slice(0, 6),
          hardware: false, interface: 'virtual', channel: 'can0'
        };

      case '/api/diag':
        return {
          dtcs: [], session: '默认会话', session_left: 0,
          exchanges: [
            { req: '19 02 FF', res: '59 02 FF 00', note: '无故障码' },
            { req: '22 F1 90', res: '62 F1 90 31 38 36 34 32', note: 'VIN 回读' }
          ],
          ids: '0x7E0 → 0x7E8'
        };

      case '/api/scenes':
        return { scenes: SCENES };

      case '/api/scenes/delete':
        return { ok: true, scenes: SCENES };

      case '/api/chat':
        return handleChat(body.text, body.confirm);

      case '/api/reset':
        STATE.ac_temp = 22.0; STATE.ac_on = true; STATE.ac_fan = 3;
        STATE.window_fl = 0; STATE.window_fr = 0; STATE.window_rl = 0; STATE.window_rr = 0;
        STATE.sunroof = 0; STATE.trunk_open = false;
        STATE.seat_heat_driver = 0; STATE.seat_heat_passenger = 0;
        STATE.nav_destination = ''; STATE.media_playing = false;
        return { ok: true, state: snap() };

      case '/api/wake/mic':
      case '/api/wake/zone':
      case '/api/wake/speaking':
      case '/api/wake/say':
        return { ok: true, state: body.on ? 'listening' : 'idle' };

      case '/api/asr':
        return { text: '', engine: 'vosk-offline', bytes: 0 };

      case '/api/tools':
        return { tools: [] };

      default:
        return { ok: true };
    }
  }

  function hardless() {
    return { hardware: false, interface: 'virtual', channel: 'can0', backend: 'loopback' };
  }

  /* ===================== fetch 拦截 ===================== */
  var origFetch = window.fetch ? window.fetch.bind(window) : null;

  window.fetch = function (input, init) {
    var url = typeof input === 'string' ? input : (input && input.url) || '';
    var idx = url.indexOf('/api/');

    if (idx !== -1) {
      var path = url.slice(idx).split('?')[0];

      /* TTS 在纯静态环境没有合成服务，返回失败让 app.js 回退到浏览器语音合成 */
      if (path === '/api/tts') {
        return Promise.resolve(new Response('', { status: 503, statusText: 'TTS disabled in demo' }));
      }

      var data;
      try {
        data = route(path, init, url);
      } catch (e) {
        data = { ok: false, error: String(e) };
      }

      return Promise.resolve(new Response(JSON.stringify(data), {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8' }
      }));
    }

    if (origFetch) return origFetch(input, init);
    return Promise.reject(new Error('fetch unavailable'));
  };

  /* ===================== 自测钩子（仅 ?selftest=1 触发） =====================
   * 用途：无头浏览器回归验证——自动依次发三句话，跑完把标题改成 SELFTEST-DONE。
   * 正常访问（不带参数）完全不会执行。
   */
  window.addEventListener('load', function () {
    if (!/[?&]selftest=1/.test(location.search)) return;
    var seq = ['空调调到 24 度', '电量还剩多少', '开后备箱'];
    var i = 0;
    setTimeout(function () {
      var timer = setInterval(function () {
        var input = document.getElementById('input');
        var btn = document.getElementById('send');
        if (!input || !btn) { clearInterval(timer); return; }
        if (i >= seq.length) {
          clearInterval(timer);
          setTimeout(function () { document.title = 'SELFTEST-DONE'; }, 400);
          return;
        }
        input.value = seq[i];
        input.dispatchEvent(new Event('input', { bubbles: true }));
        btn.click();
        i += 1;
      }, 800);
    }, 600);
  });
})();
