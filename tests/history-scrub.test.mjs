import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { apply } from '../src/index.js';
import { writeSessionLevel, writeSwitch } from '../src/state.js';

const noise = '做。\n'.repeat(8);
const reasoning = noise + '先读取配置。';
const replayState = Object.freeze({ signature: 'original' });
const dirty = Object.freeze({
  role: 'assistant',
  source: Object.freeze({ kind: 'model', provider: 'test', model: 'test', replayState }),
  content: Object.freeze([Object.freeze({ type: 'reasoning', text: reasoning })]),
});
const clean = Object.freeze({ role: 'user', content: Object.freeze([{ type: 'text', text: '继续' }]) });
const signedClean = Object.freeze({
  role: 'assistant', source: dirty.source,
  content: Object.freeze([Object.freeze({ type: 'reasoning', text: '校验现有配置。' })]),
});
const events = Object.freeze([Object.freeze({ type: 'assistant/message', data: Object.freeze({ message: dirty }) })]);

class Session {
  constructor(id) { this.id = id; }
  deriveMessages() { return [clean, dirty, signedClean]; }
  ownEvents() { return events; }
}

function mount(t, { before, config } = {}) {
  const previousHome = process.env.DSH_HOME;
  const home = mkdtempSync(join(tmpdir(), 'thinking-guard-history-'));
  const file = join(home, 'thinking-guard.json');
  process.env.DSH_HOME = home;
  const handlers = new Map();
  const disposers = [];
  const webRoutes = [];
  const ctx = {
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(handler);
    },
    effect(fn) { disposers.push(fn()); },
    inject(names, fn) {
      if (names.includes('webServer')) fn({
        effect: ctx.effect,
        webServer: { register(route) { webRoutes.push(route); } },
      });
    },
  };
  before?.(ctx);
  apply(ctx, { level: 1, promptText: '', traceEnabled: false, noticeText: '', ...config });
  function dispose() {
    for (const disposer of disposers.splice(0).reverse()) disposer?.();
  }
  t.after(() => {
    dispose();
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });
  function waterfall(event, payload, final) {
    const callbacks = handlers.get(event) ?? [];
    function dispatch(index) {
      return index === callbacks.length ? final() : callbacks[index](payload, () => dispatch(index + 1));
    }
    return dispatch(0);
  }
  function emit(event, ...args) {
    for (const callback of handlers.get(event) ?? []) callback(...args);
  }
  function payload(session, turn = 1) {
    return { agent: { session }, turn, step: 1, signal: new AbortController().signal };
  }
  const stage = position => waterfall('agent/pre-step', position, () => ({ kind: 'enter', messages: [] }));
  const request = position => waterfall('agent/request', position, () => ({ provider: 'test', model: 'test' }));
  async function enter(session, turn) {
    const position = payload(session, turn);
    assert.equal((await stage(position)).kind, 'enter');
    await request(position);
    emit('agent/assistant-stream', { agent: position.agent, frame: { type: 'start', turn: position.turn, step: position.step } });
    emit('session/event', session, { type: 'step/end', data: { turn: position.turn, step: position.step } });
  }
  async function post(body) {
    const request = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
      url: '/thinking-guard/state', method: 'POST', socket: { remoteAddress: '127.0.0.1' },
    });
    let status;
    await webRoutes.find(route => route.path === request.url).handler(request, {
      writeHead(value) { status = value; },
      end() {},
    });
    assert.equal(status, 200);
  }
  return { file, dispose, waterfall, emit, payload, stage, request, enter, post };
}

test('admitted requests read scrubbed history while the durable event stays unchanged', async (t) => {
  const { payload, stage, request } = mount(t);
  const session = new Session('history');
  const original = session.deriveMessages;
  const position = payload(session);
  await stage(position);
  assert.equal(session.deriveMessages, original);
  await request(position);

  const messages = session.deriveMessages();
  assert.equal(messages[1].content[0].text, '先读取配置。');
  assert.deepEqual(messages[1].source, { kind: 'model', provider: 'test', model: 'test' });
  assert.equal(messages[0], clean);
  assert.equal(messages[2], signedClean);
  assert.equal(session.ownEvents()[0].data.message, dirty);
  assert.equal(dirty.content[0].text, reasoning);
  assert.equal(dirty.source.replayState, replayState);
});

test('closing the level restores an inherited method, and the scrub switch can reenable it', async (t) => {
  const { enter, file } = mount(t);
  const session = new Session('switch');
  const original = session.deriveMessages;
  await enter(session, 1);
  assert.notEqual(session.deriveMessages, original);

  writeSessionLevel(file, session.id, 0);
  assert.equal(session.deriveMessages()[1], dirty);
  assert.equal(session.deriveMessages, original);
  assert.equal(Object.hasOwn(session, 'deriveMessages'), false);

  writeSessionLevel(file, session.id, 1);
  writeSwitch('scrub', false);
  await enter(session, 2);
  assert.equal(session.deriveMessages, original);
  writeSwitch('scrub', true);
  await enter(session, 3);
  assert.equal(session.deriveMessages()[1].content[0].text, '先读取配置。');
});

test('subsequent steps reuse the method and the frozen projection, with fresh message arrays', async (t) => {
  const { enter } = mount(t, { config: { streamKillRun: 0 } });
  const session = new Session('repeated');
  await enter(session, 1);
  const wrapped = session.deriveMessages;
  const first = Object.freeze(session.deriveMessages());
  Object.freeze(first[1]);
  await enter(session, 2);
  const second = session.deriveMessages();
  assert.equal(session.deriveMessages, wrapped);
  assert.notEqual(second, first);
  assert.equal(second[1], first[1]);
});

test('the settings route restores idle sessions immediately on session and global disable', async (t) => {
  const { enter, post } = mount(t);
  const first = new Session('route-first');
  const second = new Session('route-second');
  await enter(first, 1);
  await enter(second, 1);
  await post({ sessionId: first.id, level: 0, tier: 3 });
  assert.equal(Object.hasOwn(first, 'deriveMessages'), false);
  assert.equal(Object.hasOwn(second, 'deriveMessages'), true);
  await post({ scope: 'global', level: 0, tier: 1 });
  assert.equal(Object.hasOwn(second, 'deriveMessages'), false);
});

test('an outer pre-step rejection leaves the session unchanged', async (t) => {
  const { payload, stage, enter } = mount(t, { before(ctx) {
    ctx.on('agent/pre-step', async ({ turn }, next) => {
      const inner = await next();
      return turn === 1 ? { kind: 'reject' } : inner;
    });
  } });
  const session = new Session('rejected');
  assert.deepEqual(await stage(payload(session)), { kind: 'reject' });
  assert.equal(Object.hasOwn(session, 'deriveMessages'), false);
  assert.equal(session.deriveMessages()[1], dirty);
  await enter(session, 2);
  assert.equal(session.deriveMessages()[1].content[0].text, '先读取配置。');
});

test('request preparation failure restores a provisional wrapper at step/end', async (t) => {
  const { payload, stage, request, emit } = mount(t, { before(ctx) {
    ctx.on('agent/request', async (_position, next) => {
      await next();
      throw Error('prepare failed');
    });
  } });
  const session = new Session('failed');
  const position = payload(session);
  await stage(position);
  await assert.rejects(request(position), /prepare failed/);
  assert.equal(Object.hasOwn(session, 'deriveMessages'), true);
  emit('session/event', session, { type: 'step/end', data: { turn: 1, step: 1 } });
  assert.equal(Object.hasOwn(session, 'deriveMessages'), false);
});

test('a fork sharing durable history starts with its own unwrapped method', async (t) => {
  const { enter } = mount(t);
  const parent = new Session('parent');
  await enter(parent, 1);
  const child = new Session('child');
  assert.equal(child.ownEvents(), parent.ownEvents());
  assert.equal(child.deriveMessages()[1], dirty);
  assert.equal(parent.deriveMessages()[1].content[0].text, '先读取配置。');
  await enter(child, 1);
  assert.notEqual(child.deriveMessages, parent.deriveMessages);
  assert.equal(child.deriveMessages()[1].content[0].text, '先读取配置。');
});

test('compaction consumes its original messages in the existing stream exactly once', async (t) => {
  const { enter, waterfall } = mount(t);
  const session = new Session('compaction');
  await enter(session, 1);
  assert.notEqual(session.deriveMessages()[1], dirty);
  const options = Object.freeze({ purpose: 'compaction', sessionId: session.id, messages: Object.freeze([dirty]) });
  const finish = { type: 'finish', reason: { kind: 'stop' } };
  let calls = 0;
  const output = await Array.fromAsync(waterfall('llm/stream', options, async function* () {
    calls++;
    assert.equal(options.messages[0], dirty);
    assert.equal(options.messages[0].content[0].text, reasoning);
    yield finish;
  }));
  assert.deepEqual(output, [finish]);
  assert.equal(calls, 1);
});

test('unload restores an own descriptor and leaves a later plugin wrapper intact', async (t) => {
  const { enter, dispose } = mount(t);
  const session = new Session('descriptor');
  const original = session.deriveMessages;
  const own = { value: original, configurable: true, enumerable: true, writable: false };
  Object.defineProperty(session, 'deriveMessages', own);
  await enter(session, 1);
  const other = new Session('other-wrapper');
  await enter(other, 1);
  const guard = other.deriveMessages;
  const foreign = function () { return guard.call(this); };
  other.deriveMessages = foreign;
  dispose();
  assert.deepEqual(Object.getOwnPropertyDescriptor(session, 'deriveMessages'), own);
  assert.equal(other.deriveMessages, foreign);
  assert.equal(other.deriveMessages()[1], dirty);
});
