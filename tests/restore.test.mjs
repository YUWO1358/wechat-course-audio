import assert from 'node:assert/strict';
import test from 'node:test';
import { scanTongji } from '../dist/courses.js';
import { ReplayUnavailable } from '../dist/playback.js';
import { isLookupTab, resolveSaved } from '../dist/restore.js';
import { tongjiCards } from '../dist/tongji.js';

const home = 'https://look.tongji.edu.cn/';
const replay = (sub, group = 12) => home + 'livingroom?course_id=' + group + '&sub_id=' + sub + '&tenant_code=9';
const title = '信号与系统 2026-10-05第3-4节';
const other = title.replace('10-05', '10-12');
const recent = { title, name: '信号与系统', day: '10-05', kind: 'recent', source: home, url: '' };
const catalogue = { ...recent, kind: 'catalogue', source: replay(1) };
const card = { name: recent.name, title, kind: 'catalogue', key: 'new key' };
const live = { title, url: replay(1), card: { ...card, tabId: 1, doc: 'expired', key: 'expired' } };
const progress = (url, label = title) => ({ title: label, url, seconds: 30, duration: 1800, updated: 100 });
const saved = (item = recent) => ({
  title: item.title, url: item.source,
  card: { tabId: -1, doc: '', key: 'saved:' + item.source + ':' + item.title, kind: item.kind, name: item.name, day: item.day },
});
const signal = new AbortController().signal;

function fastForward(t) {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => {
    now += ms;
    queueMicrotask(fn);
  });
}

function event() {
  const listeners = new Set();
  return {
    addListener: (fn) => listeners.add(fn),
    removeListener: (fn) => listeners.delete(fn),
    fire: (...args) => listeners.forEach((fn) => fn(...args)),
  };
}

// Every user tab is read-only. Even a transient activation of the private
// lookup tab must prevent any further clicks or automatic closing.
function fixture(t, pages, entry = recent) {
  const original = globalThis.chrome;
  const temporary = 90;
  const state = { rows: [entry], progress: [], navigations: [], removed: [], mutations: [], clicks: [], turns: 0, next: replay(5) };
  const tabs = new Map(pages.map(({ url }, index) => [index + 1, { id: index + 1, url }]));
  state.open = (page) => {
    const id = pages.push(page);
    tabs.set(id, { id, url: page.url });
  };
  const temp = { id: temporary, active: false, url: 'about:blank', status: 'loading' };
  const api = {
    onActivated: event(), onUpdated: event(), onMoved: event(), onDetached: event(),
    query: async () => [...tabs.values()],
    get: async (id) => ({ ...tabs.get(id) }),
    create: async (props) => {
      assert.deepEqual(props, { active: false, url: 'about:blank' });
      tabs.set(temporary, temp);
      return { ...temp };
    },
    update: async (id, props) => {
      state.mutations.push(id);
      assert.equal(isLookupTab(id), true);
      if (props.url) {
        assert.equal(temp.mutedInfo?.muted, true, '导航前必须已静音');
        state.navigations.push(props.url);
        temp.url = props.url;
        state.onNavigate?.(temp, api);
      } else temp.mutedInfo = { muted: props.muted };
    },
    remove: async (id) => {
      state.mutations.push(id);
      state.removed.push(id);
      tabs.delete(id);
    },
  };
  globalThis.chrome = {
    tabs: api,
    storage: { local: { get: async () => ({ tongjiCatalog: state.rows, courseProgress: state.progress }) } },
    scripting: { executeScript: async ({ target, func, args, world }) => {
      const id = target.tabId;
      const page = id === temporary ? state.page : pages[id - 1];
      const doc = 'doc-' + id;
      const url = tabs.get(id).url;
      const frame = (result) => [{ documentId: doc, result }];
      if (func === scanTongji) {
        const label = target.documentIds?.[0] === doc && page.reveal ? page.reveal : page.heading;
        return frame([...(label ? [{ title: label, url }] : []), ...(page.links ?? [])]);
      }
      if (func === tongjiCards && args?.[0] == null) {
        if (id === temporary) state.onInventory?.(page, temp, api);
        return frame(page.cards ?? []);
      }
      state.mutations.push(id);
      if (func === tongjiCards) {
        state.clicks.push({ world, args, target });
        state.onClick?.();
        temp.url = state.next;
        return []; // The click navigated the document before its script returned.
      }
      if (!args) return frame(url);
      if (page.single) return frame(null);
      const signature = page.signature ?? page.cards?.map((item) =>
        item.title.slice(item.name.length).replace(/\s/g, '')).join('|');
      if (!signature) return frame(null);
      if (args[1]) {
        assert.equal(args[2], signature);
        state.turns++;
        state.page = state.nextPage;
      }
      return frame({ signature, left: !!state.nextPage, right: !!state.nextPage });
    } },
  };
  t.after(() => {
    globalThis.chrome = original;
    assert.equal(isLookupTab(temporary), false);
    assert.ok(state.mutations.every((id) => id === temporary), '不得操作已有标签');
  });
  return state;
}

test('翻页预览得到的同班直链能在原页关闭后使用，遇到进度冲突则停止', async (t) => {
  const state = fixture(t, [], catalogue);
  const picked = { ...live, card: { ...live.card, resolved: replay(4) } };
  assert.equal(await resolveSaved(picked, signal), replay(4));
  state.progress = [progress(replay(5))];
  await assert.rejects(resolveSaved(picked, signal), /多个|不同回放/);
  assert.equal(await resolveSaved({ ...live, card: { ...live.card, resolved: replay(4, 15) } }, signal), replay(5));
  assert.deepEqual(state.mutations, []);
});

test('旧最近学习卡片可由当前回放标题直接找回，核对年份、节次和完整课名', async (t) => {
  const state = fixture(t, [
    { url: replay(1), heading: title.replace('2026', '2025') },
    { url: replay(2), heading: title.replace('3-4', '5-6') },
    { url: replay(3), heading: '数字' + title },
    { url: replay(4) + '&utm_source=share', heading: title.replace(' ', '').replace('3-4', '3–4') },
  ]);
  assert.equal(await resolveSaved(saved(), signal, 1), replay(4));
  assert.deepEqual(state.mutations, []);
});

test('来源和卡片类型更新后，同班多个目录指向同一静态回放只计一次', async (t) => {
  const state = fixture(t, [
    { url: replay(2), heading: other, cards: [{ ...card, resolved: replay(5) }] },
    { url: replay(3), heading: other, links: [{ title: title.split(' ')[1], url: replay(5) + '#share' }] },
    { url: replay(4, 13), heading: title },
  ], catalogue);
  assert.equal(await resolveSaved(saved(), signal), replay(5));
  assert.deepEqual(state.mutations, []);
});

test('同名不同班或同一节对应多个地址时拒绝猜测', async (t) => {
  const pages = [{ url: replay(1), heading: title }, { url: replay(2, 13), heading: title }];
  const state = fixture(t, pages);
  await assert.rejects(resolveSaved(saved(), signal, 1), /同名/);
  pages[1].heading = other;
  pages[0].links = [{ title, url: replay(6) }];
  await assert.rejects(resolveSaved(saved(catalogue), signal), /已变化/);
  state.rows = [catalogue];
  await assert.rejects(resolveSaved(saved(catalogue), signal), /不同回放/);
  assert.deepEqual(state.mutations, []);
});

test('动态目录在首选同班页面的静音副本中重新绑定，兼容同页跳转', async (t) => {
  const state = fixture(t, [1, 2].map((n) => ({ url: replay(n), heading: other, cards: [card] })));
  state.rows = [];
  state.page = { heading: other, cards: [card] };
  assert.equal(await resolveSaved(live, signal, 2), replay(5));
  assert.deepEqual(state.navigations, [replay(2)]);
  assert.deepEqual(state.clicks, [
    { world: 'MAIN', args: ['new key', true], target: { tabId: 90, documentIds: ['doc-90'] } },
  ]);
  assert.deepEqual(state.removed, [90]);
});

test('旧最近学习课次在当前回放的第二页，仅在临时标签内翻页', async (t) => {
  fastForward(t);
  const state = fixture(t, [{ url: replay(2), heading: other }]);
  state.page = { heading: other, cards: [{ ...card, title: other }] };
  state.nextPage = { heading: '第二页', cards: [card] };
  assert.equal(await resolveSaved(saved(), signal, 1), replay(5));
  assert.deepEqual(state.navigations, [replay(2)]);
  assert.equal(state.turns, 1);
  assert.equal(state.clicks.length, 1);
  assert.deepEqual(state.removed, [90]);
});

test('临时页日期、标题、翻页控件分批就绪时，仍能找到第二组的四节连课', async (t) => {
  fastForward(t);
  const requested = { ...catalogue, title: recent.name + ' 2026-10-09第5-8节', day: '10-09' };
  const state = fixture(t, [], requested);
  const start = Date.now();
  const first = { heading: '当前回放', signature: other.split(' ')[1] };
  const second = { heading: other, cards: [{ ...card, title: requested.title }] };
  state.page = first;
  state.onInventory = (page) => {
    if (page !== first) return;
    if (Date.now() - start >= 900) {
      page.heading = other;
      page.cards = [{ ...card, title: other }];
    }
    if (Date.now() - start >= 1650) state.nextPage = second;
  };
  assert.equal(await resolveSaved(saved(requested), signal), replay(5));
  assert.equal(state.turns, 1);
  assert.equal(state.clicks.length, 1);
  assert.deepEqual(state.removed, [90]);
});

test('翻页日期先变、卡片仍旧时只等同一页稳定，重挂后优先读取直链', async (t) => {
  fastForward(t);
  const state = fixture(t, [], catalogue);
  state.page = { heading: other, cards: [{ ...card, title: other }] };
  state.nextPage = { heading: other, signature: title.split(' ')[1], cards: state.page.cards };
  let reads = 0;
  state.onInventory = (page) => {
    if (page !== state.nextPage) return;
    reads++;
    if (reads === 4) page.cards = [card];
    if (reads === 6) page.cards = [{ ...card, title: other }];
    if (reads === 7) page.cards = [{ ...card, resolved: replay(6) }];
  };
  assert.equal(await resolveSaved(saved(catalogue), signal), replay(6));
  assert.equal(state.turns, 1);
  assert.deepEqual(state.clicks, []);
});

test('没有翻页容器的静态单页短暂复核后退出，未重复查找', async (t) => {
  fastForward(t);
  const state = fixture(t, [], catalogue);
  state.page = { heading: other, single: true, cards: [{ ...card, title: other }] };
  const start = Date.now();
  await assert.rejects(resolveSaved(saved(catalogue), signal), /未找到.*回放链接/);
  assert.ok(Date.now() - start <= 450);
  assert.equal(state.turns, 0);
  assert.deepEqual(state.clicks, []);
  assert.deepEqual(state.removed, [90]);
});

test('首屏目录刚出现时等一次直链渲染，不抢先点击卡片', async (t) => {
  fastForward(t);
  const state = fixture(t, [], catalogue);
  state.page = { heading: other, cards: [card] };
  let reads = 0;
  state.onInventory = (page) => {
    if (++reads === 2) page.cards = [{ ...card, resolved: replay(6) }];
  };
  assert.equal(await resolveSaved(saved(catalogue), signal), replay(6));
  assert.equal(state.turns, 0);
  assert.deepEqual(state.clicks, []);
});

test('目录翻页未响应时限时退出，不再按同一箭头', async (t) => {
  fastForward(t);
  const state = fixture(t, [], catalogue);
  state.page = state.nextPage = { heading: other, cards: [{ ...card, title: other }] };
  const start = Date.now();
  await assert.rejects(resolveSaved(saved(catalogue), signal), /翻页没有响应/);
  assert.ok(Date.now() - start <= 3300);
  assert.equal(state.turns, 1);
  assert.deepEqual(state.clicks, []);
  assert.deepEqual(state.removed, [90]);
});

test('在目录等待稳定时接管标签会中止后续翻页、点击和自动关闭', async (t) => {
  fastForward(t);
  const state = fixture(t, [], catalogue);
  state.page = { heading: other, cards: [{ ...card, title: other }] };
  state.nextPage = { heading: other, cards: [card] };
  let reads = 0;
  state.onInventory = (_, tab, api) => {
    if (++reads === 3) api.onActivated.fire({ tabId: tab.id });
  };
  await assert.rejects(resolveSaved(saved(catalogue), signal), /接管/);
  assert.equal(state.turns, 0);
  assert.deepEqual(state.clicks, []);
  assert.deepEqual(state.removed, []);
});

test('周课表只能核对原卡片的星期和时间，不能用同日的在播回放替代', async (t) => {
  const week = { ...recent, kind: 'week', title: '10/05 周一 信号与系统 10:00' };
  const state = fixture(t, [{ url: replay(1), heading: title }], week);
  state.page = { cards: [
    { ...week, title: week.title.replace('10:00', '14:00'), resolved: replay(3) },
    { ...week, resolved: replay(5) },
  ] };
  assert.equal(await resolveSaved(saved(week), signal), replay(5));
  assert.deepEqual(state.navigations, [home]);
  assert.deepEqual(state.clicks, []);
});

test('拒绝已清除的课次、附带凭证的来源与已取消的请求', async (t) => {
  const state = fixture(t, [{ url: replay(1), heading: title }]);
  await assert.rejects(resolveSaved({ ...saved(), url: home + '?ticket=secret' }, signal));
  await assert.rejects(resolveSaved(saved(), AbortSignal.abort()), /abort/i);
  state.rows = [];
  state.progress = [progress(replay(1))];
  await assert.rejects(resolveSaved(saved(), signal), /已变化/);
  assert.deepEqual(state.mutations, []);
});

test('临时页切换后即使已回到后台也不再点击和关闭', async (t) => {
  const state = fixture(t, [], catalogue);
  state.onNavigate = (tab, api) => api.onActivated.fire({ tabId: tab.id });
  await assert.rejects(resolveSaved(saved(catalogue), signal), /接管/);
  assert.deepEqual(state.clicks, []);
  assert.deepEqual(state.removed, []);
});

test('动态课次跳转到不同教学班时不返回链接', async (t) => {
  const state = fixture(t, [], catalogue);
  state.page = { heading: other, cards: [card] };
  state.next = replay(5, 13);
  await assert.rejects(resolveSaved(saved(catalogue), signal), /跳转/);
  assert.deepEqual(state.removed, []);
});

test('只有在播标题且目录尚未出现时提示等待加载', async (t) => {
  const state = fixture(t, [], catalogue);
  state.page = { heading: other };
  fastForward(t);
  await assert.rejects(resolveSaved(saved(catalogue), signal), (err) => err instanceof ReplayUnavailable && /尚未加载/.test(err.message));
  assert.deepEqual(state.clicks, []);
  assert.deepEqual(state.removed, [90]);
});

test('目录已加载但课次无回放时提示缺少链接，绝不点击', async (t) => {
  fastForward(t);
  const state = fixture(t, [], catalogue);
  state.page = { heading: other, cards: [{ ...card, key: '', unavailable: true }] };
  await assert.rejects(resolveSaved(saved(catalogue), signal), /未找到.*回放链接/);
  assert.deepEqual(state.clicks, []);
  assert.deepEqual(state.removed, [90]);
});

test('已打开的回放标题暂时不可见时只在原文档复读一次', async (t) => {
  const state = fixture(t, [{ url: replay(5), heading: '当前回放', reveal: title }], catalogue);
  assert.equal(await resolveSaved(live, signal), replay(5));
  assert.deepEqual(state.mutations, []);
});

test('实时和已保存的目录卡片均可使用进度中已核实的课次，不依赖标题当前可见', async (t) => {
  const state = fixture(t, [{ url: replay(5), heading: '同济课程' }], catalogue);
  state.progress = [
    progress(replay(5) + '&utm_source=share', title.replace(' ', '').replace('3-4', '3–4')),
    progress(replay(2), title.replace('2026', '2025')),
    progress(replay(3), title.replace('3-4', '1-2')),
    progress(replay(4), '数字' + title),
    progress(replay(6), title.replace('2026-', '')),
    progress(replay(5, 13)),
    progress(replay(5).replace('tenant_code=9', 'tenant_code=1')),
    progress('https://www.youtube.com/watch?v=ABCDEFGHIJK'),
  ];
  assert.equal(await resolveSaved(live, signal), replay(5));
  assert.equal(await resolveSaved(saved(catalogue), signal), replay(5));
  assert.deepEqual(state.mutations, []);
});

test('实时卡片使用独立的已识别直链，多个相同静态链接和进度归并为一个地址', async (t) => {
  const state = fixture(t, [], { title, url: replay(5) });
  assert.equal(await resolveSaved(live, signal), replay(5));
  state.open({ url: replay(2), heading: other, cards: [
    { ...card, resolved: replay(5) }, { ...card, resolved: replay(5) + '#section' },
  ] });
  state.progress = [progress(replay(5))];
  assert.equal(await resolveSaved(live, signal), replay(5));
  assert.deepEqual(state.mutations, []);
});

test('目录父页地址不能替代课次，仅在完整标题被独立证实时才可返回同一个地址', async (t) => {
  const state = fixture(t, [{ url: replay(1), heading: '当前回放', cards: [{ ...card, resolved: replay(1) }] }], catalogue);
  state.progress = [progress(replay(1))];
  assert.equal(await resolveSaved(live, signal), replay(1));
  state.progress = [];
  state.page = { heading: other, cards: [card] };
  assert.equal(await resolveSaved(saved(catalogue), signal), replay(5));
  assert.equal(state.clicks.length, 1);
});

test('页面、已识别记录与进度冲突时不尝试点击或导航', async (t) => {
  const pages = [{ url: replay(5), heading: other }];
  const state = fixture(t, pages, catalogue);
  state.progress = [progress(replay(5))];
  await assert.rejects(resolveSaved(live, signal), /不同回放/);
  state.open({ url: replay(2), heading: other, cards: [{ ...card, title: other, resolved: replay(5) }] });
  pages[0].heading = title;
  await assert.rejects(resolveSaved(live, signal), (err) => !(err instanceof ReplayUnavailable) && /不同回放/.test(err.message));
  pages[1].cards = [];
  state.progress = [progress(replay(6))];
  await assert.rejects(resolveSaved(saved(catalogue), signal), /不同回放/);
  state.rows = [{ title, url: replay(5) }];
  await assert.rejects(resolveSaved(live, signal), /不同回放/);
  state.progress = [progress(replay(5), other)];
  await assert.rejects(resolveSaved(live, signal), /不同回放/);
  assert.deepEqual(state.mutations, []);
});

test('无教学班信息的首页卡片不能仅靠同名进度猜测回放', async (t) => {
  const state = fixture(t, []);
  state.progress = [progress(replay(5))];
  state.page = { cards: [{ ...recent, key: 'home' }] };
  assert.equal(await resolveSaved(saved(), signal), replay(5));
  assert.deepEqual(state.navigations, [home]);
  assert.equal(state.clicks.length, 1);
});

test('点击后同济另开同班回放，复查新标签且不再点击', async (t) => {
  const state = fixture(t, [], catalogue);
  fastForward(t);
  state.page = { heading: other, cards: [card] };
  state.next = replay(1);
  state.onClick = () => state.open({ url: replay(6), heading: title });
  assert.equal(await resolveSaved(live, signal), replay(6));
  assert.deepEqual(state.navigations, [replay(1)]);
  assert.equal(state.clicks.length, 1);
  assert.deepEqual(state.removed, [90]);
});

test('点击后仅进度更新也可找回，不重新创建标签或重试点击', async (t) => {
  const state = fixture(t, [], catalogue);
  fastForward(t);
  state.page = { heading: other, cards: [card] };
  state.next = replay(1);
  state.onClick = () => { state.progress = [progress(replay(6))]; };
  assert.equal(await resolveSaved(saved(catalogue), signal), replay(6));
  assert.equal(state.clicks.length, 1);
  assert.deepEqual(state.navigations, [replay(1)]);
});

test('点击后仅出现不同教学班的同名回放时保留打开失败的原提示', async (t) => {
  const state = fixture(t, [], catalogue);
  fastForward(t);
  state.page = { heading: other, cards: [card] };
  state.next = replay(1);
  state.onClick = () => state.open({ url: replay(6, 13), heading: title });
  await assert.rejects(resolveSaved(live, signal), (err) => err instanceof ReplayUnavailable && /目录.*回放/.test(err.message));
  assert.equal(state.clicks.length, 1);
  assert.deepEqual(state.navigations, [replay(1)]);
});
