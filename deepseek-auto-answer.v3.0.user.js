// ==UserScript==
// @name         DeepSeek 自动答题 · 东软智慧教育平台
// @namespace    iriscode.autoanswer.deepseek
// @version      3.0.0
// @description  东软智慧教育平台自动答题：按答题卡分组顺序定位题目，自动作答单选 / 多选 / 判断 / 填空；填空走四通道写入（Slate beforeinput → paste → 编辑器实例 API → execCommand）并同步隐藏输入框，保证答案真正落库
// @author       IrisCode
// @match        *://study.nsu.edu.cn/*
// @match        *://*/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @connect      api.deepseek.com
// @connect      *
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  /* ============================== 常量 ============================== */

  const CFG_KEY = 'iriscode.dsaa.config.v2';
  const LOG_MAX = 500;
  const SITE_HINT = 'study.nsu.edu.cn';

  // 同一题最多尝试几次：到上限就跳过，避免自动模式里反复重答同一批题
  const MAX_ATTEMPTS = 3;
  // 连续多少轮零进展就停掉自动模式
  const MAX_IDLE_RUNS = 3;
  // 单次请求的题目上限（太大容易被 max_tokens 截断成半截 JSON）
  const CHUNK_SIZE = 8;
  // 收集到的试卷列表缓存时长
  const PAPER_TTL = 120000;

  const EDITABLE_SELECTOR = [
    '[contenteditable="true"]',
    '[contenteditable=""]',
    '.ql-editor',
    '.w-e-text',
    '.w-e-text-container [contenteditable]',
    '.wangEditor-container [contenteditable]',
    '.el-textarea__inner',
    'textarea',
    'input[type="text"]'
  ].join(', ');

  const LABEL_SELECTOR = 'label.el-radio, label.el-checkbox';

  const DEFAULT_SYSTEM_PROMPT = [
    '你是一个严谨的考试作答引擎，精通通信原理、无线网络、计算机网络、计算机基础类课程。',
    '严格只输出一个 JSON 数组，不要输出 markdown 代码块、不要任何解释文字。',
    '输出格式：[{"qid":"1","answer":"A"},{"qid":"5","answer":["第一个空","第二个空"]}]',
    '规则：',
    '1) qid 必须原样回填题目里的【QID x】，不能改、不能漏、不能合并。',
    '2) 单选题 / 判断题：answer 为选项字母字符串，只能用题目里出现过的字母。',
    '3) 多选题：answer 为字母数组，如 ["A","C"]。',
    '4) 填空题：answer 为字符串数组，长度必须等于空的数量，按空白①②③顺序依次给出；每项只填答案本身，不要序号、不要括号说明、不要多余空格。',
    '5) 判断题以题目给出的选项为准（常见 A=正确 / B=错误），不要自造字母。',
    '6) 遇到实在不确定的题，给最可能的答案，仍然只输出 JSON。'
  ].join('\n');

  const DEFAULT_CONFIG = {
    apiKey: '',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-chat',
    temperature: 0.1,
    maxTokens: 2500,
    systemPrompt: DEFAULT_SYSTEM_PROMPT,
    overwrite: false,
    autoLoop: false,
    loopMs: 3000,
    gapMs: 400,
    questionSelector: '.item-box'
  };

  /* ============================== 状态 ============================== */

  const state = {
    cfg: loadConfig(),
    busy: false,
    loopTimer: null,
    stats: { total: 0, filled: 0, failed: 0 },
    logLines: [],
    ui: null,
    paper: null,     // 收集到的试卷快照（跨大题切题的结果）
    paperAt: 0,
    okKeys: new Set(),      // 已成功作答的题（key）
    attempts: new Map(),    // key -> 失败次数
    idleRuns: 0,
    qidSeq: 0,
    wangEditor: null,     // 挖到的 WangEditor 实例（Slate 模型）
    lastWriteHow: ''      // 上一次填空用的是哪条通道：beforeinput / api / execCommand / failed
  };

  /* ============================== 基础工具 ============================== */

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function txt(node) {
    return node ? String(node.textContent || '').replace(/\s+/g, ' ').trim() : '';
  }

  // 比较用的归一化：去零宽、去空白
  function norm(s) {
    return String(s || '')
      .replace(/[\u200b-\u200d\ufeff]/g, '')
      .replace(/[\s\u00a0]+/g, '')
      .trim();
  }

  function esc(s) {
    return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }

  function isVisible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1;
  }

  function isNodeVisible(node) {
    if (!node || !node.isConnected) return false;
    if (node.style && node.style.display === 'none') return false;
    const cs = getComputedStyle(node);
    if (cs.display === 'none' || cs.visibility === 'hidden') return false;
    return node.getBoundingClientRect().height > 1;
  }

  function loadConfig() {
    let raw = null;
    try {
      raw = typeof GM_getValue === 'function' ? GM_getValue(CFG_KEY, '') : localStorage.getItem(CFG_KEY);
    } catch (e) {
      raw = localStorage.getItem(CFG_KEY);
    }
    let saved = {};
    try {
      saved = raw ? JSON.parse(raw) : {};
    } catch (e) {
      saved = {};
    }
    const cfg = Object.assign({}, DEFAULT_CONFIG, saved);
    // v1 的配置键名兼容
    if (saved && saved.autoSubmit != null) delete cfg.autoSubmit;
    return cfg;
  }

  function saveConfig() {
    const raw = JSON.stringify(state.cfg);
    try {
      if (typeof GM_setValue === 'function') GM_setValue(CFG_KEY, raw);
      else localStorage.setItem(CFG_KEY, raw);
    } catch (e) {
      localStorage.setItem(CFG_KEY, raw);
    }
  }

  function log(msg) {
    const line = '[' + new Date().toLocaleTimeString('zh-CN', { hour12: false }) + '] ' + msg;
    state.logLines.push(line);
    if (state.logLines.length > LOG_MAX) state.logLines.shift();
    if (state.ui && state.ui.logBox) {
      const div = document.createElement('div');
      div.className = 'ln';
      div.textContent = line;
      state.ui.logBox.appendChild(div);
      while (state.ui.logBox.childElementCount > LOG_MAX) state.ui.logBox.removeChild(state.ui.logBox.firstElementChild);
      state.ui.logBox.scrollTop = state.ui.logBox.scrollHeight;
    }
    if (state.ui && state.ui.status) state.ui.status.textContent = msg.slice(0, 60);
  }

  /* ============================== 跨 realm 事件 ============================== */

  const PAGE_WIN = (typeof unsafeWindow !== 'undefined' && unsafeWindow) ? unsafeWindow : window;

  function winOf(node) {
    const doc = (node && node.ownerDocument) || document;
    return doc.defaultView || PAGE_WIN || window;
  }

  function makeMouseEvent(node, type, x, y) {
    const doc = (node && node.ownerDocument) || document;
    const win = winOf(node);
    const init = { bubbles: true, cancelable: true, clientX: x, clientY: y };
    let ev = null;
    try {
      ev = new win.MouseEvent(type, init);
    } catch (e1) {
      ev = null;
    }
    if (!ev) {
      try {
        ev = doc.createEvent('MouseEvents');
        ev.initMouseEvent(type, true, true, win, 0, x, y, x, y, false, false, false, false, 0, null);
      } catch (e2) {
        ev = null;
      }
    }
    return ev;
  }

  function fireMouse(target, types) {
    if (!target) return;
    let box = { left: 0, top: 0, width: 20, height: 20 };
    try {
      box = target.getBoundingClientRect();
    } catch (e) {
      /* ignore */
    }
    const x = Math.round(box.left + Math.min(30, Math.max(6, box.width / 2)));
    const y = Math.round(box.top + Math.min(10, Math.max(4, box.height / 2)));
    (types || ['mousedown', 'mouseup', 'click']).forEach((t) => {
      const ev = makeMouseEvent(target, t, x, y);
      if (!ev) return;
      try {
        target.dispatchEvent(ev);
      } catch (e) {
        /* ignore */
      }
    });
  }

  function fireEvent(el, type) {
    if (!el) return;
    const win = winOf(el);
    let ev = null;
    try {
      ev = new win.Event(type, { bubbles: true });
    } catch (e) {
      ev = null;
    }
    if (!ev) {
      try {
        ev = el.ownerDocument.createEvent('Event');
        ev.initEvent(type, true, false);
      } catch (e2) {
        return;
      }
    }
    try {
      el.dispatchEvent(ev);
    } catch (e) {
      /* ignore */
    }
  }

  function fireInput(el, data) {
    if (!el) return;
    const win = winOf(el);
    let ev = null;
    try {
      ev = new win.InputEvent('input', { bubbles: true, inputType: 'insertText', data: data });
    } catch (e) {
      ev = null;
    }
    if (!ev) {
      fireEvent(el, 'input');
      return;
    }
    try {
      el.dispatchEvent(ev);
    } catch (e) {
      /* ignore */
    }
  }

  function fireKey(el, key, code, keyCode) {
    if (!el) return;
    const win = winOf(el);
    const init = {
      key: key,
      code: code || key,
      keyCode: keyCode || (key === 'Enter' ? 13 : (key === 'Escape' ? 27 : 0)),
      which: keyCode || (key === 'Enter' ? 13 : (key === 'Escape' ? 27 : 0)),
      bubbles: true
    };
    let ev = null;
    try {
      ev = new win.KeyboardEvent('keydown', init);
    } catch (e) {
      ev = null;
    }
    if (!ev) {
      try {
        ev = el.ownerDocument.createEvent('KeyboardEvent');
        ev.initKeyboardEvent('keydown', true, true, win, key, 0, '');
      } catch (e2) {
        return;
      }
    }
    try {
      el.dispatchEvent(ev);
    } catch (e) {
      /* ignore */
    }
  }

  function clickEl(el) {
    if (!el) return false;
    try {
      el.scrollIntoView({ block: 'center' });
    } catch (e) {
      /* ignore */
    }
    try {
      el.click();
      return true;
    } catch (e) {
      fireMouse(el, ['mousedown', 'mouseup', 'click']);
      return true;
    }
  }

  function fakeClick(target, withPointer) {
    if (!target) return;
    // 只发一次 click：重复点击会把弹层叠开好几层
    fireMouse(target, withPointer ? ['pointerdown', 'pointerup', 'mousedown', 'mouseup'] : ['mousedown', 'mouseup']);
    try {
      target.click();
    } catch (e) {
      fireMouse(target, ['click']);
    }
  }

  /* ============================== 网络 ============================== */

  function endpoint() {
    let base = String(state.cfg.baseUrl || '').trim().replace(/\/+$/, '');
    if (!base) base = 'https://api.deepseek.com';
    if (/\/chat\/completions$/.test(base)) return base;
    return base + '/chat/completions';
  }

  function httpPostJSON(url, headers, body, timeout) {
    return new Promise((resolve, reject) => {
      const done = (status, text) => {
        if (status >= 200 && status < 300) {
          try {
            resolve(JSON.parse(text));
          } catch (e) {
            reject(new Error('返回不是 JSON：' + String(text).slice(0, 200)));
          }
        } else {
          reject(new Error('HTTP ' + status + '：' + String(text).slice(0, 300)));
        }
      };

      if (typeof GM_xmlhttpRequest === 'function') {
        GM_xmlhttpRequest({
          method: 'POST',
          url,
          headers,
          data: JSON.stringify(body),
          timeout: timeout || 120000,
          onload: (r) => done(r.status, r.responseText || ''),
          onerror: () => reject(new Error('网络请求失败（检查网络 / 代理 / @connect）')),
          ontimeout: () => reject(new Error('请求超时'))
        });
      } else {
        fetch(url, { method: 'POST', headers, body: JSON.stringify(body) })
          .then(async (r) => done(r.status, await r.text()))
          .catch((e) => reject(new Error('fetch 失败：' + e.message)));
      }
    });
  }

  function parseAnswerJSON(content) {
    let s = String(content || '').trim();
    if (!s) throw new Error('模型返回空内容');
    s = s.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
    if (s.startsWith('{') || s.startsWith('[')) {
      try {
        const v = JSON.parse(s);
        return Array.isArray(v) ? v : (Array.isArray(v.answers) ? v.answers : [v]);
      } catch (e) {
        /* 继续切片解析 */
      }
    }
    const a = s.indexOf('[');
    const b = s.lastIndexOf(']');
    if (a >= 0 && b > a) {
      try {
        const v = JSON.parse(s.slice(a, b + 1));
        if (Array.isArray(v)) return v;
      } catch (e) {
        /* ignore */
      }
    }
    throw new Error('无法解析模型返回的 JSON：' + s.slice(0, 200));
  }

  /* ============================== 编辑器写入原语 ============================== */

  function findEditable(holder) {
    if (!holder) return null;
    let list = [];
    try {
      list = Array.from(holder.querySelectorAll(EDITABLE_SELECTOR));
    } catch (e) {
      list = [];
    }
    if (list.length) return list.find(isVisible) || list[0];

    // 编辑器可能整个放在同源 iframe 里
    for (const d of sameOriginDocs(holder)) {
      const ed = d.querySelector(EDITABLE_SELECTOR);
      if (ed) return ed;
    }
    return null;
  }

  // 同源 iframe 的 document（跨域的直接跳过）
  function sameOriginDocs(root) {
    const docs = [];
    if (!root || !root.querySelectorAll) return docs;
    Array.from(root.querySelectorAll('iframe, frame')).forEach((f) => {
      try {
        const d = f.contentDocument;
        if (d && d.body) docs.push(d);
      } catch (e) {
        /* 跨域，忽略 */
      }
    });
    return docs;
  }

  function rawValue(el) {
    if (!el) return '';
    if (el.isContentEditable) return String(el.textContent || '');
    return String(el.value || '');
  }

  function writeNative(el, value) {
    if (!el) return false;
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    try {
      const setter = Object.getOwnPropertyDescriptor(proto, 'value');
      if (setter && setter.set) setter.set.call(el, value);
      else el.value = value;
    } catch (e) {
      el.value = value;
    }
    fireEvent(el, 'input');
    fireEvent(el, 'change');
    fireEvent(el, 'keyup');
    return norm(el.value) === norm(value);
  }

  function looksLikeSlate(el) {
    try {
      return !!(el.closest && el.closest('[data-slate-editor], .w-e-text-container, .wangEditorSign, .w-e-text, .neuEditor'));
    } catch (e) {
      return false;
    }
  }

  /* ---------- 挖出 WangEditor 实例（Slate 模型层） ---------- */

  function editorLike(obj) {
    if (!obj || typeof obj !== 'object') return null;
    try {
      const hasApi =
        typeof obj.dangerouslyInsertHtml === 'function' ||
        typeof obj.insertText === 'function' ||
        typeof obj.getHtml === 'function' ||
        typeof obj.getText === 'function';
      if (hasApi && (Array.isArray(obj.children) || typeof obj.getText === 'function')) return obj;
    } catch (e) {
      /* ignore */
    }
    return null;
  }

  function pluckFrom(vm) {
    if (!vm) return null;
    const direct = editorLike(vm);
    if (direct) return direct;

    const bags = [];
    try {
      if (vm.setupState) bags.push(vm.setupState);
      if (vm.exposed) bags.push(vm.exposed);
      if (vm.ctx) bags.push(vm.ctx);
      if (vm.data) bags.push(vm.data);
      if (vm.proxy) bags.push(vm.proxy);
    } catch (e) {
      /* ignore */
    }

    for (const bag of bags) {
      let keys = [];
      try {
        keys = Object.keys(bag);
      } catch (e) {
        keys = [];
      }
      for (const k of keys) {
        let v = null;
        try {
          v = bag[k];
        } catch (e) {
          continue;
        }
        if (v && typeof v === 'object' && v.__v_isRef) {
          try {
            v = v.value;
          } catch (e) {
            v = null;
          }
        }
        const hit = editorLike(v);
        if (hit) return hit;
      }
    }
    return null;
  }

  // 从编辑器 DOM 往上爬，借 Vue 组件实例把 WangEditor 对象挖出来
  function findWangEditor(el) {
    if (state.wangEditor) {
      try {
        if (typeof state.wangEditor.getText === 'function') {
          state.wangEditor.getText();
          return state.wangEditor;
        }
      } catch (e) {
        state.wangEditor = null;
      }
    }

    let node = el;
    for (let i = 0; i < 14 && node; i++, node = node.parentElement) {
      const vms = [];
      try {
        if (node.__vueParentComponent) vms.push(node.__vueParentComponent);
        if (node.__vue__) vms.push(node.__vue__);
      } catch (e) {
        /* ignore */
      }
      for (const vm of vms) {
        const found = pluckFrom(vm);
        if (found) {
          state.wangEditor = found;
          return found;
        }
        try {
          let up = vm.parent;
          for (let k = 0; k < 4 && up; k++, up = up.parent) {
            const f2 = pluckFrom(up);
            if (f2) {
              state.wangEditor = f2;
              return f2;
            }
          }
        } catch (e) {
          /* ignore */
        }
      }
      try {
        if (node.__editor && editorLike(node.__editor)) {
          state.wangEditor = node.__editor;
          return state.wangEditor;
        }
      } catch (e) {
        /* ignore */
      }
    }
    return null;
  }

  function writeViaEditorApi(ed, value) {
    try {
      if (typeof ed.clear === 'function') ed.clear();
    } catch (e) {
      /* ignore */
    }
    try {
      if (typeof ed.dangerouslyInsertHtml === 'function') {
        ed.dangerouslyInsertHtml(esc(value));
        if (typeof ed.focus === 'function') ed.focus(true);
        return true;
      }
    } catch (e) {
      /* ignore */
    }
    try {
      if (typeof ed.insertText === 'function') {
        ed.insertText(value);
        return true;
      }
    } catch (e) {
      /* ignore */
    }
    return false;
  }

  function dispatchBeforeInput(el, value) {
    const win = winOf(el);
    try {
      const ev = new win.InputEvent('beforeinput', {
        bubbles: true,
        cancelable: true,
        inputType: 'insertText',
        data: value
      });
      el.dispatchEvent(ev);
      return true;
    } catch (e) {
      return false;
    }
  }

  // Slate 的 onPaste 走 insertData，也是写进模型的合法入口
  function dispatchPaste(el, value) {
    const win = winOf(el);
    try {
      const dt = new win.DataTransfer();
      dt.setData('text/plain', value);
      const ev = new win.ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
      el.dispatchEvent(ev);
      return true;
    } catch (e) {
      return false;
    }
  }

  // WangEditor v5 = Slate：DOM 由它自己渲染，直接写 textContent 只是「预览」，模型没动、
  // onChange 不触发、平台就不会保存。按顺序试四条通道：
  //   ① 合成 beforeinput   → Slate 的 onDOMBeforeInput 走 insertText，写进模型
  //   ② 合成 paste         → Slate 的 onPaste 走 insertData，也写进模型
  //   ③ WangEditor 实例 API（dangerouslyInsertHtml / insertText）
  //   ④ 原生 execCommand    → 只保证看得见，模型可能不动，放最后
  async function writeSlate(el, value) {
    const doc = el.ownerDocument;
    const win = winOf(el);
    const want = norm(value);
    state.lastWriteHow = '';

    try {
      el.focus();
    } catch (e) {
      /* ignore */
    }
    await sleep(60);
    fireEvent(el, 'click');

    // 光标放末尾，并等 Slate 通过 selectionchange 同步模型选区
    try {
      const sel = win.getSelection ? win.getSelection() : doc.getSelection();
      const range = doc.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    } catch (e) {
      /* ignore */
    }
    await sleep(150);

    const had = norm(rawValue(el));

    // ① 合成 beforeinput
    if (dispatchBeforeInput(el, value)) {
      await sleep(240);
      const now = norm(rawValue(el));
      if (now.includes(want) && now !== had) {
        state.lastWriteHow = 'beforeinput';
        fireEvent(el, 'change');
        return true;
      }
    }

    // ② 合成 paste
    if (dispatchPaste(el, value)) {
      await sleep(260);
      if (norm(rawValue(el)).includes(want)) {
        state.lastWriteHow = 'paste';
        fireEvent(el, 'change');
        return true;
      }
    }

    // ③ WangEditor 实例 API
    const api = findWangEditor(el);
    if (api && writeViaEditorApi(api, value)) {
      await sleep(280);
      const now = norm(rawValue(el));
      if (now.includes(want)) {
        state.lastWriteHow = 'api';
        fireEvent(el, 'change');
        return true;
      }
    }

    // ④ 原生 execCommand
    try {
      doc.execCommand('insertText', false, value);
    } catch (e) {
      /* ignore */
    }
    fireInput(el, value);
    await sleep(180);

    const final = norm(rawValue(el));
    state.lastWriteHow = final.includes(want) ? 'execCommand' : 'failed';
    return final.includes(want);
  }

  // 富文本写入入口（Slate 通道是异步的，必须 await）
  async function writeEditableLong(el, value) {
    if (!el) return false;
    if (looksLikeSlate(el)) return await writeSlate(el, value);
    return writeEditablePlain(el, value);
  }

  // 普通 contenteditable：execCommand 优先，退 textContent，最后退逐字键盘事件
  function writeEditablePlain(el, value) {
    const doc = el.ownerDocument;
    const win = winOf(el);
    try {
      el.focus();
    } catch (e) {
      /* ignore */
    }

    let ok = false;
    try {
      const sel = win.getSelection ? win.getSelection() : doc.getSelection();
      const range = doc.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
      ok = doc.execCommand('insertText', false, value);
    } catch (e) {
      ok = false;
    }
    fireInput(el, value);
    fireEvent(el, 'change');
    fireEvent(el, 'keyup');

    if (!ok || norm(rawValue(el)) !== norm(value)) {
      try {
        el.textContent = value;
      } catch (e) {
        /* ignore */
      }
      fireInput(el, value);
      fireEvent(el, 'change');
    }

    if (norm(rawValue(el)) !== norm(value)) {
      // 只吃键盘事件的编辑器（少数老 wangEditor / UE）
      try {
        el.textContent = '';
        el.focus();
      } catch (e) {
        /* ignore */
      }
      for (let i = 0; i < value.length; i++) {
        const ch = value[i];
        fireKey(el, ch, ch, ch.charCodeAt(0));
        try {
          el.textContent = String(el.textContent || '') + ch;
        } catch (e) {
          /* ignore */
        }
        fireInput(el, ch);
      }
      fireEvent(el, 'change');
    }

    const v = norm(rawValue(el));
    return v === norm(value) || (v.length > 0 && v.includes(norm(value).slice(0, 2)));
  }

  /* ============================== 空位 / 落值判定 ============================== */

  const PLACEHOLDER_TEXTS = [
    '点击输入', '点击此处输入', '点击这里输入', '请输入', '输入答案', '请作答',
    '请填写', '点击填写', '点此作答', '点击作答', '此处作答', '在此输入', '点击答题'
  ];

  function isPlaceholder(text) {
    const n = norm(text);
    if (!n) return true;
    return PLACEHOLDER_TEXTS.some((p) => n === p || n === p + '。' || n === p + '.' || n === p + '…');
  }

  function nativeFieldIn(holder) {
    if (!holder) return null;
    const list = Array.from(holder.querySelectorAll('input, textarea')).filter(
      (el) => isVisible(el) && !el.readOnly && !el.disabled && el.type !== 'hidden'
    );
    return list[0] || null;
  }

  // 空位真正的输入区：.choices 里还带着「空1」「1 分」这些标签，直接读整块会把它们当成答案
  function holderContentRoot(holder) {
    if (!holder) return null;
    return holder.querySelector('.choices-html') || holder;
  }

  // 复制一份再删掉占位提示，避免把 .wangEditor-extra-style 的灰字当成答案
  function textWithoutPlaceholder(root) {
    if (!root) return '';
    try {
      const clone = root.cloneNode(true);
      Array.from(clone.querySelectorAll('.wangEditor-extra-style, .choices-label, .choices-score')).forEach((e) => e.remove());
      return txt(clone);
    } catch (e) {
      return txt(root);
    }
  }

  // 空位里现在真正写着的东西 —— 原生框 > 富文本 > 渲染出来的纯文本
  function holderValue(holder) {
    if (!holder) return '';
    const root = holderContentRoot(holder);
    if (!root) return '';

    const nf = nativeFieldIn(root);
    if (nf && String(nf.value || '').trim()) return String(nf.value).trim();

    const ed = findEditable(root);
    if (ed) {
      const v = rawValue(ed);
      if (norm(v)) return String(v).replace(/\s+/g, ' ').trim();
    }

    let t = textWithoutPlaceholder(root);
    if (isPlaceholder(t)) return '';
    PLACEHOLDER_TEXTS.forEach((p) => {
      t = t.split(p).join(' ');
    });
    return t.replace(/\s+/g, ' ').trim();
  }

  function holderFilled(holder) {
    return !!norm(holderValue(holder));
  }

  // 空位里已有的原生输入框（input / textarea），可写才算数
  function directEditable(holder) {
    if (!holder) return null;
    const cands = Array.from(holder.querySelectorAll(EDITABLE_SELECTOR)).filter(isVisible);
    for (const el of cands) {
      if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
        if (el.readOnly || el.disabled) continue;
        return el;
      }
      return el;
    }
    return null;
  }

  /* ============================== 浮层 ============================== */

  // 整卷是装在一个 el-drawer / el-overlay 里打开的，它绝对不能被当成「填空弹层」：
  // 一旦当成弹层，确认按钮就会点到抽屉顶部的「提交 / 返回」，填空也没法走内联写入。
  function isQuestionContainer(el) {
    try {
      return !!(el && el.querySelector && el.querySelector('.item-box'));
    } catch (e) {
      return false;
    }
  }

  function overlayCandidates() {
    const sels = [
      '.el-dialog__wrapper', '.el-overlay', '.el-overlay-dialog', '.el-drawer__wrapper', '.el-drawer',
      '.el-popover', '.el-popper', '[role="dialog"]', '.ant-modal-wrap', '.ant-modal',
      '.modal', '.layui-layer', '.popup-panel', '.answer-dialog', '.answer-popup', '.editor-dialog'
    ];
    return Array.from(document.querySelectorAll(sels.join(','))).filter(
      (el) => isNodeVisible(el) && !isQuestionContainer(el) && !el.closest('#iriscode-dsaa-host')
    );
  }

  // 浮层内的按钮：允许「提交」，因为填空弹层的确认按钮常写成「提交答案」；
  // 全局兜底时不认「提交」，免得误触整卷交卷。
  // 弹层内的确认按钮：绝不包含「提交 / 返回」，那两个是抽屉头部的交卷与退出按钮
  const OVERLAY_CONFIRM_RE = /^(确定|确认|保存|完成|好|是|提交答案|保存答案|确定提交|提交本题|OK|Ok|Submit|Save|Done)$/i;
  const GLOBAL_CONFIRM_RE = /^(确定|确认|保存|完成|好|是|OK|Ok|Done)$/i;

  function confirmOverlayButton() {
    const scopes = overlayCandidates();
    for (let i = scopes.length - 1; i >= 0; i--) {
      const btns = Array.from(scopes[i].querySelectorAll('button, .el-button, a, span, div')).filter(
        (b) => b.children.length === 0 && OVERLAY_CONFIRM_RE.test(txt(b)) && isVisible(b)
      );
      if (btns.length) return btns[btns.length - 1];
    }
    const global = Array.from(
      document.querySelectorAll('.el-dialog__footer button, .el-dialog__footer .el-button, .el-drawer__footer button')
    ).filter((b) => GLOBAL_CONFIRM_RE.test(txt(b)) && isVisible(b));
    return global.length ? global[global.length - 1] : null;
  }

  function editableInOverlay() {
    const ovs = overlayCandidates();
    for (let i = ovs.length - 1; i >= 0; i--) {
      const ed = ovs[i].querySelector(EDITABLE_SELECTOR);
      if (ed && isVisible(ed)) return ed;
      for (const d of sameOriginDocs(ovs[i])) {
        const e2 = d.querySelector(EDITABLE_SELECTOR);
        if (e2) return e2;
      }
    }
    return null;
  }

  async function closeAnyOverlay() {
    for (let k = 0; k < 3; k++) {
      const ovs = overlayCandidates();
      if (!ovs.length) return;
      const btn = confirmOverlayButton();
      if (btn) {
        clickEl(btn);
        await sleep(220);
        continue;
      }
      const ov = ovs[0];
      const cancel = Array.from(ov.querySelectorAll('button, .el-button, .el-dialog__close, .el-dialog__headerbtn')).find((b) =>
        /取消|关闭|×/.test(txt(b))
      );
      if (cancel) clickEl(cancel);
      else {
        const ed = ov.querySelector(EDITABLE_SELECTOR);
        if (ed) fireKey(ed, 'Escape');
      }
      await sleep(220);
    }
  }

  async function confirmOverlay() {
    for (let k = 0; k < 4; k++) {
      if (!overlayCandidates().length) return true;
      const btn = confirmOverlayButton();
      if (btn) {
        clickEl(btn);
      } else {
        const ov = overlayCandidates()[0];
        const ed = ov.querySelector(EDITABLE_SELECTOR);
        if (ed) fireKey(ed, 'Enter');
        else break;
      }
      await sleep(260);
    }
    return !overlayCandidates().length;
  }

  /* ============================== 题目解析 ============================== */

  function collectOptionLabels(node) {
    let labels = Array.from(node.querySelectorAll(LABEL_SELECTOR));
    if (!labels.length) {
      const host = Array.from(node.querySelectorAll('input[type="radio"], input[type="checkbox"]'))
        .map((inp) => inp.closest('label') || inp.closest('.el-radio, .el-checkbox, .radio, .checkbox, .option, .option-item') || inp.parentElement)
        .filter(Boolean);
      labels = Array.from(new Set(host));
    }
    return labels.filter((l) => txt(l).length > 0);
  }

  function collectBlanks(node, optionCount) {
    if (optionCount) return [];

    // 填空题每个空对应一个 .choices（里面是富文本编辑器或可写框）
    let holders = Array.from(node.querySelectorAll('.choices')).filter(
      (c) => !c.closest('label') && !c.querySelector(LABEL_SELECTOR)
    );

    if (!holders.length) {
      holders = Array.from(node.querySelectorAll(EDITABLE_SELECTOR))
        .map((e) => e.closest('.choices') || e.closest('.info-item') || e.parentElement)
        .filter(Boolean);
    }

    // 去重：被另一个 holder 完全包住的去掉，避免同一个空被算两次
    holders = Array.from(new Set(holders)).filter((h) => !holders.some((o) => o !== h && h.contains(o)));
    return holders;
  }

  function stemOf(node) {
    return txt(node.querySelector('.info-item > .value')) || txt(node.querySelector('.info-item'));
  }

  function parseNode(node, idx) {
    if (!node) return null;
    const numRaw = txt(node.querySelector('.num-box'));
    const no = (numRaw.match(/\d+/) || [null, String(idx + 1)])[0];
    const stem = stemOf(node);
    const typeTag = txt(node.querySelector('.question-type .el-tag__content')) || txt(node.querySelector('.question-type'));

    const labels = collectOptionLabels(node);
    const options = labels.map((l, i) => {
      const raw = txt(l.querySelector('.choices-label'));
      const letter = (raw.replace(/[^A-Za-z]/g, '').toUpperCase() || String.fromCharCode(65 + i)).slice(0, 1);
      const text = txt(l.querySelector('.choices-html')) || txt(l.querySelector('.choices-label')) || txt(l);
      return { letter, text, el: l };
    });

    const blanks = collectBlanks(node, options.length);
    if (!stem && !options.length && !blanks.length) return null;

    const kind = options.length ? 'choice' : (blanks.length ? 'fill' : 'unknown');
    if (kind === 'unknown') return null;

    return {
      qid: String(++state.qidSeq),
      no: String(no),
      idx,
      node,
      key: '',
      section: '',
      kind,
      type: typeTag,
      stem,
      options,
      blanks,
      multi: labels.length > 0 && labels[0].classList.contains('el-checkbox')
    };
  }

  function finalizeItem(it) {
    if (!it) return it;
    it.key = (it.section ? it.section + '|' : '') + it.no + '|' + norm(it.stem).slice(0, 24);
    return it;
  }

  function parsePaper() {
    state.qidSeq = 0;
    const sel = state.cfg.questionSelector || '.item-box';
    return Array.from(document.querySelectorAll(sel))
      .map((node, idx) => finalizeItem(parseNode(node, idx)))
      .filter(Boolean);
  }

  function isAnswered(item) {
    if (!item) return true;
    if (item.kind === 'choice') {
      return item.options.some((o) => {
        const input = o.el.querySelector('input');
        return (input && input.checked) || String(o.el.className).includes('is-checked');
      });
    }
    if (item.kind === 'fill') {
      return item.blanks.length > 0 && item.blanks.every((b) => holderFilled(b));
    }
    return false;
  }

  // 重新解析一遍再判定：填空的编辑器是点开才挂上的，用旧快照判会把空题当成已答
  function freshAnswered(it) {
    const node = it && it.node && it.node.isConnected ? it.node : null;
    if (!node) return isAnswered(it);
    const fresh = parseNode(node, it.idx);
    return fresh ? isAnswered(fresh) : isAnswered(it);
  }

  /* ============================== 单题视图：切题 ============================== */

  function cardRoots() {
    const sels = ['.right-box', '.card-box', '.answer-card', '.answerCard', '#answerCard', '.el-aside', 'aside'];
    const roots = [];
    sels.forEach((s) => {
      const n = document.querySelector(s);
      if (n && !roots.includes(n)) roots.push(n);
    });
    return roots;
  }

  // 答题卡按大题分组：每个 .large-question 里 .q-num-box 的顺序＝该组题目在卷面里的顺序。
  // 题号在每组都从 1 重排，所以「第几条」只能这样算，不能用题号数字去找。
  function sectionGroups() {
    const out = [];
    cardRoots().forEach((r) => {
      const groups = Array.from(r.querySelectorAll('.large-question'));
      if (groups.length) {
        groups.forEach((g) => {
          const chips = Array.from(g.querySelectorAll('.q-num-box'));
          if (chips.length) out.push({ head: txt(g.querySelector('.show-title')) || txt(g.querySelector('.q-title')), chips });
        });
      } else {
        const chips = Array.from(r.querySelectorAll('.q-num-box'));
        if (chips.length) out.push({ head: '', chips });
      }
    });
    return out;
  }

  function cardTotal() {
    return sectionGroups().reduce((a, g) => a + g.chips.length, 0);
  }

  const HEAD_RE = /第[一二三四五六七八九十0-9]+(大题|部分|节|题组)/;

  // 找题号 chip 上方最近的大题标题
  function headAbove(chip) {
    let cur = chip;
    for (let i = 0; i < 8 && cur; i++) {
      cur = cur.parentElement;
      if (!cur) break;
      const heads = Array.from(cur.querySelectorAll('*')).filter((e) => e.children.length === 0 && HEAD_RE.test(txt(e)));
      const hit = heads.find((h) => !h.contains(chip));
      if (hit) return hit;
      if (cur.parentElement === null) break;
    }
    return null;
  }

  // 同一个题号在多个大题里可能重复出现：全部收集，按 stem 逐个试
  function chipCandidates(no) {
    const target = String(no);
    const roots = cardRoots();
    const scopes = roots.length ? roots : [document];
    const out = [];
    scopes.forEach((root) => {
      Array.from(root.querySelectorAll('div, span, a, li, p, button, i')).forEach((e) => {
        if (e.children.length) return;
        if (txt(e) !== target) return;
        if (!out.includes(e)) out.push(e);
      });
    });
    // 兜底：容器类名不规范时按答案卡关键字找
    if (!out.length) {
      Array.from(document.querySelectorAll('div, span, a, li, button')).forEach((e) => {
        if (e.children.length) return;
        if (txt(e) !== target) return;
        if (e.closest('[class*="card"], [class*="answer"], [class*="sheet"]')) out.push(e);
      });
    }
    return out;
  }

  function visibleItemNode() {
    const sel = state.cfg.questionSelector || '.item-box';
    return Array.from(document.querySelectorAll(sel)).filter(isNodeVisible)[0] || null;
  }

  function visibleItemCount() {
    const sel = state.cfg.questionSelector || '.item-box';
    return Array.from(document.querySelectorAll(sel)).filter(isNodeVisible).length;
  }

  function findNodeByNo(no) {
    const sel = state.cfg.questionSelector || '.item-box';
    const target = String(no);
    const nodes = Array.from(document.querySelectorAll(sel)).filter((n) => {
      const digits = (txt(n.querySelector('.num-box')).match(/\d+/) || [''])[0];
      return digits === target;
    });
    if (!nodes.length) return null;
    return nodes.find(isNodeVisible) || nodes[0];
  }

  // stem 是身份，题号只是参考（跨大题题号会重排）
  function nodeMatches(node, item) {
    if (!node) return false;
    if (item.stem) {
      const s = norm(stemOf(node)).slice(0, 18);
      if (s && s === norm(item.stem).slice(0, 18)) return true;
    }
    const digits = (txt(node.querySelector('.num-box')).match(/\d+/) || [''])[0];
    return digits === String(item.no) && !item.stem;
  }

  function currentVisibleNo() {
    const vis = visibleItemNode();
    if (!vis) return null;
    const digits = (txt(vis.querySelector('.num-box')).match(/\d+/) || [''])[0];
    return digits || null;
  }

  async function waitNode(item, ms) {
    const steps = Math.max(3, Math.ceil(ms / 150));
    for (let i = 0; i < steps; i++) {
      const vis = visibleItemNode();
      if (vis && nodeMatches(vis, item)) return vis;
      const n = findNodeByNo(item.no);
      if (n && isNodeVisible(n) && nodeMatches(n, item)) return n;
      await sleep(150);
    }
    return null;
  }

  async function gotoByButton(item) {
    const target = Number(item.no);
    const findBtn = (re) => Array.from(document.querySelectorAll('button, .el-button, a')).find((b) => re.test(txt(b)));
    for (let i = 0; i < 40; i++) {
      const vis = visibleItemNode();
      if (vis && nodeMatches(vis, item)) return vis;
      const cur = Number(currentVisibleNo());
      const dir = Number.isFinite(cur) && cur > target ? /上一题|上一页|上一/ : /下一题|下一页|下一/;
      const btn = findBtn(dir);
      if (!btn) return null;
      clickEl(btn);
      const hit = await waitNode(item, 400);
      if (hit) return hit;
    }
    return null;
  }

  /* -------- 顺序推进：不碰答题卡，直接按「上一题 / 下一题」走 -------- */
  // 平台每个大题内部的题号都会从 1 重新开始（第三大题第 10 题前面的号码就是 10），
  // 按题号在答题卡上点会点到别的部分的第一题，所以整卷遍历只认顺序，不认号码。

  function sigOf(node) {
    if (!node) return '';
    const num = (txt(node.querySelector('.num-box')).match(/\d+/) || [''])[0];
    return num + '|' + norm(stemOf(node)).slice(0, 40);
  }

  function findNavBtn(forward) {
    const re = forward
      ? /^(下一题|下一页|下一|下一道|后一题|下一题目)$/
      : /^(上一题|上一页|上一|上一道|前一题|上一题目)$/;
    const list = Array.from(document.querySelectorAll('button, .el-button, a, [role="button"]')).filter(
      (b) => isVisible(b) && re.test(txt(b))
    );
    return list[0] || null;
  }

  async function stepQuestion(forward) {
    const btn = findNavBtn(forward);
    if (!btn) return false;
    const before = sigOf(visibleItemNode());
    clickEl(btn);
    for (let w = 0; w < 24; w++) {
      await sleep(140);
      const now = sigOf(visibleItemNode());
      if (now && now !== before) return true;
    }
    return false;
  }

  async function gotoStart() {
    const seen = new Set();
    for (let i = 0; i < 90; i++) {
      const cur = sigOf(visibleItemNode());
      if (cur) {
        if (seen.has(cur)) break;   // 上一题到头会绕回卷尾，见到重复就停
        seen.add(cur);
      }
      if (!(await stepQuestion(false))) break;
    }
  }

  async function walkPaper(onItem) {
    const items = [];
    const seen = new Set();
    let guard = 0;
    while (guard++ < 300) {
      const node = visibleItemNode();
      if (!node) break;
      const sig = sigOf(node);
      if (!sig || seen.has(sig)) break;
      seen.add(sig);

      const it = finalizeItem(parseNode(node, items.length));
      if (it) {
        items.push(it);
        if (onItem) {
          try {
            await onItem(it, node);
          } catch (e) {
            /* 单题回调失败不影响整卷走完 */
          }
        }
      }
      if (!(await stepQuestion(true))) break;
    }
    return items;
  }

  function paperMode() {
    return visibleItemCount() > 1 ? 'list' : 'single';
  }

  async function waitNodeVisible(item, ms) {
    const steps = Math.max(3, Math.ceil(ms / 120));
    for (let i = 0; i < steps; i++) {
      if (item && item.node && item.node.isConnected && isNodeVisible(item.node)) return item.node;
      const vis = visibleItemNode();
      if (vis && nodeMatches(vis, item)) return vis;
      await sleep(120);
    }
    return null;
  }

  async function seekForward(item) {
    await gotoStart();
    for (let i = 0; i < 80; i++) {
      const vis = visibleItemNode();
      if (vis && nodeMatches(vis, item)) return vis;
      if (!(await stepQuestion(true))) break;
    }
    return null;
  }

  // 让第 index 题（按卷面顺序）显示出来：答题卡分组映射 → 题干比对 → 顺序前进
  async function revealItem(item, index) {
    if (item && item.node && item.node.isConnected && isNodeVisible(item.node)) return item.node;

    let acc = 0;
    const groups = sectionGroups();
    for (const g of groups) {
      if (index < acc + g.chips.length) {
        clickEl(g.chips[index - acc]);
        const hit = await waitNodeVisible(item, 1400);
        if (hit) return hit;
        break;
      }
      acc += g.chips.length;
    }

    const byStem = await activateItem(item);
    if (byStem && isNodeVisible(byStem)) return byStem;

    return await seekForward(item);
  }

  async function activateItem(item) {
    const vis = visibleItemNode();
    if (vis && nodeMatches(vis, item)) return vis;

    const chips = chipCandidates(item.no);
    for (const chip of chips) {
      const head = headAbove(chip);
      if (head) {
        clickEl(head);
        await sleep(280);
      }
      clickEl(chip);
      const hit = await waitNode(item, 1400);
      if (hit) return hit;
    }

    const nav = await gotoByButton(item);
    if (nav) return nav;
    return findNodeByNo(item.no);
  }

  function clickTypeTab(item) {
    const key = /填空/.test(item.type) ? '填空' : (/判断/.test(item.type) ? '判断' : '');
    if (!key) return false;
    const tabs = Array.from(document.querySelectorAll('.el-tabs__item, [role="tab"], .tab-item, .type-tab, .question-type-tab'));
    const hit = tabs.find((t) => txt(t).includes(key));
    return hit ? clickEl(hit) : false;
  }

  // 切到这道题并重新解析：切题后 DOM 会重建，旧的 blank holder 全部失效
  async function ensureActive(item) {
    let node = (visibleItemNode() && nodeMatches(visibleItemNode(), item)) ? visibleItemNode() : null;
    if (!node) node = await activateItem(item);
    if (!node) return null;

    let fresh = parseNode(node, item.idx);
    if (!fresh) return null;
    finalizeItem(fresh);
    fresh.section = item.section || '';
    fresh.key = item.key;

    if (fresh.kind === 'fill') {
      const hasEditor = fresh.blanks.some((b) => {
        const ed = findEditable(b);
        return ed && isVisible(ed);
      });
      if (!hasEditor && clickTypeTab(fresh)) {
        log('↻ 第 ' + fresh.no + ' 题：切到「填空」题型区');
        await sleep(420);
        const n2 = (visibleItemNode() && nodeMatches(visibleItemNode(), item)) ? visibleItemNode() : findNodeByNo(item.no);
        const again = n2 ? parseNode(n2, item.idx) : null;
        if (again) {
          finalizeItem(again);
          again.key = item.key;
          again.section = item.section || '';
          fresh = again;
        }
      }
    }
    return fresh;
  }

  async function ensurePaper(force) {
    // 这个平台把整卷 35 道 .item-box 全挂进 DOM（只有当前题可见），DOM 顺序就是卷面顺序
    const items = parsePaper();
    const total = cardTotal();
    state.paper = items;
    state.paperAt = Date.now();

    if (!items.length) return items;

    if (total && items.length < total) {
      log('页面只渲染了 ' + items.length + ' 题，答题卡共 ' + total + ' 题 → 顺序遍历补齐…');
      await gotoStart();
      const walked = await walkPaper(null);
      if (walked.length > items.length) {
        state.paper = walked;
        log('补齐完成：' + walked.length + ' 题');
        return walked;
      }
    }

    log('卷面 ' + items.length + ' 题（答题卡 ' + total + ' 题），按卷面顺序逐题作答');
    return items;
  }

  /* ============================== 提示词 / 提问 ============================== */

  function buildPrompt(items) {
    const lines = [];
    lines.push('下面是一份试卷的 ' + items.length + ' 道题，请逐题作答，只返回 JSON 数组。');
    lines.push('');

    items.forEach((it) => {
      lines.push('【QID ' + it.qid + '】题号 ' + it.no + '  题型：' + (it.type || (it.kind === 'choice' ? '选择题' : '填空题')));
      lines.push('题干：' + it.stem);
      if (it.kind === 'choice') {
        it.options.forEach((o) => lines.push('  ' + o.letter + '. ' + o.text));
        lines.push(it.multi ? '  → 多选，answer 为字母数组' : '  → 单选，answer 为字母字符串');
      } else {
        lines.push('  → 填空，共 ' + it.blanks.length + ' 个空，answer 为长度 ' + it.blanks.length + ' 的字符串数组，按空的顺序');
        const hint = it.stem.match(/[（(][^）)]{0,30}[）)]/g);
        if (hint && hint.length) lines.push('  空格提示：' + hint.slice(0, it.blanks.length).join(' '));
      }
      lines.push('');
    });

    lines.push('再次强调：只输出 JSON 数组，形如 [{"qid":"1","answer":"A"}]，qid 必须与输入里的【QID x】一致，不要任何解释。');
    return lines.join('\n');
  }

  async function askDeepSeek(items) {
    const cfg = state.cfg;
    if (!cfg.apiKey || !cfg.apiKey.trim()) throw new Error('请先填写 DeepSeek API Key');

    const body = {
      model: cfg.model || 'deepseek-chat',
      temperature: Number(cfg.temperature) || 0.1,
      max_tokens: Number(cfg.maxTokens) || 2500,
      stream: false,
      messages: [
        { role: 'system', content: cfg.systemPrompt || DEFAULT_SYSTEM_PROMPT },
        { role: 'user', content: buildPrompt(items) }
      ]
    };

    const res = await httpPostJSON(
      endpoint(),
      { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.apiKey.trim() },
      body
    );

    const content = (res && res.choices && res.choices[0] && res.choices[0].message && res.choices[0].message.content) || '';
    return parseAnswerJSON(content);
  }

  // 分块提问：整卷一次性问容易被 max_tokens 截断，填空题一截就整段答案丢失
  async function collectAnswers(items) {
    const chunks = [];
    for (let i = 0; i < items.length; i += CHUNK_SIZE) chunks.push(items.slice(i, i + CHUNK_SIZE));

    const answers = [];
    for (let c = 0; c < chunks.length; c++) {
      const part = chunks[c];
      try {
        const got = await askDeepSeek(part);
        answers.push.apply(answers, got);
        log('第 ' + (c + 1) + '/' + chunks.length + ' 批返回 ' + got.length + ' 条答案');
      } catch (e) {
        log('第 ' + (c + 1) + '/' + chunks.length + ' 批失败：' + e.message);
        if (/HTTP 401|HTTP 403/.test(e.message)) {
          log('✗ API Key 无效或无权限，检查 Key 与余额');
          break;
        }
        for (const it of part) {
          try {
            const one = await askDeepSeek([it]);
            answers.push.apply(answers, one);
          } catch (err) {
            log('✗ 题号 ' + it.no + '（QID ' + it.qid + '）请求失败：' + err.message);
          }
          await sleep(400);
        }
      }
      await sleep(300);
    }
    return answers;
  }

  function indexAnswers(answers) {
    const byQid = new Map();
    const byNo = new Map();
    answers.forEach((a) => {
      if (!a) return;
      if (a.answer == null) {
        Object.keys(a).forEach((k) => {
          if (k !== 'qid' && k !== 'no' && k !== 'answer' && a[k] != null) a.answer = a[k];
        });
      }
      if (a.qid != null) byQid.set(String(a.qid).replace(/[^\d]/g, ''), a.answer);
      if (a.no != null) byNo.set(String(a.no).replace(/[^\d]/g, ''), a.answer);
    });
    return { byQid, byNo };
  }

  /* ============================== 选择 / 判断 ============================== */

  function clickOption(label) {
    const input = label.querySelector('input');
    const isRadio = !!(input && input.type === 'radio');

    try {
      label.click();
    } catch (e) {
      fireMouse(label, ['mousedown', 'mouseup', 'click']);
    }

    // 单选点多几次是幂等的（不会被取消），确保框架的事件真的收到
    if (input && !input.checked) {
      fireMouse(label, ['mousedown', 'mouseup', 'click']);
      fireMouse(input, ['mousedown', 'mouseup', 'click']);
    }
    if (input && !input.checked) {
      input.checked = true;
      fireEvent(input, 'input');
      fireEvent(input, 'change');
    } else if (input && isRadio) {
      fireEvent(input, 'change');
    }
    return !!(input && input.checked) || String(label.className).includes('is-checked');
  }

  /* ============================== 填空：多策略写入 ============================== */

  function snapshotEditables() {
    const set = new Set();
    Array.from(document.querySelectorAll(EDITABLE_SELECTOR)).forEach((e) => set.add(e));
    return set;
  }

  function newVisibleEditables(before) {
    return Array.from(document.querySelectorAll(EDITABLE_SELECTOR)).filter((e) => !before.has(e) && isVisible(e));
  }

  function pickTrigger(holder) {
    const list = [
      '.wangEditor-extra-style',
      '.w-e-text-container',
      '.w-e-bar',
      '.ql-editor',
      '[contenteditable]',
      'input',
      'textarea',
      '.choices',
      holder
    ];
    for (const s of list) {
      let el = null;
      try {
        el = s === holder ? holder : holder.querySelector(s);
      } catch (e) {
        el = null;
      }
      if (el && isVisible(el)) return el;
    }
    return holder;
  }

  // 等编辑器出现：先看浮层（页面认可的唯一入口），再看空位内部
  async function waitEditor(holder, before, ms) {
    const steps = Math.max(3, Math.ceil(ms / 120));
    for (let i = 0; i < steps; i++) {
      const ov = editableInOverlay();
      if (ov) return { ed: ov, overlay: true };

      const fresh = newVisibleEditables(before).filter((e) => !holder.contains(e));
      if (fresh.length) return { ed: fresh[fresh.length - 1], overlay: true };

      const inline = findEditable(holder);
      if (inline && isVisible(inline)) return { ed: inline, overlay: false };

      if (holderFilled(holder)) return { ed: null, overlay: false, filled: true };
      await sleep(120);
    }
    return null;
  }

  async function readBackNative(holder, value, ms) {
    const want = norm(value);
    const steps = Math.max(3, Math.ceil(ms / 120));
    for (let i = 0; i < steps; i++) {
      await sleep(120);
      const got = norm(holderValue(holder));
      if (got && (got === want || got.includes(want) || want.includes(got))) return true;
      if (!got && i >= 3) return false;
    }
    return !!norm(holderValue(holder));
  }

  // 填一个空：原生框 → 弹层编辑器 → 内联编辑器 → 键盘模拟
  // 返回 { ok, how, reason }；“弹层已确认”算成 ok，避免把已提交的空当成失败无限重试
  // 空位里还藏着一个 display:none 的 el-input，同步写一份：万一平台是从这个模型取答案，就是兜底
  function writeHiddenInput(holder, want) {
    const root = holderContentRoot(holder) || holder;
    const inp = root.querySelector('input.el-input__inner, .el-input input, input, textarea');
    if (!inp) return false;
    const proto = inp.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    try {
      const setter = Object.getOwnPropertyDescriptor(proto, 'value');
      if (setter && setter.set) setter.set.call(inp, want);
      else inp.value = want;
    } catch (e) {
      inp.value = want;
    }
    fireInput(inp, want);
    fireEvent(inp, 'change');
    fireEvent(inp, 'blur');
    return norm(inp.value) === norm(want);
  }

  async function fillBlankOnce(holder, value) {
    const want = String(value == null ? '' : value).trim();
    if (!want) return { ok: false, how: '', reason: '答案为空' };

    await closeAnyOverlay();

    // ① 空位里本来就是可写的原生框
    const nf = nativeFieldIn(holderContentRoot(holder) || holder);
    if (nf) {
      writeNative(nf, want);
      try {
        nf.blur();
      } catch (e) {
        /* ignore */
      }
      if (await readBackNative(holder, want, 600)) return { ok: true, how: 'native', reason: '' };
    }

    // ② 点开：先普通点，再带 pointer 点
    const before = snapshotEditables();
    const trigger = pickTrigger(holder);
    fakeClick(trigger, false);
    let hit = await waitEditor(holder, before, 900);
    if (!hit) {
      fakeClick(trigger, true);
      hit = await waitEditor(holder, before, 1000);
    }

    if (hit && hit.filled) return { ok: true, how: 'prefilled', reason: '' };

    if (hit && hit.ed) {
      const ed = hit.ed;
      const wrote = await writeEditableLong(ed, want);
      const how = state.lastWriteHow || (hit.overlay ? 'overlay' : 'inline');
      if (!wrote) {
        if (writeHiddenInput(holder, want)) {
          return { ok: true, how: 'hidden-input', reason: '编辑器写入失败，已写隐藏输入框' };
        }
        return { ok: false, how: how, reason: '编辑器写入失败' };
      }
      // 隐藏 el-input 同步一份：平台若从它取值，这条就是保险
      if (looksLikeSlate(ed)) writeHiddenInput(holder, want);

      if (hit.overlay || !holder.contains(ed)) {
        const closed = await confirmOverlay();
        const landed = await readBackNative(holder, want, 700);
        if (!closed && !landed) return { ok: false, how: 'overlay', reason: '弹层确认按钮没点到' };
        if (!landed) log('· 弹层已确认但空位无回显（按成功算）');
        return { ok: true, how: 'overlay', reason: landed ? '' : 'noecho' };
      }

      fireEvent(ed, 'change');
      try {
        ed.blur();
      } catch (e) {
        /* ignore */
      }
      await sleep(220);
      if (await readBackNative(holder, want, 700)) return { ok: true, how: 'inline:' + how, reason: '' };

      // 内联编辑器被框架重置：再写一次
      const ed2 = findEditable(holder) || ed;
      await writeEditableLong(ed2, want);
      fireEvent(ed2, 'change');
      try {
        ed2.blur();
      } catch (e) {
        /* ignore */
      }
      if (await readBackNative(holder, want, 700)) return { ok: true, how: 'inline2', reason: '' };
      return { ok: false, how: 'inline2', reason: '写入后被重置' };
    }

    // ③ 空位自身可编辑（点开即得 contenteditable，但还没渲染）
    const self = directEditable(holder) || holder;
    if (self && (self.isContentEditable || self.tagName === 'INPUT' || self.tagName === 'TEXTAREA')) {
      if (self.tagName === 'INPUT' || self.tagName === 'TEXTAREA') {
        writeNative(self, want);
      } else {
        await writeEditableLong(self, want);
      }
      fireEvent(self, 'change');
      if (await readBackNative(holder, want, 600)) return { ok: true, how: 'self', reason: '' };
    }

    // ④ 再来一轮：有的页面要把空位点两次才渲染编辑器
    fakeClick(trigger, true);
    const again = await waitEditor(holder, before, 1200);
    if (again && again.ed) {
      await writeEditableLong(again.ed, want);
      if (again.overlay || !holder.contains(again.ed)) {
        await confirmOverlay();
        return { ok: true, how: 'overlay2', reason: '' };
      }
      fireEvent(again.ed, 'change');
      try {
        again.ed.blur();
      } catch (e) {
        /* ignore */
      }
      if (await readBackNative(holder, want, 700)) return { ok: true, how: 'inline3', reason: '' };
    }

    return { ok: false, how: '', reason: '未找到可写编辑器（空位 class=' + (holder.className ? String(holder.className).slice(0, 30) : '?') + '）' };
  }

  async function fillBlank(holder, value) {
    let res = await fillBlankOnce(holder, value);
    if (res.ok) return res;
    await closeAnyOverlay();
    await sleep(280);
    if (holder && holder.isConnected) res = await fillBlankOnce(holder, value);
    return res;
  }

  // 一个空的答案落下去之后，DOM 可能整体重建：每个空都重新解析一次
  function resolveBlanks(item) {
    let host = null;
    if (item && item.node && item.node.isConnected && isNodeVisible(item.node)) host = item.node;
    if (!host) host = visibleItemNode() || findNodeByNo(item.no);
    const fresh = host ? parseNode(host, item.idx) : null;
    if (fresh && fresh.kind === 'fill' && fresh.blanks.length) {
      finalizeItem(fresh);
      fresh.section = item.section || '';
      fresh.key = item.key;
      return fresh;
    }
    return item;
  }

  async function fillBlanks(item, values) {
    const notes = [];
    let live = item;

    for (let i = 0; i < values.length; i++) {
      const v = values[i] != null ? String(values[i]).trim() : '';
      if (!v) {
        notes.push('空' + (i + 1) + ':无答案');
        continue;
      }

      live = resolveBlanks(live);
      if (i >= live.blanks.length) {
        notes.push('空' + (i + 1) + ':页面没有这个空位');
        continue;
      }

      const holder = live.blanks[i];
      if (!holder || !holder.isConnected) {
        notes.push('空' + (i + 1) + ':空位丢失');
        continue;
      }

      const res = await fillBlank(holder, v);
      notes.push(res.ok ? '空' + (i + 1) + '=' + v : '空' + (i + 1) + ':' + res.reason);
      if (!res.ok) log('· 第 ' + item.no + ' 题空' + (i + 1) + ' 失败：' + res.reason);
      await sleep(Math.max(120, Number(state.cfg.gapMs) / 2));
    }

    // 离开焦点，等平台把答案落库
    try {
      if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    } catch (e) {
      /* ignore */
    }
    await sleep(320);
    live = resolveBlanks(live);
    const landed = live.blanks.map((b) => holderFilled(b));
    const okCount = landed.filter(Boolean).length;

    if (values.length > live.blanks.length) {
      notes.push('⚠答案' + values.length + '≠空' + live.blanks.length);
    }
    if (!okCount) throw new Error('空位没有落值（' + notes.join('；') + '）');
    if (okCount < live.blanks.length) {
      log('⚠ 第 ' + item.no + ' 题 ' + okCount + '/' + live.blanks.length + ' 个空有值');
    }
    return { text: notes.join(' / '), ok: okCount === live.blanks.length };
  }

  /* ============================== 单题作答 ============================== */

  async function applyOne(item, answer) {
    if (item.kind === 'choice') {
      let letters = [];
      if (Array.isArray(answer)) letters = answer.map((x) => String(x).toUpperCase());
      else if (answer != null) letters = String(answer).toUpperCase().split(/[^A-Z]+/).filter(Boolean);

      const targets = item.options.filter((o) => letters.includes(o.letter));
      if (!targets.length) throw new Error('模型答案「' + (letters.join(',') || answer) + '」不在选项内');

      const use = item.multi ? targets : [targets[0]];
      for (const t of use) {
        clickOption(t.el);
        await sleep(Math.max(60, Number(state.cfg.gapMs) / 4));
      }
      const ok = item.options.some((o) => {
        const inp = o.el.querySelector('input');
        return (inp && inp.checked) || String(o.el.className).includes('is-checked');
      });
      if (!ok) throw new Error('点击后仍未选中');
      return use.map((o) => o.letter + '.' + o.text).join(' | ');
    }

    if (item.kind === 'fill') {
      const values = Array.isArray(answer)
        ? answer.map((x) => String(x == null ? '' : x))
        : [String(answer == null ? '' : answer)];
      if (!values.length || values.every((v) => !v.trim())) throw new Error('填空答案为空');
      if (values.length < item.blanks.length) {
        log('⚠ 第 ' + item.no + ' 题只有 ' + values.length + ' 个答案，' + item.blanks.length + ' 个空');
      }
      const r = await fillBlanks(item, values);
      return r.text;
    }

    throw new Error('未知题型');
  }

  async function applyAnswers(items, answers) {
    const { byQid, byNo } = indexAnswers(answers);

    let done = 0;
    let fail = 0;
    let skipped = 0;

    for (const item of items) {
      const key = item.key || ((item.section || '') + '|' + item.no + '|' + norm(item.stem).slice(0, 24));
      if (state.okKeys.has(key)) continue;

      const gotAttempts = state.attempts.get(key) || 0;
      if (gotAttempts >= MAX_ATTEMPTS) {
        skipped++;
        continue;
      }

      const ans = byQid.get(String(item.qid)) != null ? byQid.get(String(item.qid)) : byNo.get(String(item.no));
      if (ans == null) {
        log('✗ 题号 ' + item.no + '（QID ' + item.qid + '）没有拿到答案');
        fail++;
        continue;
      }

      try {
        const fresh = await ensureActive(item);
        if (!fresh) throw new Error('切题失败，找不到题目节点');
        const shown = await applyOne(fresh, ans);
        state.okKeys.add(key);
        state.attempts.delete(key);
        log('✓ 题号 ' + fresh.no + ' → ' + String(shown).slice(0, 90));
        done++;
      } catch (e) {
        const n = (state.attempts.get(key) || 0) + 1;
        state.attempts.set(key, n);
        log('✗ 题号 ' + item.no + ' 填答失败（第 ' + n + '/' + MAX_ATTEMPTS + ' 次）：' + e.message);
        fail++;
      }
      await sleep(Number(state.cfg.gapMs) || 300);
    }

    state.stats.filled += done;
    state.stats.failed += fail;
    log('本轮完成：成功 ' + done + ' 题，失败 ' + fail + ' 题' + (skipped ? '，已达上限跳过 ' + skipped + ' 题' : ''));
    return { done, fail, skipped };
  }

  /* -------------------- 顺序填答（单题视图：一次走完整卷） -------------------- */

  async function applySequential(items, answers, todoQids) {
    const { byQid, byNo } = indexAnswers(answers);

    let done = 0;
    let fail = 0;
    let skipped = 0;
    let missed = 0;

    await gotoStart();

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      let node = visibleItemNode();

      // 顺序错位就往前找，最多 40 题（已答题目会被跳过，所以窗口要够大）
      if (!node || !nodeMatches(node, item)) {
        let found = null;
        for (let k = 0; k < 40; k++) {
          const cur = visibleItemNode();
          if (cur && nodeMatches(cur, item)) {
            found = cur;
            break;
          }
          if (!(await stepQuestion(true))) break;
        }
        node = found;
      }
      if (!node) {
        log('✗ 第 #' + (i + 1) + ' 项（题号 ' + item.no + '）对不上当前位置，本轮停在这里');
        missed = items.length - i;
        break;
      }

      if (todoQids && !todoQids.has(String(item.qid))) {
        skipped++;
        await stepQuestion(true);
        continue;
      }
      if (state.okKeys.has(item.key)) {
        skipped++;
        await stepQuestion(true);
        continue;
      }

      const fresh = parseNode(node, item.idx);
      if (!fresh) {
        await stepQuestion(true);
        continue;
      }
      finalizeItem(fresh);
      fresh.key = item.key;
      fresh.section = item.section || '';

      const ans = byQid.get(String(item.qid)) != null ? byQid.get(String(item.qid)) : byNo.get(String(item.no));
      if (ans == null) {
        log('✗ 题号 ' + item.no + '（顺序 #' + (i + 1) + '）没有拿到答案');
        fail++;
        await stepQuestion(true);
        continue;
      }

      const sigBefore = sigOf(node);
      try {
        const shown = await applyOne(fresh, ans);
        state.okKeys.add(item.key);
        state.attempts.delete(item.key);
        log('✓ #' + (i + 1) + ' 题号 ' + fresh.no + ' → ' + String(shown).slice(0, 80));
        done++;
      } catch (e) {
        const n = (state.attempts.get(item.key) || 0) + 1;
        state.attempts.set(item.key, n);
        log('✗ 题号 ' + item.no + ' 填答失败（第 ' + n + '/' + MAX_ATTEMPTS + ' 次）：' + e.message);
        fail++;
      }

      await sleep(Math.max(150, Number(state.cfg.gapMs) || 300));
      // 有的平台填完会自动翻页，翻过了就别再点下一题
      if (sigOf(visibleItemNode()) === sigBefore) await stepQuestion(true);
    }

    state.stats.filled += done;
    state.stats.failed += fail;
    log('本轮完成：成功 ' + done + ' 题，失败 ' + fail + ' 题' +
      (skipped ? '，已有答案跳过 ' + skipped + ' 题' : '') +
      (missed ? '，未走完 ' + missed + ' 题' : ''));
    return { done, fail, skipped, missed };
  }

  /* -------------------- 按卷面顺序填答（题块都在 DOM 里的情况） -------------------- */

  async function applyByIndex(items, answers, todoQids) {
    const { byQid, byNo } = indexAnswers(answers);

    let done = 0;
    let fail = 0;
    let skipped = 0;

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (todoQids && !todoQids.has(String(item.qid))) {
        skipped++;
        continue;
      }
      if (state.okKeys.has(item.key)) {
        skipped++;
        continue;
      }
      if ((state.attempts.get(item.key) || 0) >= MAX_ATTEMPTS) {
        skipped++;
        continue;
      }

      const ans = byQid.get(String(item.qid)) != null ? byQid.get(String(item.qid)) : byNo.get(String(item.no));
      if (ans == null) {
        log('✗ 题号 ' + item.no + '（顺序 #' + (i + 1) + '）没有拿到答案');
        fail++;
        continue;
      }

      const node = await revealItem(item, i);
      if (!node) {
        log('✗ 题号 ' + item.no + '（顺序 #' + (i + 1) + '）无法显示，跳过');
        fail++;
        continue;
      }

      const fresh = parseNode(node, i);
      if (!fresh) {
        fail++;
        continue;
      }
      finalizeItem(fresh);
      fresh.key = item.key;
      fresh.section = item.section || '';

      try {
        const shown = await applyOne(fresh, ans);
        state.okKeys.add(item.key);
        state.attempts.delete(item.key);
        log('✓ #' + (i + 1) + ' 题号 ' + fresh.no + ' → ' + String(shown).slice(0, 80));
        done++;
      } catch (e) {
        const n = (state.attempts.get(item.key) || 0) + 1;
        state.attempts.set(item.key, n);
        log('✗ 题号 ' + item.no + ' 填答失败（第 ' + n + '/' + MAX_ATTEMPTS + ' 次）：' + e.message);
        fail++;
      }
      await sleep(Math.max(150, Number(state.cfg.gapMs) || 300));
    }

    state.stats.filled += done;
    state.stats.failed += fail;
    log('本轮完成：成功 ' + done + ' 题，失败 ' + fail + ' 题' + (skipped ? '，跳过 ' + skipped + ' 题' : ''));
    return { done, fail, skipped };
  }

  /* ============================== 主流程 ============================== */

  async function runOnce(fromLoop) {
    if (state.busy) return null;
    state.busy = true;
    try {
      const all = await ensurePaper(false);
      if (!all.length) {
        if (!fromLoop) log('✗ 没解析到题目（选择器：' + state.cfg.questionSelector + '），确认页面已加载试卷');
        return null;
      }

      state.stats.total = all.length;

      const todo = all.filter((it) => {
        const key = it.key;
        if (state.okKeys.has(key)) return false;
        if ((state.attempts.get(key) || 0) >= MAX_ATTEMPTS) return false;
        if (state.cfg.overwrite) return true;
        return !freshAnswered(it);
      });

      if (!todo.length) {
        const stuck = all.filter((it) => (state.attempts.get(it.key) || 0) >= MAX_ATTEMPTS).length;
        if (stuck) log('还有 ' + stuck + ' 题连续失败 ' + MAX_ATTEMPTS + ' 次，已跳过；修好后点「重置进度」再来');
        else if (!fromLoop) log('题目都已答过，勾选「覆盖已有答案」可重答');
        return { done: 0, fail: 0, skipped: stuck, empty: true };
      }

      const fillCount = todo.filter((i) => i.kind === 'fill').length;
      log('试卷 ' + all.length + ' 题（待答填空题 ' + fillCount + ' 道），本批作答 ' + todo.length + ' 题，请求 DeepSeek…');

      const answers = await collectAnswers(todo);
      if (!answers.length) {
        log('✗ 没有拿到任何答案');
        return { done: 0, fail: todo.length, skipped: 0 };
      }

      const todoQids = new Set(todo.map((t) => String(t.qid)));
      const total = cardTotal();
      if (total && total === all.length) return await applyByIndex(all, answers, todoQids);
      if (paperMode() === 'list') return await applyAnswers(todo, answers);
      return await applySequential(all, answers, todoQids);
    } catch (e) {
      log('✗ 执行异常：' + e.message);
      return null;
    } finally {
      state.busy = false;
    }
  }

  function startLoop() {
    stopLoop();
    state.cfg.autoLoop = true;
    state.idleRuns = 0;
    saveConfig();
    syncUI();
    log('自动模式启动，每 ' + state.cfg.loopMs + 'ms 扫描一次');
    state.loopTimer = setInterval(async () => {
      if (state.busy) return;
      const res = await runOnce(true);
      if (!res || res.empty || (!res.done && !res.fail)) {
        state.idleRuns++;
      } else if (res.done > 0) {
        state.idleRuns = 0;
      }
      if (state.idleRuns >= MAX_IDLE_RUNS) {
        log('连续 ' + MAX_IDLE_RUNS + ' 轮没有进展，自动模式已停止（看日志定位，或点「重置进度」）');
        stopLoop();
      }
    }, Math.max(1500, Number(state.cfg.loopMs) || 3000));
  }

  function stopLoop() {
    if (state.loopTimer) clearInterval(state.loopTimer);
    state.loopTimer = null;
    state.cfg.autoLoop = false;
    saveConfig();
    if (state.ui) syncUI();
  }

  function resetProgress() {
    state.okKeys.clear();
    state.attempts.clear();
    state.paper = null;
    state.paperAt = 0;
    state.idleRuns = 0;
    state.stats = { total: 0, filled: 0, failed: 0 };
    log('已重置进度：已答缓存、失败计数、试卷快照全部清空');
  }

  /* ============================== UI ============================== */

  const CSS = [
    ':host { all: initial; }',
    '.wrap { position: fixed; top: 80px; right: 24px; width: 342px; z-index: 2147483647;',
    '  font: 13px/1.55 -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; color: #e8ecf3;',
    '  background: #0f1722; border: 1px solid #26374d; border-radius: 10px; box-shadow: 0 12px 36px rgba(0,0,0,.45); overflow: hidden; }',
    '.hdr { display: flex; align-items: center; gap: 8px; padding: 9px 12px; background: #142033; cursor: move; user-select: none; }',
    '.hdr b { font-size: 13px; font-weight: 600; letter-spacing: .3px; }',
    '.dot { width: 8px; height: 8px; border-radius: 50%; background: #4f8cff; box-shadow: 0 0 8px #4f8cff; }',
    '.dot.on { background: #35d07f; box-shadow: 0 0 8px #35d07f; }',
    '.spacer { flex: 1; }',
    '.hdr button { width: 22px; height: 22px; border: 0; border-radius: 5px; background: #22334a; color: #cfd8e6; cursor: pointer; font-size: 13px; line-height: 1; }',
    '.hdr button:hover { background: #2e4460; }',
    '.body { padding: 10px 12px 12px; max-height: 74vh; overflow: auto; }',
    '.row { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; }',
    '.row label { width: 72px; flex: 0 0 72px; color: #93a4bb; font-size: 12px; }',
    '.row input, .row select { flex: 1; min-width: 0; padding: 5px 8px; border-radius: 6px; border: 1px solid #2b3d55;',
    '  background: #0b1320; color: #e8ecf3; font-size: 12px; outline: none; }',
    '.row input:focus, .row select:focus { border-color: #4f8cff; }',
    '.checks { display: flex; flex-wrap: wrap; gap: 10px; margin: 4px 0 10px; }',
    '.checks label { display: flex; align-items: center; gap: 4px; font-size: 12px; color: #a8b6c9; cursor: pointer; }',
    '.btns { display: grid; grid-template-columns: 1fr 1fr; gap: 7px; margin-bottom: 8px; }',
    '.btns button { padding: 6px 8px; border-radius: 6px; border: 1px solid #2b3d55; background: #1a293d; color: #dbe4f0; font-size: 12px; cursor: pointer; }',
    '.btns button:hover { background: #243a54; }',
    '.btns button.primary { background: #2f6bff; border-color: #2f6bff; color: #fff; font-weight: 600; }',
    '.btns button.primary:hover { background: #4a80ff; }',
    '.btns button.ghost { background: #131f30; color: #9fb0c6; }',
    '.status { font-size: 11px; color: #7f92ab; margin-bottom: 6px; min-height: 15px; word-break: break-all; }',
    '.log { height: 200px; overflow: auto; background: #0a111b; border: 1px solid #1e2c40; border-radius: 7px; padding: 6px 8px;',
    '  font: 11.5px/1.5 Consolas, "Cascadia Mono", monospace; color: #93a4bb; }',
    '.log .ln { white-space: pre-wrap; word-break: break-all; }',
    '.fold .body { display: none; }',
    'details { margin-bottom: 8px; }',
    'summary { cursor: pointer; color: #93a4bb; font-size: 12px; }',
    'textarea.sys { width: 100%; box-sizing: border-box; height: 86px; margin-top: 6px; padding: 6px 8px; border-radius: 6px;',
    '  border: 1px solid #2b3d55; background: #0b1320; color: #cfe0f5; font: 11.5px/1.45 Consolas, monospace; resize: vertical; }'
  ].join('\n');

  function buildUI() {
    if (state.ui) return state.ui;

    const host = document.createElement('div');
    host.id = 'iriscode-dsaa-host';
    host.style.cssText = 'position:fixed;z-index:2147483647;top:0;left:0;width:0;height:0;';
    const root = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = CSS;
    root.appendChild(style);

    const wrap = document.createElement('div');
    wrap.className = 'wrap';
    wrap.innerHTML = [
      '<div class="hdr"><span class="dot"></span><b>DeepSeek 自动答题 v3.0</b><span class="spacer"></span><button class="min" title="收起">–</button></div>',
      '<div class="body">',
      '  <div class="status">待机</div>',
      '  <div class="row"><label>API Key</label><input type="password" class="k" placeholder="sk-..."></div>',
      '  <div class="row"><label>Base URL</label><input type="text" class="b" placeholder="https://api.deepseek.com"></div>',
      '  <div class="row"><label>模型</label><select class="m"><option value="deepseek-chat">deepseek-chat</option><option value="deepseek-reasoner">deepseek-reasoner</option></select></div>',
      '  <div class="row"><label>题目选择器</label><input type="text" class="q" placeholder=".item-box"></div>',
      '  <div class="checks"><label><input type="checkbox" class="ov">覆盖已有答案</label></div>',
      '  <div class="btns">',
      '    <button class="primary run">答一次</button>',
      '    <button class="loop">自动模式</button>',
      '    <button class="save">保存配置</button>',
      '    <button class="test">测试连接</button>',
      '    <button class="scan">扫描题目</button>',
      '    <button class="reset ghost">重置进度</button>',
      '  </div>',
      '  <details><summary>系统提示词（进阶）</summary><textarea class="sys"></textarea></details>',
      '  <div class="log"></div>',
      '</div>'
    ].join('');

    root.appendChild(wrap);

    const $ = (s) => wrap.querySelector(s);
    const ui = {
      host, root, wrap,
      dot: $('.dot'),
      status: $('.status'),
      logBox: $('.log'),
      key: $('.k'),
      base: $('.b'),
      model: $('.m'),
      sel: $('.q'),
      overwrite: $('.ov'),
      sys: $('.sys')
    };
    state.ui = ui;

    ui.key.value = state.cfg.apiKey || '';
    ui.base.value = state.cfg.baseUrl || '';
    ui.model.value = state.cfg.model || 'deepseek-chat';
    ui.sel.value = state.cfg.questionSelector || '.item-box';
    ui.overwrite.checked = !!state.cfg.overwrite;
    ui.sys.value = state.cfg.systemPrompt || DEFAULT_SYSTEM_PROMPT;

    ui.logBox.innerHTML = '';
    state.logLines.forEach((l) => {
      const d = document.createElement('div');
      d.className = 'ln';
      d.textContent = l;
      ui.logBox.appendChild(d);
    });
    ui.logBox.scrollTop = ui.logBox.scrollHeight;

    const pull = () => {
      state.cfg.apiKey = ui.key.value.trim();
      state.cfg.baseUrl = ui.base.value.trim() || DEFAULT_CONFIG.baseUrl;
      state.cfg.model = ui.model.value;
      state.cfg.questionSelector = ui.sel.value.trim() || '.item-box';
      state.cfg.overwrite = ui.overwrite.checked;
      state.cfg.systemPrompt = ui.sys.value.trim() || DEFAULT_SYSTEM_PROMPT;
      saveConfig();
    };

    [ui.key, ui.base, ui.model, ui.sel, ui.overwrite, ui.sys].forEach((el) => {
      el.addEventListener('change', pull);
    });

    $('.save').addEventListener('click', () => {
      pull();
      log('配置已保存');
    });

    $('.run').addEventListener('click', () => {
      pull();
      resetIdle();
      runOnce(false);
    });

    $('.loop').addEventListener('click', () => {
      pull();
      if (state.cfg.autoLoop) {
        stopLoop();
        log('自动模式已停止');
      } else {
        startLoop();
      }
    });

    $('.test').addEventListener('click', async () => {
      pull();
      try {
        log('测试连接中…');
        const res = await httpPostJSON(
          endpoint(),
          { 'Content-Type': 'application/json', Authorization: 'Bearer ' + (state.cfg.apiKey || '').trim() },
          { model: state.cfg.model, max_tokens: 16, messages: [{ role: 'user', content: '回复两个字：可用' }] },
          30000
        );
        const c = res && res.choices && res.choices[0] && res.choices[0].message && res.choices[0].message.content;
        log('✓ 连接正常：' + String(c || '').trim());
      } catch (e) {
        log('✗ 连接失败：' + e.message);
      }
    });

    $('.scan').addEventListener('click', () => {
      pull();
      const items = parsePaper();
      log('扫描到 ' + items.length + ' 道题：' + items.map((i) => i.no + '(' + i.kind + (i.kind === 'fill' ? '×' + i.blanks.length : '') + ')').join(' '));
    });

    $('.reset').addEventListener('click', () => {
      resetProgress();
    });

    $('.min').addEventListener('click', () => {
      wrap.classList.toggle('fold');
      $('.min').textContent = wrap.classList.contains('fold') ? '+' : '–';
    });

    const hdr = $('.hdr');
    let drag = null;
    hdr.addEventListener('mousedown', (e) => {
      if (e.target.tagName === 'BUTTON') return;
      const r = wrap.getBoundingClientRect();
      drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
      e.preventDefault();
    });
    document.addEventListener('mousemove', (e) => {
      if (!drag) return;
      wrap.style.left = Math.max(0, e.clientX - drag.dx) + 'px';
      wrap.style.top = Math.max(0, e.clientY - drag.dy) + 'px';
      wrap.style.right = 'auto';
    });
    document.addEventListener('mouseup', () => {
      drag = null;
    });

    document.documentElement.appendChild(host);
    syncUI();
    return ui;
  }

  function resetIdle() {
    state.idleRuns = 0;
  }

  function syncUI() {
    const ui = state.ui;
    if (!ui) return;
    ui.dot.classList.toggle('on', !!state.cfg.autoLoop);
    const loopBtn = ui.wrap.querySelector('.loop');
    if (loopBtn) loopBtn.textContent = state.cfg.autoLoop ? '停止自动' : '自动模式';
  }

  function togglePanel() {
    if (state.ui) {
      state.ui.host.style.display = state.ui.host.style.display === 'none' ? '' : 'none';
      return;
    }
    buildUI();
  }

  /* ============================== 启动 ============================== */

  function shouldBoot() {
    if (location.hash.toLowerCase().includes('dsaa')) return true;
    if (location.hostname.includes(SITE_HINT)) return true;
    return !!document.querySelector(state.cfg.questionSelector || '.item-box');
  }

  let booted = false;
  let bootTimer = null;

  function tryBoot() {
    if (booted || !shouldBoot()) return;
    booted = true;
    if (bootTimer) clearInterval(bootTimer);
    bootTimer = null;
    buildUI();
    log('脚本已注入 v3.0 · 就绪');
  }

  if (typeof GM_registerMenuCommand === 'function') {
    GM_registerMenuCommand('显示 / 隐藏面板 (Alt+A)', togglePanel);
    GM_registerMenuCommand('答一次', () => { buildUI(); runOnce(false); });
    GM_registerMenuCommand('自动模式 开/关', () => { buildUI(); if (state.cfg.autoLoop) stopLoop(); else startLoop(); });
    GM_registerMenuCommand('重置进度', () => { buildUI(); resetProgress(); });
  }

  document.addEventListener('keydown', (e) => {
    if (e.altKey && (e.key === 'a' || e.key === 'A') && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      togglePanel();
    }
  });

  let probes = 0;
  bootTimer = setInterval(() => {
    tryBoot();
    if (booted || ++probes > 150) clearInterval(bootTimer);
  }, 800);
  setTimeout(tryBoot, 400);
})();