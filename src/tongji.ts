interface Card {
  title: string; key: string; kind: 'recent' | 'week' | 'catalogue'; name: string;
  day?: string; resolved?: string; unavailable?: boolean;
}

// Injected with chrome.scripting.executeScript. Keep every dependency inside the function.
export function tongjiCards(pick?: string | null, resolveOnly = false): Card[] | Promise<Card[]> {
  if (location.origin !== 'https://look.tongji.edu.cn' || !['/', '/livingroom'].includes(location.pathname)) return [];
  // null requests a read-only catalogue inventory, including unavailable slots.
  const inventory = pick === null;
  if (inventory) pick = undefined;
  if (pick !== undefined && (typeof pick !== 'string' || !pick)) return [];

  const candidates: { card: Card; target: HTMLElement }[] = [];
  const clean = (text: string) => text.replace(/\s+/g, ' ').trim();
  const visible = (node: HTMLElement) => !node.closest('[hidden],[inert],[aria-hidden="true"]')
    && node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
    && node.offsetWidth > 0 && node.offsetHeight > 0;
  const find = (root: ParentNode, selector: string) =>
    [...root.querySelectorAll<HTMLElement>(selector)].filter(visible);
  const unique = (root: ParentNode, selector: string) => {
    const found = find(root, selector);
    return found.length === 1 ? found[0] : undefined;
  };
  const unavailable = (item: HTMLElement) => {
    const status = /无回放|没有回放|未开始|未开课|未上课|直播中|待直播|回放生成中|转码中|回放未生成|已取消/;
    if (status.test(item.innerText.replace(/\s/g, ''))) return true;
    return [...item.querySelectorAll<HTMLElement>('.icon-img,[aria-label],img[alt]')].some((icon) =>
      visible(icon) && status.test([icon.title, icon.getAttribute('aria-label'), icon.getAttribute('alt')].join('')));
  };
  // Tongji occasionally displays a clock value in the period field, e.g.
  // 2026-10-10第08:00:04. Keep that label intact, never infer a class period.
  const period = /^(\d{4}-\d{2}-\d{2})\s*第\s*(?:(\d{1,2})(?:\s*[-–—至]\s*(\d{1,2}))?\s*节|((?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d))$/;
  function validPeriod(value: string): boolean {
    const parts = period.exec(value);
    if (!parts || (!parts[4] && !Number(parts[2])) || (parts[3] && Number(parts[3]) < Number(parts[2]))) return false;
    const date = new Date(parts[1]);
    return Number.isFinite(date.getTime()) && date.toISOString().startsWith(parts[1]);
  }
  function parseHeading(value: string) {
    const title = clean(value);
    const match = /^(.+?)\s*(\d{4}-\d{2}-\d{2}.*)$/.exec(title);
    if (!match || !validPeriod(match[2])) return;
    return { name: match[1], title };
  }
  // During identification, never dispatch a click or execute a handler. A literal
  // window.open argument is readable without running the site's event listeners.
  function staticReplay(target: HTMLElement): string | undefined {
    const item = target.closest('li, .catalogue-item');
    if (!item) return;
    const links = new Set<string>();
    // Some course pages attach the numeric route fields to the card instead
    // of a link. Never infer a lesson id from its date, index or another card.
    const numbers = (key: string) => [...new Set([target, item].flatMap((n) =>
      ['data-' + key, 'data-' + key.replace(/_/g, '-')].map(attr => n.getAttribute(attr)))
      .filter((value): value is string => !!value))];
    const sub = numbers('sub_id'), course = numbers('course_id'), tenant = numbers('tenant_code');
    const field = (values: string[], name: string) => {
      if (values.length) return values.length === 1 ? values[0] : '';
      if (!sub.length || !location.href) return '';
      const page = new URL(location.href);
      if (page.pathname !== '/livingroom' || page.searchParams.getAll(name).length !== 1) return '';
      return page.searchParams.get(name) || '';
    };
    const id = field(course, 'course_id'), code = field(tenant, 'tenant_code');
    if (sub.length === 1 && [id, sub[0], code].every(v => /^\d{1,20}$/.test(v))) {
      const params = new URLSearchParams({ course_id: id, sub_id: sub[0], tenant_code: code });
      links.add(location.origin + '/livingroom?' + params);
    }
    for (let node: HTMLElement | null = target; node; node = node.parentElement) {
      const click = node.getAttribute('onclick') ?? '';
      const literal = /^\s*window\.open\(\s*(['"])([^'"\\]+)\1\s*(?:,\s*['"]_blank['"]\s*)?\)\s*;?\s*$/.exec(click);
      const attrs = ['href', 'data-href', 'data-url', 'data-link', 'routerlink'];
      for (const raw of [literal?.[2], ...attrs.map((attr) => node!.getAttribute(attr))]) {
        if (!raw || raw.length > 4096) continue;
        try {
          const page = new URL(raw, document.baseURI);
          if (page.origin === location.origin && page.pathname === '/livingroom'
            && !page.username && !page.password) links.add(page.href);
        } catch { /* Ignore malformed links. */ }
      }
      if (node === item) break;
    }
    return links.size === 1 ? [...links][0] : undefined;
  }
  function add(kind: Card['kind'], target: HTMLElement, name: string, title: string, identity: string[], day?: string) {
    if (!name || /登录|登出|退出|导出|下载|课件|推荐|无回放/.test(name)) return;
    if (target.closest('a,button,input,select,textarea,[download],[role="button"],[role="link"],[aria-disabled="true"]')) return;
    const key = JSON.stringify([kind, name, ...identity]);
    if (pick !== undefined && pick !== key) return;
    const card: Card = { kind, name, title, key };
    if (day) card.day = day;
    if (pick === undefined) {
      const link = staticReplay(target);
      if (link) card.resolved = link;
    }
    candidates.push({ card, target });
  }

  if (location.pathname === '/') {
    for (const item of find(document, '.recent-learning li')) {
      if (unavailable(item)) continue;
      const titles = find(item, 'span[title]').filter((span) => parseHeading(span.title));
      if (titles.length !== 1) continue;
      const span = titles[0];
      const heading = parseHeading(span.title);
      if (heading) add('recent', span, heading.name, heading.title, [heading.title]);
    }

    for (const table of find(document, '.personal_course_table')) {
      const container = table.closest('.personal_course_page_container') ?? document;
      const week = clean(unique(container, '.week_span')?.innerText ?? '');
      const header = find(table, ':scope > .course_table_header')[0];
      const range = /^(\d{1,2})月(\d{1,2})日\s*[~～]\s*(\d{1,2})月(\d{1,2})日$/.exec(week);
      if (!header || !range) continue;
      // No year is displayed. Match both calendar shapes, including a week crossing February 29.
      const dates = [2000, 2001].map((year) => {
        const start = Date.UTC(year, Number(range[1]) - 1, Number(range[2]));
        return Array.from({ length: 7 }, (_, i) => new Date(start + i * 86400000));
      }).find((weekDates) =>
        weekDates[0].getUTCMonth() + 1 === Number(range[1]) && weekDates[0].getUTCDate() === Number(range[2])
        && weekDates[6].getUTCMonth() + 1 === Number(range[3]) && weekDates[6].getUTCDate() === Number(range[4]));
      if (!dates) continue;
      const days = [...header.querySelectorAll<HTMLElement>('.table_header_day')];
      // Preserve column positions even when individual days are hidden.
      const columns = table.querySelectorAll<HTMLElement>('.course_table_list > .table_list_class');
      columns.forEach((column, index) => {
        if (index >= 7 || !visible(column) || !days[index] || !visible(days[index])) return;
        const day = clean(days[index].innerText);
        const label = /^(0?[1-9]|[12]\d|3[01])\s*(周[一二三四五六日天])$/.exec(day);
        if (!label || Number(label[1]) !== dates[index].getUTCDate()
          || label[2].replace('天', '日') !== '周' + '一二三四五六日'[index]) return;
        const monthDay = dates[index].toISOString().slice(5, 10);
        for (const item of find(column, 'li.class_opt.status_video_complete')) {
          if (unavailable(item)) continue;
          const nameNode = unique(item, ':scope > .class_info_wrap .opt_con_wrap .course_name');
          const status = unique(item, ':scope > .class_info_wrap .course_status');
          // The hover detail contains the period even when the tip is collapsed.
          const times = item.querySelector<HTMLElement>('.course_idx');
          if (!nameNode || !status || !times || clean(status.innerText) !== '回放') continue;
          const name = clean(nameNode.innerText);
          const slots = clean(times.textContent ?? '').match(/\b(?:[01]?\d|2[0-3]):[0-5]\d\s*[-–]\s*(?:[01]?\d|2[0-3]):[0-5]\d\b/g);
          if (slots?.length !== 1) continue;
          const time = slots[0].replace(/\s/g, '');
          const [start, end] = time.split(/[-–]/).map((value) => Number(value.replace(':', '')));
          if (end <= start) continue;
          const title = [monthDay.replace('-', '/'), label[2], name, time.split(/[-–]/)[0]].join(' ');
          add('week', nameNode, name, title, [week, day, time], monthDay);
        }
      });
    }
  } else {
    const current = unique(document, '.header-info .course_name');
    const heading = current && (parseHeading(current.title || '') || parseHeading(current.innerText || ''));
    if (!heading) return [];
    for (const item of find(document, '.course-catalogue-wrapper .catalogue-item')) {
      const target = unique(item, 'p.catalogue_name');
      const date = clean(target?.innerText || target?.title || '');
      if (!target || !validPeriod(date)) continue;
      const title = [heading.name, date].join(' ');
      if (unavailable(item)) {
        if (inventory) candidates.push({ target, card: {
          kind: 'catalogue', name: heading.name, title, key: '', unavailable: true,
        } });
        continue;
      }
      add('catalogue', target, heading.name, title, [date]);
    }
  }

  if (pick !== undefined) {
    if (candidates.length !== 1) return [];
    const { target, card } = candidates[0];
    if (!resolveOnly) target.click();
    else {
      // Used only in a muted lookup tab. The site may open the destination
      // after an asynchronous lookup. Do not leave a hook in an active tab.
      const original = window.open;
      const source = location.href;
      return new Promise<Card[]>((resolve, reject) => {
        const finish = (error?: unknown) => {
          clearTimeout(timeout);
          window.removeEventListener('focus', stop);
          window.removeEventListener('pagehide', stop);
          if (window.open === intercept) window.open = original;
          if (error) reject(error);
          else resolve([card]);
        };
        const stop = () => finish();
        const intercept: typeof window.open = function (url, ...rest) {
          if (url && location.href === source) {
            const page = new URL(String(url), source);
            if (page.origin === location.origin && page.pathname === '/livingroom' && !page.username && !page.password) {
              card.resolved = page.href;
              finish();
              return null;
            }
          }
          return original.call(window, url, ...rest);
        };
        const timeout = setTimeout(stop, 3200);
        window.addEventListener('focus', stop, { once: true });
        window.addEventListener('pagehide', stop, { once: true });
        try {
          window.open = intercept;
          target.click();
          if (location.href !== source) finish();
        } catch (error) {
          finish(error);
        }
      });
    }
  }
  return candidates.map(({ card }) => card);
}

// Injected in the isolated world. Only the two carousel arrows are controls.
// Use dates rather than node identity because Vue can reuse the same six nodes.
export function carousel(url: string, direction?: 'left'|'right', expected?: string):
    { signature: string; left: boolean; right: boolean } | null {
  if (location.origin !== 'https://look.tongji.edu.cn' || location.pathname !== '/livingroom'
    || location.href !== url) return null;
  const visible = (node: HTMLElement) => !node.closest('[hidden],[inert],[aria-hidden="true"]')
    && node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
    && node.offsetWidth > 0 && node.offsetHeight > 0;
  const roots = [...document.querySelectorAll<HTMLElement>('.course-catalogue-wrapper > .item-wrapper')].filter(visible);
  if (roots.length !== 1) return null;
  const root = roots[0];
  const dates = [...root.querySelectorAll<HTMLElement>(':scope > .catalogue-item p.catalogue_name')]
    .filter(visible).map((p) => (p.innerText || p.title || '').replace(/\s/g, ''))
    .filter((date) => /^\d{4}-\d\d-\d\d第(?:\d{1,2}(?:[-–—至]\d{1,2})?节|(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)$/.test(date));
  // A placeholder or a malformed title must not disable the entire carousel.
  if (!dates.length) return null;
  const signature = dates.join('|');
  const arrow = (side: 'left' | 'right') => {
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
