import { carousel, tongjiCards } from './lib/tongji.js';
import { scanTongji } from './lib/courses.js';
import { progressUrl } from './lib/progress.js';

const limit = 32;
const changed = '课程目录正在变化，已保留核对过的课次。';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const clean = text => text.normalize('NFKC').replace(/[\s\u200b-\u200d\ufeff]/g, '');
const stamp = (run, href) => run(url => location.href === url, href);

function guard(options) {
  options.signal?.throwIfAborted();
  if (Date.now() >= options.deadline) throw new Error('目录加载较慢，已保留核对过的课次。');
}

// A Vue page can paint a player and one row, then replace the row, then
// mount the navigation arrows. Do not treat the first non-empty read as final.
async function snapshot(run, href, options, from) {
  const live = new URL(href).pathname === '/livingroom';
  const until = Math.min(options.deadline, Date.now() + (from ? 2500 : 5500));
  let previous, since = 0, best;
  while (Date.now() < until) {
    guard(options);
    const page = live && await run(carousel, href);
    if (!from || page && page.signature !== from.signature) {
      const cards = await run(tongjiCards, null);
      const links = options.cardsOnly ? [] : await run(scanTongji);
      const coherent = !page || cards.every(card => page.signature.split('|').includes(clean(card.title.slice(card.name.length))));
      if (coherent && await stamp(run, href)) {
        const key = JSON.stringify([page, links, cards]);
        if (key !== previous) {
          previous = key;
          since = Date.now();
        }
        best = { page, cards, links };
        const hasDirectory = cards.length || links.some(item => progressUrl(item.url) && item.url !== href);
        const settle = from ? 185 : page && (page.left || page.right) ? 395 : 1150;
        if (hasDirectory && Date.now() - since >= settle) return best;
      } else previous = null;
    } else previous = null;
    await sleep(110);
  }
  if (!from && best) return best;
  throw new Error(changed);
}

// Only the arrows can be activated on the foreground page. Visit both
// directions from a middle screen, and put the catalogue back afterwards.
async function walk(run, href, settings, visit) {
  const options = { deadline: Date.now() + 26000, ...settings };
  const initial = await snapshot(run, href, options);
  guard(options);
  if (await visit(initial)) return true;
  const start = initial.page?.signature;
  if (!start) return false;
  const seen = new Set([start]);
  let current = initial;
  async function step(side) {
    guard(options);
    const page = current.page;
    if (!page[side] || !await run(carousel, href, side, page.signature)) throw new Error(changed);
    current = await snapshot(run, href, options, page);
    guard(options);
    if (!current.page) throw new Error(changed);
  }
  for (const side of ['right', 'left']) {
    const back = side === 'right' ? 'left' : 'right';
    let turns = 0;
    while (current.page[side]) {
      await step(side);
      turns++;
      if (current.page.signature === start) return false;
      if (seen.has(current.page.signature) || seen.size >= limit) throw new Error(changed);
      seen.add(current.page.signature);
      if (await visit(current)) return true;
    }
    while (current.page.signature !== start && turns-- > 0) await step(back);
    if (current.page.signature !== start) throw new Error(changed);
  }
  return false;
}

export async function directory(run, href, options) {
  const links = new Map(), cards = new Map(), ambiguous = new Set(), blocked = new Set();
  let warning = '';
  options.status?.('正在等待同济课程目录');
  try {
    await walk(run, href, options, async screen => {
      const local = new Set();
      for (const item of screen.links) {
        const url = progressUrl(item.url);
        if (url) links.set(url, item);
      }
      for (const card of screen.cards) {
        if (card.unavailable) { blocked.add(clean(card.title)); continue; }
        if (!card.key) continue;
        const old = cards.get(card.key);
        if (local.has(card.key) || (old?.resolved && card.resolved && progressUrl(old.resolved) !== progressUrl(card.resolved)))
          ambiguous.add(card.key);
        local.add(card.key);
        if (!old?.resolved) cards.set(card.key, card);
      }
      options.status?.('正在核对同济目录，已读到 ' + Math.max(cards.size, links.size) + ' 个课次');
      return false;
    });
  } catch (error) {
    options.signal?.throwIfAborted();
    if (!links.size && !cards.size) throw error;
    warning = changed;
  }
  if (!await stamp(run, href)) throw new Error(changed);
  return { links: [...links.values()], cards: [...cards.values()].filter(c =>
    !ambiguous.has(c.key) && !blocked.has(clean(c.title))), blocked, warning:
    warning || (ambiguous.size ? '同一课次有多个入口，已跳过无法核对的卡片。' : '') };
}

// Only the disposable, muted view may dispatch a lesson click. Never let a
// delayed popup from a timed-out card supply the URL for the following card.
export async function resolveDirectory(source, cards, options, accept) {
  if (!source || !cards.length || !options.lookup) return;
  const pending = new Map(cards.map(card => [card.key, card]));
  const deadline = Math.min(Date.now() + 60000, options.deadline ?? Infinity);
  for (let attempt = 0; attempt < 3 && pending.size && Date.now() < deadline; attempt++) {
    options.signal?.throwIfAborted();
    const before = pending.size;
    try {
      await options.lookup(source, async (read, pick) => {
        await walk(read, source, { ...options, deadline, cardsOnly: true }, async screen => {
          const seen = new Set();
          for (const card of screen.cards) {
            const expected = pending.get(card.key);
            if (card.unavailable || !expected || expected.title !== card.title || seen.has(card.key)
              || screen.cards.filter(c => c.key === card.key).length !== 1) continue;
            guard({ ...options, deadline });
            seen.add(card.key);
            pending.delete(card.key);
            options.status?.('核对回放地址 ' + (cards.length - pending.size) + ' / ' + cards.length);
            const url = card.resolved || await pick(card.key);
            options.signal?.throwIfAborted();
            if (!url) throw new Error(changed);
            accept(url, expected);
          }
          return !pending.size;
        });
      });
    } catch {
      options.signal?.throwIfAborted();
    }
    if (before === pending.size) break;
  }
}

export async function showCard(run, href, key) {
  return walk(run, href, { cardsOnly: true }, async ({ cards }) =>
    cards.filter(card => !card.unavailable && card.key === key).length === 1);
}
