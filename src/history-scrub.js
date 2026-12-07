const METHOD = 'deriveMessages';

function sameStep(position, { turn, step }) {
  return position?.turn === turn && position?.step === step;
}

/** Stage after pre-step and install only when the agent enters request preparation. */
export function installHistoryScrub(ctx, { enabled, scrub, trace, onScrub }) {
  const pending = new WeakMap();
  const installed = new Map();
  const memo = new WeakMap();

  function restore(session) {
    const record = installed.get(session);
    if (!record) return;
    installed.delete(session);
    record.active = false;
    try {
      // A later wrapper may still call ours. Leave theirs installed and let ours pass through.
      if (Object.getOwnPropertyDescriptor(session, METHOD)?.value !== record.wrapper) return;
      if (record.descriptor) Object.defineProperty(session, METHOD, record.descriptor);
      else Reflect.deleteProperty(session, METHOD);
    } catch (error) {
      trace('历史剥离：还原会话方法失败 ' + String(error));
    }
  }

  function restoreDisabled() {
    for (const session of installed.keys()) {
      if (!enabled(session.id)) restore(session);
    }
  }

  function scrubOne(message, position) {
    if (message?.role !== 'assistant') return message;
    if (memo.has(message)) return memo.get(message);
    const result = scrub([message]);
    const projected = result.messages[0];
    memo.set(message, projected);
    if (result.stripped || result.removed) {
      const where = Number.isInteger(position?.turn) ? `turn ${position.turn} step ${position.step} ` : '';
      trace('历史剥离：' + where + '剔掉 ' + result.stripped + ' 行占位、省略 ' + result.removed + ' 段');
      try {
        onScrub?.({ turn: position?.turn ?? null, step: position?.step ?? null, stripped: result.stripped, removed: result.removed, at: Date.now() });
      } catch { /* 诊断回调不许影响剥离本身 */ }
    }
    return projected;
  }

  function install(session, position) {
    if (installed.has(session)) return;
    try {
      const original = session[METHOD];
      if (typeof original !== 'function') return;
      const descriptor = Object.getOwnPropertyDescriptor(session, METHOD);
      // Request preparation can still fail after agent/request. The first stream start confirms this install.
      // `position` 单独留一份给诊断用：provisional 会在流开始时被清掉，诊断不该跟着丢。
      const record = { active: true, descriptor, provisional: position, position, wrapper: undefined };
      record.wrapper = function deriveMessages() {
        if (!record.active) return original.call(this);
        if (!enabled(session.id)) {
          restore(session);
          return original.call(this);
        }
        const messages = original.call(this);
        try {
          const projected = messages.map((message) => scrubOne(message, record.position));
          return projected.some((message, index) => message !== messages[index]) ? projected : messages;
        } catch (error) {
          trace('历史剥离：沿用原始历史 ' + String(error));
          return messages;
        }
      };
      Object.defineProperty(session, METHOD, {
        value: record.wrapper, configurable: true, writable: true, enumerable: descriptor?.enumerable ?? false,
      });
      installed.set(session, record);
    } catch (error) {
      trace('历史剥离：无法包装会话方法 ' + String(error));
    }
  }

  function afterPreStep(payload, decision) {
    const session = payload?.agent?.session;
    if (!session) return;
    pending.delete(session);
    if (!enabled(session.id)) {
      restore(session);
      return;
    }
    if (decision?.kind === 'enter' && !payload.signal?.aborted) {
      pending.set(session, { turn: payload.turn, step: payload.step, signal: payload.signal });
    }
  }

  function beforeRequest(payload) {
    const session = payload?.agent?.session;
    if (!session) return;
    if (!enabled(session.id)) {
      pending.delete(session);
      restore(session);
      return;
    }
    const position = pending.get(session);
    if (position && sameStep(position, payload) && position.signal === payload.signal && !payload.signal?.aborted) {
      pending.delete(session);
      install(session, position);
    }
  }

  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    if (frame.type !== 'start') return;
    const record = installed.get(agent.session);
    if (record?.provisional && sameStep(record.provisional, frame)) record.provisional = undefined;
  });
  ctx.on('session/event', (session, event) => {
    if (event.type === 'step/end') {
      const record = installed.get(session);
      if (record?.provisional && sameStep(record.provisional, event.data)) restore(session);
    } else if (event.type === 'turn/end' && pending.get(session)?.turn === event.data.turn) {
      pending.delete(session);
    }
  });
  ctx.on('session/disposed', session => { pending.delete(session); restore(session); });
  ctx.effect(() => () => { for (const session of installed.keys()) restore(session); }, 'thinking-guard: restore history methods');
  return { afterPreStep, beforeRequest, restoreDisabled };
}
