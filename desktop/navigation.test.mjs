// Exercise the shipped UI against a deliberately slow host. No network or personal profile.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { fileURLToPath } from 'node:url';
import { prompts } from './ui/prompts.js';

let browser;
before(async () => {
  browser = await chromium.launch({
    headless: true, channel: process.platform === 'win32' ? 'msedge' : 'chrome',
    args: ['--mute-audio']
  });
});
after(async () => { await browser?.close(); });

const school = 'https://look.tongji.edu.cn/';
const bili = 'https://www.bilibili.com/';
const youtube = 'https://www.youtube.com/';
const site = url => '.platforms button[data-url="' + url + '"]';

async function setup(t, { width = 1280, height = 780, courses = [], vault = false } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, serviceWorkers: 'block' });
  t.after(() => context.close());
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== 'https://desk.example' || !/^\/(?:lib\/)?[\w.-]+\.(?:html|js|css|svg)$/.test(url.pathname)) {
      return route.abort();
    }
    const relative = url.pathname.startsWith('/lib/') ? '../dist/' + url.pathname.slice(5) : 'ui' + url.pathname;
    return route.fulfill({ path: fileURLToPath(new URL(relative, import.meta.url)) });
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.addInitScript(({rows,vault}) => {
    if (localStorage.getItem('courses') === null) localStorage.setItem('courses', JSON.stringify(rows));
    const calls = [];
    let dispatch;
    const send = data => dispatch({ data });
    const reply = (request, value = null, error) => send({ id: request.id, value, error });
    window.chrome.webview = {
      addEventListener(event, handler) { if (event === 'message') dispatch = handler; },
      postMessage(message) {
        calls.push(message);
        if (['navigate', 'nav', 'run'].includes(message.action)) return;
        let value = message.action === 'init' ? { test: false, folder: vault ? '模拟课程库' : '' } : null;
        if (vault && message.action === 'studyInventory') {
          const first = message.lessons[0].lessonId;
          value = { clips: [{lessonId:first,valid:true,from:0,to:120,hasSummary:true,hasTranscript:true,legacy:true}],
            issues:[], unmatched:0,
            files:[{group:'微信草稿',name:'本节摘要.md',id:'a'.repeat(32),modified:'2026-10-01T00:00:00Z'}] };
        }
        if (vault && message.action === 'deviceState') value = 'ready';
        if (vault && message.action === 'readStudy') value = '例题 1\n<img src=x onerror=alert(1)>';
        queueMicrotask(() => reply(message, value));
      }
    };
    window.fixture = { calls, send, reply, loads: () => calls.filter(m => m.action === 'navigate' || m.action === 'nav') };
  }, {rows:courses,vault});
  await page.goto('https://desk.example/index.html');
  await page.waitForFunction(() => window.fixture.calls.some(m => m.action === 'init'));
  page.setDefaultTimeout(3000);
  return page;
}
const loads = page => page.evaluate(() => window.fixture.loads());
const click = (page, selector) => page.locator(selector).click();

test('课程库按音频选课、调整顺序，阅读页只显示文本，开关保留且不触发采集', async t => {
  const courses = [1,2,3].map(i => ({ url:school+'livingroom?course_id=12&sub_id='+i+'&tenant_code=1',
    group:'机械制造技术基础',title:'机械制造技术基础 2026-09-0'+i+'第5-8节',updated:i,duration:120,seconds:120,done:true }));
  const page = await setup(t,{courses,vault:true,width:960,height:610});
  await click(page,'#coursesPage');
  await click(page,'.courseName');
  await page.locator('#startStudy').waitFor({state:'visible'});
  assert.equal(await page.locator('.studyLesson input:checked').count(),2);
  assert.equal(await page.locator('.studyLesson input').first().isDisabled(),true);
  assert.match(await page.locator('#learning').innerText(),/替换剪贴板/);
  assert.match(await page.locator('#learning').innerText(),/1 \/ 3/);
  await page.getByRole('button',{name:'反向排序'}).click();
  assert.match(await page.locator('.studyLesson').first().innerText(),/09-03/);
  await page.locator('.studyLesson input').first().click();
  assert.match(await page.locator('#learning').innerText(),/选择 1 \/ 2/);
  await click(page,'#chooseMissing');
  assert.equal(await page.locator('.studyLesson input:checked').count(),2);
  for (const [width,height,theme] of [[820,600,'light'],[1320,800,'dark']]) {
    await page.setViewportSize({width,height});
    await page.emulateMedia({colorScheme:theme});
    assert.ok(await page.locator('#stage').evaluate(e=>e.scrollWidth<=e.clientWidth+1));
    if (process.env.COURSEDESK_UI_SHOTS==='1') await page.screenshot({path:'tests/.run/preview12-'+theme+'.png',animations:'disabled'});
  }
  await click(page,'#tasksPage');
  assert.match(await page.locator('#learning').innerText(),/没有录制任务/);
  await click(page,'#open');
  await click(page,'.noteFile');
  assert.match(await page.locator('.studyReader pre').innerText(),/img src/);
  assert.equal(await page.locator('.studyReader img').count(),0);
  await click(page,'#settings');
  assert.equal(await page.locator('#copyOriginal').isChecked(),true);
  await click(page,'#copyOriginal');
  assert.equal(await page.evaluate(()=>localStorage.getItem('copyOriginal')),'off');
  await page.reload();
  await click(page,'#coursesPage');
  await click(page,'.courseName');
  await page.locator('#startStudy').waitFor({state:'visible'});
  assert.match(await page.locator('#learning').innerText(),/关闭微信原文导出/);
  assert.equal(await page.evaluate(()=>window.fixture.calls.some(m=>['audioOpen','route','start','finish'].includes(m.action))),false);
});

test('慢页面未响应时回到首页再选其他平台，第二次请求应立即发出', async t => {
  const page = await setup(t);
  await click(page, site(school));
  await page.waitForFunction(() => window.fixture.loads().length === 1);
  await click(page, '#home');
  await click(page, site(bili));
  await page.waitForTimeout(150);
  const sent = await loads(page);
  assert.deepEqual(sent.map(m => m.url), [school, bili], await page.locator('#notice').innerText());
});

const switchTo = url => '#switcher button[data-url="' + url + '"]';
test('独立录制中任务卡和底部进度同步，不必离开任务页再返回', async t => {
  const url=school+'livingroom?course_id=12&sub_id=1&tenant_code=1';
  const courses=[{url,group:'课堂样例',title:'课堂样例 2026-09-01第5-8节',duration:120,seconds:0}];
  const page=await setup(t,{courses,vault:true});
  await page.evaluate(url=>{
    const web=window.chrome.webview,post=web.postMessage;
    let elapsed=0;
    web.postMessage=message=>{
      const {reply}=window.fixture;
      const send=value=>queueMicrotask(()=>reply(message,value));
      if(message.action==='speechStatus')return send({installed:true});
      if(message.action==='studyInventory')return send({clips:[],issues:[],unmatched:0,files:[]});
      if(message.action==='audioRun'){
        if(message.script.length<90&&message.script.includes('location.href'))return send(url);
        if(/function (locatePlayers|attach)\(/.test(message.script))return send('ready');
        return send({seconds:elapsed,duration:120,rate:1,paused:false,ended:false});
      }
      if(message.action==='pulse'&&message.ms===800){
        if(elapsed>=7)return;
        elapsed=7;
        return send(true);
      }
      if(message.action==='audioDrain')return send({audioId:'a'.repeat(32),seconds:elapsed,heard:true});
      post(message);
    };
  },url);
  await click(page,'#openHub');
  await click(page,'#closeHub');
  await click(page,'#coursesPage');
  await click(page,'.courseName');
  await page.locator('#studyMode').selectOption('local');
  await click(page,'#startStudy');
  await page.waitForFunction(()=>window.fixture.loads().length>0);
  const [first]=await loads(page);
  await event(page,first,'ready');
  await page.waitForFunction(()=>document.querySelector('#detail').innerText.includes('00:00:07'),null,{timeout:5000});
  assert.match(await page.locator('#learning').innerText(),/00:00:07 \/ 00:02:00.*00:01:53/);
  assert.ok((await page.getByLabel('整组任务进度').evaluate(e=>e.value))>0);
});

test('新装与无效连接偏好沿用系统网络，安装问题可以单独打开不带私人配置的提示词', async t => {
  const page = await setup(t);
  for (const value of [null,'unexpected']) {
    if (value) {
      await page.evaluate(pref => localStorage.setItem('networkMode',pref),value);
      await page.reload();
    }
    await click(page, site(school));
    const [first] = await loads(page);
    assert.equal(first.mode,'system');
    assert.equal(await page.locator('#networkMode').inputValue(),'system');
    await event(page,first,'loading',{canSwitch:true,route:'system'});
    await event(page,first,'error',{transport:true,error:'连接超时'});
    assert.equal((await loads(page)).length,1);
  }
  await page.reload();
  await click(page,'#openHub');
  assert.doesNotMatch(await page.locator('#hub-start').innerText(),/VPN/i);
  await click(page,'#tab-help');
  await click(page,'#hub-help [data-prompt="vpn"]');
  assert.equal(await page.locator('#promptTask').inputValue(),'vpn');
  assert.match(await page.locator('#promptText').inputValue(),/跟随系统[\s\S]+自动切换[\s\S]+仅普通网卡直连/);
  assert.equal(await page.locator('#hub-prompts input:visible').count(),1);
  assert.equal(await page.locator('#networkMode').inputValue(),'system');
});

test('手选自动切换后只在连接失败时换线一次，旧连接的回调不能改写最后结果', async t => {
  const page = await setup(t);
  await page.locator('#networkMode').selectOption('auto',{force:true});
  await page.reload();
  await click(page, site(school));
  const [first] = await loads(page);
  assert.equal(first.mode, 'auto');
  await event(page, first, 'loading', { canSwitch: true, route: 'campus' });
  await event(page, first, 'error', { transport: true, error: '连接失败' });
  const [, next] = await loads(page);
  assert.ok(next.ticket > first.ticket);
  assert.equal(next.url, first.url);
  assert.equal(next.retry, 'system');
  await event(page, first, 'ready', { title: '过时页面' });
  await event(page, next, 'loading', { canSwitch: true, route: 'system' });
  await event(page, next, 'error', { transport: true, error: '第二次失败' });
  assert.equal((await loads(page)).length, 2);
  assert.match(await page.locator('#webMessage').innerText(), /第二次失败/);
});

test('连接模式固定、已跳转登录、网站拒绝或其他网站均不切换线路', async t => {
  const page = await setup(t);
  for (const [mode, url, dest, transport] of [
    ['campus', school, school, true], ['system', school, school, true],
    ['auto', school, 'https://auth.example/login', true], ['auto', school, school, false],
    ['auto', bili, bili, true], ['auto', youtube, youtube, true]
  ]) {
    await page.evaluate(value => localStorage.setItem('networkMode', value), mode);
    await page.reload();
    await click(page, site(url));
    const [first] = await loads(page);
    assert.equal(first.mode, mode);
    await event(page, first, 'loading', { url: dest, canSwitch: true, route: 'campus' });
    await event(page, first, 'error', { transport, error: '模拟失败' });
    assert.equal((await loads(page)).length, 1, mode + ' ' + dest);
  }
});

test('双路仅两节同济课可选，取消确认不会启动微信或采集', async t => {
  const courses = [1, 2].map(i => ({
    url: school + 'livingroom?course_id=11&sub_id=' + i + '&tenant_code=1',
    title: '同济课程 2026-09-0' + i + '第5-8节', group: '同济课程', updated: i
  }));
  const page = await setup(t, { courses, width: 820, height: 600 });
  const rows = page.locator('.lesson input');
  await rows.first().click();
  assert.equal(await page.locator('#dual').isVisible(), false);
  await rows.nth(1).click();
  await click(page, '#dual');
  assert.match(await page.locator('#dualConfirm').innerText(), /不调用微信/);
  await click(page, '#dualCancel');
  assert.equal(await page.locator('#dualConfirm').isVisible(), false);
  assert.equal(await page.evaluate(() => window.fixture.calls.some(m => ['audioOpen','route','start'].includes(m.action))), false);
});

test('微信音频备份默认关闭，显式启用后保留选择，切换选项不触发设备', async t => {
  const page = await setup(t);
  await click(page, '#settings');
  assert.equal(await page.locator('#archiveAudio').isChecked(), false);
  await click(page, '#archiveAudio');
  assert.equal(await page.evaluate(() => localStorage.getItem('archiveAudio')), 'on');
  await page.reload();
  await click(page, '#settings');
  assert.equal(await page.locator('#archiveAudio').isChecked(), true);
  await click(page, '#archiveAudio');
  assert.equal(await page.evaluate(() => localStorage.getItem('archiveAudio')), 'off');
  assert.equal(await page.evaluate(() => window.fixture.calls.some(m => ['audioOpen','route','start'].includes(m.action))), false);
});
async function event(page, request, state, extra = {}) {
  await page.evaluate(({ request, state, extra }) => {
    window.fixture.send({ type: 'browser', ticket: request.ticket, state, url: request.url, ...extra });
  }, { request, state, extra });
}
async function ack(page, request, error) {
  await page.evaluate(({ request, error }) => window.fixture.reply(request, null, error), { request, error });
}
async function uiState(page) {
  return page.evaluate(() => ({
    view: document.body.dataset.view,
    url: document.querySelector('#url').value,
    notice: document.querySelector('#notice span').textContent,
    loading: document.querySelector('#webAddress').classList.contains('loading'),
    visible: window.fixture.calls.filter(x => x.action === 'place').at(-1)?.visible,
    selected: document.querySelector('#switcher [aria-current=page]')?.dataset.url,
    scanning: document.querySelector('#scan').classList.contains('scanning')
  }));
}

test('连续切换三站，旧请求的迟到失败、完成和标题不会覆盖当前网页', async t => {
  const page = await setup(t);
  await click(page, site(school));
  await click(page, switchTo(bili));
  await click(page, switchTo(youtube));
  const [a,b,c] = await loads(page);
  assert.equal(c.url, youtube);
  await ack(page, c);
  await event(page, c, 'ready', { title: 'YouTube' });
  await ack(page, a, '已取消第一项');
  await event(page, b, 'error', { error: '旧页面加载失败' });
  await event(page, b, 'ready', { title: '旧标题' });
  await event(page, a, 'loading');
  assert.deepEqual(await uiState(page), {
    view: 'web', url: youtube, notice: '', loading: false, visible: true, selected: youtube, scanning: false
  });
});

test('停止按钮、刷新位置的取消、Esc 和设置均可结束慢请求，不触发录音或设备恢复', async t => {
  const page = await setup(t);
  for (const stop of ['#cancelPage','#reload','Escape','#settings','#toHome']) {
    await click(page, site(school));
    const old = (await loads(page)).at(-1);
    if (stop === 'Escape') await page.keyboard.press('Escape');
    else await click(page, stop);
    await event(page, old, 'ready');
    const state = await uiState(page);
    assert.equal(state.view, stop === '#settings' ? 'settings' : 'home');
    assert.equal(state.loading, false);
    assert.equal(state.visible, false);
    if (stop === '#settings') await click(page, '#return');
  }
  const actions = await page.evaluate(() => window.fixture.calls.map(x => x.action));
  assert.equal(actions.filter(a => a === 'stopLoading').length, 5);
  for (const forbidden of ['cancel','route','start','finish','restore','save']) assert.equal(actions.includes(forbidden), false);
});

test('失败可在原位重试，保留原始回放地址，取消已失败的回调', async t => {
  const page = await setup(t);
  const url = school + 'livingroom?course_id=100&sub_id=50&tenant_code=1';
  await page.fill('#url', url);
  await page.press('#url', 'Enter');
  const first = (await loads(page))[0];
  await event(page, first, 'loading', { url: 'https://login.example.org/' });
  await event(page, first, 'error', { error: '连接已断开' });
  assert.equal(await page.locator('#webMessage').innerText(), '连接已断开');
  await click(page, '#retry');
  const attempt = (await loads(page))[1];
  assert.equal(attempt.url, url);
  assert.ok(attempt.ticket > first.ticket);
  await event(page, first, 'error', { error: '旧页面加载失败' });
  await event(page, attempt, 'ready', { title: '课堂回放', back: true });
  assert.ok(await page.locator('#record').isEnabled());
  await click(page, '#back');
  const back = (await loads(page))[2];
  assert.equal(back.direction, 'back');
  await event(page, back, 'ready', { url: school, forward: true });
  assert.equal((await uiState(page)).url, school);
  await click(page, '#forward');
  const forward = (await loads(page))[3];
  await event(page, forward, 'ready', { url });
  assert.equal((await uiState(page)).url, url);
  await click(page, '#reload');
  assert.equal((await loads(page)).at(-1).direction, 'reload');
});

test('网站加载过程中可直接粘贴另一地址，首页和设置不收后台页面报错', async t => {
  const page = await setup(t);
  await click(page, site(school));
  await page.fill('#url', youtube);
  await click(page, '#go');
  const [a, b] = await loads(page);
  assert.deepEqual([a.url, b.url], [school, youtube]);
  await event(page, b, 'ready');
  await click(page, '#home');
  await event(page, a, 'error', { error: '旧错误' });
  assert.equal((await uiState(page)).notice, '');
  assert.equal((await uiState(page)).visible, false);
  await click(page, '#page');
  assert.equal((await uiState(page)).visible, true);
});

test('识别请求未返回也可以换站，旧课次不能混入新课程库', async t => {
  const page = await setup(t);
  await click(page, site(bili));
  const a = (await loads(page))[0];
  await event(page, a, 'ready');
  await click(page, '#scan');
  const scan = await page.evaluate(() => window.fixture.calls.find(o => o.action === 'run'));
  assert.ok(scan);
  await click(page, switchTo(school));
  const b = (await loads(page))[1];
  await event(page, b, 'ready');
  await ack(page, scan, '网页已切换');
  assert.equal((await uiState(page)).notice, '');
  assert.equal((await uiState(page)).scanning, false);
  assert.ok(await page.locator('#scan').isEnabled());
  assert.equal(await page.locator('#count').innerText(), '0 节');
});

const lessons = ['2026-09-18','2026-10-09','2026-10-16'].map((date, i) => ({
  title: '机械制造技术基础 ' + date + '第5-8节',
  group: '机械制造技术基础',
  url: school + 'livingroom?course_id=55&sub_id=' + (20 + i) + '&tenant_code=1',
  duration: 13195, seconds: i === 0 ? 120 : 0, updated: 100000
}));

test('登录后的同济首页自动合并新增课次，保留既有进度且不触发录音',async t=>{
  const page = await setup(t,{courses:[lessons[0]]});
  await page.evaluate(({school,lessons})=>{
    const bridge=window.chrome.webview;
    const send=bridge.postMessage;
    bridge.postMessage=message=>{
      send(message);
      if(message.action!=='run')return;
      const value=message.script.startsWith('(() => location.href)') ? school :
        message.script.includes('function pageInfo') ? {href:school,title:'同济看课'} :
        message.script.includes('function scanTongji') ? lessons :
        message.script.includes('function tongjiCards') ?
          [{title:lessons[0].title,name:lessons[0].group,key:'known',kind:'recent',resolved:lessons[0].url}] : true;
      queueMicrotask(()=>window.fixture.reply(message,value));
    };
  },{school,lessons});
  await click(page,site(school));
  const [home]=await loads(page);
  await ack(page,home);
  await event(page,home,'ready');
  await page.waitForFunction(()=>JSON.parse(localStorage.getItem('courses')).length===3,null,{timeout:10000}).catch(async error=>{
    assert.fail(error.message+' '+JSON.stringify(await page.evaluate(()=>({runs:window.fixture.calls.filter(m=>m.action==='run').map(m=>m.script.slice(0,32)).slice(-8),
      notice:document.querySelector('#notice span').textContent,rows:document.querySelector('#count').innerText,enabled:document.querySelector('#autoCourses').checked}))));
  });
  const stored=await page.evaluate(()=>JSON.parse(localStorage.getItem('courses')));
  assert.equal(stored[0].seconds,120);
  assert.equal(await page.evaluate(()=>window.fixture.calls.some(m=>['audioOpen','route','start'].includes(m.action))),false);
  await click(page,'#settings');
  await click(page,'#autoCourses');
  assert.equal(await page.evaluate(()=>localStorage.getItem('autoCourses')),'off');
});

test('在加载卡住时可从课程库打开其他课次，连播加载期间只允许显式结束任务', async t => {
  const page = await setup(t, { courses: lessons });
  await click(page, site(youtube));
  await page.locator('.lesson button:first-of-type').nth(1).click();
  assert.equal((await loads(page)).at(-1).url, lessons[1].url);
  await click(page, '.row input');
  await click(page, '#play');
  await page.waitForFunction(() => window.fixture.loads().length === 3);
  assert.equal((await loads(page)).at(-1).url, lessons[0].url);
  assert.equal(await page.locator('#switcher').getAttribute('inert'), '');
  assert.ok(await page.locator('#stop').isVisible());
  await click(page, '#stop');
  await page.waitForFunction(() => !document.body.classList.contains('busy'));
  await click(page, site(bili));
  assert.equal((await loads(page)).at(-1).url, bili);
  const actions = await page.evaluate(() => window.fixture.calls.map(x => x.action));
  assert.equal(actions.filter(a => a === 'cancel').length, 1);
  assert.equal(actions.filter(a => a === 'route').length, 0);
});

test('小屏、折叠课程库和长标题下，导航、搜索、连播与取消按钮不会被挤出窗口', async t => {
  const page = await setup(t, { courses: lessons.map(x => ({ ...x, title: x.title + '（专题讲座）'.repeat(18) })) });
  const inBounds = async (label, selectors) => {
    for (const selector of selectors) {
      const box = await page.locator(selector).first().boundingBox();
      assert.ok(box && box.x >= -1 && box.y >= -1 && box.x + box.width <= page.viewportSize().width + 1
        && box.y + box.height <= page.viewportSize().height + 1, label + ' ' + selector + ' ' + JSON.stringify(box));
    }
    const overflow = await page.evaluate(() => [...document.querySelectorAll('body, main, aside, header, footer, #stage, #addressBar, #webAddress, #actions, #switcher, .platforms, .platforms button, .row, .tools')].filter(e => e.offsetHeight > 0 && e.scrollWidth > e.clientWidth + 1).map(e => e.id || e.tagName));
    assert.deepEqual(overflow, [], label);
  };
  for (const [width, height] of [[768,510],[856,539],[960,610],[1050,690],[1280,720],[1536,824],[1920,1060]]) {
    const size = width + ' × ' + height;
    await page.setViewportSize({ width, height });
    await inBounds(size, ['#search','#resume','#url','#go','#open','#settings', site(youtube)]);
    await click(page, '.row input');
    await inBounds(size, ['#clear','#play','#record']);
    await click(page, '#fold');
    await inBounds(size, ['#expand','#home','#open','#settings','#url','#go','#play','#record']);
    await click(page, '#expand');
    await click(page, site(school));
    await inBounds(size, [switchTo(youtube), '#quiet','#cancelPage','#toHome','#scan','#reload','#url']);
    await click(page, '#cancelPage');
  }
});

test('无效地址不会启动浏览器，合法的课程链接和回车键可正常使用', async t => {
  const page = await setup(t);
  for (const url of ['file:///C:/Windows', 'http://youtube.com/', 'https://a@www.bilibili.com', 'https://youtube.com.example.org', 'https://look.tongji.edu.cn:8080/']) {
    await page.fill('#url', url);
    await page.press('#url', 'Enter');
    assert.equal((await loads(page)).length, 0);
    assert.match((await uiState(page)).notice, /HTTPS/);
  }
  await page.fill('#url','www.bilibili.com/video/BV1B12345678/?p=2');
  await page.press('#url', 'Enter');
  const sent = (await loads(page))[0];
  assert.equal(sent.url, 'https://www.bilibili.com/video/BV1B12345678/?p=2');
  assert.equal((await uiState(page)).notice, '');
});

test('虚拟声卡检查和静音浏览均不会调用真实录音或切换设备', async t => {
  const page = await setup(t);
  assert.equal(await page.locator('#quiet').isChecked(), true);
  await click(page, site(bili));
  const a = (await loads(page))[0];
  await event(page, a, 'ready');
  await click(page, '#sound');
  assert.equal(await page.evaluate(() => window.fixture.calls.filter(x => x.action === 'mute').at(-1)?.quiet), false);
  await click(page, '#home');
  assert.equal(await page.evaluate(() => window.fixture.calls.filter(x => x.action === 'mute').at(-1)?.quiet), true);
  await click(page, '#verify');
  const actions = await page.evaluate(() => window.fixture.calls.map(o => o.action));
  assert.ok(actions.includes('probe'));
  assert.ok(!actions.some(a => ['route','start','transfer','restore','finish','save'].includes(a)));
});

test('同济连接可延长一次，延长不重新发请求，到期仍可以换站重试', async t => {
  const page = await setup(t);
  await page.clock.install();
  await click(page, site(school));
  const a = (await loads(page))[0];
  await ack(page, a);
  await page.clock.fastForward(4200);
  await click(page, '#waitLonger');
  assert.ok(await page.locator('#waitLonger').isHidden());
  assert.equal((await loads(page)).length, 1);
  await page.clock.fastForward(47000);
  assert.equal((await uiState(page)).loading, true);
  await page.clock.fastForward(30000);
  assert.equal((await uiState(page)).loading, false);
  assert.match(await page.locator('#webMessage').innerText(), /超时/);
  await click(page, switchTo(bili));
  const b = (await loads(page)).at(-1);
  await event(page, b, 'ready');
  await event(page, a, 'ready');
  assert.equal((await uiState(page)).url, bili);
});

test('快捷键和登录跳转不覆盖正在输入的新链接，控制器未应答时仍可回到首页', async t => {
  const page = await setup(t);
  await page.clock.install();
  await click(page, site(school));
  const a = (await loads(page))[0];
  await page.keyboard.press('Control+l');
  await page.keyboard.type(bili);
  await event(page, a, 'loading', { url: 'https://sso.example.org/' });
  assert.equal((await uiState(page)).url, bili);
  await page.keyboard.press('Enter');
  assert.equal((await loads(page)).at(-1).url, bili);
  await page.clock.fastForward(11000);
  assert.equal((await uiState(page)).loading, false);
  assert.match(await page.locator('#webMessage').innerText(), /未响应/);
  await click(page, '#toHome');
  assert.equal((await uiState(page)).view, 'home');
});

test('更新后保留原有课程、单节进度和设置，切换页面不会重置它们', async t => {
  const page = await setup(t, { courses: lessons });
  const stored = await page.evaluate(() => localStorage.getItem('courses'));
  assert.equal(await page.locator('.lesson').count(), 3);
  assert.match(await page.locator('#resumeTime').innerText(), /02:00/);
  await click(page, '#settings');
  await click(page, '#continue');
  await click(page, '#return');
  assert.equal(await page.locator('#resumeContext').innerText(), '从头播放');
  await click(page, site(bili));
  await click(page, '#cancelPage');
  assert.equal(await page.evaluate(() => localStorage.getItem('resume')), 'off');
  assert.equal(await page.evaluate(() => localStorage.getItem('courses')), stored);
});

test('工作台默认跟随系统，手动外观可以用键盘切换并在重开后保留', async t => {
  const page = await setup(t, { courses: lessons });
  const theme = async mode => {
    await page.waitForFunction(value => document.documentElement.dataset.theme === value, mode);
    const native = await page.evaluate(() => window.fixture.calls.filter(c => c.action === 'appearance').at(-1));
    assert.equal(native.dark, mode === 'dark');
    assert.equal(await page.locator('html').evaluate(el => getComputedStyle(el).colorScheme), mode);
  };
  await page.emulateMedia({ colorScheme: 'light' });
  await theme('light');
  await page.emulateMedia({ colorScheme: 'dark' });
  await theme('dark');
  const stored = await page.evaluate(() => localStorage.getItem('courses'));
  assert.equal(await page.locator('#resumeProgress').evaluate(el => el.value), lessons[0].seconds / lessons[0].duration);
  assert.ok(await page.locator('#appearance').isHidden());
  await click(page, '#settings');
  const system = page.getByRole('radio', { name: '跟随系统' });
  assert.ok(await system.isChecked());
  await system.press('ArrowRight');
  await theme('light');
  assert.equal(await page.evaluate(() => localStorage.getItem('appearance')), 'light');
  await page.reload();
  await theme('light');
  await click(page, '#settings');
  assert.ok(await page.getByRole('radio', { name: '浅色' }).isChecked());
  await page.getByRole('radio', { name: '深色' }).check();
  await theme('dark');
  await page.emulateMedia({ colorScheme: 'light' });
  await page.reload();
  await theme('dark');
  await click(page, '#settings');
  await system.check();
  await theme('light');
  assert.equal(await page.evaluate(() => localStorage.getItem('courses')), stored);
  const actions = await page.evaluate(() => window.fixture.calls.map(x => x.action));
  assert.ok(!actions.some(a => ['route','start','transfer','restore','finish','save','navigate'].includes(a)));
});

test('深色小窗口下开关按钮不会越界，减少动画和高对比度下也能选择外观', async t => {
  const page = await setup(t, { width: 768, height: 510, courses: lessons });
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await click(page, '#settings');
  for (const id of ['#quiet', '#continue']) {
    const knob = page.locator(id);
    for (const checked of [true, false]) {
      await knob.setChecked(checked);
      const bounds = await knob.evaluate(el => {
        const p = getComputedStyle(el, '::before');
        const left = parseFloat(p.left) + new DOMMatrixReadOnly(p.transform === 'none' ? undefined : p.transform).e;
        return [left, el.clientWidth - left - parseFloat(p.width), p.transitionDuration];
      });
      assert.deepEqual(bounds, checked ? [15, 2, '0s'] : [2, 15, '0s']);
    }
  }
  await page.emulateMedia({ forcedColors: 'active', reducedMotion: 'reduce' });
  await page.getByRole('radio', { name: '浅色' }).check();
  assert.equal(await page.locator('#quiet').evaluate(el => getComputedStyle(el).appearance), 'auto');
  assert.equal(await page.locator('#stage').evaluate(el => el.scrollWidth - el.clientWidth), 0);
  await page.keyboard.press('Escape');
  assert.equal((await uiState(page)).view, 'home');
  assert.ok(await page.locator('#resume').isVisible());
});

test('开始录音时跳到平台登录页，保留登录入口并解除任务锁，不接通录音设备', async t => {
  const page = await setup(t, { courses: lessons });
  await page.locator('.lesson input').first().click();
  await click(page, '#record');
  await page.waitForFunction(() => window.fixture.loads().length > 0);
  const [initial] = await loads(page);
  const login = 'https://sso.example.org/login';
  await event(page, initial, 'loading', { url: login });
  await event(page, initial, 'ready', { url: login });
  await page.waitForFunction(() => !document.body.classList.contains('busy'));
  const ui = await uiState(page);
  assert.equal(ui.url, login);
  assert.equal(ui.visible, true);
  assert.match(ui.notice, /登录或验证/);
  assert.equal(await page.locator('.lesson input').first().isChecked(), true);
  assert.equal(await page.locator('#scan').isDisabled(), true);
  const actions = await page.evaluate(() => window.fixture.calls.map(o => o.action));
  assert.ok(!actions.some(a => ['run','route','start','transfer','restore','finish','save'].includes(a)));
  await click(page, switchTo(bili));
  assert.equal((await loads(page)).at(-1).url, bili);
});

test('任务载入失败只显示一个重试入口，保留选课且重试网页不会自动录音', async t => {
  const page = await setup(t, { courses: lessons });
  await page.locator('.lesson input').first().click();
  await click(page, '#record');
  await page.waitForFunction(() => window.fixture.loads().length > 0);
  const [first] = await loads(page);
  await event(page, first, 'error', { error: '网站暂时无法提供服务' });
  await page.waitForFunction(() => !document.body.classList.contains('busy'));
  assert.equal(await page.locator('#notice').isHidden(), true);
  assert.equal(await page.locator('#webMessage').innerText(), '网站暂时无法提供服务');
  await click(page, '#retry');
  const retry = (await loads(page)).at(-1);
  assert.equal(retry.url, first.url);
  await event(page, retry, 'ready');
  assert.equal(await page.locator('.lesson input').first().isChecked(), true);
  assert.ok(await page.locator('#record').isEnabled());
  assert.ok(!await page.evaluate(() => window.fixture.calls.some(m => ['route','start','transfer'].includes(m.action))));
});

test('已收起的课程重开仍收起，搜索暂时显示命中课次，勾选后可以接着按空格', async t => {
  const page = await setup(t, { courses: lessons });
  await click(page, '.row button');
  assert.equal(await page.locator('.lesson').count(), 0);
  await page.reload();
  await page.waitForSelector('.row button[aria-expanded=false]');
  await page.fill('#search', '10-09');
  assert.equal(await page.locator('.lesson').count(), 1);
  assert.equal(await page.locator('#count').innerText(), '1 / 3 节');
  await click(page, '.lesson input');
  assert.ok(await page.locator('.lesson input:focus').isChecked());
  await page.keyboard.press('Space');
  assert.ok(!await page.locator('.lesson input').isChecked());
  await page.fill('#search', '');
  assert.equal(await page.locator('#count').innerText(), '3 节');
  assert.equal(await page.locator('.lesson').count(), 0);
  assert.equal(await page.locator('.row button').getAttribute('aria-expanded'), 'false');
  await click(page, '.row button');
  assert.equal(await page.locator('.lesson').count(), 3);
});

test('B 站在同一网页切换到第二个分 P 后重试，仍打开第二个分 P', async t => {
  const page = await setup(t);
  const first = bili + 'video/BV1B12345678/';
  const next = first + '?p=2';
  await page.fill('#url', first);
  await page.press('#url', 'Enter');
  const [load] = await loads(page);
  await event(page, load, 'ready');
  await event(page, load, 'ready', { url: next });
  await event(page, load, 'error', { error: '网页没有响应' });
  await click(page, '#retry');
  assert.equal((await loads(page)).at(-1).url, next);
});

const playlist = {
  name: '公开课合集',
  videos: [9, 5, 2, 4, 7, 1].map((n, index) => ({
    url: bili + 'video/BV1B1234567' + n + '/', title: '第' + (index + 1) + '讲'
  })),
};

async function openCollection(page) {
  const url = playlist.videos.at(-1).url.replace('/video/', '/zh-Hans/video/') + '?trackid=example';
  await page.evaluate(({ list, url }) => {
    window.fixture.collection = list;
    const host = window.chrome.webview;
    const post = host.postMessage;
    host.postMessage = message => {
      post(message);
      if (message.action !== 'run') return;
      const value = message.script.includes('function pageInfo(')
        ? { href: url, title: '第6讲', collection: true }
        : message.script.includes('function scanBiliParts(') ? []
        : message.script.includes('function collectionInfo(') ? structuredClone(window.fixture.collection)
        : url;
      queueMicrotask(() => window.fixture.reply(message, value));
    };
  }, { list: playlist, url });
  await page.fill('#url', url);
  await page.press('#url', 'Enter');
  const request = (await loads(page)).at(-1);
  await ack(page, request);
  await event(page, request, 'ready', { title: '第6讲_哔哩哔哩' });
  await click(page, '#scan');
  await page.waitForSelector('#addCollection:enabled');
}

test('合集需要另点加入，保留已有进度，重开后按原顺序勾选连播', async t => {
  const existing = { ...playlist.videos[2], group:'旧目录', seconds: 120, duration: 310, updated: 1000 };
  const page = await setup(t, { courses: [existing], width: 768, height: 510 });
  await openCollection(page);
  assert.equal(await page.locator('.lesson').count(), 2);
  assert.match(await page.locator('#addCollection').innerText(), /6 条/);
  assert.ok((await page.locator('#addCollection').boundingBox()).x > 0);
  await click(page, '#addCollection');
  assert.equal(await page.locator('.lesson').count(), 6);
  assert.equal(await page.locator('.row span').innerText(), playlist.name);
  assert.equal(await page.locator('.lesson input:checked').count(), 0);
  assert.equal(await page.locator('.lesson.active b').innerText(), '6. 第6讲');
  assert.equal(await page.locator('.lesson progress').getAttribute('value'), '120');
  assert.equal(await page.evaluate(() => window.fixture.calls.some(c => ['route','start','save','transfer'].includes(c.action))), false);
  await click(page, '#scan');
  assert.ok(await page.locator('#addCollection').isHidden());
  assert.equal(await page.locator('.lesson').count(), 6);
  await click(page, '#home');
  assert.equal(await page.locator('#page use').getAttribute('href'), '#i-tv');
  assert.equal(await page.locator('#resumeContext').innerText(), '继续上次 · 公开课合集 · 第 3 集');
  await page.reload();
  await page.waitForSelector('.lesson');
  assert.deepEqual(await page.locator('.lesson b').allInnerTexts(), playlist.videos.map((v, i) => (i+1) + '. ' + v.title));
  assert.equal(await page.locator('.lesson progress').getAttribute('value'), '120');
  await click(page, '.row input');
  await click(page, '#play');
  await page.waitForFunction(() => window.fixture.loads().length > 0);
  assert.equal((await loads(page))[0].url, playlist.videos[0].url);
  await click(page, '#stop');
});

test('合集中途改变、写入失败或换站时不留下部分视频，也不会误启动录音', async t => {
  const page = await setup(t);
  await openCollection(page);
  const original = await page.evaluate(() => localStorage.getItem('courses'));
  await page.evaluate(() => window.fixture.collection.videos.reverse());
  await click(page, '#addCollection');
  assert.match((await uiState(page)).notice, /合集已变化/);
  assert.equal(await page.locator('.lesson').count(), 1);
  await page.evaluate(() => window.fixture.collection.videos.reverse());
  await click(page, '#scan');
  await page.evaluate(() => {
    const setter = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === 'courses' && JSON.parse(value).length > 1) throw new Error('full');
      return setter.call(this, key, value);
    };
  });
  await click(page, '#addCollection');
  assert.match((await uiState(page)).notice, /无法保存/);
  assert.equal(await page.locator('.lesson').count(), 1);
  assert.equal(await page.evaluate(() => localStorage.getItem('courses')), original);
  await click(page, '#scan');
  await click(page, switchTo(school));
  assert.ok(await page.locator('#addCollection').isHidden());
  assert.equal(await page.evaluate(() => window.fixture.calls.some(c => ['route','start','save','transfer'].includes(c.action))), false);
});

test('跨课程搜索按原目录读取正确的音频，切换微信与本地来源不会插入网页内容', async t=>{
  const courses=['材料力学','自动控制原理'].map((group,i)=>({group,
    url:school+'livingroom?course_id='+(i+10)+'&sub_id=2&tenant_code=17',
    title:group+' 2026-11-01第3-4节',updated:i+1,duration:90,seconds:90,done:true}));
  const page=await setup(t,{courses,vault:true});
  await page.evaluate(()=>{
    const old=window.chrome.webview.postMessage;
    const checks=window.fixture.heard=[];
    window.chrome.webview.postMessage=m=>{
      if(m.action==='speechListen'){
        checks.push(m);
        const buf=new ArrayBuffer(32044),dv=new DataView(buf);
        const bytes=new Uint8Array(buf);
        const tag=(at,s)=>bytes.set(new TextEncoder().encode(s),at);
        tag(0,'RIFF');dv.setUint32(4,32036,true);tag(8,'WAVEfmt ');
        dv.setUint32(16,16,true);dv.setUint16(20,1,true);dv.setUint16(22,1,true);
        dv.setUint32(24,16000,true);dv.setUint32(28,32000,true);dv.setUint16(32,2,true);dv.setUint16(34,16,true);
        tag(36,'data');dv.setUint32(40,32000,true);
        queueMicrotask(()=>window.fixture.reply(m,btoa(String.fromCharCode(...bytes))));return;
      }
      if(m.action!=='studyInventory')return old(m);
      const target=m.lessons[0],first=target.title.startsWith('材料');
      if (first && window.fixture.blocked) {
        queueMicrotask(()=>window.fixture.reply(m,null,'这门课程暂时不可访问。'));
        return;
      }
      const clip={lessonId:target.lessonId,audioId:(first?'a':'b').repeat(32),audioSeconds:90,valid:true,
        from:0,to:90,duration:90,hasTranscript:true,hasLocal:true,hasWechat:true};
      if(m.details)Object.assign(clip,{
        localLines:[{from:first?26:48,to:first?34:56,text:'课程共同词 <img src=x onerror=alert(1)> '+(first?'杆件':'传感器')}],
        wechatText:'[00:02] 课程共同词 微信笔记。'
      });
      queueMicrotask(()=>window.fixture.reply(m,{clips:[clip],files:[],issues:[],unmatched:0}));
    };
  });
  await click(page,'#open');
  const input=page.getByLabel('搜索转写全文');
  await input.fill('共同词');
  await click(page,'.transcriptForm button');
  await page.waitForFunction(()=>document.querySelectorAll('.speechHit').length===2);
  await page.getByLabel('搜索范围').selectOption('all');
  await click(page,'.transcriptForm button');
  await page.waitForFunction(()=>document.querySelectorAll('.speechHit').length===4);
  assert.equal(await page.locator('.speechHit img').count(),0);
  await page.getByLabel('转写来源').selectOption('local');
  assert.equal(await page.locator('.speechHit').count(),2);
  const target=page.locator('.speechHit').filter({hasText:'杆件'});
  await target.click();
  await page.waitForFunction(()=>document.querySelector('audio')?.currentTime>.01);
  await page.getByLabel('回听速度').selectOption('1.5');
  assert.equal(await page.locator('audio').evaluate(a=>a.playbackRate),1.5);
  const [sent]=await page.evaluate(()=>window.fixture.heard);
  assert.equal(sent.folder,'材料力学');
  assert.equal(sent.audioId,'a'.repeat(32));
  assert.equal(sent.offset,26);assert.equal(sent.seconds,8);
  await page.getByLabel('转写来源').selectOption('wechat');
  assert.equal(await page.locator('.speechHit').count(),2);
  assert.match(await page.locator('.speechHit').first().innerText(),/微信笔记/);
  await page.evaluate(()=>{window.fixture.blocked=true;});
  await click(page,'.transcriptForm button');
  await page.waitForFunction(()=>document.querySelector('.transcriptPanel .tip').textContent.includes('未能完整读取'));
  assert.equal(await page.locator('.speechHit').count(),1);
  assert.match(await page.locator('.speechHit').innerText(),/自动控制原理/);
  assert.match(await page.locator('.transcriptPanel .tip').innerText(),/材料力学/);
  await page.getByLabel('搜索范围').selectOption('course');
  assert.equal(await page.locator('.speechHit').count(),0);
  assert.equal(await page.locator('audio').getAttribute('src'),null);
});

test('迁移校验只在确认后读取当前库，支持中途停止和按结果复核',async t=>{
  const page=await setup(t,{width:640,height:410,vault:true});
  await page.evaluate(()=>{
    const post=window.chrome.webview.postMessage;
    window.chrome.webview.postMessage=m=>{
      if(m.action==='prepareLibraryTransfer'){
        window.fixture.calls.push(m);
        window.fixture.scan=m;
        window.fixture.send({type:'transferProgress',added:1,verified:2,skipped:0});
      }else if(m.action==='stopLibraryTransfer'){
        window.fixture.reply(window.fixture.scan,{stopped:true});
        window.fixture.reply(m);
      }else post(m);
    };
  });
  const scans=()=>page.evaluate(()=>window.fixture.calls.filter(m=>m.action==='prepareLibraryTransfer'));
  await click(page,'#openHub');
  const btn='#prepareLibraryTransfer';
  assert.equal((await scans()).length,0);
  page.once('dialog',d=>d.dismiss());
  await click(page,btn);
  assert.equal((await scans()).length,0);
  page.once('dialog',d=>d.accept());
  await click(page,btn);
  assert.equal((await scans())[0].folder,'模拟课程库');
  assert.match(await page.locator('#transferStatus').innerText(),/新增 1 份，已核对 2 份/);
  assert.equal(await page.locator(btn).innerText(),'停止校验');
  await click(page,btn);
  assert.match(await page.locator('#transferStatus').innerText(),/已停止/);
  page.once('dialog',d=>d.accept());
  await click(page,btn);
  await page.evaluate(()=>window.fixture.reply(window.fixture.scan,{added:2,verified:2,skipped:1}));
  assert.match(await page.locator('#transferStatus').innerText(),/跳过 1 项.*保留原库/);
  assert.ok(await page.locator('#setupHub').evaluate(d=>d.scrollWidth<=d.clientWidth+1));
  await page.getByRole('button',{name:'换机指引'}).click();
  assert.equal(await page.locator('#promptTask').inputValue(),'transfer');
  assert.match(await page.locator('#promptText').inputValue(),/生成迁移校验/);
  assert.doesNotMatch(await page.locator('#promptText').inputValue(),/模拟课程库/);
});

test('小屏和高缩放下能直接检查环境、复制提示词，结果只附在指定任务',async t=>{
  const page=await setup(t,{width:640,height:410});
  await page.evaluate(()=>{
    const post=window.chrome.webview.postMessage;
    window.chrome.webview.postMessage=m=>{
      if(m.action!=='checkEnvironment')return post(m);
      window.fixture.calls.push(m);
      const report={Version:'0.4.0-preview.19',FilesMatch:false,Architecture:'AMD64',WindowsBuild:19045,
        FilesChecked:48,InventoryIssue:'',Summary:'检查完成 · 敏感示例',MissingOrChanged:['私有路径']};
      queueMicrotask(()=>window.fixture.reply(m,report));
    };
  });
  const onScreen=async selector=>{
    const rect=await page.locator(selector).boundingBox();
    const {width,height}=page.viewportSize();
    assert.ok(rect && rect.x>=0 && rect.y>=0 && rect.x+rect.width<=width && rect.y+rect.height<=height,selector+JSON.stringify(rect));
  };
  await onScreen('#openHub');
  await click(page,'#openHub');
  await onScreen('#checkEnvironment');
  assert.equal(await page.evaluate(()=>window.fixture.calls.filter(m=>m.action==='checkEnvironment').length),0);
  await click(page,'#checkEnvironment');
  await click(page,'#promptWithCheck');
  const text=page.locator('#promptText');
  assert.match(await text.inputValue(),/"ProblemCount":1/);
  assert.doesNotMatch(await text.inputValue(),/敏感示例|私有路径/);
  await page.locator('#promptTask').selectOption('install');
  assert.doesNotMatch(await text.inputValue(),/ProblemCount/);
  await page.locator('#promptTask').selectOption('connect');
  for(const [width,height] of [[640,410],[800,480],[960,540],[1024,600],[1280,720]]){
    await page.setViewportSize({width,height});
    await page.locator('#setupHub').evaluate(el=>{el.scrollTop=0;});
    await onScreen('#copyPrompt');
    assert.ok(await page.locator('#setupHub').evaluate(d=>d.scrollWidth<=d.clientWidth+1));
  }
  await click(page,'#closeHub');
  assert.ok(await page.evaluate(()=>!window.fixture.calls.some(m=>['start','route','speechInstall','open','speechRecognize'].includes(m.action))));
});

test('切换客户端会回到只读，单讲和排障不继承路径与授权，剪贴板被禁时可手动复制',async t=>{
  const page=await setup(t,{width:900,height:600});
  await page.evaluate(()=>{
    Object.defineProperty(navigator,'clipboard',{value:{writeText(){throw Error('blocked');}}});
    document.execCommand=()=>{throw Error('unavailable');};
  });
  await click(page,'#openHub');await click(page,'#tab-prompts');
  const access=page.locator('#promptAccess'),client=page.locator('#promptClient'),task=page.locator('#promptTask');
  const text=page.locator('#promptText');
  await access.selectOption('control');
  assert.match(await text.inputValue(),/--mcp-control/);
  await client.selectOption('copilot');
  assert.equal(await access.inputValue(),'read');
  assert.match(await text.inputValue(),/mcp-config\.json[\s\S]+"mcpServers"/);
  assert.doesNotMatch(await text.inputValue(),/--mcp-control/);
  await access.selectOption('control');
  await task.selectOption('onlyOne');
  await page.locator('#promptCourse').fill('示例课程丙');
  await page.locator('#promptRange').fill('第八讲');
  assert.match(await text.inputValue(),/第八讲.*禁止扩大/);
  await click(page,'#copyPrompt');
  assert.match(await page.locator('.promptResult').innerText(),/Ctrl\+C/);
  assert.equal(await text.evaluate(n=>n.selectionEnd-n.selectionStart), (await text.inputValue()).length);
  await task.selectOption('connect');
  assert.equal(await access.inputValue(),'read');
  assert.doesNotMatch(await text.inputValue(),/示例课程丙|第八讲/);
  await page.locator('#promptSearch').fill('  单讲　补稿');
  assert.equal(await task.inputValue(),'onlyOne');
  assert.equal(await page.locator('#promptRange').inputValue(),'');
  await page.locator('#promptSearch').fill('没有这种操作的关键词');
  assert.ok(await page.locator('#copyPrompt').isDisabled());
  assert.equal(await text.inputValue(),'');
  await page.locator('#promptSearch').fill('');
  await task.selectOption('connect');
  await access.selectOption('control');
  await click(page,'#closeHub');
  await click(page,'#openHub');await click(page,'#tab-prompts');
  assert.equal(await access.inputValue(),'read');
  assert.doesNotMatch(await text.inputValue(),/--mcp-control/);
  await task.selectOption('onlyOne');
  assert.equal(await page.locator('#promptCourse').inputValue(),'');
  assert.equal(await page.locator('#promptRange').inputValue(),'');
  await click(page,'#closeHub');
  await click(page,'#settings');await click(page,'#mcpSetupOpen');
  assert.equal(await page.locator('#mcpMode').inputValue(),'read');
  await page.locator('#mcpMode').selectOption('control');
  await click(page,'#mcpClose');await click(page,'#mcpSetupOpen');
  assert.equal(await page.locator('#mcpMode').inputValue(),'read');
});

test('系统盘不允许保存录课断点时，在接触录音和音频设备之前报告失败',async t=>{
  const course={url:school+'livingroom?course_id=12&sub_id=1&tenant_code=1',title:'测试 2026-09-01第1-2节',group:'测试',duration:100};
  const page=await setup(t,{courses:[course],vault:true});
  await page.evaluate(()=>{
    const original=Storage.prototype.setItem;
    Storage.prototype.setItem=function(k,v){
      if (k==='recentTask') throw new DOMException('full','QuotaExceededError');
      return original.call(this,k,v);
    };
  });
  await page.locator('.lesson input[type=checkbox]').first().check();
  await page.locator('#save').check();
  await click(page,'#record');
  await page.waitForFunction(()=>document.getElementById('notice').textContent.includes('尚未开录'));
  assert.ok(await page.evaluate(()=>!window.fixture.calls.some(m=>['start','route','transfer','navigate'].includes(m.action))));
});

test('工作台内的配置提示词切换模式后只复制当前功能，支持小窗口和深色模式',async t=>{
  const page=await setup(t,{width:820,height:600});
  await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{
    value:{writeText:async text=>window.fixture.savedPrompt=text}
  }));
  await click(page,'#openHub');await click(page,'#tab-prompts');
  assert.equal(await page.locator('#promptTask option').count(),prompts.length);
  assert.equal(await page.locator('#promptAccess').inputValue(),'read');
  await page.locator('#promptClient').selectOption('vscode');
  await page.locator('#promptAccess').selectOption('control');
  await click(page,'#copyPrompt');
  const txt=await page.evaluate(()=>window.fixture.savedPrompt);
  assert.match(txt,/"servers"/);
  assert.match(txt,/--mcp-control/);
  await page.locator('#promptTask').selectOption('onlyOne');
  await page.locator('#hub-prompts input[placeholder*=可留空]').fill('示例力学课');
  await click(page,'#copyPrompt');
  assert.match(await page.locator('.promptResult').innerText(),/已复制/);
  const second=await page.evaluate(()=>window.fixture.savedPrompt);
  assert.match(second,/lessonIds/);assert.match(second,/示例力学课/);assert.doesNotMatch(second,/"servers"/);
  await click(page,'#tab-help');
  await click(page,'#hub-help [data-prompt="vpn"]');
  await click(page,'#copyPrompt');
  const help=await page.evaluate(()=>window.fixture.savedPrompt);
  assert.match(help,/校园 VPN/);
  assert.doesNotMatch(help,/示例力学课|lessonIds|VS Code|"servers"|--mcp-control/);
  for(const theme of ['dark','light']){
    await page.emulateMedia({colorScheme:theme});
    for(const key of ['start','prompts','model','downloads','help']){
      await click(page,'#tab-'+key);
      assert.ok(await page.locator('#setupHub').evaluate(el=>el.scrollWidth<=el.clientWidth+1),theme+' '+key);
    }
  }
  await click(page,'#closeHub');
  assert.equal(await page.evaluate(()=>window.fixture.calls.some(m=>['speechInstall','speechRecognize','audioOpen','route','start','finish'].includes(m.action))),false);
});
