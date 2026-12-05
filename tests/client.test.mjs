// 浏览器半的装载测试：不开浏览器，但按 DSH 的 __ModuleLoader__ 协议真装载一遍。
//
// 教训来自 2026-11-23：第一版 lib/client.js 只有裸的 factory body，没有
// __ModuleLoader__ 外壳、且用全局 React 而不是 require('react')，结果宿主半
// 正常、滑条却完全不出现。所以这里把「外壳形态」本身也当成被测对象。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
// 包名从 package.json 读，不在这里硬编码——2026-12-05 改名（加 scope）时，
// 硬编码的那份让两个用例红了，而 id 必须等于包名本身是对的，错的是测试。
const PKG = JSON.parse(fs.readFileSync(path.join(here, '..', 'package.json'), 'utf8')).name;
const source = fs.readFileSync(path.join(here, '..', 'lib', 'client.js'), 'utf8');

function makeReact() {
  return {
    createElement(type, props, children) {
      return { type, props: props ?? {}, children };
    },
    useState(initial) { return [initial, () => {}]; },
    useEffect() {},
    useRef(value) { return { current: value }; },
    useCallback(fn) { return fn; },
  };
}

/** 按 ModuleLoader 协议装载，返回 exports 与记录下来的 id。 */
function loadViaModuleLoader(React = makeReact(), options = {}) {
  let recorded = null;
  const win = options.window ?? {};
  win.__ModuleLoader__ = { load(spec) { recorded = spec; } };
  // 与浏览器里同形：外层只提供 window / fetch
  const run = new Function('window', 'fetch', source);
  run(win, options.fetch ?? (() => Promise.reject(new Error('no network in test'))));
  assert.ok(recorded, '没有调用 window.__ModuleLoader__.load');
  const require = (name) => {
    if (name === 'react') return React;
    throw new Error('未预期的 require: ' + name);
  };
  const exports = recorded.factory(require);
  return { id: recorded.id, exports };
}

test('外壳：必须是 __ModuleLoader__ 包装、id 是包名、React 走 require', () => {
  assert.match(source.trimStart(), /^window\.__ModuleLoader__\.load\(\{ id: /);
  assert.ok(source.includes(`id: "${PKG}"`), 'id 应为包名');
  assert.ok(source.includes('var React = require("react");'), 'React 必须由 require 注入');
  assert.ok(source.trimEnd().endsWith('return module.exports; } });'), '尾部必须 return module.exports');
  assert.doesNotMatch(source, /__ModuleLoader__\.load\([^)]*\)\s*;\s*\n?\s*var module/, '不应重复包裹');
});

test('装载后 id 正确，导出形状正确', () => {
  const { id, exports } = loadViaModuleLoader();
  assert.equal(id, PKG);
  assert.equal(exports.name, 'thinking-guard');
  assert.deepEqual(exports.inject, ['slots']);
  assert.equal(typeof exports.apply, 'function');
});

test('apply 注册进 conversation.input.right，id 与 order 稳定', () => {
  const { exports } = loadViaModuleLoader();
  const registrations = [];
  const injected = [];
  exports.apply({
    inject(services, fn) {
      injected.push(services);
      fn({
        slots: {
          inject(name, cb) { injected.push(['slots.inject', name]); cb(); },
          register(meta, render) { registrations.push({ meta, render }); return { dispose() {} }; },
        },
      });
    },
  });
  assert.deepEqual(injected[0], ['slots']);
  assert.equal(registrations.length, 1);
  assert.equal(registrations[0].meta.name, 'conversation.input.right');
  assert.equal(registrations[0].meta.id, 'thinking-guard');
  assert.equal(typeof registrations[0].meta.order, 'number');
});

test('没有 sessionId 时也能渲染，不抛错', () => {
  const { exports } = loadViaModuleLoader();
  let render = null;
  exports.apply({
    inject(services, fn) {
      fn({
        slots: {
          inject(name, cb) { cb(); },
          register(meta, r) { render = r; return { dispose() {} }; },
        },
      });
    },
  });
  assert.doesNotThrow(() => { const el = render({}); el.type(el.props); });
});

test('宿主回报 default 不能被当成「已设」', () => {
  assert.ok(source.includes('function scopeOf('), '缺作用域归一函数');
  const fn = source.match(/function scopeOf\(payload\) \{([\s\S]*?)\n\}/);
  assert.ok(fn, '找不到 scopeOf 实现');
  assert.ok(fn[1].includes("'session'"), '要认 session');
  assert.ok(fn[1].includes("'global'"), '要认 global');
  assert.ok(fn[1].includes("return 'default'"), '其余必须是 default，不能默认成 session');
  // 两处回报都要走 scopeOf，不能再有「不是 global 就当 session」的写法
  assert.ok(!source.includes("payload.scope === 'global' ? 'global' : 'session'"), '残留旧的三元判断');
});

test('路由名写对、没有串到别的插件', () => {
  assert.match(source, /\/thinking-guard\/state/);
  assert.doesNotMatch(source, /unlimited-mode/);
});

/* ---------- 以下是字形（GuardGlyph）这一版的用例 ---------- */

function renderGuard(props = { sessionId: 'sess-1' }) {
  const { exports } = loadViaModuleLoader();
  let render = null;
  exports.apply({
    inject(services, fn) {
      fn({
        slots: {
          inject(name, cb) { cb(); },
          register(meta, r) { render = r; return { dispose() {} }; },
        },
      });
    },
  });
  const element = render(props);
  return element.type(element.props);
}

test('渲染：一颗字形按钮，带可读的档位名', () => {
  const node = renderGuard();
  assert.equal(node.type, 'div');
  const button = node.children.find((c) => c && c.type === 'button');
  assert.ok(button, '应有一个 button');
  assert.match(button.props['aria-label'], /整理|Clean|关|Off/);
  const kid = Array.isArray(button.children) ? button.children : [button.children];
  // 字形外面包了一层 span（为了挂 pop 动画），要递归找 svg
  const findSvg = (node) => {
    if (!node || typeof node !== 'object') return null;
    if (node.type === 'svg') return node;
    const kids = Array.isArray(node.children) ? node.children : (node.children ? [node.children] : []);
    for (const k of kids) { const hit = findSvg(k); if (hit) return hit; }
    return null;
  };
  const svg = findSvg({ type: 'root', children: kid });
  assert.ok(svg, '应有一个 svg 字形');
  assert.equal(svg.props.viewBox, '0 0 24 24');
  // 默认档是「整理」：绿色实心圆
  assert.equal(svg.children.type, 'circle');
  assert.equal(svg.children.props.fill, '#5d9c83');
  // 字形外面挂着换档动画（现在套了一层负责上划抬起的 span，要递归找）
  const hasPop = (node) => {
    if (!node || typeof node !== 'object') return false;
    const style = node.props && node.props.style;
    if (style && /tg-pop/.test(style.animation || '')) return true;
    const kids = Array.isArray(node.children) ? node.children : (node.children ? [node.children] : []);
    return kids.some(hasPop);
  };
  assert.ok(hasPop({ children: button.children }), '应挂着 tg-pop 换档动画');
});

test('关掉整理后的三档：形状照 tier 画，文案分开说（2026-11-25 外部评估）', () => {
  // 0/3 是「不整理但快断」：宿主真会打断，界面不能画灰圆还说不打断
  const cases = [
    { level: 0, tier: 1, shape: 'circle', name: /不打断/ },
    { level: 0, tier: 2, shape: 'path', name: /慢续/ },
    { level: 0, tier: 3, shape: 'rect', name: /快断/ },
  ];
  for (const c of cases) {
    let seq = 0;
    const initials = [c.level, c.tier];
    const React = {
      ...makeReact(),
      useState(initial) {
        const v = seq < initials.length ? initials[seq] : initial;
        seq += 1;
        return [v, () => {}];
      },
    };
    const { exports } = loadViaModuleLoader(React);
    let render = null;
    exports.apply({
      inject(services, fn) {
        fn({
          slots: {
            inject(name, cb) { cb(); },
            register(meta, r) { render = r; return { dispose() {} }; },
          },
        });
      },
    });
    const element = render({ sessionId: 'sess-1' });
    const node = element.type(element.props);
    const button = node.children.find((k) => k && k.type === 'button');
    const findSvg = (n) => {
      if (!n || typeof n !== 'object') return null;
      if (n.type === 'svg') return n;
      const kids = Array.isArray(n.children) ? n.children : (n.children ? [n.children] : []);
      for (const k of kids) { const hit = findSvg(k); if (hit) return hit; }
      return null;
    };
    const svg = findSvg({ type: 'root', children: button.children });
    assert.ok(svg, `${c.level}/${c.tier} 应有字形`);
    assert.equal(svg.children.type, c.shape, `${c.level}/${c.tier} 的形状应按 tier 画`);
    assert.match(button.props['aria-label'], /整理关闭/, '文案要说清整理是关的');
    assert.match(button.props['aria-label'], c.name, '文案要说清会不会打断');
  }
});

test('四档颜色互不相同，且都是柔化过的低饱和色', () => {
  const block = source.slice(source.indexOf('var LEVELS = ['), source.indexOf('var MAX_LEVEL'));
  const colors = [...block.matchAll(/color: '(#[0-9a-f]{6})'/g)].map((m) => m[1]);
  assert.equal(new Set(colors).size, 4, '应恰有四个不同的档位色');
  assert.deepEqual(colors, ['#9aa3ad', '#5d9c83', '#c19a4b', '#b76a63']);
});

test('每档都有中英两句说明，长过档位名', () => {
  const zh = [...source.matchAll(/desc: '([^']+)'/g)].map((m) => m[1]);
  const en = [...source.matchAll(/descEn: '([^']+)'/g)].map((m) => m[1]);
  assert.equal(zh.length, 4);
  assert.equal(en.length, 4);
  for (const d of zh) assert.ok(d.length >= 12, '中文说明太短：' + d);
  for (const d of en) assert.ok(d.length >= 20, '英文说明太短：' + d);
});

test('两个通道分开写：颜色管整理、形状管档位', () => {
  assert.match(source, /shape: 'circle'[\s\S]*?shape: 'circle'[\s\S]*?shape: 'triangle'[\s\S]*?shape: 'square'/, '形状顺序应是 圆→圆→三角→方');
  assert.match(source, /短按＝开关颜色/);
  assert.doesNotMatch(source, /d\.base \+ Math\.round\(d\.dx \/ STEP_PX\)/, '拖动不该按绝对档位算（会把颜色也拖掉）');
});

test('轮询宿主状态，不靠刷新页面', () => {
  assert.match(source, /var SYNC_MS = \d+/);
  assert.match(source, /setInterval\(pull, SYNC_MS\)/);
  assert.match(source, /readHostLevel\(sessionId\)/);
});

test('上拉设全局的入口还在（阈值 LIFT_PX）', () => {
  assert.match(source, /var LIFT_PX = 10/);
  assert.match(source, /dy <= -LIFT_PX/);
  assert.match(source, /scope: global \? 'global' : 'session'/);
});

test('键盘可操作：方向键换档、空格开关', () => {
  assert.match(source, /e\.key === 'ArrowRight'/);
  assert.match(source, /e\.key === 'ArrowLeft'/);
  assert.match(source, /e\.key === ' ' \|\| e\.key === 'Enter'/);
});

test('悬停说明跟随系统语言', () => {
  assert.match(source, /navigator\.language/);
  assert.match(source, /求个 star/);
  assert.match(source, /a star would mean a lot/);
});

test('会打断的那两档：给一行提示，但不弹窗拦人', () => {
  assert.match(source, /var warnIfCutting = function/);
  assert.match(source, /if \(next < 2\) return;/);
  assert.match(source, /这一档会真的打断生成/);
  assert.doesNotMatch(source, /localStorage/, '不许把「不再提示」记进 localStorage');
  // 弹窗会挡住换档（阿丞原话「我根本没法换挡」），确认改成不阻塞的一行提示
  assert.doesNotMatch(source, /setAsk\(\{ next/);
});

test('求 star 那一行带可点链接', () => {
  assert.match(source, /https:\/\/github\.com\/Laurent928\/dsh-thinking-guard/);
  assert.match(source, /target: '_blank'/);
});

test('行为：按住往右拖 60px，真的会提交到第 3 档（换档不是摆设）', () => {
  // 一个能跑 hooks 的最小 React 替身：状态改变就重渲染整棵组件
  const React = (function () {
    let slots = [];
    let index = 0;
    let rerender = null;
    const api = {
      createElement(type, props, children) { return { type, props: props || {}, children }; },
      useState(init) {
        const i = index++;
        if (!(i in slots)) slots[i] = init;
        const set = (v) => { slots[i] = typeof v === 'function' ? v(slots[i]) : v; if (rerender) rerender(); };
        return [slots[i], set];
      },
      useRef(v) { const i = index++; if (!(i in slots)) slots[i] = { current: v }; return slots[i]; },
      useCallback(fn) { index += 1; return fn; },
      useEffect() { index += 1; },   // 桩里不跑副作用：否则 setInterval 会让进程挂着
    };
    api.__mount = (fn) => {
      rerender = () => { index = 0; api.__tree = fn(); };
      index = 0; api.__tree = fn();
      return api;
    };
    api.__setRender = (fn) => { rerender = () => { index = 0; api.__tree = fn(); }; };
    return api;
  })();

  const listeners = { pointermove: [], pointerup: [], pointercancel: [] };
  const win = {
    addEventListener(type, fn) { (listeners[type] || (listeners[type] = [])).push(fn); },
    removeEventListener(type, fn) { listeners[type] = (listeners[type] || []).filter((f) => f !== fn); },
  };
  const posts = [];
  const fetchStub = (url, opts) => {
    if (opts && opts.method === 'POST') {
      posts.push(JSON.parse(opts.body));
      return Promise.resolve({ json: () => Promise.resolve({ ok: true, level: JSON.parse(opts.body).level, scope: 'session' }) });
    }
    return Promise.resolve({ json: () => Promise.resolve({ ok: true, level: 1, scope: 'session', max: 3 }) });
  };

  const g = globalThis;
  const savedDoc = g.document;
  g.document = { getElementById: () => null, createElement: () => ({}), head: { appendChild() {} } };
  try {
    let render = null;
    const { exports } = loadViaModuleLoader(React, { window: win, fetch: fetchStub });
    exports.apply({
      inject(services, fn) {
        fn({ slots: { inject(n, cb) { cb(); }, register(meta, r) { render = r; return { dispose() {} }; } } });
      },
    });

    const element = render({ sessionId: 'sess-drag' });
    React.__mount(() => element.type(element.props));

    const findButton = (node) => {
      if (!node || typeof node !== 'object') return null;
      if (node.type === 'button') return node;
      const kids = Array.isArray(node.children) ? node.children : (node.children ? [node.children] : []);
      for (const k of kids) { const hit = findButton(k); if (hit) return hit; }
      return null;
    };
    const button = findButton(React.__tree);
    assert.ok(button, '应找到字形按钮');

    button.props.onPointerDown({ clientX: 200, clientY: 200, button: 0, preventDefault() {} });
    assert.equal(listeners.pointermove.length, 1, '按下后应挂上 window 级 pointermove');
    listeners.pointermove[0]({ clientX: 260, clientY: 200 });
    listeners.pointerup[0]({ clientX: 260, clientY: 200 });

    assert.equal(posts.length, 1, '拖完应提交一次');
    assert.equal(posts[0].level, 3, '起点是第 1 档，右拖 60px（步长 18）应到第 3 档');
    assert.equal(posts[0].scope, 'session', '换档只作用本会话，不许自动变全局');
    assert.equal(listeners.pointermove.length, 0, '抬手后要解绑 window 监听');
  } finally {
    g.document = savedDoc;
  }
});

test('行为：往下滑 14px 打开门控面板，点开关提交 adaptive', () => {
  const React = (function () {
    let slots = [];
    let index = 0;
    let rerender = null;
    const api = {
      createElement(type, props, children) { return { type, props: props || {}, children }; },
      useState(init) {
        const i = index++;
        if (!(i in slots)) slots[i] = init;
        const set = (v) => { slots[i] = typeof v === 'function' ? v(slots[i]) : v; if (rerender) rerender(); };
        return [slots[i], set];
      },
      useRef(v) { const i = index++; if (!(i in slots)) slots[i] = { current: v }; return slots[i]; },
      useCallback(fn) { index += 1; return fn; },
      useEffect() { index += 1; },
    };
    api.__mount = (fn) => { rerender = () => { index = 0; api.__tree = fn(); }; index = 0; api.__tree = fn(); return api; };
    return api;
  })();

  const listeners = { pointermove: [], pointerup: [], pointercancel: [] };
  const win = {
    addEventListener(type, fn) { (listeners[type] || (listeners[type] = [])).push(fn); },
    removeEventListener(type, fn) { listeners[type] = (listeners[type] || []).filter((f) => f !== fn); },
  };
  const posts = [];
  const fetchStub = (url, opts) => {
    if (opts && opts.method === 'POST') {
      const body = JSON.parse(opts.body);
      posts.push(body);
      return Promise.resolve({ json: () => Promise.resolve({ ok: true, adaptive: body.adaptive, level: 1, scope: 'session' }) });
    }
    return Promise.resolve({ json: () => Promise.resolve({ ok: true, level: 1, scope: 'session', max: 3, adaptive: true, adaptiveDetail: { multiplier: 2, floor: 0.2, minLines: 30 } }) });
  };

  const g = globalThis;
  const savedDoc = g.document;
  g.document = { getElementById: () => null, createElement: () => ({}), head: { appendChild() {} } };
  try {
    let render = null;
    const { exports } = loadViaModuleLoader(React, { window: win, fetch: fetchStub });
    exports.apply({
      inject(services, fn) {
        fn({ slots: { inject(n, cb) { cb(); }, register(meta, r) { render = r; return { dispose() {} }; } } });
      },
    });
    const element = render({ sessionId: 'sess-panel' });
    React.__mount(() => element.type(element.props));

    const find = (node, pred) => {
      if (!node || typeof node !== 'object') return null;
      if (pred(node)) return node;
      const kids = Array.isArray(node.children) ? node.children : (node.children ? [node.children] : []);
      for (const k of kids) { const hit = find(k, pred); if (hit) return hit; }
      return null;
    };
    const button = find(React.__tree, (n) => n.type === 'button');
    assert.ok(button, '应找到字形按钮');
    assert.equal(find(React.__tree, (n) => n.props && n.props.role === 'switch'), null, '一开始面板是收着的');

    // 往下滑 14px
    button.props.onPointerDown({ clientX: 200, clientY: 200, button: 0, preventDefault() {} });
    listeners.pointermove[0]({ clientX: 201, clientY: 214 });
    listeners.pointerup[0]({ clientX: 201, clientY: 214 });

    const sw = find(React.__tree, (n) => n.props && n.props.role === 'switch');
    assert.ok(sw, '下滑应打开门控面板，里面有开关');
    assert.equal(sw.props['aria-checked'], 'true', '默认是开的');
    assert.equal(posts.length, 0, '只是打开面板，不该提交任何东西');

    // 点开关
    sw.props.onClick();
    assert.equal(posts.length, 1, '点开关应提交一次');
    assert.equal(posts[0].adaptive, false, '从开切成关');
    assert.equal(posts[0].level, undefined, '切开关不许顺手动档位');
  } finally {
    g.document = savedDoc;
  }
});

test('行为：上抬仍然是「设全局」，没被下滑手势抢走', () => {
  const React = (function () {
    let slots = []; let index = 0; let rerender = null;
    const api = {
      createElement(type, props, children) { return { type, props: props || {}, children }; },
      useState(init) { const i = index++; if (!(i in slots)) slots[i] = init; const set = (v) => { slots[i] = typeof v === 'function' ? v(slots[i]) : v; if (rerender) rerender(); }; return [slots[i], set]; },
      useRef(v) { const i = index++; if (!(i in slots)) slots[i] = { current: v }; return slots[i]; },
      useCallback(fn) { index += 1; return fn; },
      useEffect() { index += 1; },
    };
    api.__mount = (fn) => { rerender = () => { index = 0; api.__tree = fn(); }; index = 0; api.__tree = fn(); return api; };
    return api;
  })();
  const listeners = { pointermove: [], pointerup: [], pointercancel: [] };
  const win = {
    addEventListener(type, fn) { (listeners[type] || (listeners[type] = [])).push(fn); },
    removeEventListener(type, fn) { listeners[type] = (listeners[type] || []).filter((f) => f !== fn); },
  };
  const posts = [];
  const fetchStub = (url, opts) => {
    if (opts && opts.method === 'POST') { posts.push(JSON.parse(opts.body)); return Promise.resolve({ json: () => Promise.resolve({ ok: true, level: 3, tier: 1, scope: 'global' }) }); }
    return Promise.resolve({ json: () => Promise.resolve({ ok: true, level: 1, scope: 'session', max: 3 }) });
  };
  const g = globalThis;
  const savedDoc = g.document;
  g.document = { getElementById: () => null, createElement: () => ({}), head: { appendChild() {} } };
  try {
    let render = null;
    const { exports } = loadViaModuleLoader(React, { window: win, fetch: fetchStub });
    exports.apply({ inject(services, fn) { fn({ slots: { inject(n, cb) { cb(); }, register(meta, r) { render = r; return { dispose() {} }; } } }); } });
    const element = render({ sessionId: 'sess-up' });
    React.__mount(() => element.type(element.props));
    const find = (node, pred) => {
      if (!node || typeof node !== 'object') return null;
      if (pred(node)) return node;
      const kids = Array.isArray(node.children) ? node.children : (node.children ? [node.children] : []);
      for (const k of kids) { const hit = find(k, pred); if (hit) return hit; }
      return null;
    };
    const button = find(React.__tree, (n) => n.type === 'button');
    button.props.onPointerDown({ clientX: 200, clientY: 200, button: 0, preventDefault() {} });
    listeners.pointermove[0]({ clientX: 200, clientY: 186 });   // 上抬 14px
    listeners.pointerup[0]({ clientX: 200, clientY: 186 });
    assert.equal(posts.length, 1, '上抬应提交');
    assert.equal(posts[0].scope, 'global', '上抬＝设全局');
  } finally {
    g.document = savedDoc;
  }
});
