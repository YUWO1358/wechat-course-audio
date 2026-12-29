// npm run build && node --test desktop/player.test.mjs
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';

const scratch = fileURLToPath(new URL('../tests/.run/', import.meta.url));
let ui, browser, scan, control, resolveCard;
before(async () => {
  await mkdir(scratch, { recursive: true });
  ui = await mkdtemp(join(scratch, 'desktop-player-'));
  await cp(new URL('ui/player.js', import.meta.url), join(ui, 'player.js'));
  await cp(new URL('ui/directory.js', import.meta.url), join(ui, 'directory.js'));
  await cp(new URL('../dist/', import.meta.url), join(ui, 'lib'), { recursive: true });
  ({ scan, control, resolveCard } = await import(pathToFileURL(join(ui, 'player.js'))));
  browser = await chromium.launch({
    channel: process.platform === 'win32' ? 'msedge' : 'chrome',
    headless: true, args: ['--mute-audio', '--autoplay-policy=no-user-gesture-required'],
  });
});
after(async () => {
  await browser?.close();
  if (ui) await rm(ui, { recursive: true, force: true });
});

// Serve only the selected fixture. No account, microphone or network access.
async function fixture(t, url, html) {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  t.after(() => context.close());
  await context.route('**/*', route => route.request().url() === url
    ? route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html>' + html })
    : route.abort());
  const page = await context.newPage();
  await page.goto(url);
  if (html.includes('data:audio/')) await page.waitForFunction(() => document.querySelector('video,audio').readyState >= 1);
  const cdp = await context.newCDPSession(page);
  const { frameTree } = await cdp.send('Page.getFrameTree');
  const { executionContextId } = await cdp.send('Page.createIsolatedWorld', {
    frameId: frameTree.frame.id, worldName: 'course-desk-test',
  });
  async function run(fn, ...args) {
    const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', {
      contextId: executionContextId, expression: '(' + fn + ')(...' + JSON.stringify(args) + ')',
      awaitPromise: true, returnByValue: true,
    });
    assert.ifError(exceptionDetails && new Error(exceptionDetails.exception?.description || exceptionDetails.text));
    return result.value;
  }
  return { page, run };
}

// Five seconds of silent mono PCM for real HTMLMediaElement play / seek / end.
const rate = 8000;
const wav = Buffer.alloc(44 + 5 * rate * 2);
wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4);
wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(2 * rate, 28);
wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);
const video = '<video controls width="360" height="200" preload="auto" src="data:audio/wav;base64,' + wav.toString('base64') + '"></video>';
const home = 'https://look.tongji.edu.cn/';
const lesson = n => home + 'livingroom?course_id=100&sub_id=' + n + '&tenant_code=222';
const bili = 'https://www.bilibili.com/video/BV1B12345678/';

test('同济首页仅识别直链和静态回放，待打开卡片只响应显式单击', async t => {
  const { page, run } = await fixture(t, home, [
    '<div class="recent-learning"><ul>',
    '<li onclick="window.open(\'' + lesson(1) + '&spm=sample\')"><span title="热工学 2026-10-12第3-4节">热工学</span></li>',
    '<li onclick="document.body.dataset.clicked = 1"><span title="热工学 2026-10-19第3-4节">热工学</span></li>',
    '<li><span title="热工学 2026-10-26第3-4节">热工学</span>无回放</li></ul></div>',
    '<a href="' + lesson(2) + '&ticket=secret">回放</a><a href="/login">登录</a>',
  ].join(''));
  const result = await scan(run);
  assert.equal(result.current, null);
  assert.deepEqual(result.courses, [{ url: lesson(1), title: '热工学 2026-10-12第3-4节' }]);
  assert.equal(result.unresolved.length, 1);
  assert.equal(result.unresolved[0].title, '热工学 2026-10-19第3-4节');
  assert.doesNotMatch(JSON.stringify(result), /secret|spm/);
  assert.equal(await page.getAttribute('body', 'data-clicked'), null);
  await resolveCard(run, result.unresolved[0].key);
  assert.equal(await page.getAttribute('body', 'data-clicked'), '1');
  await page.evaluate(url => history.pushState({}, '', url), lesson(3));
  await assert.rejects(resolveCard(run, result.unresolved[0].key), /重新识别/);
});

test('同济目录保留课名，排除其他教学班与重复链接', async t => {
  const { run } = await fixture(t, lesson(1) + '&utm_source=test', [
    '<div class="header-info"><p class="course_name" title="热工学 2026-10-12第3-4节">热工学</p></div>',
    '<div class="course-catalogue-wrapper">',
    '<div class="catalogue-item"><p class="catalogue_name">2026-10-12第3-4节</p></div>',
    '<a href="' + lesson(2) + '">2026-10-19第3-4节 教师 教室 12345678</a>',
    '<a href="' + lesson(3).replace('course_id=100', 'course_id=101') + '">其他班</a></div>',
  ].join(''));
  const result = await scan(run);
  assert.deepEqual(result.current, { url: lesson(1), title: '热工学 2026-10-12第3-4节' });
  assert.deepEqual(result.courses, [result.current, { url: lesson(2), title: '热工学 2026-10-19第3-4节' }]);
  assert.deepEqual(result.unresolved, []);
});

test('一次识别等待标题和翻页箭头，去除重叠课次，恢复到目录中间，前台不点任何课次', async t => {
  const { page, run } = await fixture(t, lesson(4), [
    '<div class="header-info"></div><div class="course-catalogue-wrapper"><div class="item-wrapper"></div></div>'
  ].join(''));
  await page.evaluate(() => {
    let start = 3;
    document.body.dataset.clicks = '0';
    const root = document.querySelector('.item-wrapper');
    const render = () => {
      root.innerHTML = '';
      for (let i = start; i <= start+2; i++) {
        const el = document.createElement('div');
        el.className = 'catalogue-item';
        el.dataset.subId = String(i);
        el.onclick = () => document.body.dataset.clicks++;
        el.innerHTML = '<p class="catalogue_name">2026-10-0' + i + '第1-2节</p>' + (i===7 ? '无回放' : '');
        root.append(el);
      }
      setTimeout(() => {
        for (const side of ['left','right']) {
          const d = side === 'left' ? -2 : 2;
          if (start+d < 1 || start+d > 5) continue;
          const arrow = document.createElement('span');
          arrow.className = 'scroll_btn ' + side + '_btn';
          arrow.textContent = side;
          arrow.onclick = () => { start += d; setTimeout(render, 80); };
          root.append(arrow);
        }
      }, 140);
    };
    render();
    setTimeout(() => { document.querySelector('.header-info').innerHTML =
      '<span class="course_name">工程热力学与传热学 2026-10-04第1-2节</span>'; }, 350);
  });
  const result = await scan(run, {});
  assert.deepEqual(result.courses.map(item => item.url).sort(), [1,2,3,4,5,6].map(lesson));
  assert.deepEqual(result.unresolved, []);
  assert.match(result.hint, /跳过 1/);
  assert.ok(result.courses.every(item => item.title.startsWith('工程热力学与传热学 ')));
  assert.equal(await page.locator('.catalogue_name').first().textContent(), '2026-10-03第1-2节');
  assert.equal(await page.locator('body').getAttribute('data-clicks'), '0');
});

test('同济混合目录中无回放、时间式课次和未知占位不会阻断下一屏', async t => {
  const { page, run } = await fixture(t, lesson(12), '<div class="header-info"><p class="course_name">测试课 2026-12-16第1-2节</p></div>' +
    '<div class="course-catalogue-wrapper"><div class="item-wrapper"></div></div>');
  await page.evaluate(() => {
    const root = document.querySelector('.item-wrapper');
    const screens = [
      ['09-16第1-2节','09-23第1-2节','09-30第1-2节','10-07第1-2节','10-10第08:00:04','10-14第1-2节','10-16第88:77:00'],
      ['10-21第1-2节','10-28第1-2节','11-04第1-2节','11-11第1-2节','12-16第1-2节']
    ];
    function render(n) {
      const other = n ? 'left' : 'right';
      root.innerHTML = screens[n].map((title, i) => '<div data-sub_id="' + (1+i+7*n) +
        '" class="catalogue-item"><p class="catalogue_name">2026-' + title + '</p>' +
        (title.startsWith('10-07') ? '无回放' : '') + '</div>').join('') +
        '<span class="scroll_btn ' + other + '_btn">翻页</span>';
      root.querySelector('span').onclick = () => render(1-n);
    }
    render(0);
  });
  const result = await scan(run, {});
  assert.equal(result.courses.length,10);
  assert.equal(result.unresolved.length,0);
  assert.equal(result.courses.find(item=>item.url === lesson(5)).title, '测试课 2026-10-10第08:00:04');
  assert.ok(result.courses.some(item => item.url === lesson(10)));
  assert.ok(!result.courses.some(item => [lesson(4),lesson(7)].includes(item.url)));
  assert.match(result.hint,/跳过 1/);
  assert.equal(await page.locator('.catalogue_name').first().textContent(),'2026-09-16第1-2节');
});

test('只在独立目录核对未确认项，复用同班地址，拒绝异班、同址错配和失效回调', async t => {
  const html = '<div class="header-info"><p class="course_name">热工学 2026-10-01第1-2节</p></div>' +
    '<div class="course-catalogue-wrapper">' + [1,2,3,4,5].map(n =>
      '<div class="catalogue-item"><p class="catalogue_name">2026-10-0' + n + '第1-2节</p></div>').join('') + '</div>';
  const { run } = await fixture(t, lesson(1), html);
  let calls = 0;
  const result = await scan(run, {
    library: [{ title: '热工学 2026-10-02第1-2节', url: lesson(2) },
      { title: '热工学 2026-10-03第1-2节', url: lesson(3).replace('100','101') }],
    lookup: async (source, visit) => {
      assert.equal(source, lesson(1));
      await visit(run, async key => {
        calls++;
        if (key.includes('10-03')) return lesson(3).replace('100','101');
        if (key.includes('10-04')) return lesson(1);
        if (key.includes('10-05')) return lesson(5) + '&utm_source=private';
      });
    }
  });
  assert.equal(calls, 3);
  assert.deepEqual(result.courses.map(item => item.url), [1,2,5].map(lesson));
  assert.equal(result.unresolved.length, 2);
  assert.doesNotMatch(JSON.stringify(result), /private|101&/);
});

test('从首页一次补齐个人课程的其他回放，每个教学班只查一次，推荐区不自动展开', async t => {
  const homePage = await fixture(t, home, '<div class="recent-learning"><ul>' + [1,2].map(n =>
    '<li data-course-id="100" data-sub-id="' + n + '" data-tenant-code="222"><span title="热工学 2026-10-0'
    + n + '第1-2节">热工学</span></li>').join('') +
    '</ul></div><a href="' + lesson(11).replace('100&', '101&') + '">推荐的课程</a>');
  const detail = await fixture(t, lesson(1), '<div class="header-info"><p class="course_name">热工学 2026-10-01第1-2节</p></div>' +
    '<div class="course-catalogue-wrapper">' + [1,2,3,4].map(n =>
      '<div class="catalogue-item"><p class="catalogue_name">2026-10-0' + n + '第1-2节</p></div>').join('') + '</div>');
  const requests = [];
  const result = await scan(homePage.run, {
    expand: true,
    lookup: async (source, visit) => {
      requests.push(source);
      await visit(detail.run, async key => lesson(Number(/-0(\d)第/.exec(key)[1])));
    }
  });
  assert.equal(homePage.page.url(), home);
  assert.deepEqual(requests, [lesson(1)]);
  assert.equal(result.unresolved.length, 0);
  assert.equal(result.hint, '');
  assert.deepEqual(result.courses.filter(item => item.title.startsWith('热工学')).map(item => item.url),
    [1,2,3,4].map(lesson));
});

test('等待同济课程时取消，不再翻页或提交迟到结果', async t => {
  const { run } = await fixture(t, lesson(1), '<div>加载中</div>');
  const abort = new AbortController();
  const pending = scan(run, { signal: abort.signal });
  setTimeout(() => abort.abort(), 140);
  await assert.rejects(pending, { name: 'AbortError' });
});

test('同济意外暂停可恢复，用户点击暂停后不自动恢复，切换课程后拒绝操作', async t => {
  const url = lesson(1);
  const { page, run } = await fixture(t, url, video + '<button id="pause" onclick="document.querySelector(&quot;video&quot;).pause()">暂停</button>');
  await control(run, 'prepare', { url, seconds: 0 });
  await control(run, 'play', { url });
  await page.evaluate(() => document.querySelector('video').pause());
  const automatic = await control(run, 'status', { url });
  assert.equal(automatic.manualPause, false);
  assert.equal((await control(run, 'recover', { url, seconds: automatic.seconds })).paused, false);
  await page.click('#pause');
  await page.waitForFunction(() => document.querySelector('video').paused);
  const manual = await control(run, 'status', { url });
  assert.equal(manual.manualPause, true);
  assert.equal((await control(run, 'recover', { url, seconds: manual.seconds })).paused, true);
  await page.evaluate(href => history.pushState({}, '', href), lesson(2));
  await assert.rejects(control(run, 'recover', { url, seconds: manual.seconds }), /已变更/);
});

test('页面抢先拦截暂停事件时，恢复操作仍尊重刚发生的真实点击', async t => {
  const url = lesson(1);
  const { page, run } = await fixture(t, url, video + '<button id="pause" onclick="document.querySelector(&quot;video&quot;).pause()">暂停</button>');
  // Neither status nor recovery may depend on the browser having delivered
  // its asynchronous pause notification to the isolated world.
  await page.evaluate(() => window.addEventListener('pause', e => e.stopImmediatePropagation(), true));
  await control(run, 'prepare', { url, seconds: 0 });
  await control(run, 'play', { url });
  await page.click('#pause');
  assert.equal(await page.evaluate(() => document.querySelector('video').paused), true);
  const result = await control(run, 'recover', { url, seconds: 0 });
  assert.equal(result.manualPause, true);
  assert.equal(result.paused, true);
  assert.equal((await control(run, 'status', { url })).manualPause, true);
});

test('同济外层播放器为空时选中同源内嵌视频，切换课次后禁止串录', async t => {
  const url = lesson(1);
  const { page, run } = await fixture(t, url, '<video id="cmc_player_video" preload="none"></video><iframe></iframe>');
  await page.evaluate(html => { document.querySelector('iframe').contentDocument.body.innerHTML = html; }, video);
  await page.waitForFunction(() => document.querySelector('iframe').contentDocument.querySelector('video').readyState >= 1);
  const state = await control(run, 'prepare', { url, seconds: 2 });
  assert.equal(state.seconds, 2);
  assert.equal(state.paused, true);
  await page.evaluate(href => history.pushState({}, '', href), url + '&utm_source=test');
  assert.equal((await control(run, 'seek', { url, seconds: 0 })).seconds, 0);
  await page.evaluate(href => history.pushState({}, '', href), lesson(2));
  await assert.rejects(control(run, 'play', { url }), /已变更/);
  await assert.rejects(control(run, 'play', { url: lesson(2) }), /已变更/);
  assert.equal(await page.evaluate(() => document.querySelector('iframe').contentDocument.querySelector('video').paused), true);
});

test('简体中文视频页可识别当前正片，右侧合集 6/6 不变成第六 P，移除跟踪参数后仍能播放', async t => {
  const localized = bili.replace('/video/', '/zh-Hans/video/') + '?trackid=web_pegasus_0.router-web-pegasus-example';
  const { page, run } = await fixture(t, localized, [
    '<title>样例_哔哩哔哩_bilibili</title><h1 class="video-title">公开课程示例</h1>',
    '<div class="bpx-player-video-wrap">' + video + '</div>',
    '<div class="video-pod"><div class="video-pod__header"><span class="amt">（6/6）</span></div>',
    '<div class="video-pod__list">',
    ...Array.from({ length: 5 }, (_, i) => '<a class="video-pod__item" href="/zh-Hans/video/av' + (500+i) + '/">其他视频</a>'),
    '<div class="video-pod__item active">公开课程示例</div></div></div>',
  ].join(''));
  const result = await scan(run);
  assert.deepEqual(result.current, { url: bili, title: '公开课程示例' });
  assert.deepEqual(result.courses, [result.current]);
  assert.equal(result.collection, null);
  assert.match(result.hint, /合集/);
  assert.equal((await control(run, 'prepare', { url: bili, seconds: 1 })).paused, true);
  await page.evaluate(href => history.replaceState({}, '', href), bili);
  assert.equal((await control(run, 'play', { url: bili })).paused, false);
  assert.equal((await control(run, 'pause', { url: bili })).paused, true);
  await page.evaluate(href => history.replaceState({}, '', href), localized.replace('5678', '5679'));
  await assert.rejects(control(run, 'play', { url: bili }), /已变更/);
});

test('B 站可见合集按目录顺序给出完整 BV 列表，默认仍只识别当前视频', async t => {
  const base = 'https://www.bilibili.com/video/';
  const ids = [8, 2, 7, 6, 4, 1].map(i => 'BV1B1234567' + i);
  const current = base.replace('/video/', '/zh-Hans/video/') + ids.at(-1) + '/?trackid=demo';
  const { page, run } = await fixture(t, current, [
    '<h1 class="video-title">第6条</h1>',
    '<div class="video-pod"><div class="video-pod__header"><div class="title">热工学入门<span class="amt">（6/6）</span></div></div>',
    '<div class="video-pod__list section">',
    ...ids.map((id, i) => '<div class="video-pod__item" data-key="' + id + '"><div class="single-p"><div class="title-txt">第' + (i+1) + '条</div></div></div>'),
    '</div></div><div class="recommend-list"><a href="/video/BV1B12345670/">推荐</a></div>',
  ].join(''));
  const result = await scan(run);
  assert.deepEqual(result.courses, [{ url: base + ids[5] + '/', title: '第6条' }]);
  assert.deepEqual(result.collection, {
    name: '热工学入门',
    videos: ids.map((id, i) => ({ url: base + id + '/', title: '第' + (i + 1) + '条' })),
  });
  const original = await page.locator('body').innerHTML();
  for (const defect of ['missing','duplicate','number','hidden','other','multipart','counter','private','ambiguous','incomplete']) {
    await page.evaluate(({ original, defect }) => {
      document.body.innerHTML = original;
      const items = [...document.querySelectorAll('.video-pod__item')];
      if (defect === 'missing') items[1].remove();
      if (defect === 'duplicate') items[0].dataset.key = items[1].dataset.key;
      if (defect === 'number') items[1].dataset.key = '123456';
      if (defect === 'hidden') items[1].style.display = 'none';
      if (defect === 'other') items.at(-1).dataset.key = 'BV1B12345679';
      if (defect === 'multipart') items[0].firstElementChild.className = 'multi-p';
      if (defect === 'counter') document.querySelector('.amt').textContent = '(1/6)';
      if (defect === 'private') items[1].querySelector('.title-txt').textContent = 'https://example.org/?ticket=hidden';
      if (defect === 'ambiguous') document.body.append(document.querySelector('.video-pod').cloneNode(true));
      if (defect === 'incomplete') items[1].querySelector('.title-txt').textContent = '';
    }, { original, defect });
    const partial = await scan(run);
    assert.equal(partial.collection, null, defect);
    assert.deepEqual(partial.courses, result.courses, defect);
  }
});

test('B 站识别中切换语言保留结果，切换分 P 则放弃旧结果', async t => {
  const localized = bili.replace('/video/', '/zh-Hans/video/');
  const { page, run } = await fixture(t, localized, '<h1 class="video-title">示例</h1>');
  const scanAndReplace = href => scan(async (fn, ...args) => {
    const result = await run(fn, ...args);
    if (fn.name === 'scanBiliParts') await page.evaluate(url => history.replaceState({}, '', url), href);
    return result;
  });
  assert.deepEqual((await scanAndReplace(bili)).courses, [{ title: '示例', url: bili }]);
  await assert.rejects(scanAndReplace(localized + '?p=2'), /已切换/);
});

test('B 站语言版首页和冲突的分 P 返回明确提示，不导入视频', async t => {
  const { page, run } = await fixture(t, 'https://www.bilibili.com/zh-Hans/', '<title>首页</title>');
  assert.match((await scan(run)).hint, /具体视频/);
  await page.evaluate(url => history.pushState({}, '', url), bili.replace('/video/', '/zh-Hans/video/') + '?p=1&p=2');
  const invalid = await scan(run);
  assert.deepEqual(invalid.courses, []);
  assert.match(invalid.hint, /编号或分 P/);
});

test('新版 B 站按分 P 排序，定位、暂停、播放并拒绝切换后的播放器', async t => {
  const url = bili + '?p=2';
  const { page, run } = await fixture(t, url.replace('/video/', '/zh-Hans/video/') + '&spm_id_from=test', [
    '<div class="bpx-player-video-wrap">' + video + '</div>',
    '<div class="video-pod"><div class="video-pod__header"><span class="amt">（2/2）</span></div>',
    '<div class="video-pod__list multip">',
    '<div class="video-pod__item" data-key="93"><span class="title-txt">第一讲</span></div>',
    '<div class="video-pod__item active" data-key="72"><span class="title-txt">第二讲</span></div></div></div>',
  ].join(''));
  const result = await scan(run);
  assert.deepEqual(result.courses, [{ url: bili, title: 'P1 · 第一讲' }, { url, title: 'P2 · 第二讲' }]);
  assert.deepEqual(result.current, result.courses[1]);
  await page.evaluate(() => document.querySelector('video').play());
  const start = await control(run, 'prepare', { url, seconds: 1.25 });
  assert.equal(start.paused, true);
  assert.equal(start.duration, 5);
  assert.ok(Math.abs(start.seconds - 1.25) < 0.15);
  assert.equal((await control(run, 'play', { url })).paused, false);
  assert.equal((await control(run, 'pause', { url })).paused, true);
  await assert.rejects(control(run, 'seek', { url, seconds: 10 }), /定位/);
  await page.evaluate(() => { document.querySelector('.amt').textContent = '（1/2）'; });
  await assert.rejects(control(run, 'status', { url }), /切换分 P/);
  await page.evaluate(() => { document.querySelector('.amt').textContent = '（2/2）'; });
  await control(run, 'seek', { url, seconds: 4.75 });
  await control(run, 'play', { url });
  await page.waitForFunction(() => document.querySelector('video').ended);
  assert.equal((await control(run, 'status', { url })).ended, true);
  await page.evaluate(href => {
    document.querySelector('.amt').textContent = '（1/2）';
    history.pushState({}, '', href);
  }, bili);
  await assert.rejects(control(run, 'play', { url }), /已变更/);
  await assert.rejects(control(run, 'prepare', { url: bili }), /切换分 P/);
});

test('录音准备和整理摘要期间阻止网页自行恢复，释放后允许自主播放', async t => {
  const url = lesson(1);
  const { page, run } = await fixture(t, url, video);
  await page.evaluate(() => { document.querySelector('video').loop = true; });
  const tryAutoplay = () => page.evaluate(async () => {
    const media = document.querySelector('video');
    await media.play().catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 100));
    return media.paused;
  });
  await control(run, 'prepare', { url, seconds: 1 });
  assert.equal(await tryAutoplay(), true);
  assert.equal((await control(run, 'play', { url })).paused, false);
  await page.evaluate(() => {
    const media = document.querySelector('video');
    media.dataset.restarts = '0';
    media.addEventListener('pause', () => {
      if (++media.dataset.restarts < 5) media.play().catch(() => {});
    });
  });
  await control(run, 'pause', { url });
  await page.waitForTimeout(100);
  assert.ok(await page.evaluate(() => Number(document.querySelector('video').dataset.restarts) <= 1));
  assert.equal(await tryAutoplay(), true);
  await control(run, 'seek', { url, seconds: 2 });
  assert.equal(await tryAutoplay(), true);
  await control(run, 'release', { url });
  assert.equal(await page.evaluate(() => document.querySelector('video').loop), true);
  assert.equal(await tryAutoplay(), false);
  await assert.rejects(control(run, 'pause', { url }), /已变更/);
});

test('原生 ended 在站点自动下一 P 之前锁定，后续换页也只报告原分 P 的结束', async t => {
  const url = bili;
  const { page, run } = await fixture(t, url, '<div class="bpx-player-video-wrap">' + video + '</div>');
  await page.evaluate(() => {
    const media = document.querySelector('video');
    media.loop = true;
    const advance = event => {
      if (!event.isTrusted || !media.ended) return;
      history.pushState({}, '', '?p=2');
      media.play();
    };
    media.addEventListener('timeupdate', advance);
    media.addEventListener('ended', advance);
  });
  await control(run, 'prepare', { url, seconds: 1 });
  await control(run, 'play', { url });
  await page.evaluate(() => document.querySelector('video').dispatchEvent(new Event('ended')));
  assert.equal((await control(run, 'status', { url })).ended, false);
  await control(run, 'seek', { url, seconds: 4.7 });
  await control(run, 'play', { url });
  await page.waitForFunction(() => document.querySelector('video').ended, null, { timeout: 3000 });
  await page.waitForTimeout(100);
  assert.equal(page.url(), url);
  await page.evaluate(() => {
    history.pushState({}, '', '?p=2');
    document.querySelector('video').remove();
  });
  const last = await control(run, 'status', { url });
  assert.equal(last.ended, true);
  assert.equal(last.url, url);
  assert.equal(last.seconds, last.duration);
  await assert.rejects(control(run, 'status', { url: bili + '?p=2' }), /已变更/);
  await control(run, 'release', { url });
  await assert.rejects(control(run, 'status', { url }), /已变更/);
});

test('旧版 B 站仅收录同一视频的分 P，不收推荐、时间标记和重复链接', async t => {
  const { run } = await fixture(t, bili.replace('/video/', '/zh-Hant/video/'),
    '<div id="multi_page"><a href="' + bili + '?p=2">乙</a><a href="?p=1">甲</a>'
    + '<a href="' + bili.replace('/video/', '/not-a-locale/video/') + '?p=3">错误地址</a>'
    + '<a href="?p=2&amp;t=9">片段</a><a href="/video/av456/">推荐</a></div>');
  assert.deepEqual((await scan(run)).courses, [
    { url: bili, title: 'P1 · 甲' }, { url: bili + '?p=2', title: 'P2 · 乙' },
  ]);
});

test('YouTube 去跟踪，保留网页静音设置，拒绝广告及替换音源', async t => {
  const url = 'https://www.youtube.com/watch?v=ABCDEFGHIJK';
  const { page, run } = await fixture(t, url + '&t=5&list=private',
    '<title>控制原理 - YouTube</title><div class="html5-video-player ad-showing">'
      + video.replace('<video ', '<video class="html5-main-video" ') + '</div>');
  assert.deepEqual((await scan(run)).current, { url, title: '控制原理' });
  await assert.rejects(control(run, 'prepare', { url }), /广告/);
  await page.evaluate(() => {
    document.querySelector('.html5-video-player').classList.remove('ad-showing');
    document.querySelector('video').muted = true;
  });
  await assert.rejects(control(run, 'prepare', { url }), /静音/);
  assert.equal(await page.evaluate(() => document.querySelector('video').muted), true);
  await page.evaluate(() => { document.querySelector('video').muted = false; });
  await control(run, 'prepare', { url });
  await page.evaluate(() => {
    const media = document.querySelector('video');
    media.replaceWith(media.cloneNode(true));
  });
  await assert.rejects(control(run, 'play', { url }), /已变更/);
});
