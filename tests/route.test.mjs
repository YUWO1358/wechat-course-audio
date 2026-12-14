import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { checkTabAudio } from '../dist/playback.js';

test('仅在采集绑定后允许浏览器采集本身导致的静音', () => {
  const muted = reason => ({ mutedInfo: { muted: true, reason } });
  assert.throws(() => checkTabAudio(muted('capture')), /正在被其他任务采集/);
  assert.doesNotThrow(() => checkTabAudio(muted('capture'), true));
  for (const reason of ['user', 'extension', undefined]) {
    assert.throws(() => checkTabAudio(muted(reason), true), /标签页已静音/);
  }
  assert.doesNotThrow(() => checkTabAudio({ mutedInfo: { muted: false } }));
});

const outputs = [
  { kind: 'audiooutput', deviceId: 'monitor', label: 'Bluetooth' },
  { kind: 'audiooutput', deviceId: 'cable', label: 'CABLE In 16ch (VB-Audio Virtual Cable)' },
];

class Stream {
  active = true;
  track = Object.assign(new EventTarget(), { stop: () => { this.active = false; } });
  getTracks() { return [this.track]; }
  getAudioTracks() { return [this.track]; }
}

class Player extends EventTarget {
  async setSinkId(id) { this.sinkId = id; }
  async play() { this.paused = false; }
  pause() { this.paused = true; this.dispatchEvent(new Event('pause')); }
  remove() { this.removed = true; }
}

// Only model graph construction and lifecycle. Real signals are checked in extension-smoke.
class Context extends EventTarget {
  state = 'running';
  createMediaStreamSource() { return { connect: (target) => target, disconnect() {} }; }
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
  const players = [], gains = [];
  globalThis.AudioContext = class extends Context {
    createGain() {
      const node = super.createGain();
      gains.push(node.gain);
      return node;
    }
  };
  globalThis.document = { body: { append(player) { players.push(player); } }, createElement: () => new Player() };

  const session = {};
  const settings = { monitorDeviceId: 'monitor', cableDeviceId: 'cable', monitorVolume: 0 };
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
      local: { get: async () => ({ routeSettings: settings }), async set() {}, async remove() {} },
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
  const audio = (type, data) => chrome.runtime.sendMessage({ target: 'offscreen', type, ...data });
  const startAudio = async (courseUrl) => {
    await chrome.offscreen.createDocument({ url: 'offscreen.html' });
    return audio('start', { tabId: 7, streamId: 'stream', title: '课程', settings, courseUrl });
  };
  return { send, start, media, change, settings, players, gains, audio, startAudio, isOpen: () => Boolean(page) };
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
  const deliver = chrome.runtime.sendMessage;
  let notified;
  chrome.runtime.sendMessage = message => {
    if (message.type === 'silenceSource') notified = media.stream.active && message.quiet;
    return deliver(message);
  };
  class MissingPlayer extends Player {
    async setSinkId() { throw new DOMException('missing', 'NotFoundError'); }
  }
  document.createElement = () => new MissingPlayer();
  assert.equal((await send('start')).status, 'error');
  assert.equal(notified, true, '启动失败应先通知后台静音，再释放采集');
  assert.equal(media.stream.active, false);
  assert.equal(isOpen(), false);
});

test('静音从未创建监听，不要求耳机在线或预先选好监听设备', async () => {
  const { media, change, settings, players, gains, startAudio, audio } = await setup();
  settings.monitorDeviceId = '';
  media.enumerateDevices = async () => [outputs[1]];
  assert.equal((await startAudio()).status, 'running');
  change();
  await setImmediate();
  assert.deepEqual(players.map(player => player.sinkId), ['cable']);
  assert.deepEqual(gains.map(gain => gain.value), [1]);
  const attempt = await audio('volume', { volume: 0.2 });
  assert.equal(attempt.status, 'running');
  assert.equal(attempt.monitorVolume, 0);
  assert.match(attempt.monitorError, /听课设备/);
  assert.equal(players.length, 1);
  await audio('stop');
});

test('监听按需装卸，已关闭设备的事件和蓝牙断连均不停止虚拟线', async () => {
  const { start, send, media, change, players, gains } = await setup();
  await start();
  assert.equal(players.length, 1);
  await send('volume', { volume: 0.4 });
  assert.deepEqual(players.map(player => player.sinkId), ['cable', 'monitor']);
  assert.deepEqual(gains.map(gain => gain.value), [1, 0.4]);
  const first = players[1], stream = first.srcObject;
  await send('volume', { volume: 0 });
  assert.ok(first.removed && first.paused && !stream.active && !first.srcObject);
  assert.equal(gains[1].value, 0);
  media.enumerateDevices = async () => [outputs[1]];
  change();
  await setImmediate();
  assert.equal((await send('status')).monitorError, undefined);
  media.enumerateDevices = async () => outputs;
  await send('volume', { volume: 0.6 });
  first.dispatchEvent(new Event('error'));
  assert.equal((await send('status')).monitorVolume, 0.6);
  media.enumerateDevices = async () => [outputs[1]];
  change();
  assert.equal(gains[2].value, 0, '重查蓝牙期间必须先静音');
  await setImmediate();
  const state = await send('status');
  assert.equal(state.status, 'running');
  assert.equal(state.monitorVolume, 0);
  assert.match(state.monitorError, /断开/);
  assert.ok(players[2].removed && media.stream.active);
  assert.equal(gains[0].value, 1);
  await send('stop');
});

test('监听设备打开失败时退回静音，音量请求可重试，播放错误也不会停转送', async () => {
  const { audio, startAudio, media, players, gains } = await setup();
  await startAudio();
  document.createElement = () => new class extends Player {
    async setSinkId() { throw new DOMException('missing', 'NotFoundError'); }
  }();
  const failed = await audio('volume', { volume: 0.8 });
  assert.match(failed.monitorError, /监听设备/);
  assert.equal(failed.monitorVolume, 0);
  assert.equal(failed.status, 'running');
  assert.ok(players[1].removed && media.stream.active);
  document.createElement = () => new Player();
  const retried = await audio('volume', { volume: 0.2 });
  assert.equal(retried.monitorError, undefined);
  assert.equal(retried.monitorVolume, 0.2);
  players[2].dispatchEvent(new Event('error'));
  const state = await audio('status');
  assert.equal(state.status, 'running');
  assert.equal(state.monitorVolume, 0);
  assert.match(state.monitorError, /监听设备/);
  assert.deepEqual(gains.map(gain => gain.value), [1, 0, 0]);
  await audio('stop');
});

test('晚到的监听请求不能重新接入已经关闭的耳机', async () => {
  const { media, audio, startAudio, players, gains } = await setup();
  await startAudio();
  const opened = Promise.withResolvers();
  document.createElement = () => new class extends Player {
    async setSinkId(id) { await opened.promise; this.sinkId = id; }
  }();
  const pending = audio('volume', { volume: 0.4 });
  await setImmediate();
  assert.equal(players.length, 2);
  await audio('volume', { volume: 0 });
  opened.resolve();
  const final = await pending;
  assert.equal(final.monitorVolume, 0);
  assert.ok(players[1].removed && players[1].paused && media.stream.active);
  assert.deepEqual(gains.map(gain => gain.value), [1, 0]);
  await audio('stop');
});

test('静音手动转送拒绝实体扬声器，旧的有声自定义转送不能伪装成静音', async () => {
  const { media, startAudio, settings, players, gains, audio } = await setup();
  media.enumerateDevices = async () => [outputs[0], { ...outputs[1], label: 'Speakers' }];
  const failed = await startAudio();
  assert.equal(failed.status, 'error');
  assert.match(failed.error, /CABLE/);
  assert.equal(players.length, 0);
  assert.equal(media.stream.active, false);
  await chrome.offscreen.closeDocument();
  settings.monitorVolume = 0.5;
  assert.equal((await startAudio()).status, 'running');
  const muted = await audio('volume', { volume: 0 });
  assert.match(muted.error, /CABLE/);
  assert.ok(gains.every(gain => gain.value === 0));
  assert.equal(media.stream.active, false);
});

test('设备变动后，即使原 ID 仍在也须重新核验虚拟线', async () => {
  const { start, send, media, gains, change, isOpen } = await setup();
  await start();
  media.enumerateDevices = async () => [{ ...outputs[1], label: 'Speakers' }];
  change();
  await until(() => !isOpen(), '转送设备已变化但任务未停止');
  assert.equal(gains[0].value, 0);
  assert.equal(media.stream.active, false);
  assert.match((await send('status')).error, /CABLE/);
});

test('转送播放器意外回退到默认扬声器时，即便枚举中仍有虚拟线也自动停止', async () => {
  const { start, media, gains, players, change, isOpen } = await setup();
  await start();
  players[0].sinkId = 'default';
  change();
  await until(() => !isOpen(), '转送设备已切回默认扬声器但任务未停止');
  assert.equal(gains[0].value, 0);
  assert.equal(media.stream.active, false);
});

test('课程准备与课间等待均不监听，停止时两路先归零并等后台暂停当前课次', async () => {
  const { media, settings, startAudio, gains, audio } = await setup();
  const courseUrl = 'https://look.tongji.edu.cn/livingroom?course_id=1&sub_id=2&tenant_code=3';
  settings.monitorVolume = 0.5;
  assert.equal((await startAudio(courseUrl)).status, 'paused');
  assert.deepEqual(gains.map(gain => gain.value), [0, 0]);
  await audio('resume');
  assert.deepEqual(gains.map(gain => gain.value), [1, 0.5]);
  await audio('pause', { preparing: true });
  assert.deepEqual(gains.map(gain => gain.value), [0, 0]);
  const next = courseUrl.replace('sub_id=2', 'sub_id=4');
  await audio('resume', { courseUrl: next });
  const ack = Promise.withResolvers();
  const deliver = chrome.runtime.sendMessage;
  const notices = [];
  chrome.runtime.sendMessage = message => {
    if (message.type !== 'silenceSource') return deliver(message);
    notices.push(message);
    return ack.promise;
  };
  const stop = audio('stop');
  let completed = false;
  const status = audio('status').then(() => { completed = true; });
  await setImmediate();
  assert.deepEqual(notices, [{ target: 'background', type: 'silenceSource', tabId: 7, quiet: false, courseUrl: next }]);
  assert.deepEqual(gains.map(gain => gain.value), [0, 0]);
  assert.ok(media.stream.active && !completed);
  ack.resolve();
  await Promise.all([stop, status]);
  assert.ok(!media.stream.active && completed);
});

test('手动转送异常也先通知源页，后台无回应时有界释放', async () => {
  const { media, start, change, isOpen } = await setup();
  await start();
  const deliver = chrome.runtime.sendMessage;
  let notice;
  chrome.runtime.sendMessage = message => {
    if (message.type !== 'silenceSource') return deliver(message);
    notice = message;
    return new Promise(() => {});
  };
  media.enumerateDevices = async () => [outputs[0]];
  change();
  await setImmediate();
  assert.deepEqual(notice, { target: 'background', type: 'silenceSource', tabId: 7, quiet: true });
  assert.equal(media.stream.active, true);
  await until(() => !isOpen(), '未收到后台确认时应限时释放');
  assert.equal(media.stream.active, false);
});

test('音量无法保存时仍能将监听音量调至零', async () => {
  const { send, start } = await setup();
  await start();
  await send('volume', { volume: 0.4 });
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

test('手动转送在任务内仅切换一次，暂停不恢复，停止和关页都要恢复', async () => {
  const { start, send, media, isOpen } = await setup();
  const actions = [];
  chrome.runtime.connectNative = () => {
    let reply;
    return {
      onMessage: { addListener(listener) { reply = listener; } },
      onDisconnect: { addListener() {} },
      postMessage(command) {
        actions.push(command.action);
        if (command.action === 'route') assert.equal(command.speakers, true);
        queueMicrotask(() => reply({ state: command.action === 'route' ? 'routed' : 'restored' }));
      },
      disconnect() { actions.push('disconnect'); },
    };
  };
  await start();
  await send('pause');
  await send('resume');
  assert.deepEqual(actions, ['route']);
  await send('stop');
  assert.deepEqual(actions, ['route', 'restore', 'disconnect']);
  actions.length = 0;
  await start();
  media.stream.active = false;
  media.stream.track.dispatchEvent(new Event('ended'));
  await until(() => !isOpen() && actions.includes('disconnect'), '关页时未恢复设备');
  assert.deepEqual(actions, ['route', 'restore', 'disconnect']);
});

test('采集音轨自然结束时无需弹窗轮询即可回收音频页', async () => {
  const { send, start, media, isOpen } = await setup();
  await start();
  media.stream.active = false;
  media.stream.track.dispatchEvent(new Event('ended'));
  await until(() => !isOpen(), '采集结束后音频页仍在运行');
  assert.equal((await send('status')).status, 'stopped');
});
