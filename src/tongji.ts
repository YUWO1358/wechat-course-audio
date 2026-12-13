// Injected with chrome.scripting.executeScript. Keep every dependency inside the function.
export function tongjiCards(pick?: string, resolveOnly = false): {
  title: string; key: string; kind: 'recent' | 'week' | 'catalogue'; name: string;
  resolved?: string;
}[] {
  if (location.origin !== 'https://look.tongji.edu.cn' || !['/', '/livingroom'].includes(location.pathname)) return [];
  if (pick !== undefined && (typeof pick !== 'string' || !pick)) return [];

  type Card = ReturnType<typeof tongjiCards>[number];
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
  const unavailable = (item: HTMLElement) => /无回放|没有回放/.test(item.innerText.replace(/\s/g, ''));
  const period = /^(\d{4}-\d{2}-\d{2})\s*第\s*(\d{1,2})(?:\s*[-–至]\s*(\d{1,2}))?\s*节$/;
  function validPeriod(value: string): boolean {
    const parts = period.exec(value);
    if (!parts || !Number(parts[2]) || (parts[3] && Number(parts[3]) < Number(parts[2]))) return false;
    const date = new Date(parts[1]);
    return Number.isFinite(date.getTime()) && date.toISOString().startsWith(parts[1]);
  }
  function parseHeading(value: string) {
    const title = clean(value);
    const match = /^(.+?)\s+(\d{4}-\d{2}-\d{2}.*)$/.exec(title);
    if (!match || !validPeriod(match[2])) return;
    return { name: match[1], title };
  }
  function add(kind: Card['kind'], target: HTMLElement, name: string, title: string, ...identity: string[]) {
    if (!name || /登录|登出|退出|导出|下载|课件|推荐|无回放/.test(name)) return;
    if (target.closest('a,button,input,select,textarea,[download],[role="button"],[role="link"],[aria-disabled="true"]')) return;
    const key = JSON.stringify([kind, name, ...identity]);
    if (pick === undefined || pick === key) candidates.push({ card: { kind, name, title, key }, target });
  }

  if (location.pathname === '/') {
    for (const item of find(document, '.recent-learning li')) {
      if (unavailable(item)) continue;
      const titles = find(item, 'span[title]').filter((span) => parseHeading(span.title));
      if (titles.length !== 1) continue;
      const span = titles[0];
      const heading = parseHeading(span.title);
      if (heading) add('recent', span, heading.name, heading.title, heading.title);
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
          add('week', nameNode, name, [label[2], time.split(/[-–]/)[0], name].join(' '), week, day, time);
        }
      });
    }
  } else {
    const current = unique(document, '.header-info .course_name[title]');
    const heading = current && parseHeading(current.title);
    if (!heading) return [];
    for (const item of find(document, '.course-catalogue-wrapper .catalogue-item')) {
      if (unavailable(item)) continue;
      const target = unique(item, 'p.catalogue_name');
      const date = clean(target?.innerText ?? '');
      if (target && validPeriod(date)) add('catalogue', target, heading.name, [heading.name, date].join(' '), date);
    }
  }

  if (pick !== undefined) {
    if (candidates.length !== 1) return [];
    const { target, card } = candidates[0];
    if (!resolveOnly) target.click();
    else {
      // The site normally opens the replay in a separate tab, which would lack
      // tabCapture authorization. Retain only its public livingroom destination
      // during this one synchronous click. Restore window.open even on error.
      const open = window.open;
      try {
        window.open = function (url, ...rest) {
          if (url) {
            const page = new URL(String(url), location.href);
            if (page.origin === location.origin && page.pathname === '/livingroom') {
              card.resolved = page.href;
              return null;
            }
          }
          return open.call(window, url, ...rest);
        };
        target.click();
      } finally {
        window.open = open;
      }
    }
  }
  return candidates.map(({ card }) => card);
}
