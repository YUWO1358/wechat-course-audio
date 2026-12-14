import assert from 'node:assert/strict';
import test from 'node:test';
import { recorder, routeDevices, startRecorder } from '../dist/protocol.js';

const flush = () => new Promise((resolve) => setImmediate(resolve));
const noButton = '找不到唯一的「开始录音」按钮，请打开微信输入法录音笔并检查当前状态。';
const busy = '录音助手正在处理上次操作。';
const device = '请将默认录音设备设为 CABLE Output。';

function fixture(t) {
  const previous = globalThis.chrome;
  const timers = new Map();
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => {
    timers.set(fn, ms);
    return fn;
  });
  t.mock.method(globalThis, 'clearTimeout', (fn) => timers.delete(fn));
  const state = {
    abort: new AbortController(), calls: [], ports: [], interrupted: [], confirms: 0, connections: 0,
    async fire(min = 0, max = Infinity) {
      await flush();
      assert.equal(timers.size, 1);
      const [[fn, ms]] = timers;
      assert.ok(ms >= min && ms <= max, '定时器时长异常 ' + ms);
      timers.delete(fn);
      fn();
      await flush();
    },
    start(lesson = false) {
      return startRecorder(state.abort.signal, state.verify ?? (async () => {}),
        lesson ? (message) => state.interrupted.push(message) : undefined,
        () => { state.confirms++; });
    },
    get port() { return state.ports.at(-1); },
    async record() {
      const ready = state.start(true);
      state.port.reply('confirm');
      await flush();
      state.port.reply('recording');
      return ready;
    },
  };
  const runtime = {
    sendNativeMessage(host, { action }) {
      assert.equal(host, 'cn.tongji.course_audio');
      state.calls.push(action);
      return state.request(action);
    },
    connectNative(host) {
      assert.equal(host, 'cn.tongji.course_audio');
      state.connections++;
      state.beforeConnect?.();
      let onMessage;
      let onDisconnect;
      const port = {
        closed: false,
        requests: [],
        onMessage: { addListener(fn) { onMessage = fn; } },
        onDisconnect: { addListener(fn) { onDisconnect = fn; } },
        postMessage(request) {
          const { action } = request;
          port.requests.push(request);
          assert.equal(port.closed, false);
          state.calls.push(action);
          state.send?.(action, port);
        },
        reply(status, fields = {}) { onMessage({ state: status, ...fields }); },
        drop(message = 'Native host has exited.') {
          runtime.lastError = { message };
          onDisconnect();
          delete runtime.lastError;
        },
        disconnect() { port.closed = true; },
      };
      state.ports.push(port);
      return port;
    },
  };
  globalThis.chrome = { runtime };
  t.after(() => {
    globalThis.chrome = previous;
    assert.equal(timers.size, 0);
    assert.ok(state.ports.every((port) => port.closed), '测试不应留下端口');
  });
  return state;
}

test('仅切麦克风时保留 speakers:false，重复停止只恢复一次且等待助手确认', async (t) => {
  const f = fixture(t);
  const pending = routeDevices(false, assert.fail);
  assert.deepEqual(f.port.requests, [{ action: 'route', speakers: false }]);
  f.port.reply('routed');
  const lease = await pending;
  const closing = lease.restore();
  assert.equal(closing, lease.restore());
  assert.equal(f.port.closed, false);
  f.port.reply('restored');
  await closing;
  await lease.restore();
  assert.deepEqual(f.calls, ['route', 'restore']);
});

test('旧助手缺少设备切换能力时明确提示升级，不重复启动', async (t) => {
  const f = fixture(t);
  f.request = async () => ({ state: 'error', message: '未知操作。' });
  await assert.rejects(recorder('probe'), /更新.*录音助手/);
  assert.deepEqual(f.calls, ['probe']);
});

test('设备助手异常断开时停止原任务，不把断开当作还原成功', async (t) => {
  const f = fixture(t);
  const pending = routeDevices(true, (reason) => f.interrupted.push(reason));
  f.port.reply('routed');
  const lease = await pending;
  f.port.drop();
  assert.equal(f.interrupted.length, 1);
  await assert.rejects(lease.restore(), /已断开/);
  assert.deepEqual(f.calls, ['route']);
});

test('系统设备恢复失败会保留助手给出的错误', async (t) => {
  const f = fixture(t);
  const pending = routeDevices(true, assert.fail);
  f.port.reply('routed');
  const lease = await pending;
  const restoring = lease.restore();
  f.port.reply('error', { message: '原耳机未连接' });
  await assert.rejects(restoring, /原耳机未连接/);
});

test('预检通信失败后仅重试一次，检查状态与只读窗口检查保持兼容', async (t) => {
  const f = fixture(t);
  f.request = async (action) => {
    if (f.calls.length === 1) throw new Error('Native host has exited.');
    return { state: action === 'check' ? 'ready' : 'found' };
  };
  const checking = recorder('check');
  await f.fire(1, 1000);
  assert.equal(await checking, 'ready');
  assert.equal(await recorder('inspect'), 'found');
  assert.deepEqual(f.calls, ['check', 'check', 'inspect']);
});

test('预检超时可恢复一次，第二次超时停止，迟到的结果不再生效', async (t) => {
  const f = fixture(t);
  const pending = Promise.withResolvers();
  f.request = () => pending.promise;
  const result = assert.rejects(recorder('check'), /检查超时/);
  await f.fire(12_000);
  await f.fire(1, 1000);
  await f.fire(12_000);
  await result;
  pending.resolve({ state: 'ready' });
  assert.deepEqual(f.calls, ['check', 'check']);
});

test('已有录音、设备错误、占用和未获准访问的错误均直接返回', async (t) => {
  const f = fixture(t);
  f.request = async () => ({ state: 'recording' });
  assert.equal(await recorder('check'), 'recording');
  for (const message of [busy, device]) {
    f.request = async () => ({ state: 'error', message });
    await assert.rejects(recorder('check'), { message });
  }
  f.request = () => { throw new Error('Access to the specified native messaging host is forbidden.'); };
  await assert.rejects(recorder('check'), /扩展 ID/);
  f.request = async () => { throw new Error('Specified native messaging host not found.'); };
  await assert.rejects(recorder('check'), /未连接录音助手/);
  assert.equal(f.calls.length, 5);
});

test('预检等待响应时取消，立即退出且不重试', async (t) => {
  const f = fixture(t);
  f.request = () => new Promise(() => {});
  const result = recorder('check', f.abort.signal);
  f.abort.abort();
  await assert.rejects(result, { name: 'AbortError' });
  await assert.rejects(recorder('check', f.abort.signal), { name: 'AbortError' });
  assert.deepEqual(f.calls, ['check']);
});

test('启动连接暂时失败后可恢复，重复确认请求只核对和批准一次', async (t) => {
  const f = fixture(t);
  f.beforeConnect = () => { if (f.connections === 1) throw new Error('Disconnected'); };
  let checks = 0;
  f.verify = async () => { checks++; };
  const result = f.start();
  await f.fire(1, 1000);
  f.port.reply('confirm');
  f.port.reply('confirm');
  await flush();
  f.port.reply('confirm');
  f.port.reply('recording');
  assert.equal(await result, undefined);
  assert.equal(checks, 1);
  assert.equal(f.confirms, 1);
  assert.equal(f.connections, 2);
  assert.deepEqual(f.calls, ['start', 'confirm']);
});

test('核对播放页期间端口断开，只在新端口重新核对，旧确认失效', async (t) => {
  const f = fixture(t);
  const old = Promise.withResolvers();
  f.verify = () => old.promise;
  const result = f.start(true);
  const first = f.port;
  first.reply('confirm');
  first.drop();
  await f.fire(1, 1000);
  assert.ok(first.closed);
  old.resolve();
  first.reply('confirm');
  await flush();
  assert.equal(f.confirms, 0);
  f.port.reply('confirm');
  await flush();
  f.port.reply('recording');
  (await result).detach();
  assert.deepEqual(f.calls, ['lesson', 'lesson', 'confirm']);
  assert.deepEqual(f.interrupted, []);
});

test('助手未找到按钮与连接中断共用一次重试机会', async (t) => {
  const f = fixture(t);
  const result = assert.rejects(f.start(true), /通信中断/);
  f.port.reply('error', { message: noButton });
  await f.fire(1, 1000);
  f.port.drop();
  await result;
  assert.equal(f.confirms, 0);
  assert.deepEqual(f.calls, ['lesson', 'lesson']);
});

test('新版助手未稳定识别按钮时仅重试一次，二次失败保留明确原因', async (t) => {
  const f = fixture(t);
  const message = '已找到微信录音笔窗口，未能稳定识别唯一的「开始录音」按钮，请确认按钮可见。';
  const result = assert.rejects(f.start(true), { message });
  f.port.reply('error', { message });
  await f.fire(1, 1000);
  f.port.reply('error', { message });
  await result;
  assert.deepEqual(f.calls, ['lesson', 'lesson']);
  assert.equal(f.confirms, 0);
});

test('启动前收到明确错误、已有录音或页面核对失败，均不得重试', async (t) => {
  const f = fixture(t);
  for (const message of [busy, device]) {
    const pending = f.start();
    f.port.reply('error', { message });
    await assert.rejects(pending, { message });
  }
  const existing = f.start();
  f.port.reply('recording');
  await assert.rejects(existing, /已有录音/);
  f.verify = async () => { throw new Error('播放页已变化。'); };
  const changed = f.start();
  f.port.reply('confirm');
  await assert.rejects(changed, { message: '播放页已变化。' });
  assert.deepEqual(f.calls, ['start', 'start', 'start', 'start']);
  assert.equal(f.confirms, 0);
});

test('重连等待期间取消后不再打开端口，取消前的延迟事件无效', async (t) => {
  const f = fixture(t);
  const result = f.start();
  f.port.drop();
  await flush();
  f.abort.abort();
  await assert.rejects(result, { name: 'AbortError' });
  f.port.reply('confirm');
  await assert.rejects(f.start(), { name: 'AbortError' });
  assert.deepEqual(f.calls, ['start']);
});

test('核对播放页超时或取消后不得向旧端口发送确认', async (t) => {
  const f = fixture(t);
  for (const mode of ['timeout', 'abort']) {
    const pending = Promise.withResolvers();
    f.verify = () => pending.promise;
    const result = assert.rejects(f.start(), /核对课程播放页超时|取消/);
    f.port.reply('confirm');
    if (mode === 'timeout') await f.fire(4_000, 4_000);
    else f.abort.abort();
    await result;
    pending.resolve();
    await flush();
  }
  assert.equal(f.confirms, 0);
  assert.deepEqual(f.calls, ['start', 'start']);
});

test('确认后用户取消启动，即便收到迟到的录音状态也不重连', async (t) => {
  const f = fixture(t);
  const result = assert.rejects(f.start(true), /取消/);
  f.port.reply('confirm');
  await flush();
  f.abort.abort();
  f.port.reply('recording');
  await result;
  assert.equal(f.confirms, 1);
  assert.deepEqual(f.calls, ['lesson', 'confirm']);
  assert.deepEqual(f.interrupted, []);
});

test('确认前超时最多重连一次，确认后使用独立时间等待微信录音，超时绝不重发', async (t) => {
  const f = fixture(t);
  const result = assert.rejects(f.start(true), /等待微信录音状态超时/);
  await f.fire(18_000);
  await f.fire(1, 1000);
  f.port.reply('confirm');
  await f.fire(12_000, 12_000);
  await result;
  f.port.reply('recording');
  assert.equal(f.confirms, 1);
  assert.deepEqual(f.calls, ['lesson', 'lesson', 'confirm']);
  assert.deepEqual(f.interrupted, []);
});

test('发送确认后发生立即断连、错误或不明状态，均不自动再启动', async (t) => {
  const f = fixture(t);
  for (const mode of ['drop', 'error', 'unknown']) {
    f.send = (action, port) => {
      if (action !== 'confirm') return;
      if (mode === 'drop') port.drop();
      else port.reply(mode, mode === 'error' ? { message: noButton } : {});
    };
    const result = f.start();
    f.port.reply('confirm');
    await assert.rejects(result, mode === 'error' ? { message: noButton } : /尚未确认/);
  }
  assert.equal(f.confirms, 3);
  assert.deepEqual(f.calls, ['start', 'confirm', 'start', 'confirm', 'start', 'confirm']);
});

test('启动消息发送失败可重连，确认消息发送时抛错不得重发', async (t) => {
  const f = fixture(t);
  f.send = (action) => {
    if (f.connections === 1 || action === 'confirm') throw new Error('Disconnected port');
  };
  const result = assert.rejects(f.start(), /启动指令/);
  await f.fire(1, 1000);
  f.port.reply('confirm');
  await result;
  assert.equal(f.confirms, 0);
  assert.deepEqual(f.calls, ['start', 'start', 'confirm']);
});

test('连播中断只通知一次，不重启录音，未确认的后续笔记无效', async (t) => {
  const f = fixture(t);
  const handle = await f.record();
  f.port.drop();
  f.port.drop();
  await assert.rejects(handle.finish(f.abort.signal), /已断开/);
  assert.equal(f.interrupted.length, 1);
  assert.match(f.interrupted[0], /本节录音助手连接中断/);
  assert.deepEqual(f.calls, ['lesson', 'confirm']);
});

test('连播保存复用已有端口，结束动作只能发送一次', async (t) => {
  const f = fixture(t);
  const handle = await f.record();
  const notes = handle.finish(f.abort.signal);
  await assert.rejects(handle.finish(f.abort.signal), /正在保存/);
  f.port.reply('notes', { summary: '本节摘要', transcript: '' });
  assert.deepEqual(await notes, { summary: '本节摘要', transcript: '' });
  handle.detach();
  assert.deepEqual(f.interrupted, []);
  assert.deepEqual(f.calls, ['lesson', 'confirm', 'finish']);
});

test('笔记超时、断连或主动释放时结束等待，不重复发送结束指令', async (t) => {
  const f = fixture(t);
  for (const mode of ['timeout', 'drop', 'detach']) {
    const handle = await f.record();
    const result = assert.rejects(handle.finish(f.abort.signal), /生成超时|连接中断|取消/);
    if (mode === 'timeout') await f.fire(730_000);
    if (mode === 'drop') f.port.drop();
    if (mode === 'detach') handle.detach();
    await result;
  }
  assert.deepEqual(f.calls, Array(3).fill(['lesson', 'confirm', 'finish']).flat());
  assert.deepEqual(f.interrupted, []);
});
