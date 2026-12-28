import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { CATALOG_KEY, clearCatalog, confirmCatalogReplay, identifyCourses, previewDirectory, readCatalog, rememberOpenedReplay } from '../dist/catalog.js';
import { scanTongji } from '../dist/courses.js';
import { forgetProgress } from '../dist/progress.js';
import { tongjiCards } from '../dist/tongji.js';

const home = 'https://look.tongji.edu.cn/';
const first = home + 'livingroom?course_id=12&sub_id=31&tenant_code=9';
const second = first.replace('sub_id=31', 'sub_id=32');
const name = '信号与系统';
const title = name + ' 2026-10-05第3-4节';
const week = { title: '10/05 周一 ' + name + ' 10:00', kind: 'week', name, day: '10-05' };

function fixture(t) {
  const original = globalThis.chrome;
  t.after(() => { globalThis.chrome = original; });
  const storage = { courseProgress: ['unrelated'] };
  const page = { tab: { url: home }, links: [], cards: [], writes: 0, storage, peers: new Map(), scanned: [] };
  globalThis.chrome = {
    tabs: {
      query: async () => Array.from(page.peers.values(), ({ tab }) => ({ ...tab })),
      get: async (id) => {
        if (id === 7) return { ...page.tab };
        const peer = page.peers.get(id);
        return { ...peer.tab, ...peer.afterScan };
      },
    },
    storage: { local: {
      get: async (key) => ({ [key]: structuredClone(storage[key]) }),
      set: async (data) => { page.writes++; Object.assign(storage, structuredClone(data)); },
      remove: async (key) => { delete storage[key]; },
    } },
    scripting: { executeScript: async ({ target, func, args }) => {
      if (func.name === 'carousel') {
        assert.deepEqual(args, [page.tab.url]);
        return [{ documentId: 'doc', result: null }];
      }
      assert.ok(args === undefined || (func === tongjiCards && args.length === 1 && args[0] === null),
        '识别不应传入会触发点击的卡片标识');
      if (func === scanTongji) {
        if (page.peers.has(target.tabId)) {
          page.scanned.push(target.tabId);
          return [{ documentId: 'peer-' + target.tabId, result: page.peers.get(target.tabId).links }];
        }
        assert.deepEqual(target, { tabId: 7 });
        return [{ documentId: 'doc', result: page.links }];
      }
      assert.equal(func, tongjiCards);
      assert.deepEqual(target, { tabId: 7, documentIds: ['doc'] });
      if (page.next) page.tab.url = page.next;
      return [{ documentId: 'doc', result: page.cards }];
    } },
  };
  return page;
}

test('连播预览只保留同班唯一回放链接，不带临时参数、母页地址或其他班级地址', async (t) => {
  const page = fixture(t);
  page.tab.url = first;
  const row = { kind: 'catalogue', title, name, key: 'key' };
  page.cards = [second + '&utm_source=preview', first, second.replace('course_id=12', 'course_id=77'),
    second + '&token=omit'].map((resolved, i) => ({ ...row, title: title.replace('10-05', '10-0' + (i + 1)), resolved }));
  const preview = () => previewDirectory(7, 'doc', first);
  assert.deepEqual((await preview()).map(item => item.resolved), [second, undefined, undefined, undefined]);
  page.cards.push({ ...page.cards[0], resolved: second.replace('sub_id=32', 'sub_id=33') });
  assert.ok((await preview()).every(row => !row.resolved));
  assert.equal(page.writes, 0);
});

test('目录可按时间式课次识别本班唯一回放地址', async t => {
  const page = fixture(t);
  page.tab.url = first;
  const label = name + ' 2026-10-10第08:00:04';
  page.cards = [{kind:'catalogue', title:label, name, key:'key', resolved:second}];
  const slots = await previewDirectory(7,'doc',first);
  assert.equal(slots.length, 1);
  assert.equal(slots[0].resolved, second);
  assert.equal(slots[0].title, label);
});

test('独立注入只识别静态链接，忽略动态脚本，不触发点击或播放', () => {
  const visible = { offsetHeight: 10, offsetWidth: 20, checkVisibility: () => true, closest: () => null };
  function card(onclick) {
    const item = { ...visible, innerText: title, getAttribute: (key) => key === 'onclick' ? onclick : null };
    const span = {
      ...visible, parentElement: item, title: title.replace(' ', ''), getAttribute: () => null,
      closest: (sel) => sel === 'li, .catalogue-item' ? item : null,
      click: () => assert.fail('不应点击'),
    };
    item.querySelectorAll = () => [span];
    return item;
  }
  const items = [
    card("window.open('" + first + "', '_blank')"),
    card("window.open('" + second + "'); doSomething()"),
    card("window.open('https://example.com/livingroom')"),
    card('openReplay()'),
  ];
  const rows = runInNewContext('(' + tongjiCards.toString() + ')()', {
    URL, location: new URL(home),
    document: { baseURI: home, querySelectorAll: (sel) => sel === '.recent-learning li' ? items : [] },
  });
  assert.equal(rows[0].name, name);
  assert.deepEqual(Array.from(rows, (row) => row.resolved), [first, undefined, undefined, undefined]);
});

test('识别直链并去重，过滤账号、无关链接和临时字段，重复识别不写盘', async (t) => {
  const page = fixture(t);
  page.links = [
    { title, url: first + '&utm_source=share#info', tabId: 7, card: { doc: 'temporary' } },
    { title, url: first }, { title, url: home + 'course/12' },
    { title, url: 'https://www.youtube.com/watch?v=ABCDEFGHIJK' },
    { title, url: second + '&ticket=123' }, { title: '账号 123456789', url: second },
    { title: '2026-10-05第3-4节', url: second },
  ];
  page.cards = [{ ...week, resolved: first, key: 'temporary' }];
  const entries = [{ title, name, url: first, day: '10-05' }];
  assert.deepEqual(await identifyCourses(7), { entries, added: 1, updated: 0, found: 1, pending: 0 });
  assert.deepEqual(page.storage[CATALOG_KEY], entries);
  assert.deepEqual(await identifyCourses(7), { entries, added: 0, updated: 0, found: 1, pending: 0 });
  assert.equal(page.writes, 1);
});

test('周课表待补充项仅与同名同日的唯一回放合并，重复识别不会降级', async (t) => {
  const page = fixture(t);
  page.cards = [{ ...week, key: 'temporary' }];
  const pending = { ...week, source: home, url: '' };
  assert.deepEqual(await identifyCourses(7), { entries: [pending], added: 1, updated: 0, found: 1, pending: 1 });
  page.tab.url = first;
  page.cards = [];
  page.links = [{ title, url: first }];
  const entries = [{ name, title, url: first, day: week.day }];
  assert.deepEqual(await identifyCourses(7), { entries, added: 0, updated: 1, found: 1, pending: 0 });
  page.tab.url = home;
  page.links = [];
  page.cards = [week];
  assert.deepEqual((await identifyCourses(7)).entries, entries);
  await clearCatalog();
  page.links = [{ title, url: first }, { title: title.replace('3-4', '5-6'), url: second }];
  const ambiguous = await identifyCourses(7);
  assert.equal(ambiguous.pending, 1);
  assert.equal(ambiguous.entries.length, 3);
  await clearCatalog();
  page.links = [];
  page.cards = [week, { ...week, title: week.title.replace('10:00', '14:00'), resolved: second }];
  const differentTimes = await identifyCourses(7);
  assert.equal(differentTimes.pending, 1);
  assert.equal(differentTimes.entries.length, 2);
});

test('目录项按教学班区分，后续识别相同班级的直链可补全', async (t) => {
  const page = fixture(t);
  const other = first.replace('course_id=12', 'course_id=13');
  page.tab.url = first + '&utm_source=share#slide';
  page.cards = [{ title, kind: 'catalogue', name, resolved: other }];
  const pending = { title, name, kind: 'catalogue', day: '10-05', url: '', source: first };
  assert.deepEqual((await identifyCourses(7)).entries, [pending]);
  page.cards = [];
  page.links = [{ title, url: other }];
  assert.equal((await identifyCourses(7)).pending, 1);
  page.links = [{ title: title.replace(' ', ''), url: second }];
  const result = await identifyCourses(7);
  assert.equal(result.pending, 0);
  assert.deepEqual(result.entries.map((row) => row.url), [other, second]);
});

test('目录行指向当前页时不覆盖当前课次，其他节次保留为待补充', async (t) => {
  const page = fixture(t);
  page.tab.url = first;
  page.links = [{ title, url: first }];
  page.cards = [title, title.replace('10-05', '10-12')].map((label) =>
    ({ title: label, kind: 'catalogue', name, resolved: first }));
  const { entries, pending } = await identifyCourses(7);
  assert.equal(entries.length, 2);
  assert.equal(pending, 1);
  assert.deepEqual(entries.map((x) => [x.day, x.url]), [['10-05', first], ['10-12', '']]);
});

test('打开回放后只能补全同标题、同来源、同教学班的待补充项，清除后不重建', async (t) => {
  const page = fixture(t);
  page.tab.url = first;
  page.cards = [{ title, kind: 'catalogue', name }];
  await identifyCourses(7);
  for (const args of [
    [title, home, second], [title, first, first], [title + ' 其他', first, second],
    [title, first, second + '&ticket=secret'], [title, first, 'https://www.youtube.com/watch?v=ABCDEFGHIJK'],
    [title, first, second.replace('course_id=12', 'course_id=13')],
    [title, first, second.replace('tenant_code=9', 'tenant_code=10')],
  ]) await confirmCatalogReplay(...args);
  assert.equal(page.writes, 1);
  await confirmCatalogReplay(title, first, second + '&utm_source=share');
  assert.deepEqual(await readCatalog(), [{ title, name, day: week.day, url: second }]);
  await confirmCatalogReplay(title, first, second);
  assert.equal(page.writes, 2);
  await clearCatalog();
  page.tab.url = home;
  page.cards = [week];
  await identifyCourses(7);
  await confirmCatalogReplay(week.title, home, first);
  assert.deepEqual(await readCatalog(), [{ title: week.title, name, day: week.day, url: first }]);
  await clearCatalog();
  await confirmCatalogReplay(week.title, home, first);
  assert.deepEqual(await readCatalog(), []);
});

test('拒绝登录、无痕与切页，识别途中清除不会恢复旧条目或删除播放进度', async (t) => {
  const page = fixture(t);
  for (const tab of [{ url: home, incognito: true }, { url: home + 'login' }, { url: 'https://example.com/' }]) {
    page.tab = tab;
    await assert.rejects(identifyCourses(7));
  }
  page.tab = { url: home };
  page.next = first;
  page.cards = [week];
  await assert.rejects(identifyCourses(7), /已切换/);
  assert.equal(page.writes, 0);
  page.next = '';
  page.tab.url = home;
  await Promise.all([identifyCourses(7), clearCatalog()]);
  assert.equal(page.writes, 1);
  assert.deepEqual(await readCatalog(), []);
  assert.deepEqual(page.storage, { courseProgress: ['unrelated'] });
});

test('重读本地课程会剔除失效来源、无效日期和附加字段，存储失败不会锁住下次识别', async (t) => {
  const page = fixture(t);
  page.storage[CATALOG_KEY] = [
    { ...week, source: 'https://example.com/', url: '' },
    { title, url: first, card: { doc: 'expired' }, source: first, token: 'sensitive' },
    { title: title.replace('10-05', '02-30'), url: second },
    { title, kind: 'catalogue', url: '', source: first + '&ticket=secret' },
    null,
  ];
  assert.deepEqual(await readCatalog(), [{ name, title, url: first, day: '10-05' }]);
  const local = chrome.storage.local;
  const save = local.set;
  local.set = async () => { throw new Error('quota'); };
  page.cards = [{ kind: 'recent', name, title: title.replace('10-05', '10-12') }];
  await assert.rejects(identifyCourses(7), /quota/);
  local.set = save;
  const { entries, pending } = await identifyCourses(7);
  assert.equal(pending, 1);
  assert.equal(entries.length, 2);
  assert.deepEqual(page.storage[CATALOG_KEY], entries);
});

test('重识别只移除同教学班明确无回放的旧目录占位，保留其他班、未展示课次和直链', async (t) => {
  const page = fixture(t);
  const card = { title, name, kind: 'catalogue' };
  const linked = { ...card, title: title.replace('10-05', '10-12') };
  const direct = first.replace('sub_id=31', 'sub_id=33');
  page.tab.url = first;
  page.cards = [card, { ...card, title: title.replace('3-4', '5-6') }, { ...linked, resolved: direct }];
  await identifyCourses(7);
  for (const other of [first.replace('course_id=12', 'course_id=13'), first.replace('tenant_code=9', 'tenant_code=10')]) {
    page.tab.url = other;
    page.cards = [card];
    await identifyCourses(7);
  }
  const before = await readCatalog();
  assert.equal(before.length, 5);
  assert.ok(before.some(row => row.url === direct));
  // A different player in the original class shows only part of its directory.
  page.tab.url = second;
  page.cards = [{ ...card, unavailable: true }, { ...linked, unavailable: true }];
  const expected = before.filter(row => !(row.source === first && row.title === title));
  assert.equal(expected.length, 4);
  const result = await identifyCourses(7);
  assert.deepEqual(result.entries, expected);
  assert.equal(result.pending, 3);
  assert.deepEqual(page.storage[CATALOG_KEY], expected);
  const writes = page.writes;
  await identifyCourses(7);
  assert.equal(page.writes, writes, '重复识别相同的无回放标记不应再次写入');
});

test('仅从同教学班且同课次的稳定普通标签页补全回放直链', async (t) => {
  const page = fixture(t);
  page.tab.url = first;
  page.cards = [{ title, name, kind: 'catalogue' }];
  function openPlayer(id, { url = first.replace('sub_id=31', 'sub_id=' + id), heading = title, afterScan, ...flags } = {}) {
    page.peers.set(id, { tab: { id, url, ...flags }, links: [{ title: heading, url }], afterScan });
  }
  openPlayer(8, { url: second.replace('course_id=12', 'course_id=13') });
  openPlayer(9, { url: second.replace('tenant_code=9', 'tenant_code=10') });
  openPlayer(10, { incognito: true });
  openPlayer(11, { pendingUrl: second });
  openPlayer(12, { discarded: true });
  openPlayer(13, { frozen: true });
  openPlayer(14, { heading: title.replace('3-4', '5-6') });
  openPlayer(15, { heading: title.replace('10-05', '10-12') });
  openPlayer(16, { afterScan: { url: second } });
  openPlayer(17, { afterScan: { pendingUrl: second } });
  page.peers.get(14).links.push({ title, url: second }); // A sidebar link is not the player's heading.
  const pending = { title, name, kind: 'catalogue', source: first, day: '10-05', url: '' };
  assert.deepEqual((await identifyCourses(7)).entries, [pending]);
  assert.deepEqual(page.scanned, [14, 15, 16, 17], '不应读取别班、无痕、跳转中或已冻结的标签页');

  openPlayer(18, { url: second + '&utm_source=share' });
  const result = await identifyCourses(7);
  assert.equal(result.pending, 0);
  assert.deepEqual(result.entries, [{ title, name, day: '10-05', url: second }]);
  assert.deepEqual(await readCatalog(), result.entries);
});

const progress = (url, heading = title) => ({ title: heading, url, seconds: 20, duration: 45, updated: 100 });

test('已打开的回放只补全已识别的同班同节目录项，保留原标题，重复上报不写盘', async (t) => {
  const page = fixture(t);
  const other = first.replace('course_id=12', 'course_id=13');
  page.cards = [{ title, kind: 'catalogue', name }];
  for (const url of [first, other]) {
    page.tab.url = url;
    await identifyCourses(7);
  }
  const before = await readCatalog();
  const alternate = name + '2026年10月5日 第03–04节';
  page.storage.courseProgress = [progress(second, alternate)];
  await rememberOpenedReplay(alternate, second + '&utm_source=share#slide');
  const expected = [{ title, name, day: '10-05', url: second }, before.find(row => row.source === other)];
  assert.deepEqual(page.storage[CATALOG_KEY], expected);
  const writes = page.writes;
  await rememberOpenedReplay(title, second);
  await forgetProgress();
  assert.deepEqual(await readCatalog(), expected);
  assert.equal(page.writes, writes);
  await clearCatalog();
  await rememberOpenedReplay(title, second);
  assert.equal(page.storage[CATALOG_KEY], undefined, '清除后迟到的播放消息不得重建课程');
});

test('进度补全要求完整课名、年份、日期、节次和同班回放地址，不猜测周课表或最近学习', async (t) => {
  const page = fixture(t);
  page.cards = [week, { title, kind: 'recent', name }];
  await identifyCourses(7);
  await rememberOpenedReplay(title, second);
  assert.equal(page.writes, 1);
  await clearCatalog();
  page.tab.url = first;
  const noYear = title.replace('2026-', '');
  page.cards = [title, noYear].map(label => ({ title: label, kind: 'catalogue', name }));
  const { entries } = await identifyCourses(7);
  for (const heading of [
    '', noYear, week.title, title.replace(name, ''), title.replace(name, name + '实验'),
    title.replace('2026', '2025'), title.replace('10-05', '10-06'), title.replace('3-4', '3-5'),
  ]) await rememberOpenedReplay(heading, second);
  for (const url of [
    '', '  ', first, home, second + '&ticket=private', second + '&sub_id=40',
    second.replace('course_id=12', 'course_id=13'), second.replace('tenant_code=9', 'tenant_code=10'),
    'https://www.youtube.com/watch?v=ABCDEFGHIJK',
  ]) await rememberOpenedReplay(title, url);
  assert.equal(page.writes, 2);
  assert.deepEqual(await readCatalog(), entries);
});

test('手动识别仅为本次目录中唯一匹配的课次保存进度直链，移除进度后仍可用', async (t) => {
  const page = fixture(t);
  page.tab.url = first;
  const hidden = title.replace('10-05', '10-12');
  page.cards = [{ title: hidden, kind: 'catalogue', name }];
  await identifyCourses(7);
  page.storage.courseProgress = [
    progress(second + '&utm_source=share'), progress(second.replace('tenant_code=9', 'tenant_code=10')),
    progress(second.replace('sub_id=32', 'sub_id=33'), hidden),
  ];
  page.cards = [{ title, kind: 'catalogue', name }];
  const expected = [
    { title: hidden, kind: 'catalogue', source: first, day: '10-12', url: '', name },
    { title, name, day: '10-05', url: second },
  ];
  assert.deepEqual((await identifyCourses(7)).entries, expected);
  await forgetProgress(second);
  assert.deepEqual((await identifyCourses(7)).entries, expected);
  assert.deepEqual(page.storage[CATALOG_KEY], expected);
  assert.equal(page.storage.courseProgress.length, 2);
});

test('同节有多个地址、同一地址已属于另一节时，识别和播放上报都不覆盖目录', async (t) => {
  const page = fixture(t);
  page.tab.url = first;
  page.cards = [{ title, kind: 'catalogue', name }];
  const third = first.replace('sub_id=31', 'sub_id=33');
  page.storage.courseProgress = [progress(second), progress(third)];
  const pending = { title, kind: 'catalogue', source: first, day: '10-05', url: '', name };
  assert.deepEqual((await identifyCourses(7)).entries, [pending]);
  await rememberOpenedReplay(title, second);
  assert.deepEqual(await readCatalog(), [pending]);
  const other = title.replace('3-4', '5-6');
  page.storage.courseProgress = [progress(second, other)];
  await rememberOpenedReplay(title, second);
  assert.deepEqual(await readCatalog(), [pending]);
  page.links = [{ title: other, url: second }];
  page.storage.courseProgress = [progress(second)];
  const direct = { title: other, day: '10-05', name, url: second };
  assert.deepEqual((await identifyCourses(7)).entries, [pending, direct]);
  await rememberOpenedReplay(title, second);
  assert.deepEqual(await readCatalog(), [pending, direct]);
});
