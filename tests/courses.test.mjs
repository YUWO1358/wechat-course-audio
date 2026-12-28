import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { parseCourse, scanTongji } from '../dist/courses.js';
import {
  pausePrepared, playerPosition, playLesson, prepareLesson, RECORDING_SEGMENT_MS, sameLesson, seekPrepared, verifyPlayer,
} from '../dist/playback.js';
import { locatePlayers, pausePage, watchProgress } from '../dist/tracking.js';

const site = 'https://look.tongji.edu.cn';
const lesson = `${site}/livingroom?course_id=112&sub_id=445&tenant_code=222`;
const nextLesson = `${site}/livingroom?course_id=112&sub_id=446&tenant_code=222`;
const video = 'Abc_123-XYZ';
const watch = `https://www.youtube.com/watch?v=${video}`;
const bili = 'https://www.bilibili.com/video/BV1xx411c7mD/';
const biliPart = bili + '?p=2';
const biliAv = 'https://www.bilibili.com/video/av170001/';

test('B 站语言前缀不改变课程或播放器身份，保留 BV 大小写、分 P 和时间点', () => {
  const scope = { URL, location: new URL(bili), window: {} };
  runInNewContext(`(${locatePlayers.toString()})(false)`, scope);
  const key = scope.window.courseAudioPlayers.biliKey;
  for (const locale of ['zh-Hans', 'zh-Hant', 'zh-hans', 'zh-CN', 'zh-TW', 'zh-HK', 'en', 'en-US']) {
    for (const base of [bili, biliAv]) {
      const url = base.replace('/video/', '/' + locale + '/video/') + '?trackid=web_pegasus_0.router-web-pegasus-example&p=2&t=57';
      assert.equal(parseCourse(url).url, base + '?p=2&t=57');
      assert.equal(sameLesson(url, base + '?p=2'), true);
      assert.equal(sameLesson(url, base), false);
      assert.equal(key(url), key(base + '?p=2'));
      assert.notEqual(key(url), key(base));
    }
  }
  const localized = bili.replace('/video/', '/zh-Hans/video/');
  for (const invalid of [
    bili.replace('/video/', '/search/video/'), localized.replace('/video/', '/zh-Hans/video/'),
    localized.replace('/video/', '/VIDEO/'), localized.replace('/BV', '/bv'), localized + 'other',
    localized + '?p=2&p=1', localized + '?cid=9', localized + '?bvid=BV1xx411c7mX',
    localized.replace('www.', 'live.'), localized.replace('.com/', '.com.example/'),
  ]) {
    assert.equal(parseCourse(invalid), null, invalid);
    assert.equal(key(invalid), null, invalid);
  }
});

test('B 站身份按视频与分 P 比对，忽略时间点和分享参数，拒绝跨 ID、歧义分 P 和未证实的 av 跳转', () => {
  assert.equal(sameLesson(bili + '?p=1&t=30', bili), true);
  assert.equal(sameLesson(bili.replace('www.', 'm.').slice(0, -1) + '?t=20&p=2&spm_id_from=x', biliPart), true);
  assert.equal(sameLesson(biliAv.replace('www.', '') + '?p=2', biliAv + '?t=3&p=2'), true);
  for (const url of [
    bili, bili + '?p=3', bili + '?p=2&p=2', bili + '?p=02', biliPart + '&cid=111',
    biliPart + '&aid=9', biliPart + '#p=3', biliAv + '?p=2', biliPart.replace('7mD', '7md'),
    biliPart.replace('www.', 'live.'), biliPart.replace('www.', 'user@www.'),
  ]) assert.equal(sameLesson(url, biliPart), false, url);
});

test('同济课程链接保留站内路由、课程参数和片段，去除跟踪参数', () => {
  const page = `${site}/index.html?term=1&utm_source=share#/course/replay?id=9&spm=abc&lessonId=3`;
  const expected = { title: '信号与系统 第三讲', url: `${site}/index.html?term=1#/course/replay?id=9&lessonId=3` };
  assert.deepEqual(parseCourse(page, '  信号与系统\n 第三讲 '), expected);
  assert.deepEqual(parseCourse(expected.url, expected.title), expected);
  assert.equal(parseCourse(`${site}/lecture/7`).url, `${site}/lecture/7`);
});

test('同济 livingroom 链接保留完整课次，参数顺序和跟踪参数不影响匹配', () => {
  assert.deepEqual(parseCourse(lesson, '2026-10-08'), { title: '2026-10-08', url: lesson });
  assert.equal(sameLesson(`${site}/livingroom?tenant_code=222&sub_id=445&course_id=112`, lesson), true);
  assert.equal(sameLesson(`${lesson}&utm_x=share`, lesson), true);
  assert.equal(sameLesson(nextLesson, lesson), false);
  assert.equal(sameLesson(lesson.replace('tenant_code=222', 'tenant_code=223'), lesson), false);
  assert.equal(sameLesson(lesson.replace('course_id=112', 'course_id=113'), lesson), false);
});

test('拒绝非目标站、登录、凭据、跳转、操作链接和媒体文件', () => {
  for (const link of [
    '', '/course/7', 'javascript:alert(1)', 'http://look.tongji.edu.cn/course/7',
    'https://user:pass@look.tongji.edu.cn/course/7', `${site}.example/course/7`,
    `${site}:8443/course/7`, `${site}/login`, `${site}/#/logout`, `${site}/cas/auth`,
    `${site}/#/course?access_token=abc`, `${site}/?ticket=abc#/lecture/1`,
    `${site}/#token=abc`, `${site}/?%74oken=abc`, `${site}/?redirect_uri=/course/1`,
    `${site}/#/course?session_id=abc`, `${site}/#/course?sign=abc`, `${site}/#/course?key=abc`,
    `${site}/course/delete?id=2`, `${site}/course/video.m3u8`, `${site}/#/play?x=https%3A%2F%2Fexample.com`,
    `${site}/#/course/%zz`, `${site}/%256cogin`,
  ]) assert.equal(parseCourse(link), null, link);
});

test('YouTube 普通、移动、短视频和分享链接只保留视频与时间点', () => {
  for (const link of [
    `${watch}&si=abc&list=PLtest&index=3`, `https://m.youtube.com/watch?v=${video}`,
    `https://youtube.com/shorts/${video}?feature=share`, `https://youtu.be/${video}?si=abc`,
  ]) assert.deepEqual(parseCourse(link, '视频课'), { title: '视频课', url: watch });
  assert.equal(parseCourse(`${watch}&t=1h2m3s`).url, `${watch}&t=1h2m3s`);
  assert.equal(parseCourse(`https://youtu.be/${video}?start=75`).url, `${watch}&t=75`);
  assert.equal(parseCourse(`${watch}&t=invalid`).url, watch);
  for (const link of [
    'https://www.youtube.com/watch?v=short', `https://youtu.be/${video}/extra`,
    'https://www.youtube.com/playlist?list=PLtest', `https://youtube.com.example/watch?v=${video}`,
    `https://user@www.youtube.com/watch?v=${video}`, `https://www.youtube.com/channel/${video}`,
  ]) assert.equal(parseCourse(link), null, link);
});

test('同济扫描函数可独立注入，只返回可见的同站课程链接并去重', () => {
  const link = (innerText, attrs, visible = true, nav = false) => ({
    innerText, getAttribute: (key) => attrs[key] ?? null, checkVisibility: () => visible, closest: () => nav,
  });
  const nodes = [
    link('2026-10-08', { href: lesson }),
    link('2026-10-15', { 'data-url': nextLesson }),
    link('高等数学', { href: '/course/1' }),
    link('重复课程', { href: `${site}/course/1` }),
    link('第三讲', { 'data-href': '#/replay/3' }),
    link('课堂回放', { 'data-url': 'detail?id=4' }),
    link('隐藏课程', { href: '/course/hidden' }, false),
    link('导航课程', { href: '/course/nav' }, true, true),
    link('我的课程', { href: '/courses' }),
    link('回放', { href: '/login?next=course' }),
    link('回放', { href: '/course?id=7&ticket=abc' }),
    link('回放', { href: 'https://example.com/video' }),
    link('回放', { href: 'javascript:void(0)' }),
    link('回放', { href: '/%zz' }),
    link('公告', { href: '/notice' }),
  ];
  const scan = (href) => runInNewContext(`(${scanTongji.toString()})()`, {
    URL, location: new URL(href), document: { baseURI: href, querySelector: () => null, querySelectorAll: () => nodes },
  });
  assert.deepEqual(structuredClone(scan(`${site}/list`)), [
    { title: '2026-10-08', url: lesson },
    { title: '2026-10-15', url: nextLesson },
    { title: '高等数学', url: `${site}/course/1` },
    { title: '第三讲', url: `${site}/list#/replay/3` },
    { title: '课堂回放', url: `${site}/detail?id=4` },
  ]);
  assert.equal(scan(`${site}/login`).length, 0);
  assert.equal(scan('https://example.com/').length, 0);
});

// Serialize each injection, as Chrome does. Only the isolated window and
// fixture DOM survive across calls. Child media has no top-frame constructor.
function replay(t, url = lesson) {
  const previous = globalThis.chrome;
  t.after(() => { globalThis.chrome = previous; });
  const state = { url, messages: [], reads: [], progress: [], abort: new AbortController() };
  function root() {
    const listeners = new Map();
    return {
      elements: [],
      querySelectorAll(selector) {
        if (selector === '.video-pod .video-pod__list.multip') return (this.pods ?? []).filter(list => list.multip);
        assert.equal(selector, '*');
        return this.elements;
      },
      querySelector(selector) {
        if (selector.includes('ad-showing')) return this.advert;
        if (selector === '.html5-video-player.ytp-live') return this.live;
        if (selector === '.html5-video-player') return this.youtube;
        return null;
      },
      addEventListener(type, listener, options) {
        const group = listeners.get(type) ?? [];
        group.push({ listener, signal: options.signal });
        listeners.set(type, group);
      },
      emit(type, target) {
        for (const entry of listeners.get(type) ?? []) {
          if (!entry.signal.aborted) entry.listener({ type, target });
        }
      },
    };
  }
  const document = root();
  const window = new EventTarget();
  const context = {
    window, document, URL, location: new URL(url), Date, setTimeout, clearTimeout, AbortController,
    chrome: { runtime: { sendMessage: async (value) => state.messages.push(structuredClone(value)) } },
  };
  state.location = context.location;
  globalThis.chrome = {
    tabs: { get: async () => ({ id: 1, url, active: true, status: 'complete' }) },
    storage: { local: { get: async () => ({ courseProgress: state.progress }) } },
    scripting: { executeScript: async ({ target, func, args = [] }) => {
      state.reads.push(target);
      if (state.failure) throw state.failure;
      if (target.tabId !== 1 || (target.documentIds && !target.documentIds.includes('lesson-document'))) {
        throw new Error('Document removed');
      }
      const run = runInNewContext('(' + func.toString() + ')', context);
      const result = await run(...args);
      state.afterRead?.();
      return [{ documentId: 'lesson-document', frameId: 0, result }];
    } },
  };
  const node = { isConnected: true, closest() { return this.preview; }, checkVisibility() { return !this.hidden; } };
  state.pod = (textContent, options = {}) => {
    const amount = { textContent };
    const pod = {
      ...node, ...options,
      querySelector(selector) { return selector === '.video-pod__header .amt' ? amount : null; },
    };
    (document.pods ??= []).push({ multip: options.multip !== false, closest: s => s === '.video-pod' ? pod : null });
    return amount;
  };
  state.frame = (foreign = false) => {
    const child = foreign ? null : root();
    const frame = { ...node, localName: 'iframe', ownerDocument: document, contentDocument: child };
    if (child) child.defaultView = { frameElement: frame };
    document.elements.push(frame);
    return child;
  };
  state.shadow = (owner = document) => {
    const shadowRoot = root();
    shadowRoot.ownerDocument = owner;
    owner.elements.push({ ...node, localName: 'x-player', shadowRoot });
    return shadowRoot;
  };
  state.media = (properties = {}, container = document) => {
    const media = Object.assign(new EventTarget(), node, {
      localName: 'video', id: '', currentSrc: 'blob:lesson', srcObject: null, readyState: 4, duration: 600,
      ownerDocument: container.ownerDocument || container, paused: true, ended: false, controls: true, volume: 1,
      muted: false, played: { length: 0 }, position: 0, playbackRate: 1, playCount: 0, pauseCount: 0,
      getAttribute: () => null, getBoundingClientRect: () => ({ width: 640, height: 360 }),
      matches(selector) { return this.biliContainer ? selector.includes(this.biliContainer + ' video') : !!this.main; },
      async play() {
        this.playCount++;
        this.paused = false;
        this.played.length++;
        container.emit('playing', this);
      },
      pause() { this.pauseCount++; this.paused = true; container.emit('pause', this); },
      end() {
        this.paused = this.ended = true;
        container.emit('ended', this);
        this.dispatchEvent(new Event('ended'));
      },
    }, properties);
    Object.defineProperty(media, 'currentTime', {
      get() { return this.position; },
      set(value) {
        this.position = value;
        queueMicrotask(() => this.dispatchEvent(new Event('seeked')));
      },
    });
    container.elements.push(media);
    return media;
  };
  state.document = document;
  state.prepare = (course = { title: '本节回放', url }) => prepareLesson(1, url, course, state.abort.signal);
  return state;
}

function skipWait(t) {
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => { clock += ms; queueMicrotask(fn); });
}

test('首个同名播放器为空时选中实际播放源，重复进度注入、定位和课末事件都绑定它', async (t) => {
  const f = replay(t);
  f.frame(true);
  const id = 'cmc_player_video';
  const empty = f.media({ id, currentSrc: '', readyState: 0 });
  const preview = f.media({ id, paused: false, muted: true });
  const other = f.media({ id, paused: true });
  const active = f.media({ id, paused: false });
  f.progress = [{ title: '本节回放', url: lesson, seconds: 57, duration: 600, updated: 200 }];
  await watchProgress(1, lesson, '本节回放');
  const doc = await f.prepare();
  assert.equal(active.paused, true);
  await seekPrepared(1, lesson, f.abort.signal);
  assert.equal(active.currentTime, 57);
  await verifyPlayer(1, doc);
  await watchProgress(1, lesson, '本节回放');
  await playLesson(1, doc);
  assert.equal(active.paused, false);
  assert.equal(empty.playCount + preview.playCount + other.playCount, 0);
  preview.position = 99;
  preview.pause();
  active.position = 100;
  active.pause();
  assert.deepEqual(f.messages.filter((m) => m.type === 'progress').map((m) => m.entry.seconds), [100]);
  active.end();
  assert.equal(f.messages.at(-1).type, 'lessonEnded');
  assert.ok(f.reads.every((target) => target.frameIds?.[0] === 0 || target.documentIds?.[0] === doc));
});

test('同源内嵌页面开放 shadowRoot 内的独立音频可定位、播放、跟踪并结束', async (t) => {
  const f = replay(t);
  const hidden = f.media({ id: 'cmc_player_video', hidden: true });
  const silent = f.media({ id: 'cmc_player_video', paused: false, srcObject: { getAudioTracks: () => [] } });
  const audio = f.media({ localName: 'audio', paused: false, controls: false, hidden: true }, f.shadow(f.frame()));
  const doc = await f.prepare();
  await seekPrepared(1, lesson, f.abort.signal, true);
  await verifyPlayer(1, doc);
  await watchProgress(1, lesson, '课程');
  await playLesson(1, doc);
  assert.equal(hidden.playCount, 0);
  assert.equal(silent.paused, false);
  assert.equal(audio.paused, false);
  audio.position = 40;
  audio.pause();
  audio.end();
  assert.ok(f.messages.some((m) => m.entry?.url === lesson && m.entry.seconds === 40));
  assert.equal(f.messages.filter((m) => m.type === 'lessonEnded').length, 1);
});

test('停止时仅暂停已启动的原播放器，保留音量与进度，重复停止不会暂停用户重播', async (t) => {
  const f = replay(t);
  const id = 'cmc_player_video';
  const selected = f.media({ id, volume: 0.6 }, f.shadow(f.frame()));
  const doc = await f.prepare();
  await watchProgress(1, lesson, '课程');
  await playLesson(1, doc);
  const other = f.media({ id, paused: false });
  selected.position = 95;
  f.location.hash = '#chapter2';
  f.abort.abort();
  await pausePrepared(1, doc);
  assert.deepEqual(f.reads.at(-1), { tabId: 1, documentIds: [doc] });
  assert.equal(selected.paused, true);
  assert.equal(selected.currentTime, 95);
  assert.equal(selected.volume, 0.6);
  assert.equal(selected.muted, false);
  assert.equal(other.pauseCount, 0);
  assert.ok(f.messages.some((m) => m.type === 'progress' && m.entry.seconds === 95));
  await selected.play();
  await pausePrepared(1, doc);
  assert.equal(selected.paused, false);
  selected.end();
  assert.ok(!f.messages.some((m) => m.type === 'lessonEnded'));
});

test('准备后取消但未开始录音，用户自己开始的播放不受影响', async (t) => {
  const f = replay(t);
  const media = f.media();
  const doc = await f.prepare();
  f.abort.abort();
  await media.play();
  await pausePrepared(1, doc);
  assert.equal(media.paused, false);
});

test('播放请求未完成时取消，立即暂停，延迟完成不会重新接管播放器', async (t) => {
  const f = replay(t);
  const media = f.media();
  const doc = await f.prepare();
  const pending = Promise.withResolvers();
  media.play = () => {
    media.paused = false;
    return pending.promise;
  };
  const playing = assert.rejects(playLesson(1, doc), /音源已变化/);
  assert.equal(media.paused, false);
  await pausePrepared(1, doc);
  assert.equal(media.paused, true);
  media.paused = false;
  pending.resolve();
  await playing;
  await pausePrepared(1, doc);
  assert.equal(media.paused, false);
});

test('异步播放失败时原节点已换源，失败清理不会暂停新音源', async (t) => {
  const f = replay(t);
  const media = f.media();
  const doc = await f.prepare();
  media.play = async () => {
    media.paused = false;
    media.currentSrc = 'blob:replacement';
    throw new Error('原播放请求已被新音源打断');
  };
  await assert.rejects(playLesson(1, doc), /未能开始播放/);
  await pausePrepared(1, doc);
  assert.equal(media.paused, false);
});

test('音源切换、媒体流变化、原节点脱离或重新加载同地址后均不误停', async (t) => {
  const f = replay(t);
  const original = f.media({ id: 'cmc_player_video' });
  for (const replace of [
    () => { original.currentSrc = 'blob:other'; },
    () => { original.srcObject = {}; },
    () => { original.dispatchEvent(new Event('emptied')); },
    () => { original.isConnected = false; },
  ]) {
    const doc = await f.prepare();
    await playLesson(1, doc);
    replace();
    await pausePrepared(1, doc);
    assert.equal(original.paused, false);
  }
});

test('离开原文档、课次切换或页面关闭时安全退出，不回退操作当前页面', async (t) => {
  const f = replay(t);
  const media = f.media();
  const doc = await f.prepare();
  await playLesson(1, doc);
  await pausePrepared(1, 'old-document');
  await pausePrepared(2, doc);
  assert.equal(media.paused, false);
  f.location.href = nextLesson;
  await pausePrepared(1, doc);
  assert.equal(media.paused, false);
  f.failure = new Error('Tab closed');
  await pausePrepared(1, doc);
});

test('课程自然结束后用户自行重播不再受本次停止操作控制', async (t) => {
  const f = replay(t);
  const media = f.media();
  const doc = await f.prepare();
  await playLesson(1, doc);
  media.end();
  media.ended = false;
  await media.play();
  await pausePrepared(1, doc);
  assert.equal(media.paused, false);
  assert.equal(f.messages.filter((m) => m.type === 'lessonEnded').length, 1);
});

test('核验时发现媒体源、节点或内嵌文档已被替换，不会操作同名的新播放器', async (t) => {
  const f = replay(t);
  const frame = f.frame();
  const original = f.media({ id: 'cmc_player_video' }, frame);
  const doc = await f.prepare();
  const other = f.media({ id: original.id }, frame);
  original.currentSrc = 'blob:new-source';
  await assert.rejects(verifyPlayer(1, doc), /音源已变化/);
  await assert.rejects(playLesson(1, doc), /音源已变化/);
  original.currentSrc = 'blob:lesson';
  frame.defaultView.frameElement.isConnected = false;
  await assert.rejects(verifyPlayer(1, doc), /音源已变化/);
  assert.equal(other.playCount, 0);
});

test('不可访问的框、无效音源、静音、广告和多个同时播放的元素分别诊断，均不触发播放', async (t) => {
  const f = replay(t);
  skipWait(t);
  f.frame(true);
  await assert.rejects(f.prepare(), /跨站播放器/);
  const media = f.media({ currentSrc: '', readyState: 0 });
  await assert.rejects(f.prepare(), /音源还未加载/);
  Object.assign(media, { currentSrc: 'blob:lesson', readyState: 4, muted: true });
  await assert.rejects(f.prepare(), /静音/);
  media.muted = false;
  media.srcObject = { getAudioTracks: () => [] };
  await assert.rejects(f.prepare(), /没有可用音轨/);
  media.srcObject = null;
  f.document.advert = true;
  await assert.rejects(f.prepare(), /广告/);
  f.document.advert = false;
  media.paused = false;
  const second = f.media({ localName: 'audio', paused: false });
  await assert.rejects(f.prepare(), /多个/);
  assert.equal(media.paused || second.paused, false);
  assert.equal(media.playCount + second.playCount, 0);
});

test('主文档权限失败会立即提示访问权限，错误中不显示站点链接', async (t) => {
  const f = replay(t);
  f.failure = new Error('Cannot access contents of url ' + lesson);
  await assert.rejects(f.prepare(), (error) => /网站访问权限/.test(error.message) && !error.message.includes(lesson));
  assert.equal(f.reads.length, 1);
});

test('读取播放器后取消或标题核验不符，都不会暂停用户当前播放', async (t) => {
  const f = replay(t);
  skipWait(t);
  const media = f.media({ paused: false, position: 52 });
  f.document.title = '其他课次';
  await assert.rejects(f.prepare({ title: '本节课次', url: lesson, card: { kind: 'catalogue' } }), /回放标题/);
  f.afterRead = () => f.abort.abort();
  await assert.rejects(f.prepare(), { name: 'AbortError' });
  assert.equal(media.currentTime, 52);
  assert.equal(media.paused, false);
});

test('YouTube 定位指定时间时跳过其他预览，仅操作主播放器', async (t) => {
  const f = replay(t, watch + '&t=41');
  f.document.youtube = true;
  const preview = f.media({ paused: false, preview: true });
  const main = f.media({ main: true });
  const doc = await f.prepare();
  await seekPrepared(1, f.url, f.abort.signal);
  await verifyPlayer(1, doc);
  await playLesson(1, doc);
  assert.equal(main.currentTime, 41);
  assert.equal(main.paused, false);
  assert.equal(preview.playCount, 0);
  f.location.searchParams.set('t', '55');
  await pausePrepared(1, doc);
  assert.equal(main.paused, true);
  assert.equal(preview.pauseCount, 0);
});

test('B 站主播放器优先使用链接指定秒数，跟踪和暂停只作用于当前分 P，片尾正常结束', async (t) => {
  const f = replay(t, biliPart.replace('www.', 'm.') + '&t=64&spm_id_from=x');
  const preview = f.media({ paused: false, muted: true, preview: true });
  const other = f.media({ id: 'cmc_player_video' });
  const media = f.media({ biliContainer: '.bpx-player-video-wrap' });
  chrome.storage.local.get = async () => { throw new Error('明确起点无需读取续听进度'); };
  const doc = await f.prepare();
  await seekPrepared(1, f.url, f.abort.signal);
  assert.equal(media.currentTime, 64);
  await verifyPlayer(1, doc);
  await watchProgress(1, f.url, '工程课 P2');
  await playLesson(1, doc);
  f.location.search = '?t=100&p=2';
  media.position = 128;
  await pausePrepared(1, doc);
  assert.equal(media.paused, true);
  assert.equal(other.playCount, 0);
  assert.equal(preview.pauseCount, 0);
  assert.deepEqual(f.messages.filter(m => m.entry).map(m => [m.entry.url, m.entry.seconds]), [[biliPart, 128]]);
  await playLesson(1, doc);
  media.end();
  assert.equal(f.messages.at(-2).entry.url, biliPart);
  assert.equal(f.messages.at(-2).ended, true);
  assert.equal(f.messages.at(-1).type, 'lessonEnded');
});

test('B 站 av 地址逐 P 恢复进度，明确 t=0 可从头播，忽略无关时间参数变化', async (t) => {
  const f = replay(t, biliAv.replace('www.', '') + '?p=1');
  const media = f.media({ biliContainer: '.m-video-player' });
  f.progress = [
    { title: '课程 P2', url: biliAv + '?p=2', seconds: 98, duration: 600, updated: 202 },
    { title: '课程 P1', url: biliAv, seconds: 24, duration: 600, updated: 201 },
  ];
  const doc = await f.prepare();
  await seekPrepared(1, f.url, f.abort.signal);
  assert.equal(media.currentTime, 24);
  await seekPrepared(1, biliAv + '?t=0', f.abort.signal);
  assert.equal(media.currentTime, 0);
  await playLesson(1, doc);
  f.location.search = '?t=88';
  await pausePrepared(1, doc);
  assert.equal(media.paused, true);
});

test('B 站无正片时不会录推荐视频，正片与其他有声音源同时播放时拒绝混录', async (t) => {
  const f = replay(t, bili);
  skipWait(t);
  const recommendation = f.media({ id: 'cmc_player_video' });
  await assert.rejects(f.prepare(), /B 站正片/);
  const main = f.media({ biliContainer: '#bilibili-player', paused: false });
  recommendation.paused = false;
  await assert.rejects(f.prepare(), /多个/);
  assert.equal(main.pauseCount + recommendation.pauseCount, 0);
  recommendation.muted = true;
  const doc = await f.prepare();
  assert.equal(main.paused, true);
  assert.equal(recommendation.paused, false);
  const audio = f.media({ localName: 'audio', paused: false, hidden: true });
  await assert.rejects(verifyPlayer(1, doc), /多个/);
  audio.paused = true;
  await playLesson(1, doc);
  await pausePage(1, bili, doc);
  assert.equal(main.paused, true);
  assert.equal(recommendation.paused, false);
});

test('B 站分 P 在注入前切换时不碰新播放器，av 跳转到 BV 时提示以最终地址重试', async (t) => {
  const f = replay(t, biliAv);
  const media = f.media({ biliContainer: '#bilibili-player', paused: false });
  let reads = 0;
  chrome.tabs.get = async () => ({ active: true, status: 'complete', url: ++reads === 1 ? biliAv : bili });
  await assert.rejects(f.prepare(), /最终地址/);
  assert.equal(f.reads.length, 0);
  skipWait(t);
  f.location.href = biliPart;
  await assert.rejects(prepareLesson(1, bili, { title: 'P1', url: bili }, f.abort.signal), /已变化/);
  assert.ok(f.reads.length > 0);
  assert.equal(media.pauseCount, 0);
});

test('B 站网址已到 P2，真实选集计数仍在 P1 时等待标题同步，绝不先暂停旧正片', async (t) => {
  const f = replay(t, biliPart);
  skipWait(t);
  const amount = f.pod('（1/149）');
  const media = f.media({ biliContainer: '.bpx-player-video-wrap', paused: false });
  assert.equal(await pausePage(1, biliPart), 'biliSwitch');
  let checks = 0;
  f.afterRead = () => {
    if (++checks === 2) {
      assert.equal(media.pauseCount, 0);
      amount.textContent = '（ 2 / 149 ）';
    }
  };
  const doc = await f.prepare();
  assert.ok(checks >= 4);
  assert.equal(media.pauseCount, 1);
  amount.textContent = '(3/149)';
  await assert.rejects(verifyPlayer(1, doc), /切换分 P/);
  await assert.rejects(playLesson(1, doc), /切换分 P/);
  assert.equal(media.playCount, 0);
});

test('B 站无 p 按 P1 核对，推荐、广告、隐藏选集及暂时空白的计数均不误停正片', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const f = replay(t, bili);
  f.pod('（9/44）', { multip: false });
  f.pod('（3/99）', { preview: true });
  f.pod('（2/50）', { hidden: true });
  const amount = f.pod('（2/149）');
  const media = f.media({ biliContainer: '#bilibili-player' });
  assert.equal(await pausePage(1, bili), 'biliSwitch');
  amount.textContent = '（1/149）';
  const doc = await f.prepare();
  amount.textContent = '';
  await verifyPlayer(1, doc);
  await playLesson(1, doc, 'p1');
  t.mock.timers.tick(30000);
  assert.equal(media.paused, false);
  assert.deepEqual(f.messages, []);
  media.end();
  assert.deepEqual(f.messages, [{ target: 'background', type: 'lessonEnded', segmentId: 'p1' }]);
});

test('B 站 SPA 切 P 后旧播放器的最后一次暂停和结束不串入新 P，换源后才开始记录', async (t) => {
  const f = replay(t, bili);
  const media = f.media({ biliContainer: '#bilibili-player' });
  await watchProgress(1, bili, '课程 P1');
  await media.play();
  media.position = 42;
  media.pause();
  f.location.href = biliPart;
  await watchProgress(1, biliPart, '课程 P2');
  media.position = 46;
  media.pause();
  media.end();
  assert.deepEqual(f.messages.map(m => [m.entry.url, m.entry.seconds]), [[bili, 42]]);
  media.ended = false;
  media.currentSrc = 'blob:p2';
  media.position = 0;
  await media.play();
  media.position = 15;
  media.pause();
  assert.deepEqual(f.messages.map(m => [m.entry.url, m.entry.seconds]), [[bili, 42], [biliPart, 15]]);
});

test('B 站同一文档切换分 P 时终止原段，不误发课末、不暂停新页、不在旧音源上重启', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const f = replay(t, bili);
  const media = f.media({ biliContainer: '#bilibili-player' });
  const doc = await f.prepare();
  await playLesson(1, doc, 'p1');
  f.location.href = biliPart;
  media.dispatchEvent(new Event('timeupdate'));
  media.dispatchEvent(new Event('ended'));
  await pausePrepared(1, doc);
  assert.equal(media.paused, false);
  assert.deepEqual(f.messages.map(m => [m.type, m.segmentId]), [['segmentFailed', 'p1']]);
  await assert.rejects(playerPosition(1, doc), /音源已变化/);
  assert.equal(await pausePage(1, biliPart, doc), 'biliSwitch');
  assert.equal(media.paused, false);
  const next = f.media({ biliContainer: '#bilibili-player', currentSrc: 'blob:p2', paused: false });
  assert.equal(await pausePage(1, biliPart, doc), 'multiple');
  assert.equal(next.paused, false);
  media.muted = true;
  assert.equal(await pausePage(1, biliPart, doc), 'paused');
  assert.equal(next.paused, true);
  assert.equal(media.paused, false);
});

async function segmented(t, properties = {}, id = 'part-1') {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const f = replay(t);
  const media = f.media({ duration: 20000, ...properties }, f.shadow(f.frame()));
  const doc = await f.prepare();
  await playLesson(1, doc, id);
  return { f, media, doc, clock: t.mock.timers };
}

test('分段按实际经过两小时计时，暂停后只通知一次，可复核当前位置并在原播放器续录', async (t) => {
  assert.equal(RECORDING_SEGMENT_MS, 2 * 3600 * 1000);
  const { f, media, doc, clock } = await segmented(t, { playbackRate: 2 });
  media.position = 14400.25;
  clock.tick(RECORDING_SEGMENT_MS - 1);
  assert.equal(media.paused, false);
  assert.deepEqual(f.messages, []);
  clock.tick(1);
  assert.equal(media.paused, true);
  media.dispatchEvent(new Event('timeupdate'));
  media.dispatchEvent(new Event('ended'));
  clock.tick(60000);
  assert.deepEqual(f.messages, [{ target: 'background', type: 'segmentDue', segmentId: 'part-1', seconds: 14400.25 }]);
  await verifyPlayer(1, doc);
  assert.deepEqual(await playerPosition(1, doc), { seconds: 14400.25, duration: 20000 });
  await playLesson(1, doc, 'part-2');
  assert.equal(media.paused, false);
  assert.equal(media.currentTime, 14400.25);
  media.dispatchEvent(new Event('ended'));
  media.end();
  clock.tick(RECORDING_SEGMENT_MS);
  assert.deepEqual(f.messages.slice(1), [{ target: 'background', type: 'lessonEnded', segmentId: 'part-2' }]);
});

test('浏览器延后执行计时器时 timeupdate 补发分段，用户停止后旧计时器不影响下一次播放', async (t) => {
  const { f, media, doc, clock } = await segmented(t, { playbackRate: 0.5 });
  media.position = 3601;
  clock.setTime(Date.now() + RECORDING_SEGMENT_MS + 2000);
  media.dispatchEvent(new Event('timeupdate'));
  assert.equal(media.paused, true);
  assert.equal(f.messages[0].seconds, 3601);
  await playLesson(1, doc, 'part-2');
  await pausePrepared(1, doc);
  await media.play();
  clock.tick(RECORDING_SEGMENT_MS + 60000);
  media.dispatchEvent(new Event('timeupdate'));
  assert.equal(media.paused, false);
  assert.equal(f.messages.length, 1);
});

test('按倍速估算片尾三分钟，短尾自然结束只发送带分段编号的课末消息', async (t) => {
  const { f, media, clock } = await segmented(t, { duration: 14700, playbackRate: 2 });
  media.position = 14400;
  clock.tick(RECORDING_SEGMENT_MS);
  assert.equal(media.paused, false);
  clock.tick(150000);
  media.end();
  clock.tick(60000);
  assert.deepEqual(f.messages, [{ target: 'background', type: 'lessonEnded', segmentId: 'part-1' }]);
});

test('课末缓冲或计时停止时宽限最多三分钟，不会无限续期', async (t) => {
  const { f, media, clock } = await segmented(t, { duration: 7260 });
  media.position = 7200;
  clock.tick(RECORDING_SEGMENT_MS);
  clock.tick(179999);
  media.dispatchEvent(new Event('timeupdate'));
  assert.equal(media.paused, false);
  clock.tick(1);
  assert.equal(media.paused, true);
  assert.equal(f.messages[0].type, 'segmentDue');
});

test('播放器已手动暂停时仍计时并标记已暂停，临近结束也不继续等待', async (t) => {
  const { f, media, clock } = await segmented(t, { duration: 640 });
  media.position = 630;
  media.pause();
  const pauses = media.pauseCount;
  clock.tick(RECORDING_SEGMENT_MS);
  assert.equal(media.pauseCount, pauses);
  assert.deepEqual(f.messages, [
    { target: 'background', type: 'segmentDue', segmentId: 'part-1', seconds: 630, wasPaused: true },
  ]);
});

test('未启用分段的普通听课不会暂停，也不改变课末消息格式', async (t) => {
  const { f, media, clock } = await segmented(t, {}, '');
  clock.tick(3 * 3600 * 1000);
  media.dispatchEvent(new Event('timeupdate'));
  assert.equal(media.paused, false);
  media.end();
  assert.deepEqual(f.messages, [{ target: 'background', type: 'lessonEnded' }]);
});

test('分段期间更换原播放器，检测到脱离后只报一次失败，不操作新播放器', async (t) => {
  const { f, media, doc, clock } = await segmented(t, { id: 'cmc_player_video' });
  media.isConnected = false;
  const other = f.media({ id: media.id, paused: false });
  clock.tick(30000);
  media.end();
  clock.tick(RECORDING_SEGMENT_MS);
  assert.equal(other.pauseCount, 0);
  assert.equal(f.messages.length, 1);
  assert.equal(f.messages[0].type, 'segmentFailed');
  assert.equal(f.messages[0].segmentId, 'part-1');
  assert.match(f.messages[0].message, /播放器或音源/);
  await assert.rejects(verifyPlayer(1, doc), /音源已变化/);
  await assert.rejects(playerPosition(1, doc), /音源已变化/);
});

test('分段暂停后原播放器换课，拒绝重新播放和读取新课位置', async (t) => {
  const { f, media, doc, clock } = await segmented(t);
  media.position = 7200;
  clock.tick(RECORDING_SEGMENT_MS);
  f.location.href = nextLesson;
  await assert.rejects(verifyPlayer(1, doc), /音源已变化/);
  await assert.rejects(playerPosition(1, doc), /音源已变化/);
  await assert.rejects(playLesson(1, doc, 'part-2'), /音源已变化/);
  assert.equal(media.paused, true);
});

test('播放器拒绝暂停时只发送一次分段失败，避免误报已到达续录位置', async (t) => {
  const { f, media, clock } = await segmented(t);
  media.position = 7200;
  media.pause = () => { throw new Error('cannot pause'); };
  clock.tick(RECORDING_SEGMENT_MS);
  media.dispatchEvent(new Event('timeupdate'));
  assert.equal(f.messages.length, 1);
  assert.equal(f.messages[0].type, 'segmentFailed');
  assert.equal(f.messages[0].segmentId, 'part-1');
  assert.match(f.messages[0].message, /暂停/);
});

test('分段录制时原节点换源，立即报告失败且不暂停新音源', async (t) => {
  const { f, media, clock } = await segmented(t);
  media.currentSrc = 'blob:replacement';
  media.dispatchEvent(new Event('timeupdate'));
  assert.equal(f.messages[0].type, 'segmentFailed');
  assert.equal(f.messages[0].segmentId, 'part-1');
  media.dispatchEvent(new Event('emptied'));
  clock.tick(RECORDING_SEGMENT_MS);
  assert.equal(f.messages.length, 1);
  assert.equal(media.paused, false);
});

test('显式续录使用用户选定位置，忽略后写进度、从头播放以及 YouTube 链接时间', async (t) => {
  const f = replay(t, watch + '&t=41');
  const media = f.media({ main: true, duration: 12000 });
  const doc = await f.prepare();
  chrome.storage.local.get = async () => { throw new Error('不应再读进度'); };
  const resume = { seconds: 10795.9, duration: 12000 };
  await seekPrepared(1, f.url, f.abort.signal, true, resume);
  assert.deepEqual(await playerPosition(1, doc), resume);
  assert.equal(media.paused, true);
  await seekPrepared(1, f.url, f.abort.signal, false, { seconds: 0, duration: 12000 });
  assert.equal(media.currentTime, 0);
});

test('显式续录遇时间越界、时长变化或直播均拒绝，不会从头开始', async (t) => {
  const f = replay(t);
  const media = f.media({ position: 100, duration: 12000 });
  const doc = await f.prepare();
  const resume = (seconds, duration = 12000) => seekPrepared(1, lesson, f.abort.signal, false, { seconds, duration });
  for (const seconds of [NaN, Infinity, -1, 12000, 14000]) await assert.rejects(resume(seconds), /续录/);
  for (const duration of [NaN, Infinity, 11990]) await assert.rejects(resume(45, duration), /续录/);
  f.document.live = true;
  await assert.rejects(resume(45), /续录/);
  f.document.live = false;
  media.duration = Infinity;
  await assert.rejects(resume(45), /续录/);
  await assert.rejects(playerPosition(1, doc), /总时长/);
  assert.equal(media.currentTime, 100);
  assert.equal(media.paused, true);
});
