import { tongjiCards } from './tongji.js';
import { courseName, lessonKey } from './series.js';

type Direction = 'left' | 'right';
type Screen = { signature: string; left: boolean; right: boolean };
type Cards = Awaited<ReturnType<typeof tongjiCards>>;

// Injected in the isolated world. Only the two carousel arrows are controls.
// Use dates rather than node identity because Vue can reuse the same six nodes.
function carousel(url: string, direction?: Direction, expected?: string): Screen | null {
  if (location.origin !== 'https://look.tongji.edu.cn' || location.pathname !== '/livingroom'
    || location.href !== url) return null;
  const visible = (node: HTMLElement) => !node.closest('[hidden],[inert],[aria-hidden="true"]')
    && node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
    && node.offsetWidth > 0 && node.offsetHeight > 0;
  const roots = [...document.querySelectorAll<HTMLElement>('.course-catalogue-wrapper > .item-wrapper')].filter(visible);
  if (roots.length !== 1) return null;
  const root = roots[0];
  const dates = [...root.querySelectorAll<HTMLElement>(':scope > .catalogue-item p.catalogue_name')]
    .filter(visible).map((p) => p.innerText.replace(/\s/g, ''));
  if (!dates.length || dates.some((date) => !/^\d{4}-\d\d-\d\d第\d{1,2}(?:[-–—至]\d{1,2})?节$/.test(date))) return null;
  const signature = dates.join('|');
  const arrow = (side: Direction) => {
    const nodes = [...root.querySelectorAll<HTMLElement>(':scope > span.scroll_btn.' + side + '_btn')]
      .filter((node) => visible(node) && !node.closest('a,button,.catalogue-item,[aria-disabled="true"],.disabled'));
    return nodes.length === 1 ? nodes[0] : undefined;
  };
  const left = arrow('left');
  const right = arrow('right');
  if (direction) {
    const control = direction === 'left' ? left : right;
    if (signature !== expected || !control) return null;
    control.click();
  }
  return { signature, left: !!left, right: !!right };
}

const changed = '课程目录已切换，请待页面加载完成后重新识别。';
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const limit = 32;

// A full scan returns to its original screen. A lookup in a disposable tab
// leaves the matching card mounted so the caller can read it again by key.
async function walk(tabId: number, doc: string, url: string, visit: (cards: Cards) => boolean,
  signal?: AbortSignal, deadline = Infinity) {
  const target = { tabId, documentIds: [doc] };
  async function screen(direction?: Direction, signature?: string) {
    signal?.throwIfAborted();
    const [frame] = await chrome.scripting.executeScript({
      target, func: carousel, args: direction ? [url, direction, signature] : [url], injectImmediately: true,
    });
    if (frame?.documentId !== doc) throw new Error(changed);
    return frame.result;
  }
  async function read() {
    signal?.throwIfAborted();
    const [frame] = await chrome.scripting.executeScript({
      target, func: tongjiCards, args: [null], injectImmediately: true,
    });
    if (frame?.documentId !== doc) throw new Error(changed);
    return frame.result ?? [];
  }
  // Background players can mount dates before the lesson heading and the
  // arrows. After a turn, Vue can also briefly show a partially updated group.
  async function snapshot(from?: Screen) {
    const until = Math.min(deadline, Date.now() + (from ? (signal ? 3000 : 1200) : 7500));
    let previous = '';
    let since = 0;
    while (Date.now() < until) {
      const page = await screen();
      if (!from || (page && page.signature !== from.signature)) {
        const cards = await read();
        if (!signal) return { page, cards };
        signal.throwIfAborted();
        const dates = page?.signature.split('|');
        if (cards.length && (!dates || cards.every((card) =>
          dates.includes(card.title.slice(card.name.length).replace(/\s/g, ''))))) {
          const stamp = JSON.stringify([page, cards]);
          const now = Date.now();
          if (stamp !== previous) {
            since = now;
            previous = stamp;
          }
          // A plain, single-page directory has no carousel wrapper. Only
          // wait longer for missing controls on a mounted carousel.
          const waitingForArrows = page && !page.left && !page.right && !visit(cards);
          const settle = waitingForArrows ? 1050 : page ? 150 : 300;
          if (now - since >= settle) return { page, cards };
        } else previous = '';
      } else previous = '';
      await wait(signal ? 150 : 50);
    }
    if (from) throw new Error('目录翻页没有响应，请等课程目录加载完成后重试。');
    return { page: null, cards: [] };
  }
  const initial = await snapshot();
  let current = initial.page;
  if (visit(initial.cards)) return true;
  if (!current) return false;
  const start = current.signature;
  const visited = new Set([start]);
  async function move(from: Screen, direction: Direction) {
    if (Date.now() >= deadline) throw new Error('课程目录加载超时，请稍后重试。');
    if (!await screen(direction, from.signature)) throw new Error(changed);
    const next = await snapshot(from);
    if (!next.page) throw new Error(changed);
    return { page: next.page, cards: next.cards };
  }
  for (const direction of ['right', 'left'] as const) {
    const back = direction === 'right' ? 'left' : 'right';
    while (current[direction]) {
      const next = await move(current, direction);
      current = next.page;
      if (current.signature === start) return false; // Circular catalogue.
      if (visited.has(current.signature) || visited.size >= limit) throw new Error(changed);
      visited.add(current.signature);
      if (visit(next.cards)) return true;
    }
    // Non-wrapping catalogue. Return to the starting screen before scanning
    // the other side, even when the user started in the middle.
    for (let i = 0; current.signature !== start && i < limit && current[back]; i++) {
      current = (await move(current, back)).page;
    }
    if (current.signature !== start) throw new Error(changed);
  }
  return false;
}

export async function scanCataloguePages(tabId: number, doc: string, url: string): Promise<Cards> {
  const rows: Cards = [];
  await walk(tabId, doc, url, (cards) => { rows.push(...cards); return false; });
  return rows;
}

export async function showCataloguePage(tabId: number, title: string, signal: AbortSignal,
  deadline = Date.now() + 15000): Promise<boolean> {
  signal.throwIfAborted();
  const tab = await chrome.tabs.get(tabId);
  if (!tab.url || tab.pendingUrl || tab.active || !tab.mutedInfo?.muted || tab.incognito || tab.pinned) return false;
  const [frame] = await chrome.scripting.executeScript({ target: { tabId }, func: () => location.href, injectImmediately: true });
  if (!frame?.documentId || frame.result !== tab.url) return false;
  const compact = (text: string) => text.normalize('NFKC').replace(/[\s\u200b-\u200d\ufeff]/g, '');
  const wanted = { title, url: '' };
  const name = compact(courseName(wanted));
  const slot = lessonKey(wanted);
  return walk(tabId, frame.documentId, tab.url, (cards) => cards.some((card) => !card.unavailable
    && card.kind === 'catalogue' && compact(card.name) === name && lessonKey({ title: card.title, url: '' }) === slot), signal, deadline);
}
