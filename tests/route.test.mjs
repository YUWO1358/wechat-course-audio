import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';

const outputs = ['monitor', 'cable'].map((deviceId) => ({ kind: 'audiooutput', deviceId }));

class Stream {
  active = true;
  track = Object.assign(new EventTarget(), { stop: () => { this.active = false; } });
  getTracks() { return [this.track]; }
  getAudioTracks() { return [this.track]; }
}

class Player extends EventTarget {
  async setSinkId(id) { this.sinkId = id; }
  async play() { this.paused = false; }
  pause() { this.paused = true; }
  remove() {}
}

// Only model graph construction and lifecycle. Real signals are checked in extension-smoke.
class Context extends EventTarget {
  state = 'running';
  createMediaStreamSource() { return { connect: (target) => target }; }
  createGain() { return { ...this.createMediaStreamSource(), gain: { value: 0 } }; }
  createAnalyser() { return { ...this.createMediaStreamSource(), fftSize: 32, getFloatTimeDomainData() {} }; }
  createMediaStreamDestination() { return { stream: new Stream() }; }
  async resume() {}
  async close() { this.state = 'closed'; }
}

let instance = 0;
async function setup() {
  const media = new EventTarget();
  media.enumerateDevices = async () => outputs;
  media.getUserMedia = async () => (media.stream = new Stream());
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices: media } });
  globalThis.HTMLMediaElement = Player;
  globalThis.AudioContext = Context;
  globalThis.document = { body: { append() {} }, createElement: () => new Player() };

  const session = {};
  const settings = { monitorDeviceId: 'monitor', cableDeviceId: 'cable', monitorVolume: 1 };
  const getURL = (page) => `chrome-extension://test/${page}`;
  const listeners = [];
  let page;
  const deliver = (message, sender) => new Promise((resolve) => {
    if (!listeners.some((listen) => listen(message, { id: 'test', ...sender }, resolve))) resolve();
  });
  globalThis.chrome = {
    runtime: {
      id: 'test', getURL, getManifest: () => ({ name: '课程音频转送' }),
      ContextType: { OFFSCREEN_DOCUMENT: 'OFFSCREEN_DOCUMENT' },
      onMessage: { addListener: (listener) => listeners.push(listener) },
      getContexts: async () => page ? [page] : [],
      sendMessage: (message) => deliver(message, message.target === 'offscreen'
        ? { url: getURL('background.js') }
        : { url: page?.documentUrl, documentId: page?.documentId }),
    },
    offscreen: {
      Reason: { USER_MEDIA: 'USER_MEDIA' },
      async createDocument({ url }) {
        assert.ok(!page);
        page = { documentUrl: getURL(url), documentId: String(++instance) };
        await import(`../dist/offscreen.js?${instance}`);
      },
      async closeDocument() {
        page = undefined;
        listeners.pop();
      },
    },
    storage: {
      session: {
        get: async () => ({ ...session }),
        set: async (data) => Object.assign(session, data),
        remove: async (key) => { delete session[key]; },
      },
      local: { get: async () => ({ routeSettings: settings }), async set() {} },
    },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {}, async setTitle() {} },
    tabs: { query: async () => [{ id: 7, title: '课程', url: 'https://course.test/' }] },
    tabCapture: { getMediaStreamId: async () => 'stream' },
  };
  await import(`../dist/background.js?${++instance}`);
  const send = (type, data) => deliver({ target: 'background', type, ...data }, { url: getURL('popup.html') });
  const start = async () => {
    const state = await send('start');
    assert.equal(state.status, 'running', JSON.stringify(state));
  };
  const change = () => media.dispatchEvent(new Event('devicechange'));
  return { send, start, media, change, isOpen: () => Boolean(page) };
}

async function until(condition, message) {
  const end = Date.now() + 2000;
  while (!condition()) {
    if (Date.now() > end) assert.fail(message);
    await delay(10);
  }
}

test('获取采集标识失败后回收音频页，保留错误并允许重试', async () => {
  const { send, start, isOpen } = await setup();
  const getId = chrome.tabCapture.getMediaStreamId;
  chrome.tabCapture.getMediaStreamId = async () => { throw new Error('no activeTab'); };
  assert.equal((await send('start')).status, 'error');
  assert.equal(isOpen(), false);
  assert.equal((await send('status')).status, 'error');
  chrome.tabCapture.getMediaStreamId = getId;
  await start();
  await send('stop');
});

test('输出设备打开失败时释放已采集的音轨和音频页', async () => {
  const { send, media, isOpen } = await setup();
  class MissingPlayer extends Player {
    async setSinkId() { throw new DOMException('missing', 'NotFoundError'); }
  }
  document.createElement = () => new MissingPlayer();
  assert.equal((await send('start')).status, 'error');
  assert.equal(media.stream.active, false);
  assert.equal(isOpen(), false);
});

test('音量无法保存时仍能将监听音量调至零', async () => {
  const { send, start } = await setup();
  await start();
  chrome.storage.local.set = async () => { throw new Error('storage unavailable'); };
  const result = await send('volume', { volume: 0 });
  const current = await send('status');
  assert.equal(current.status, 'running');
  assert.equal(current.monitorVolume, 0);
  assert.ok(result.failure);
  await send('stop');
});

test('无法清除会话存储时仍能停止采集', async () => {
  const { send, start, media, isOpen } = await setup();
  await start();
  chrome.storage.session.remove = async () => { throw new Error('storage unavailable'); };
  assert.equal((await send('stop')).status, 'stopped');
  assert.equal(media.stream.active, false);
  assert.equal(isOpen(), false);
});

test('并发启动只创建一路采集，清除旧错误不打断新会话', async () => {
  const { send, media, isOpen } = await setup();
  let captures = 0;
  const getMedia = media.getUserMedia;
  media.getUserMedia = async () => {
    captures++;
    return getMedia();
  };
  const results = await Promise.all([send('start'), send('start'), send('clearError')]);
  assert.deepEqual(results.map(({ status }) => status), ['running', 'running', 'running']);
  assert.equal(captures, 1);
  assert.ok(isOpen() && media.stream.active);
  await send('stop');
});

test('旧会话的结束通知晚到时不关闭新会话', async () => {
  const { send, start, media, isOpen } = await setup();
  await start();
  const closing = Promise.withResolvers();
  const sendMessage = chrome.runtime.sendMessage;
  chrome.runtime.sendMessage = (message) => message.type === 'routeEnded'
    ? closing.promise.then(() => sendMessage(message)) : sendMessage(message);
  media.stream.track.dispatchEvent(new Event('ended'));
  await start();
  closing.resolve();
  await setImmediate();
  assert.equal((await send('status')).status, 'running');
  assert.ok(isOpen() && media.stream.active);
  await send('stop');
});

test('延迟返回的旧设备列表不会中断已恢复的连接', async () => {
  const { send, start, media, change } = await setup();
  await start();
  const first = Promise.withResolvers();
  let calls = 0;
  media.enumerateDevices = async () => ++calls === 1 ? first.promise : outputs;
  change();
  await until(() => calls === 1, '首次枚举未触发');
  change();
  await until(() => calls >= 2, '第二次枚举未触发');
  first.resolve([outputs[0]]);
  await setImmediate();
  assert.equal((await send('status')).status, 'running');
  await send('stop');
});

test('设备列表临时为空时复查，恢复后继续转送', async () => {
  const { send, start, media, change } = await setup();
  await start();
  let calls = 0;
  media.enumerateDevices = async () => ++calls === 1 ? [] : outputs;
  change();
  await until(() => calls >= 2, '设备列表未复查');
  assert.equal((await send('status')).status, 'running');
  await send('stop');
});

test('持续无设备时自动停止，音频页关闭后仍能读取原因', async () => {
  const { send, start, media, change, isOpen } = await setup();
  await start();
  media.enumerateDevices = async () => [];
  change();
  await until(() => !isOpen(), '设备消失后音频页仍在运行');
  assert.equal(media.stream.active, false);
  const current = await send('status');
  assert.equal(current.status, 'error');
  assert.ok(current.error);
});

test('采集音轨自然结束时无需弹窗轮询即可回收音频页', async () => {
  const { send, start, media, isOpen } = await setup();
  await start();
  media.stream.active = false;
  media.stream.track.dispatchEvent(new Event('ended'));
  await until(() => !isOpen(), '采集结束后音频页仍在运行');
  assert.equal((await send('status')).status, 'stopped');
});
