import assert from 'node:assert/strict';
import test from 'node:test';
import { parseCourse } from '../dist/courses.js';
import {
  PROGRESS_KEY, forgetProgress, formatTime, progressUrl, readProgress, saveProgress,
} from '../dist/progress.js';

const site = 'https://look.tongji.edu.cn';
const lesson = `${site}/livingroom?course_id=112&sub_id=445&tenant_code=222`;
const share = `${site}/livingroom?tenant_code=222&from=share&sub_id=445&course_id=112#top`;
const watch = 'https://www.youtube.com/watch?v=Abc_123-XYZ';
const bili = 'https://www.bilibili.com/video/BV1aB2cD3eF4/';
const av = 'https://www.bilibili.com/video/av123/';
const progress = (changes = {}) => ({
  url: lesson, title: '控制原理', seconds: 125.5, duration: 3600, updated: 100, ...changes,
});

function storage(t, initial = []) {
  const data = { courseFavorites: [lesson], routeSettings: { monitorVolume: 0.5 }, [PROGRESS_KEY]: initial };
  const local = {
    async get(key) {
      assert.equal(key, PROGRESS_KEY);
      return { [key]: structuredClone(data[key]) };
    },
    async set(patch) {
      assert.deepEqual(Object.keys(patch), [PROGRESS_KEY]);
      Object.assign(data, structuredClone(patch));
    },
    async remove(key) {
      assert.equal(key, PROGRESS_KEY);
      delete data[key];
    },
  };
  const original = globalThis.chrome;
  globalThis.chrome = { storage: { local } };
  t.after(() => {
    if (original === undefined) delete globalThis.chrome;
    else globalThis.chrome = original;
  });
  return { data, local };
}

test('同济回放要求三项唯一数字标识，YouTube 进度按视频合并', () => {
  assert.equal(progressUrl(share), lesson);
  for (const key of ['course_id', 'sub_id', 'tenant_code']) {
    for (const value of ['', '2.5', '-2', '22x', '2+']) {
      const url = new URL(lesson);
      url.searchParams.set(key, value);
      assert.equal(progressUrl(url.href), null);
    }
    assert.equal(progressUrl(`${lesson}&${key}=1`), null);
    const missing = new URL(lesson);
    missing.searchParams.delete(key);
    assert.equal(progressUrl(missing.href), null);
  }
  for (const url of [
    site, `${site}/course/112`, lesson.replace('livingroom', 'livingroom/foo'),
    lesson.replace('https:', 'http:'), lesson.replace('.cn/', '.cn.example/'),
    lesson.replace('https://', 'https://user:pass@'), `${lesson}&%74oken=bad`,
    `${lesson}#access_token=bad`, `${lesson}&redirect_uri=/login`,
    'https://user@youtu.be/Abc_123-XYZ', 'https://youtu.be/short', `${watch}&v=ABCDEFGHIJK`,
  ]) assert.equal(progressUrl(url), null, url);
  for (const url of [watch, `${watch}&t=1m5s`, 'https://youtu.be/Abc_123-XYZ?start=123',
    'https://m.youtube.com/shorts/Abc_123-XYZ#t=10']) assert.equal(progressUrl(url), watch);
});

test('B 站普通视频统一主机和尾斜杠，保留分 P 和起播秒数，过滤分享参数', () => {
  for (const base of [bili, av]) {
    for (const host of ['www.bilibili.com', 'bilibili.com', 'm.bilibili.com']) {
      const url = base.replace('www.bilibili.com', host).slice(0, -1);
      const share = url + '?spm_id_from=test&t=65&share_session_id=sample&p=2&vd_source=share#reply';
      assert.deepEqual(parseCourse(share, '  视频课\n 第二讲 '), { title: '视频课 第二讲', url: base + '?p=2&t=65' });
      assert.equal(progressUrl(share), base + '?p=2');
      assert.equal(progressUrl(url), base);
      assert.equal(progressUrl(url + '?p=1&t=75'), base);
      assert.equal(parseCourse(url + '?p=1&t=0').url, base + '?t=0');
      assert.equal(parseCourse(url + '?p=2&t=invalid').url, base + '?p=2');
      assert.equal(parseCourse(url + '?p=2&t=00065').url, base + '?p=2&t=65');
    }
  }
  assert.equal(progressUrl(av + '?aid=123&p=3'), av + '?p=3');
  assert.equal(progressUrl(bili + '?bvid=BV1aB2cD3eF4'), bili);
  assert.match(parseCourse(bili + '?p=2').title, /P2/);
  assert.notEqual(progressUrl(bili), progressUrl(bili.replace('1aB', '1Ab')));
});

test('B 站简体中文页与原网址共享续听进度，跳转和跟踪参数不写入课程库', async t => {
  const { data } = storage(t);
  const url = bili.replace('/video/', '/zh-Hans/video/');
  await saveProgress(progress({ url: bili, seconds: 10, updated: 200 }));
  await saveProgress(progress({ url: url + '?trackid=example&spm_id_from=sample&t=2', seconds: 32, updated: 201 }));
  await saveProgress(progress({ url: url + '?p=2&trackid=example', seconds: 55, updated: 202 }));
  assert.deepEqual((await readProgress()).map(p => [p.url, p.seconds]), [[bili + '?p=2', 55], [bili, 32]]);
  assert.doesNotMatch(JSON.stringify(data[PROGRESS_KEY]), /zh-Hans|trackid|spm_id_from/);
});

test('B 站拒绝身份冲突、无效分 P、非视频页面及短链接，不访问网络', () => {
  for (const input of [
    'https://b23.tv/abc', 'https://live.bilibili.com/123', 'https://www.bilibili.com/bangumi/play/ep123',
    bili.replace('https:', 'http:'), bili.replace('www.', 'user@www.'), bili.replace('.com/', '.com:8443/'),
    bili.replace('.com/', '.com.example/'), bili.replace('www.', 'space.'), bili + 'extra',
    bili.replace('F4', 'F'), bili.replace('F4', 'F45'), bili.replace('F4', '_4'), bili.replace('BV', 'bv'),
    av.replace('123', '0'), av.replace('123', '-2'), av.replace('123', '1.1'), av.replace('123', '123a'),
    av.replace('123', '9007199254740992'), av + '?aid=124', av + '?bvid=av123',
    bili + '?aid=123', bili + '?bvid=BV1aB2cD3eF5', bili + '?p=2&cid=3', bili + '?ep_id=2',
    bili + '?p=2&p=3', bili + '?p=2&%70=2', bili + '?t=1&t=3', bili + '?p=2#p=3',
    ...['', '0', '02', '2.5', '-1', '1e2', '+2', '3a', '9007199254740992'].map((p) => bili + '?p=' + p),
  ]) {
    assert.equal(parseCourse(input), null, input);
    assert.equal(progressUrl(input), null, input);
  }
});

test('B 站同视频分 P 独立保存，首 P 合并，结束和移除只影响指定分 P', async (t) => {
  const { data } = storage(t);
  await saveProgress(progress({ url: bili + '?p=1&t=2' }));
  await saveProgress(progress({ url: bili + '?p=2&t=7&vd_source=test', seconds: 7, updated: 101 }));
  await saveProgress(progress({ url: bili.replace('www.', 'm.'), seconds: 20, updated: 102 }));
  await saveProgress(progress({ url: bili + '?p=1&p=2', seconds: 88, updated: 103 }));
  const first = progress({ url: bili, seconds: 20, updated: 102 });
  const second = progress({ url: bili + '?p=2', seconds: 7, updated: 101 });
  assert.deepEqual(data[PROGRESS_KEY], [first, second]);
  await saveProgress({ ...first, url: bili + '?p=1', updated: 104 }, true);
  await saveProgress(first);
  assert.deepEqual(await readProgress(), [second]);
  await forgetProgress(bili + '?t=12&p=2');
  assert.deepEqual(await readProgress(), []);
  await forgetProgress();
});

test('时间按整秒显示，跨小时后保留完整小时数', () => {
  for (const [seconds, expected] of [[-1, '00:00'], [NaN, '00:00'], [Infinity, '00:00'],
    [4.8, '00:04'], [60, '01:00'], [3599.99, '59:59'], [3600, '1:00:00'], [90061, '25:01:01']]) {
    assert.equal(formatTime(seconds), expected);
  }
});

test('读取过滤坏数据、合并同课次链接，写入仅保留进度字段', async (t) => {
  const { data } = storage(t, [null, {}, 'bad', progress({ url: site }), progress({ duration: 125.5 }),
    progress({ url: share, title: '  控制原理\n 第三讲 ', updated: 200, card: { tabId: 1 } }),
    progress({ url: watch, updated: 150 }), progress()]);
  const latest = progress({ title: '控制原理 第三讲', updated: 200 });
  assert.deepEqual(await readProgress(), [latest, progress({ url: watch, updated: 150 })]);
  await saveProgress(progress({ url: `${watch}&t=65`, updated: 201, extra: 'discard' }));
  assert.deepEqual(data[PROGRESS_KEY], [progress({ url: watch, updated: 201 }), latest]);
  data[PROGRESS_KEY] = 'bad';
  assert.deepEqual(await readProgress(), []);
});

test('无效事件和刚开始的播放不覆盖旧进度，用户快退可以保存', async (t) => {
  storage(t, [progress()]);
  for (const invalid of [
    { url: site }, { seconds: 1.99 }, { seconds: -2 }, { seconds: NaN }, { seconds: 3601 },
    { seconds: '100' }, { duration: 0 }, { duration: Infinity }, { duration: NaN },
    { updated: Infinity }, { updated: -1 }, { updated: '102' },
  ]) await saveProgress(progress({ updated: 101, ...invalid }));
  assert.deepEqual(await readProgress(), [progress()]);
  const rewound = progress({ seconds: 2, updated: 105 });
  await saveProgress(rewound);
  await saveProgress(progress({ updated: 104 }));
  await saveProgress(progress({ updated: 103 }), true);
  assert.deepEqual(await readProgress(), [rewound]);
});

test('接近结尾仍可继续，听完后移除，迟到的回报不会恢复已完成项', async (t) => {
  storage(t);
  const nearEnd = progress({ seconds: 3599.9 });
  await saveProgress(nearEnd);
  assert.deepEqual(await readProgress(), [nearEnd]);
  await saveProgress(progress({ seconds: 3600, updated: 110 }));
  await saveProgress(progress({ updated: 109 }));
  assert.deepEqual(await readProgress(), []);
  await saveProgress(progress({ updated: 120 }));
  assert.deepEqual(await readProgress(), [progress({ updated: 120 })]);
  await saveProgress(progress({ updated: 121 }), true);
  assert.deepEqual(await readProgress(), []);
  await forgetProgress();
});

test('并发写入按时间保留最近 30 条，单条和全部清除不影响设备与收藏', async (t) => {
  const { data } = storage(t);
  const items = Array.from({ length: 35 }, (_, i) =>
    progress({ url: lesson.replace('445', String(500 + i)), updated: 200 - i }));
  await Promise.all(items.map((item) => saveProgress(item)));
  assert.deepEqual(data[PROGRESS_KEY], items.slice(0, 30));
  data[PROGRESS_KEY] = items.toReversed();
  assert.deepEqual(await readProgress(), items.slice(0, 30));
  await forgetProgress('');
  assert.equal((await readProgress()).length, 30);
  await forgetProgress(`${items[0].url}&from=share`);
  assert.deepEqual(await readProgress(), items.slice(1, 30));
  await forgetProgress();
  assert.deepEqual(await readProgress(), []);
  assert.deepEqual(data, { courseFavorites: [lesson], routeSettings: { monitorVolume: 0.5 } });
});

test('存储失败向调用方报错，后续排队的操作仍按顺序完成', async (t) => {
  const { local } = storage(t, [progress()]);
  const set = local.set;
  local.set = async () => { local.set = set; throw new Error('存储已满'); };
  const failed = assert.rejects(saveProgress(progress({ updated: 105 })), /存储已满/);
  const next = saveProgress(progress({ url: watch }));
  const snapshot = readProgress();
  const remove = forgetProgress(share);
  await Promise.all([failed, next, remove]);
  assert.equal((await snapshot).length, 2);
  assert.deepEqual(await readProgress(), [progress({ url: watch })]);
});
