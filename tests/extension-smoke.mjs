import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const extension = fileURLToPath(new URL('../dist', import.meta.url));
const scratch = fileURLToPath(new URL('./.run', import.meta.url));
const coursesOnly = process.env.WECHAT_SMOKE_COURSES_ONLY === '1';
const simulatedRoute = { monitorDeviceId: 'test-monitor', cableDeviceId: 'test-cable', monitorVolume: 0 };
const channels = process.argv.slice(2);
const testChannels = channels.length ? channels : ['chrome', 'msedge'];
assert.ok(testChannels.every((channel) => ['chrome', 'msedge'].includes(channel)),
  '请指定 chrome 或 msedge。');
const silenceMs = process.env.WECHAT_SMOKE_LONG === '1' ? 62_000 : 1700;
const soakMs = process.env.WECHAT_SMOKE_SOAK === '1' ? 600_000 : 0;
const observer = process.env.WECHAT_SMOKE_WINMM === '1'
  ? fileURLToPath(new URL('./vb_cable_observer.py', import.meta.url))
  : undefined;
const cableOverride = process.env.WECHAT_SMOKE_CABLE;
assert.ok(cableOverride === undefined || ['standard', '16ch'].includes(cableOverride),
  'WECHAT_SMOKE_CABLE 可留空，或设为 standard、16ch。');

const server = createServer((request, response) => {
  const selected = request.url === '/course';
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  response.end(`<!doctype html><meta charset="utf-8">
    <title>${selected ? '测试课程' : '对照标签页'}</title>
    <button>播放测试音</button>
    <script>
      document.querySelector('button').onclick = () => {
        const context = new AudioContext(${selected ? '' : "{ sinkId: { type: 'none' } }"});
        const tone = context.createOscillator();
        const gain = context.createGain();
        tone.frequency.value = ${selected ? 440 : 930};
        gain.gain.value = ${selected ? 0 : 0.5};
        tone.connect(gain).connect(context.destination);
        tone.start();
        window.gain = gain.gain;
        window.testContext = context;
      };
    </script>`);
});

async function until(read, matches, description, timeout = 9000) {
  const deadline = Date.now() + timeout;
  let actual;
  do {
    actual = await read();
    if (matches(actual)) return actual;
    await delay(160);
  } while (Date.now() < deadline);
  assert.fail(`${description}: ${JSON.stringify(actual)}`);
}

function debugMessage(page, type, data = {}) {
  return page.evaluate((message) => chrome.runtime.sendMessage(message), {
    target: 'background', type, ...data,
  });
}

// Patch only the disposable copy. Keep real tab capture and the Web Audio
// graph, but never attach its streams to actual playback devices.
async function isolateCourseOutputs(copy) {
  const manifestPath = join(copy, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.permissions = manifest.permissions.filter((permission) => permission !== 'nativeMessaging');
  await writeFile(manifestPath, JSON.stringify(manifest));
  await writeFile(join(copy, 'test-probe.html'), '<!doctype html><title>课程回归测试</title>');

  const outputs = [
    { kind: 'audiooutput', deviceId: simulatedRoute.monitorDeviceId, label: 'Test headphones' },
    { kind: 'audiooutput', deviceId: simulatedRoute.cableDeviceId, label: 'CABLE In 16ch' },
  ];
  const file = join(copy, 'offscreen.js');
  const script = await readFile(file, 'utf8');
  const factory = "document.createElement('audio')";
  assert.equal(script.split(factory).length, 2, '无法隔离音频输出，已取消测试');
  const sink = `Object.assign(document.createElement('span'), {
    paused: true,
    async setSinkId(id) { this.sinkId = id; },
    async play() { this.paused = false; },
    pause() { this.paused = true; }
  })`;
  await writeFile(file, `navigator.mediaDevices.enumerateDevices = async () => ${JSON.stringify(outputs)};\n`
    + script.replace(factory, sink));
}

async function checkBrowser(channel, base) {
  const profile = await mkdtemp(join(scratch, `${channel}-`));
  let context;
  try {
    if (!coursesOnly) {
      // List the real playback devices without opening a physical microphone.
      const preferences = join(profile, 'Default');
      await mkdir(preferences);
      await writeFile(join(preferences, 'Preferences'), JSON.stringify({
        profile: { default_content_setting_values: { media_stream_mic: 1 } },
      }));
    }
    context = await chromium.launchPersistentContext(profile, {
      channel,
      headless: true,
      viewport: { width: 360, height: 780 },
      ignoreDefaultArgs: coursesOnly ? ['--disable-extensions'] : ['--disable-extensions', '--mute-audio'],
      // Simulate a site with autoplay enabled only in the silent temporary profile.
      args: ['--enable-unsafe-extension-debugging', ...(coursesOnly ? ['--autoplay-policy=no-user-gesture-required'] : [])],
    });
    context.setDefaultTimeout(10_000);
    const devtools = await context.browser().newBrowserCDPSession();
    // The test extension must never have access to the installed native host.
    const copy = join(profile, 'test-extension');
    await cp(extension, copy, { recursive: true });
    if (coursesOnly) await isolateCourseOutputs(copy);
    const { id } = await devtools.send('Extensions.loadUnpacked', { path: copy });
    const origin = `chrome-extension://${id}`;
    const errors = [];
    context.on('page', (page) => page.on('pageerror', (error) => errors.push(error.message)));

    const settings = await context.newPage();
    await settings.goto(`${origin}/${coursesOnly ? 'test-probe' : 'options'}.html`);
    const offscreenCount = () => settings.evaluate(async () => (await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
    })).length);
    const captureList = () => settings.evaluate(() => chrome.tabCapture.getCapturedTabs());
    const readStatus = () => debugMessage(settings, 'status');
    const expectReleased = async (description) => {
      // No popup or status request should be needed to release a finished session.
      await until(offscreenCount, (count) => count === 0, description);
      await until(captureList, (tabs) => tabs.every(({ status }) =>
        status !== 'active' && status !== 'pending'), '标签页仍被采集');
    };
    if (coursesOnly) {
      await settings.evaluate((routeSettings) => chrome.storage.local.set({ routeSettings }), simulatedRoute);
      assert.equal((await readStatus()).status, 'stopped');
      await checkCourses(context, origin, devtools, id, readStatus, expectReleased);
      assert.deepEqual(errors, []);
      process.stdout.write(`${channel}: 静音课程回归通过，未使用真实音频输出或微信录音助手\n`);
      return;
    }
    const outputList = () => settings.locator('#cable-device option').evaluateAll((options) =>
      options.filter((option) => option.value).map(({ value, label }) => ({ value, label })));
    const outputs = await until(outputList, (items) => items.length >= 2, '两路输出设备不可用');
    const multichannel = outputs.find(({ label }) => /^CABLE In 16ch(?:\s|$)/i.test(label));
    const standard = outputs.find(({ label }) => /^CABLE Input(?:\s|$)/i.test(label));
    const preferred = multichannel ?? standard;
    const cable = cableOverride === 'standard' ? standard
      : cableOverride === '16ch' ? multichannel : preferred;
    const monitor = outputs.find(({ label }) => /耳机|headphones/i.test(label))
      ?? outputs.find(({ label }) => !/CABLE|FxSound/i.test(label));
    assert.ok(cable && monitor, `未找到 VB-CABLE 与实体监听设备: ${outputs.map((item) => item.label)}`);
    assert.equal(await settings.locator('#cable-device').inputValue(), preferred?.value);
    const forbiddenMonitor = await settings.locator('#monitor-device option').evaluateAll((options) =>
      options.some((option) => /^CABLE (?:Input|In 16ch)/i.test(option.label)));
    assert.equal(forbiddenMonitor, false, '听课设备不能与标准 VB-CABLE 共用录音端点');
    await settings.locator('#monitor-device').selectOption(monitor.value);
    await settings.locator('#cable-device').selectOption(cable.value);
    await settings.locator('#save-settings').click();
    const readStored = () => settings.evaluate(async () => (await chrome.storage.local.get('routeSettings')).routeSettings);
    await until(readStored, (stored) => stored?.cableDeviceId === cable.value
      && stored.monitorDeviceId === monitor.value, '设备选择未保存');
    assert.equal(await settings.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await checkDeviceChanges(context, origin);
    await debugMessage(settings, 'volume', { volume: 0.07 });

    const popup = await context.newPage();
    await popup.goto(`${origin}/popup.html`);
    await until(() => popup.locator('#route-status').textContent(), (value) => value === '已停止', '弹窗初始状态');
    await popup.locator('#start:enabled').waitFor();
    assert.equal(await popup.locator('#toggle-pause').isEnabled(), false);
    assert.equal(await popup.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    const readVolume = () => settings.evaluate(async () => (await chrome.storage.local.get('monitorVolume')).monitorVolume);
    assert.equal(await popup.locator('#monitor-value').textContent(), '7%');
    // Close before the next throttled update. Only the final value should be saved.
    await popup.evaluate(() => {
      const slider = document.querySelector('#monitor-volume');
      for (const value of [96, 48, 0]) {
        slider.value = String(value);
        slider.dispatchEvent(new Event('input'));
      }
      window.dispatchEvent(new PageTransitionEvent('pagehide'));
    });
    await popup.close();
    await until(readVolume, (volume) => volume === 0, '关闭弹窗时丢失最后的音量设置');
    process.stdout.write(`${channel}: 加载、设备枚举、设备持久化和初始弹窗通过\n`);

    const course = await context.newPage();
    await course.goto(`${base}/course`);
    await course.getByRole('button').click();
    const other = await context.newPage();
    await other.goto(`${base}/other`);
    await other.getByRole('button').click();
    await other.waitForFunction(() => window.gain?.value === 0.5 && window.testContext.currentTime > 0.1);
    const observe = async (expectation) => {
      // Take steady-state measurements after sink or tab state changes.
      await delay(expectation === 'tone' ? 3000 : 350);
      const windows = expectation === 'tone' ? ['--seconds', '4.25', '--windows', '2'] : [];
      const result = spawnSync('python', ['-B', observer, '--expect', expectation, ...windows], {
        encoding: 'utf8', timeout: 12_000,
      });
      process.stdout.write(result.stdout ?? '');
      assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    };
    await course.bringToFront();
    const { targetInfos } = await devtools.send('Target.getTargets', { filter: [{ type: 'tab' }] });
    const target = targetInfos.find(({ url }) => url === course.url());
    assert.ok(target, '找不到准备采集的课程标签页');
    const readBadge = () => settings.evaluate(() => chrome.action.getBadgeText({}));

    // Simulate a previously saved endpoint that no longer exists.
    const validRoute = await readStored();
    await settings.evaluate((saved) => chrome.storage.local.set({
      routeSettings: { ...saved, cableDeviceId: 'missing-output' },
    }), validRoute);
    await devtools.send('Extensions.triggerAction', { id, targetId: target.targetId });
    const failed = await debugMessage(settings, 'start');
    assert.equal(failed.status, 'error', JSON.stringify(failed));
    assert.match(failed.error, /转送设备/);
    await expectReleased('启动失败后仍有音频处理页面');
    assert.equal((await readStatus()).error, failed.error, '回收页面后丢失启动错误');
    assert.equal(await readBadge(), '!');
    const diagnosis = await context.newPage();
    await diagnosis.goto(`${origin}/popup.html`);
    await diagnosis.locator('#error').waitFor();
    assert.equal(await diagnosis.locator('#error').textContent(), failed.error);
    await diagnosis.getByRole('button', { name: '清除' }).click();
    await diagnosis.locator('#error').waitFor({ state: 'hidden' });
    assert.equal(await readBadge(), '');
    await diagnosis.close();
    await settings.evaluate((routeSettings) => chrome.storage.local.set({ routeSettings }), validRoute);
    await course.bringToFront();
    await devtools.send('Extensions.triggerAction', { id, targetId: target.targetId });

    // CDP grants the toolbar action's activeTab permission. Use the settings page
    // as a message sender without focusing it because native popups are not Pages.
    const started = await debugMessage(settings, 'start');
    assert.equal(started.status, 'running', JSON.stringify(started));
    assert.equal(started.title, '测试课程');
    assert.equal(await readBadge(), 'ON');
    assert.equal(await offscreenCount(), 1);
    await course.evaluate(() => { window.gain.value = 0.1; });
    const hasSignal = (state) => state.status === 'running' && state.inputLevel > 0.2 && state.cableLevel > 0.2;
    const playing = await until(readStatus, hasSignal, '转送没有标签页信号');
    const repeated = await debugMessage(settings, 'start');
    assert.equal(repeated.tabId, started.tabId);
    assert.equal(playing.monitorVolume, 0);
    await until(readStatus, hasSignal, '监听静音时转送信号消失');
    await other.bringToFront();
    await until(readStatus, (state) => hasSignal(state) && state.tabId === started.tabId, '切换标签页后来源变化');

    const reopened = await context.newPage();
    await reopened.goto(`${origin}/popup.html`);
    await until(() => reopened.locator('#route-status').textContent(), (value) => value === '正在转送', '重新打开弹窗不同步');
    assert.match(await reopened.locator('#source-title').textContent(), /测试课程/);
    await reopened.locator('#toggle-pause').click();
    await until(readStatus, (state) => state.status === 'paused'
      && state.cableLevel === 0 && state.inputLevel > 0.2, '暂停后转送支路仍活跃');
    assert.equal(await readBadge(), 'Ⅱ');
    await reopened.locator('#toggle-pause').click();
    await until(readStatus, hasSignal, '恢复转送后没有信号');
    assert.equal(await readBadge(), 'ON');
    await reopened.close();

    await course.evaluate(() => { window.gain.value = 0; });
    await until(readStatus, (state) => state.status === 'running'
      && state.inputLevel < 0.08 && state.cableLevel < 0.08, '对照标签页声音进入了转送通道');
    await delay(silenceMs);
    assert.equal((await readStatus()).tabId, started.tabId, '静音后会话消失');
    await other.close();
    await course.bringToFront();
    await course.evaluate(() => { window.gain.value = 0.1; });
    await until(readStatus, hasSignal, '课程静音后恢复失败');
    assert.ok(playing.inputLevel < 0.85, '课程音量不像预期的低音量样本');

    if (observer) {
      await observe('tone');
      assert.equal((await debugMessage(settings, 'pause')).status, 'paused');
      await observe('quiet');
      assert.equal((await debugMessage(settings, 'resume')).status, 'running');
      await observe('tone');
    }

    if (soakMs) {
      process.stdout.write(`${channel}: 开始 10 分钟持续转送测试\n`);
      for (let elapsed = 0; elapsed < soakMs; elapsed += 60_000) {
        await delay(60_000);
        const state = await readStatus();
        assert.ok(hasSignal(state) && state.tabId === started.tabId,
          `持续转送在 ${(elapsed + 60_000) / 1000} 秒检查时失败: ${JSON.stringify(state)}`);
      }
      if (observer) await observe('tone');
      process.stdout.write(`${channel}: 10 分钟内的 10 次状态与信号检查通过\n`);
    }

    await course.evaluate(() => { window.gain.value = 0; });
    const stopped = await debugMessage(settings, 'stop');
    assert.equal(stopped.status, 'stopped');
    await expectReleased('停止后仍有音频处理页面');
    assert.equal(await readBadge(), '');
    await course.bringToFront();
    await devtools.send('Extensions.triggerAction', { id, targetId: target.targetId });
    assert.equal((await debugMessage(settings, 'start')).status, 'running');
    await course.close();
    await expectReleased('关闭课程页后仍有音频处理页面');
    await until(readBadge, (value) => value === '', '关闭课程页后工具栏仍显示转送');
    await until(readStatus, (state) => state.status === 'stopped', '关闭课程页后会话仍继续');
    if (!cableOverride) await checkCourses(context, origin, devtools, id, readStatus, expectReleased);
    assert.deepEqual(errors, []);
    process.stdout.write(`${channel}: 失败重试、标签页捕获、双路输出、信号隔离、暂停恢复、${silenceMs / 1000} 秒静音、工具栏和资源回收通过\n`);
  } finally {
    try {
      await context?.close();
    } finally {
      await rm(profile, { recursive: true, force: true, maxRetries: 6, retryDelay: 300 });
    }
  }
}

async function checkCourses(context, origin, devtools, id, readStatus, expectReleased) {
  const site = 'https://look.tongji.edu.cn';
  const course = { title: '控制原理 10月8日 第1–2节', url: `${site}/livingroom?course_id=112&sub_id=445&tenant_code=222` };
  const nextLesson = `${site}/livingroom?course_id=112&sub_id=446&tenant_code=222`;
  const monday = `${site}/livingroom?course_id=113&sub_id=450&tenant_code=222`;
  const previous = `${site}/livingroom?course_id=113&sub_id=449&tenant_code=222`;
  const weekly = `<div class="personal_course_page_container">
    <span class="week_span">10月05日 ~ 10月11日</span>
    <div class="personal_course_table">
      <div class="course_table_header"><span class="table_header_day">05 周一</span></div>
      <div class="course_table_list"><ul class="table_list_class">
        <li class="class_opt status_video_complete" onclick="window.open('${monday}')">
          <div class="class_info_wrap"><div class="opt_con_wrap"><p class="course_name">信号与系统</p></div>
          <span class="course_status status_video_complete"> 回放</span></div>
          <div class="course_idx" hidden>10:00-11:35 仅学员</div>
        </li>
        <li class="class_opt">无回放</li>
      </ul></div>
    </div></div>
    <div class="recent-learning"><ul><li onclick="window.open('${previous}')">
      <span title="信号与系统 2026-09-28第3-4节">信号与系统 2026-09-28第3-4节</span>
    </li></ul></div>`;
  const catalogue = `<div class="header-info"><p class="course_name" title="信号与系统 2026-10-05第3-4节">信号与系统</p></div>
    <div class="course-catalogue-wrapper">
      <div class="catalogue-item" onclick="window.open('${previous}')"><p class="catalogue_name">2026-09-28第3-4节</p></div>
      <div class="catalogue-item"><p class="catalogue_name">2026-09-21第3-4节</p>无回放</div>
    </div>`;
  const list = `<!doctype html><meta charset=utf-8>
    <a href="${nextLesson.replaceAll('&', '&amp;')}">控制原理 10月15日 第1–2节</a>
    <a href="${course.url.replaceAll('&', '&amp;')}">${course.title}</a>
    <a href="/login">登录</a>${weekly}`;
  const video = 'https://www.youtube.com/watch?v=ABCDEFGHIJK';
  // Generate a local PCM fixture. No course audio or personal recordings required.
  const wav = Buffer.alloc(44 + 32000 * 45);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24);
  wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(wav.length - 44, 40);
  if (!coursesOnly) {
    for (let i = 0; 44 + i * 2 < wav.length; i++) {
      wav.writeInt16LE(Math.round(Math.sin(i * 440 * 2 * Math.PI / 16000) * 3000), 44 + i * 2);
    }
  }
  const lesson = '<!doctype html><meta charset=utf-8><title>演示课</title><audio controls preload="auto" src="data:audio/wav;base64,'
    + wav.toString('base64') + '"></audio>';
  for (const host of [site, 'https://www.youtube.com']) {
    await context.route(host + '/**', (route) => {
      const path = new URL(route.request().url()).pathname;
      const url = route.request().url();
      const details = url === monday ? catalogue : url === previous
        ? '<div class="header-info"><p class="course_name" title="信号与系统 2026-09-28第3-4节">信号与系统</p></div>' : '';
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: path === '/' ? list : lesson + details });
    });
  }
  const source = await context.newPage();
  await source.goto(site + '/');
  const panel = await context.newPage();
  await panel.goto(origin + '/popup.html');
  const worker = context.serviceWorkers().find((entry) => entry.url().startsWith(origin));
  assert.ok(worker);
  await worker.evaluate(() => {
    globalThis.calls = [];
    globalThis.recorderMode = 'missing';
    chrome.runtime.sendNativeMessage = async (host, { action }) => {
      if (host !== 'cn.tongji.course_audio') throw new Error('wrong host');
      if (globalThis.recorderMode === 'missing') throw new Error('host unavailable');
      if (globalThis.recorderMode === 'busy') return { state: 'recording' };
      globalThis.calls.push(action);
      return { state: action === 'check' ? 'ready' : 'error' };
    };
    chrome.runtime.connectNative = (host) => {
      if (host !== 'cn.tongji.course_audio') throw new Error('wrong host');
      let listener;
      let closed = false;
      return {
        onMessage: { addListener: (fn) => { listener = fn; } },
        onDisconnect: { addListener() {} },
        postMessage({ action }) {
          if (closed) throw new Error('closed');
          globalThis.calls.push(action);
          const reply = () => {
            if (!closed) listener({ state: action === 'start' ? 'confirm' : 'recording' });
          };
          if (action === 'start' && globalThis.recorderMode === 'wait') globalThis.pendingConfirmation = reply;
          else queueMicrotask(reply);
        },
        disconnect() { closed = true; },
      };
    };
  });
  const selected = panel.locator('#course-list li').filter({ hasText: course.title });
  await selected.locator('.course-play:enabled').waitFor();
  assert.equal(await panel.locator('.course-open').count(), 4);
  assert.equal(await panel.locator('.course-source').count(), 2);
  await selected.locator('.course-pin').click();
  await selected.locator('.course-pin[aria-pressed="true"]').waitFor();
  const favorites = () => panel.evaluate(async () => (await chrome.storage.local.get('courseFavorites')).courseFavorites);
  assert.deepEqual(await favorites(), [course], '只应收藏所选日期对应的完整课次链接');
  await panel.locator('#add-course').click();
  await panel.locator('#course-url').fill('https://youtu.be/ABCDEFGHIJK?si=remove');
  await panel.locator('#course-name').fill('演示视频');
  await panel.locator('#save-course').click();
  await panel.getByText('演示视频').waitFor();
  await panel.reload();
  await selected.locator('.course-pin[aria-pressed="true"]').waitFor();
  await selected.locator('.course-play:enabled').waitFor();
  assert.equal(await panel.evaluate(() => document.documentElement.scrollWidth <= 360), true);
  if (process.env.WECHAT_SMOKE_PREVIEW === '1') {
    await panel.locator('main').screenshot({ path: join(scratch, 'preview.png') });
  }
  for (const [mode, explanation] of [['missing', '未连接录音助手'], ['busy', '微信已有录音']]) {
    await worker.evaluate((value) => { globalThis.recorderMode = value; }, mode);
    await source.bringToFront();
    const response = await debugMessage(panel, 'course', { course });
    assert.equal(response.status, 'error');
    assert.ok(response.error.includes(explanation), response.error);
    assert.equal(source.url(), site + '/', '预检失败不应切走用户原页面');
    await expectReleased('预检失败后有残留会话');
    await debugMessage(panel, 'clearError');
  }
  await worker.evaluate(() => { globalThis.recorderMode = 'wait'; });
  const authorizeTab = async () => {
    await source.bringToFront();
    const { targetInfos } = await devtools.send('Target.getTargets', { filter: [{ type: 'tab' }] });
    const target = targetInfos.find(({ url }) => url === source.url());
    await devtools.send('Extensions.triggerAction', { id, targetId: target.targetId });
  };
  for (const mode of ['immediate', 'cancel', 'navigate']) {
    await authorizeTab();
    const result = debugMessage(panel, 'course', { course });
    if (mode === 'immediate') {
      await debugMessage(panel, 'stop');
      assert.equal(source.url(), site + '/');
    } else {
      await Promise.race([
        until(() => worker.evaluate(() => !!globalThis.pendingConfirmation), Boolean, '等待助手确认超时'),
        result.then((state) => assert.fail('启动提前退出 ' + JSON.stringify(state))),
      ]);
      if (mode === 'cancel') await debugMessage(panel, 'stop');
      else await source.goto(nextLesson);
      await worker.evaluate(() => globalThis.pendingConfirmation());
    }
    assert.equal((await result).status, 'error');
    assert.ok(!await worker.evaluate(() => globalThis.calls.includes('confirm')), '取消或换页后不得启动微信录音');
    await expectReleased('取消或换页后未释放采集');
    await debugMessage(panel, 'clearError');
    await worker.evaluate(() => { delete globalThis.pendingConfirmation; globalThis.calls = []; });
  }
  await worker.evaluate(() => { globalThis.recorderMode = 'ready'; });
  await panel.reload();
  for (const dest of [course.url, video]) {
    if (dest === video) await panel.locator('#source-youtube').click();
    const play = (dest === video ? panel : selected).locator('.course-play:enabled');
    await play.waitFor();
    await authorizeTab();
    await play.evaluate((button) => button.click());
    const state = await until(readStatus, (s) => s.status === 'error' || (s.status === 'running' && (coursesOnly || s.inputLevel > 0.1)),
      '课程启动超时', 30000);
    assert.equal(state.status, 'running', JSON.stringify(state));
    assert.equal(source.url(), dest);
    assert.equal(state.courseUrl, dest);
    assert.equal(await source.locator('audio').evaluate((a) => a.paused), false);
    if (coursesOnly) await source.waitForFunction(() => document.querySelector('audio').currentTime > 0.1);
    if (dest === video) await source.goto(site + '/');
    else {
      await source.locator('audio').evaluate((a) => { a.currentTime = a.duration - 0.1; });
      await source.waitForFunction(() => document.querySelector('audio').ended);
    }
    await expectReleased(dest === video ? '离开课程后未停止转送' : '播放结束后未停止转送');
    await panel.bringToFront();
    await panel.reload();
    await panel.locator('.course-play:enabled').first().waitFor();
  }
  assert.deepEqual(await worker.evaluate(() => globalThis.calls), ['check', 'start', 'confirm', 'check', 'start', 'confirm']);
  for (const [label, dest] of [['课表', monday], ['目录', previous]]) {
    const entry = panel.locator('#course-list li').filter({ has: panel.getByText(label, { exact: true }) });
    await entry.locator('.course-play:enabled').waitFor();
    assert.equal(await panel.getByText(/2026-09-21/).count(), 0);
    await authorizeTab();
    await entry.locator('.course-play').evaluate((button) => button.click());
    const state = await until(readStatus, (s) => s.status === 'error' || s.status === 'running', label + '启动超时', 26000);
    assert.equal(state.status, 'running', JSON.stringify(state));
    assert.equal(source.url(), dest);
    assert.equal(state.courseUrl, dest);
    await debugMessage(panel, 'stop');
    await expectReleased('课表播放未释放');
    await panel.bringToFront();
    await panel.reload();
  }
  await source.goto('https://www.youtube.com/watch?v=KJIHGFEDCBA');
  await source.bringToFront();
  await panel.reload();
  await panel.locator('#source-youtube[aria-pressed="true"]').waitFor();
  await panel.getByRole('button', { name: '演示课', exact: true }).waitFor();
  assert.equal(await panel.locator('.course-open').first().textContent(), '演示课');
  assert.equal(await panel.locator('.course-pin').first().getAttribute('aria-pressed'), 'false');
  assert.deepEqual(await favorites(), [{ title: '演示视频', url: video }, course]);
  await source.close();
  await panel.close();
  process.stdout.write('模拟同济及 YouTube 页面、收藏、自动播放、录音助手调用与清理通过\n');
}

await mkdir(scratch, { recursive: true });
if (coursesOnly) {
  for (const channel of testChannels) await checkBrowser(channel);
} else {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    for (const channel of testChannels) await checkBrowser(channel, base);
  } finally {
    server.close();
  }
}

async function checkDeviceChanges(context, origin) {
  const page = await context.newPage();
  try {
    await page.addInitScript(() => {
      const media = new EventTarget();
      media.getUserMedia = async () => { throw new Error('刷新不应重新请求麦克风权限'); };
      media.enumerateDevices = async () => {
        if (media.mode === 'fail') throw new Error('设备枚举失败');
        const { routeSettings } = await chrome.storage.local.get('routeSettings');
        const outputs = [
          [routeSettings.monitorDeviceId, '耳机 A'], ['other', '耳机 B'], ['backup', 'CABLE In 16ch'],
        ];
        if (media.mode !== 'missing') outputs.push([routeSettings.cableDeviceId, 'CABLE Input']);
        // The selected cable disappears while the previous snapshot is still in flight.
        if (media.mode === 'burst') media.change('missing');
        return outputs.map(([deviceId, label]) => ({ deviceId, label, kind: 'audiooutput' }));
      };
      media.change = (mode) => {
        media.mode = mode;
        media.dispatchEvent(new Event('devicechange'));
      };
      Object.defineProperty(navigator, 'mediaDevices', { value: media });
    });
    await page.goto(`${origin}/options.html`);
    const change = (mode) => page.evaluate((value) => navigator.mediaDevices.change(value), mode);
    const monitor = page.locator('#monitor-device');
    const cable = page.locator('#cable-device');
    const save = page.locator('#save-settings');
    await page.locator('#save-settings:enabled').waitFor();
    const original = await cable.inputValue();
    await change('burst');
    await until(() => cable.inputValue(), (id) => id === '', '刷新期间遗漏设备断开事件');
    await monitor.selectOption('other');
    await page.locator('#authorize').click();
    await page.locator('#authorize:enabled').waitFor();
    assert.equal(await cable.inputValue(), '', '不能擅自改选另一条虚拟音频线');
    assert.equal(await save.isDisabled(), true);
    await change('connected');
    await page.locator('#save-settings:enabled').waitFor();
    assert.equal(await cable.inputValue(), original);
    assert.equal(await monitor.inputValue(), 'other');

    await change('fail');
    await page.locator('#device-status[data-tone="error"]').waitFor();
    assert.ok(await save.isDisabled() && await monitor.isDisabled() && await cable.isDisabled());
    await page.evaluate(() => { navigator.mediaDevices.mode = 'connected'; });
    await page.locator('#authorize').click();
    await page.locator('#save-settings:enabled').waitFor();
    assert.equal(await cable.inputValue(), original);
    assert.equal(await monitor.inputValue(), 'other');

    await cable.selectOption('other');
    assert.equal(await save.isDisabled(), true, '不能将同一设备用于两路输出');
    await cable.selectOption(original);
    // The endpoint vanishes without notifying the page first.
    await page.evaluate(() => { navigator.mediaDevices.mode = 'missing'; });
    await save.click();
    await until(() => cable.inputValue(), (id) => id === '', '保存时未重新确认设备');
    const saved = await page.evaluate(async () => (await chrome.storage.local.get('routeSettings')).routeSettings);
    assert.notEqual(saved.monitorDeviceId, 'other', '转送设备离线时不应保存新配置');
  } finally {
    await page.close();
  }
}
