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
const coursesOnly = process.argv.includes('--courses-only') || process.env.WECHAT_SMOKE_COURSES_ONLY === '1';
const preview = process.env.WECHAT_SMOKE_PREVIEW === '1';
const simulatedRoute = { monitorDeviceId: 'test-monitor', cableDeviceId: 'test-cable', monitorVolume: 1 };
const channels = process.argv.slice(2).filter(arg => arg !== '--courses-only');
const testChannels = channels.length ? channels : ['chrome', 'msedge'];
assert.ok(testChannels.every((channel) => ['chrome', 'msedge'].includes(channel)),
  '请指定 chrome 或 msedge。');
const longRun = process.env.WECHAT_SMOKE_LONG === '1';
const silenceMs = longRun ? 62_000 : 1700;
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
  await writeFile(join(copy, 'test-probe.html'), '<!doctype html><title>课程回归测试</title>');

  // Only the segmented fixture sets this worker override. All other playback
  // uses the actual two-hour limit, including the normal course smoke tests.
  const playback = join(copy, 'playback.js');
  const player = await readFile(playback, 'utf8');
  assert.match(player, /export const RECORDING_SEGMENT_MS = 7_?200_?000;/);
  const args = 'args: [action, segmentId, RECORDING_SEGMENT_MS]';
  assert.equal(player.split(args).length, 2, '未能在临时副本中定位分段计时参数');
  await writeFile(playback, player.replace(args, 'args: [action, segmentId, globalThis.testSegmentMs ?? RECORDING_SEGMENT_MS]'));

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
    async setSinkId(id) { this.sinkId = id; testSinks.add(id); },
    async play() { this.paused = false; testPlaying.add(this); },
    pause() { this.paused = true; testPlaying.delete(this); testPaused.push(this.sinkId); }
  })`;
  // Remember every opened sink, even one that was muted or immediately closed.
  const inspect = `
    const testSinks = new Set();
    const testPlaying = new Set();
    const testPaused = [];
    let probe;
    chrome.runtime.onMessage.addListener((message, sender, respond) => {
      if (sender.id !== chrome.runtime.id || message?.target !== 'test-outputs') return;
      if (message.probe && active && !probe) {
        // A real Web Audio tone, entirely inside the throwaway offscreen
        // context. Read the mixed output stream after the cable gain.
        const ctx = active.context;
        const oscillator = ctx.createOscillator();
        const gain = ctx.createGain();
        gain.gain.value = 0.1;
        oscillator.connect(gain).connect(active.inputMeter.node);
        const meter = ctx.createAnalyser();
        ctx.createMediaStreamSource(active.cable.destination.stream).connect(meter);
        oscillator.start();
        probe = () => {
          const data = new Float32Array(meter.fftSize);
          meter.getFloatTimeDomainData(data);
          return Math.max(...data);
        };
      }
      respond({
        peak: probe?.(),
        opened: [...testSinks],
        playing: [...testPlaying].map(player => player.sinkId),
        paused: testPaused,
        cableGain: active?.cable.gain.gain.value,
        monitorGain: active?.monitor?.gain.gain.value ?? null,
      });
    });`;
  await writeFile(file, `navigator.mediaDevices.enumerateDevices = async () => ${JSON.stringify(outputs)};\n`
    + script.replace(factory, sink) + inspect);
}

function readTestOutputs(panel) {
  return panel.evaluate(() => chrome.runtime.sendMessage({ target: 'test-outputs' }));
}

async function checkVirtualSignal(panel, audible) {
  const samples = await until(() => panel.evaluate(() =>
    chrome.runtime.sendMessage({ target: 'test-outputs', probe: true })),
  sample => audible ? sample.peak > 0.07 : sample.peak === 0, '模拟虚拟线采样与转送状态不符');
  if (audible) assert.ok(samples.peak < 0.11, '转送增益异常');
}

async function checkQuietOutput(panel, state) {
  assert.equal(state.monitorVolume, 0, '静音录课时监听音量应始终为零');
  assert.equal(await panel.locator('#quiet-mode').isChecked(), true);
  const output = await readTestOutputs(panel);
  assert.deepEqual(output.opened, [simulatedRoute.cableDeviceId], '静音任务不能打开本地监听设备');
  assert.deepEqual(output.playing, [simulatedRoute.cableDeviceId]);
  assert.equal(output.monitorGain, null, '静音时不应创建监听支路');
  assert.equal(output.cableGain, state.status === 'paused' ? 0 : 1, '静音仅应关闭本地监听，转送支路由暂停键控制');
}

async function checkLiveMonitor(panel, readStatus, recording) {
  const { cableDeviceId, monitorDeviceId } = simulatedRoute;
  for (const volume of [0.7, 0]) {
    // Keep the course tab active while operating the test popup.
    await panel.locator('#quiet-mode:enabled').evaluate(input => input.click());
    const state = await until(readStatus, s => s.status === 'running' && s.monitorVolume === volume,
      volume ? '录课中未恢复 70% 监听音量' : '录课中未关闭监听');
    assert.equal(state.tabId, recording.tabId);
    assert.equal(state.courseUrl, recording.courseUrl);
    await panel.locator('#monitor-value').filter({ hasText: volume ? /^70%$/ : /^0%$/ }).waitFor({ state: 'attached' });
    assert.equal(await panel.locator('#quiet-mode').isChecked(), volume === 0);
    const output = await readTestOutputs(panel);
    assert.equal(output.cableGain, 1, '切换监听时应保持全音量转送');
    assert.deepEqual(output.playing, volume ? [cableDeviceId, monitorDeviceId] : [cableDeviceId]);
    assert.deepEqual(output.paused, volume ? [] : [monitorDeviceId], '切换监听时不应中断转送设备');
    if (volume) assert.ok(Math.abs(output.monitorGain - volume) < 1e-6, '监听设备实际增益应为 70%');
    else assert.equal(output.monitorGain, null, '恢复静音后应释放监听支路');
    await checkVirtualSignal(panel, true);
  }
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
    const manifestPath = join(copy, 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    manifest.permissions = manifest.permissions.filter((permission) => permission !== 'nativeMessaging');
    await writeFile(manifestPath, JSON.stringify(manifest));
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
      // Simulate an upgrade with both versions of the previous volume setting.
      await settings.evaluate(routeSettings => chrome.storage.local.set({ routeSettings, monitorVolume: 0.7 }), simulatedRoute);
      const initial = await readStatus();
      assert.equal(initial.status, 'stopped');
      assert.equal(initial.monitorVolume, 0, '升级后应默认静音，不能直接播放旧的监听音量');
      await checkDeviceChanges(context, origin);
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
    const monitor = outputs.find(({ label }) => /耳机|headphones|headset/i.test(label))
      ?? outputs.find(({ label }) => !/CABLE|FxSound/i.test(label));
    assert.ok(cable && monitor, `未找到 VB-CABLE 与实体监听设备，请检查输出列表（共 ${outputs.length} 个设备）`);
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

function courseFolder(panel, subject, lessonTitle) {
  const folders = panel.locator('#course-list section.course-folder').filter({
    has: panel.locator('button.folder-toggle').filter({ hasText: subject }),
  });
  return lessonTitle ? folders.filter({ has: panel.locator('li').filter({ hasText: lessonTitle }) }) : folders;
}

async function revealCourse(row) {
  await row.waitFor({ state: 'attached' });
  const toggle = row.locator('xpath=ancestor::section[contains(@class,"course-folder")]').locator('.folder-toggle');
  if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
  await row.locator('.course-open').waitFor();
}

async function selectSeries(panel, worker, subject, lessonTitle, status = '录音输入就绪') {
  const before = await worker.evaluate(() => globalThis.calls);
  await courseFolder(panel, subject, lessonTitle).locator('button.folder-batch:enabled').click();
  const heading = panel.locator('#batch-group');
  await heading.waitFor();
  assert.ok((await heading.textContent()).includes(subject), '应进入指定课程的连播列表');
  await panel.locator('#recorder-check-status').filter({ hasText: status }).waitFor();
  assert.deepEqual(await worker.evaluate(() => globalThis.calls), [...before, 'check'], '进入勾选页只检查一次录音输入');
  assert.ok(await worker.evaluate(() => globalThis.deviceEvents.every(event => event === 'probe')),
    '勾选页检查输入不能切换设备或开始录音');
}

async function trackNewTabs(panel) {
  const handle = await panel.evaluateHandle(() => {
    const created = [];
    const track = tab => created.push(tab.id);
    chrome.tabs.onCreated.addListener(track);
    return () => {
      chrome.tabs.onCreated.removeListener(track);
      return created;
    };
  });
  return async () => {
    const created = await handle.evaluate(stop => stop());
    await handle.dispose();
    return created;
  };
}

// A task may have several input probes and recorder ports, but its device
// lease spans the entire task, including all lessons and their note exports.
async function checkDeviceLease(worker, description) {
  const events = await until(() => worker.evaluate(() => globalThis.deviceEvents),
    log => !log.includes('route') || log.includes('disconnect'), description + '，设备租约未断开', 4000);
  const start = events.indexOf('route');
  const before = start < 0 ? events : events.slice(0, start);
  assert.ok(before.every(action => action === 'probe'), '切换设备之前仅可检查输入 ' + JSON.stringify(events));
  if (start >= 0) {
    assert.deepEqual(events.slice(start - 1, start + 2), ['probe', 'route', 'routed'], '先检查输入，再等待设备切换成功');
    assert.deepEqual(events.slice(-3), ['restore', 'restored', 'disconnect'], '确认恢复设备后才能断开租约');
    assert.ok(events.slice(start + 2, -3).every(action => ['probe', 'start', 'lesson', 'confirm', 'finish'].includes(action)),
      '一次录音或整组连播只应切换和恢复一次设备 ' + JSON.stringify(events));
  }
  await worker.evaluate(() => { globalThis.deviceEvents.length = 0; });
}

function sampleLesson(seconds) {
  // Generate a local PCM fixture. No course audio or personal recordings required.
  const wav = Buffer.alloc(44 + 32000 * seconds);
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
  return '<!doctype html><meta charset=utf-8><title>演示课</title><audio controls preload="auto" src="data:audio/wav;base64,'
    + wav.toString('base64') + '"></audio>';
}

async function checkCourses(context, origin, devtools, id, readStatus, waitForRelease) {
  const site = 'https://look.tongji.edu.cn';
  const subject = coursesOnly ? '工程热力学与传热学' : '控制原理';
  const course = { title: `${subject} 10月8日 第1–2节`, url: `${site}/livingroom?course_id=112&sub_id=445&tenant_code=222` };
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
    <a href="${nextLesson.replaceAll('&', '&amp;')}">${subject} 10月15日 第1–2节</a>
    <a href="${course.url.replaceAll('&', '&amp;')}">${course.title}</a>
    <a href="/login">登录</a>${weekly}`;
  const video = 'https://www.youtube.com/watch?v=ABCDEFGHIJK';
  const lesson = sampleLesson(45);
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
  const expectReleased = async description => {
    await waitForRelease(description);
    await checkDeviceLease(worker, description);
  };
  await worker.evaluate(() => {
    globalThis.calls = [];
    globalThis.deviceEvents = [];
    globalThis.recorderMode = 'missing';
    chrome.runtime.sendNativeMessage = async (host, { action, speakers }) => {
      if (host !== 'cn.tongji.course_audio') throw new Error('wrong host');
      if (action !== 'probe' || speakers !== true) {
        globalThis.deviceEvents.push('invalid probe');
        throw new Error('课程检查需要 probe 和 speakers:true');
      }
      globalThis.deviceEvents.push('probe');
      if (globalThis.recorderMode === 'missing') throw new Error('host unavailable');
      if (globalThis.recorderMode === 'busy') return { state: 'recording' };
      if (globalThis.recorderMode === 'check-source') {
        const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        globalThis.preflightUrl = active?.pendingUrl ?? active?.url;
      }
      globalThis.calls.push('check');
      if (globalThis.recorderMode === 'wrong-input') {
        return { state: 'error', message: '请先将 Windows 默认录音设备设为 CABLE Output。' };
      }
      return { state: 'ready' };
    };
    chrome.runtime.connectNative = (host) => {
      if (host !== 'cn.tongji.course_audio') throw new Error('wrong host');
      let listener;
      let closed = false;
      let kind;
      return {
        onMessage: { addListener: (fn) => { listener = fn; } },
        onDisconnect: { addListener() {} },
        postMessage({ action, speakers }) {
          if (closed) throw new Error('closed');
          globalThis.deviceEvents.push(action);
          if (action === 'route' || action === 'restore') {
            if (action === 'route' ? kind || speakers !== true : kind !== 'device') {
              globalThis.deviceEvents.push('invalid lease');
              throw new Error('切换必须指定 speakers:true，恢复必须使用原租约端口');
            }
            kind = 'device';
            const state = action === 'route' ? 'routed' : 'restored';
            queueMicrotask(() => {
              if (closed) return;
              globalThis.deviceEvents.push(state);
              listener({ state });
            });
            return;
          }
          if (kind === 'device') throw new Error('录音与设备切换必须使用独立端口');
          kind = 'recorder';
          globalThis.calls.push(action);
          const reply = () => {
            if (closed) return;
            if (action === 'finish') {
              if (globalThis.recorderMode === 'hold-summary') return;
              if (globalThis.recorderMode === 'summary-error') {
                listener({ state: 'error', message: '未取得本节摘要。' });
                return;
              }
              const number = globalThis.calls.filter((item) => item === 'finish').length;
              const summary = `第${number}课模拟摘要。本次课程讨论热力学第一定律和能量守恒，`
                + '通过封闭系统的热量与功计算内能变化，并通过典型传热过程解释温差、热阻和热流量之间的关系。';
              listener({ state: 'notes', summary, transcript: '' });
            } else if (action === 'start' || action === 'lesson') listener({ state: 'confirm' });
            else if (action === 'confirm') {
              listener({ state: 'recording' });
              if (globalThis.recorderMode === 'mid-lesson-stop') globalThis.dropRecorder = () =>
                listener({ state: 'error', message: '微信录音已中断或切换。' });
            }
            else throw new Error(`意外的录音助手操作 ${action}`);
          };
          if (action === 'start' && globalThis.recorderMode === 'wait') globalThis.pendingConfirmation = reply;
          else if (action === 'finish' && globalThis.recorderMode === 'hold-segment') globalThis.pendingSummary = reply;
          else if (action === 'lesson' && globalThis.recorderMode === 'hold-continuation') globalThis.pendingContinuation = reply;
          else queueMicrotask(reply);
        },
        disconnect() {
          if (!closed && kind === 'device') globalThis.deviceEvents.push('disconnect');
          closed = true;
        },
      };
    };
  });
  const selected = panel.locator('#course-list li').filter({ hasText: course.title });
  await selected.locator('.course-play:enabled').waitFor({ state: 'attached' });
  if (coursesOnly) {
    const quiet = panel.locator('#quiet-mode');
    await panel.locator('#quiet-mode:enabled').waitFor();
    assert.equal(await quiet.isChecked(), true);
    assert.equal(await panel.locator('#monitor-value').textContent(), '0%');
    await quiet.uncheck();
    await until(readStatus, state => state.monitorVolume === 0.7, '取消静音应恢复上次的 70% 监听音量');
    await panel.locator('#monitor-value').filter({ hasText: /^70%$/ }).waitFor({ state: 'attached' });
    await quiet.check();
    await until(readStatus, state => state.monitorVolume === 0, '重新勾选后未停止监听');
    assert.equal(await panel.locator('#quiet-mode').isChecked(), true);
  }
  const folder = courseFolder(panel, subject, course.title);
  const toggle = folder.locator('.folder-toggle');
  assert.equal(await panel.locator('#course-list .course-folder').count(), 2, '两门课应分成两个课程文件夹');
  assert.equal(await folder.locator('li').count(), 2);
  assert.equal(await courseFolder(panel, '信号与系统').locator('li').count(), 2);
  assert.equal(await panel.locator('.course-open').count(), 4);
  assert.equal(await panel.locator('.course-source').count(), 2);
  await revealCourse(selected);
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  await toggle.click();
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(await selected.locator('.course-open').isVisible(), false);
  assert.equal(await folder.locator('li').count(), 2, '折叠应保留已加载课次');
  await revealCourse(selected);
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
  await panel.locator('#refresh-courses:enabled').waitFor();
  await revealCourse(selected);
  await selected.locator('.course-pin[aria-pressed="true"]').waitFor();
  await selected.locator('.course-play:enabled').waitFor();
  assert.equal(await panel.evaluate(() => document.documentElement.scrollWidth <= 360), true);
  if (coursesOnly) assert.equal(await panel.locator('#save-single').isChecked(), false);
  if (preview) {
    await panel.locator('#refresh-courses:enabled').waitFor();
    await panel.locator('main').screenshot({ path: join(scratch, 'preview.png') });
  }
  for (const [mode, explanation] of [['missing', '未连接录音助手'], ['busy', '微信已有录音']]) {
    await worker.evaluate((value) => { globalThis.recorderMode = value; }, mode);
    await source.bringToFront();
    const response = await debugMessage(panel, 'course', { course });
    assert.equal(response.status, 'error');
    assert.ok(response.error.includes(explanation), response.error);
    assert.equal(source.url(), site + '/', '预检失败不应切走用户原页面');
    assert.ok(await worker.evaluate(() => globalThis.deviceEvents.every(event => event === 'probe')),
      '助手未连接或忙碌时不应切换设备');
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
    else {
      await panel.locator('#refresh-courses:enabled').waitFor();
      await revealCourse(selected);
    }
    const play = (dest === video ? panel : selected).locator('.course-play:enabled');
    await play.waitFor();
    await authorizeTab();
    await play.evaluate((button) => button.click());
    const state = await until(readStatus, (s) => s.status === 'error' || (s.status === 'running' && (coursesOnly || s.inputLevel > 0.1)),
      '课程启动超时', 30000);
    assert.equal(state.status, 'running', JSON.stringify(state));
    assert.equal(source.url(), dest);
    assert.equal(state.courseUrl, dest);
    assert.deepEqual(await worker.evaluate(() => globalThis.deviceEvents.slice(-4)),
      ['route', 'routed', 'start', 'confirm'], '单节录音播放期间应持有设备租约');
    assert.equal(await source.locator('audio').evaluate((a) => a.paused), false);
    if (coursesOnly) {
      await source.waitForFunction(() => document.querySelector('audio').currentTime > 0.1);
      await checkQuietOutput(panel, state);
      if (dest === course.url) {
        await checkVirtualSignal(panel, true);
        const paused = await debugMessage(panel, 'pause');
        assert.equal(paused.status, 'paused');
        await checkQuietOutput(panel, paused);
        await checkVirtualSignal(panel, false);
        const resumed = await debugMessage(panel, 'resume');
        assert.equal(resumed.status, 'running');
        await checkQuietOutput(panel, resumed);
        await checkVirtualSignal(panel, true);
        await checkLiveMonitor(panel, readStatus, resumed);
        process.stdout.write('录课静音、暂停、恢复和开关监听的模拟转送音轨采样通过\n');
      }
    }
    if (dest === video) await source.goto(site + '/');
    else {
      await source.locator('audio').evaluate((a) => { a.currentTime = a.duration - 0.1; });
      await source.waitForFunction(() => document.querySelector('audio').ended);
    }
    await expectReleased(dest === video ? '离开课程后未停止转送' : '播放结束后未停止转送');
    await panel.bringToFront();
    await panel.reload();
    await panel.locator('.course-play:enabled').first().waitFor({ state: 'attached' });
  }
  assert.deepEqual(await worker.evaluate(() => globalThis.calls), ['check', 'start', 'confirm', 'check', 'start', 'confirm']);
  for (const [label, dest] of [['课表', monday], ['目录', previous]]) {
    const entry = panel.locator('#course-list li').filter({ has: panel.getByText(label, { exact: true }) });
    await revealCourse(entry);
    await entry.locator('.course-play:enabled').waitFor();
    assert.equal(await panel.getByText(/2026-09-21/).count(), 0);
    await authorizeTab();
    await entry.locator('.course-play').evaluate((button) => button.click());
    const state = await until(readStatus, (s) => s.status === 'error' || s.status === 'running', label + '启动超时', 26000);
    assert.equal(state.status, 'running', JSON.stringify(state));
    assert.equal(source.url(), dest);
    assert.equal(state.courseUrl, dest);
    if (coursesOnly) {
      await checkQuietOutput(panel, state);
      await source.waitForFunction(() => {
        const player = document.querySelector('audio');
        return player && !player.paused && player.currentTime > 0.1;
      });
    }
    const stopped = await debugMessage(panel, 'stop');
    await expectReleased('课表播放未释放');
    if (coursesOnly) {
      assert.equal(stopped.status, 'stopped');
      assert.ok(await source.locator('audio').evaluate(player => player.paused && !player.ended),
        '中途停止自动录音后应暂停网页播放器，避免释放采集后外放');
    }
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
  assert.equal(await panel.locator('#course-list .course-folder').count(), 0, 'YouTube 视频应平铺显示');
  assert.deepEqual(await favorites(), [{ title: '演示视频', url: video }, course]);
  if (coursesOnly) {
    await authorizeTab();
    const manual = await debugMessage(panel, 'start');
    assert.equal(manual.status, 'running');
    await checkQuietOutput(panel, manual);
    await source.locator('audio').evaluate(player => player.play());
    await debugMessage(panel, 'stop');
    await waitForRelease('手动静音转送未完全释放');
    assert.deepEqual(await worker.evaluate(() => globalThis.deviceEvents.splice(0)),
      ['route', 'routed', 'restore', 'restored', 'disconnect'], '手动转送只切换并恢复设备，不调用录音笔');
    assert.ok(await source.locator('audio').evaluate(player => player.paused && !player.ended),
      '手动静音转送停止前应暂停原标签页的播放器');
    await panel.bringToFront();
    await panel.reload();
    await panel.locator('#source-tongji').click();
    await panel.locator('#course-search').fill(subject);
    await selected.locator('.course-open').waitFor();
    assert.equal(await panel.locator('#course-list .course-folder').count(), 1);
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true', '仅一门课程时应自动展开');
    const session = { source, panel, worker, course, authorizeTab, readStatus, expectReleased };
    await checkResume(session);
    await checkBatch({ ...session, subject, urls: [course.url, nextLesson] });
    await checkResumeFirst(session, subject, nextLesson);
    await checkSingleNote(session);
    await checkRestoredCard(session, site, previous);
    await checkDynamicSeries(session, subject, lesson);
    await checkSequentialLookup(session, subject, lesson);
    await checkSegmentedBatch(session);
    await checkInterruptedRecording(session, nextLesson);
    await checkBilibili(session, lesson);
  }
  await source.close();
  if (coursesOnly) await checkRecognition(panel, site);
  await panel.close();
  process.stdout.write('模拟同济及 YouTube 页面、收藏、自动播放、录音助手调用与清理通过\n');
}

async function checkBilibili(session, lesson) {
  const { source, panel, worker, course, authorizeTab, readStatus, expectReleased } = session;
  const context = panel.context();
  const host = 'https://www.bilibili.com';
  const video = host + '/video/BV1ab411c7de/';
  const p2 = video + '?p=2';
  const p3 = video + '?p=3';
  const bookmark = p3 + '&t=9';
  const series = host + '/video/BV1cd411e7fg/';
  const directory = `<div id="multi_page"><ul class="cur-list">
    <li><a href="${series}?p=1"><span class="part">P1 热力学基础</span></a></li>
    <li><a href="/video/BV1ef411g7hi/?p=3"><span class="part">无关视频广告</span></a></li>
    <li><a href="${series}?p=2&amp;spm_id_from=demo"><span class="part">P2 能量守恒</span></a></li>
  </ul></div>`;
  // Even a second, equally sized video must not be chosen over the main player.
  const fixture = lesson.replace('<audio ', '<div class="bpx-player-video-wrap"><video width="320" height="180" ')
    .replace('</audio>', '</video></div><script>const extra = document.querySelector("video").cloneNode(true);'
      + 'extra.id = "related-video"; document.body.prepend(extra);</script>');
  const match = host + '/**';
  await context.setOffline(true);
  await context.route(match, route => {
    const grouped = route.request().url().startsWith(series);
    const body = fixture.replace('演示课', grouped ? '热力学分集演示' : '流体力学演示') + (grouped ? directory : '');
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body });
  });
  const saved = () => panel.evaluate(() => chrome.storage.local.get(['courseFavorites', 'courseProgress']));
  const before = await saved();
  const notes = await readNotes(panel);
  const player = source.locator('.bpx-player-video-wrap video');
  const rows = panel.locator('#course-list li');
  const bili = panel.locator('#source-bilibili');
  const loadPopup = async url => {
    await source.goto(url);
    await source.bringToFront();
    await panel.reload();
    await panel.locator('#source-bilibili[aria-pressed="true"]').waitFor();
    await panel.bringToFront();
  };
  const fits = async () => assert.ok(await panel.evaluate(() =>
    innerWidth === 360 && document.documentElement.scrollWidth <= innerWidth &&
    [...document.querySelectorAll('main, .library-header, .library-sources, #course-list, #batch-panel')]
      .every(node => node.scrollWidth <= node.clientWidth)), '360px 弹窗出现横向溢出');
  const play = async (button, url) => {
    await button.waitFor();
    await authorizeTab();
    await button.evaluate(node => node.click());
    const state = await until(readStatus, s => s.status === 'error' || s.status === 'running',
      'B 站视频录音未启动', 30000);
    assert.equal(state.status, 'running', JSON.stringify(state));
    assert.equal(state.courseUrl, url);
    assert.ok(await player.evaluate(media => !media.paused));
    assert.ok(await source.locator('#related-video').evaluate(media => media.paused));
    await checkQuietOutput(panel, state);
  };
  const seek = async (url, seconds) => {
    await player.evaluate((media, at) => { media.currentTime = at; }, seconds);
    await until(async () => (await saved()).courseProgress?.find(entry => entry.url === url),
      entry => entry && Math.abs(entry.seconds - seconds) < 2, 'B 站分 P 进度未保存');
  };
  try {
    await loadPopup(p2 + '&spm_id_from=fixture&utm_source=demo');
    assert.match(await bili.innerText(), /B\s*站/);
    const current = rows.filter({ hasText: '流体力学演示' });
    await current.locator('.course-pin').click();
    await current.locator('.course-pin[aria-pressed="true"]').waitFor();
    assert.equal(await rows.count(), 1);
    assert.deepEqual((await saved()).courseFavorites.map(item => item.url),
      [p2, ...before.courseFavorites.map(item => item.url)], '收藏当前分 P 时应保留 p 并去掉跟踪参数');
    await fits();
    await panel.locator('#source-youtube').click();
    await rows.filter({ hasText: '演示视频' }).waitFor();
    assert.equal(await current.count(), 0);
    await fits();
    await panel.locator('#source-tongji').click();
    await rows.filter({ hasText: course.title }).first().waitFor({ state: 'attached' });
    assert.equal(await current.count(), 0);
    await fits();
    await bili.click();
    await play(current.locator('.course-play:enabled'), p2);
    await seek(p2, 20);
    await source.evaluate(url => history.pushState(null, '', url), p3);
    await expectReleased('B 站同页切换分 P 后未停止采集');
    assert.deepEqual(await worker.evaluate(() => globalThis.calls.splice(0)), ['check', 'start', 'confirm']);
    assert.deepEqual(await readNotes(panel), notes, '普通录音不得写入笔记');

    await source.goto(new URL('/', course.url).href);
    await panel.bringToFront();
    await panel.reload();
    await bili.click();
    await current.locator('.course-resume').waitFor();
    await panel.locator('#add-course').click();
    await panel.locator('#course-url').fill(bookmark + '&spm_id_from=demo');
    await panel.locator('#course-name').fill('分 P 定点播放');
    await panel.locator('#save-course').click();
    const marked = rows.filter({ hasText: '分 P 定点播放' });
    await marked.locator('.course-pin[aria-pressed="true"]').waitFor();
    assert.equal((await saved()).courseFavorites[0].url, bookmark);
    assert.equal(await panel.locator('#course-list .course-folder').count(), 0, '指定起点的收藏应始终独立显示');
    await fits();
    await panel.locator('#save-single').check();
    await play(marked.locator('.course-play:enabled'), bookmark);
    const position = await player.evaluate(media => media.currentTime);
    assert.ok(position >= 8.8 && position < 12, 'P3 应从指定的第 9 秒起录，实际为 ' + position);
    await seek(p3, 14);
    assert.ok((await saved()).courseProgress.some(item => item.url === p2 && item.seconds >= 19));
    await player.evaluate(media => { media.currentTime = media.duration - 0.1; });
    await expectReleased('B 站单节保存后未释放采集');
    assert.deepEqual(await worker.evaluate(() => globalThis.calls.splice(0)), ['check', 'lesson', 'confirm', 'finish']);
    const progress = (await saved()).courseProgress.filter(item => item.url.startsWith(video));
    assert.deepEqual(progress.map(item => item.url), [p2], '听完 P3 只能移除该分 P 的进度');
    const added = (await readNotes(panel)).filter(file => file.text.includes(video));
    assert.equal(added.length, 1);
    assert.ok(added[0].text.includes('(' + p3 + ')') && added[0].text.includes('第1课模拟摘要'));
    await panel.evaluate(snapshot => chrome.storage.local.set(snapshot), before);
    await loadPopup(series + '?p=2');
    await checkBilibiliParts(session, series, player, fits);
    await checkBilibiliPod(session, fixture, loadPopup, fits);
  } finally {
    await context.unroute(match);
    await context.setOffline(false);
  }
  process.stdout.write('B 站普通视频、分 P 进度与定点收藏、换 P 停录、新旧分集目录、单节与两节独立笔记通过\n');
}

async function checkBilibiliPod({ source, panel, worker }, fixture, loadPopup, fits) {
  const base = 'https://www.bilibili.com/video/BV1gh411i7jk/';
  const current = base + '?p=2';
  const titles = ['搭建示例模型', '调整示例参数', '检查模拟结果'];
  const rows = panel.locator('#course-list li');
  // The popup shows the current tab before the injected scan has returned.
  // Wait for the real result so a rejected directory cannot pass prematurely.
  await panel.addInitScript(url => {
    if (location.pathname !== '/popup.html') return;
    const execute = chrome.scripting.executeScript.bind(chrome.scripting);
    chrome.scripting.executeScript = async request => {
      const frames = await execute(request);
      if (request.args?.[0] === url) globalThis.podScan = frames[0]?.result;
      return frames;
    };
  }, current);
  for (const [count, active] of [[2, 2], [3, 1], [3, 2]]) {
    const items = titles.slice(0, count).map((title, i) =>
      `<div class="video-pod__item${i + 1 === active ? ' active' : ''}" data-key="${[930, 415, 728][i]}">`
      + `<span class="title-txt">${title}</span></div>`).join('');
    const body = fixture.replace('演示课', '模拟分集样例') + `<div class="video-pod">
      <div class="video-pod__header"><span class="amt">（2/3）</span></div>
      <div class="video-pod__list multip">${items}</div></div>`;
    await source.route(current, route => route.fulfill({ contentType: 'text/html; charset=utf-8', body }), { times: 1 });
    await loadPopup(current);
    await panel.waitForFunction(() => Array.isArray(globalThis.podScan));
    if (count !== 3 || active !== 2) {
      assert.deepEqual(await panel.evaluate(() => globalThis.podScan), [], '目录残缺或当前项错位时不能推测分 P');
      assert.deepEqual(await rows.evaluateAll(items => items.map(item => item.dataset.key)), [current]);
      assert.equal(await panel.locator('#course-list .folder-batch').count(), 0);
      continue;
    }
    await panel.locator('#course-list .folder-batch:enabled').waitFor();
    assert.deepEqual(await rows.evaluateAll(items => items.map(item => item.dataset.key)), [base, current, base + '?p=3'],
      '分 P 应按目录顺序生成地址，不能使用 data-key 作为分 P 编号');
    assert.equal(await rows.locator('.course-open[aria-current="page"]').count(), 1);
    assert.equal(await rows.nth(1).locator('.course-open').getAttribute('aria-current'), 'page');
    await selectSeries(panel, worker, '模拟分集样例');
    const labels = panel.locator('#batch-lessons label');
    assert.equal(await labels.count(), 3);
    for (const [i, title] of titles.entries()) {
      assert.ok((await labels.nth(i).textContent()).includes(title));
      assert.equal(await labels.nth(i).locator('.current-replay').count(), i === 1 ? 1 : 0);
    }
    await fits();
  }
}

async function checkBilibiliParts({ source, panel, worker, authorizeTab, readStatus, expectReleased }, series, player, fits) {
  const folder = panel.locator('#course-list .course-folder');
  await folder.locator('.folder-batch:enabled').waitFor();
  assert.equal(await panel.locator('#course-list li').count(), 2, '分集目录只能读取同一视频的分 P');
  assert.equal(await panel.locator('#course-list').getByText('无关视频广告').count(), 0);
  await selectSeries(panel, worker, await folder.locator('.folder-name').innerText());
  const labels = panel.locator('#batch-lessons label');
  assert.equal(await labels.count(), 2);
  for (const part of [/P2(?!\d)/, /P1(?!\d)/]) await labels.filter({ hasText: part }).locator('input').check();
  await fits();
  const start = panel.locator('#batch-start:enabled');
  await start.waitFor();
  await authorizeTab();
  await start.evaluate(node => node.click());
  const urls = [series, series + '?p=2'];
  for (const url of urls) {
    const state = await until(readStatus, s => s.status === 'error' || (s.status === 'running' && s.courseUrl === url),
      'B 站分 P 连播顺序不符', 30000);
    assert.equal(state.status, 'running', JSON.stringify(state));
    assert.equal(source.url(), url);
    await checkQuietOutput(panel, state);
    assert.ok(await player.evaluate(media => !media.paused && media.currentTime < 3));
    assert.ok(await source.locator('#related-video').evaluate(media => media.paused));
    await player.evaluate(media => { media.currentTime = media.duration - 0.1; });
  }
  await expectReleased('B 站两节连播后未释放采集');
  assert.equal((await readStatus()).status, 'stopped');
  assert.deepEqual(await worker.evaluate(() => globalThis.calls.splice(0)),
    ['check', 'check', 'lesson', 'confirm', 'finish', 'check', 'lesson', 'confirm', 'finish']);
  const files = (await readNotes(panel)).filter(file => file.text.includes(series));
  assert.equal(files.length, 2, 'B 站每个分 P 都应保存独立笔记');
  for (const [i, url] of urls.entries()) {
    const file = files.find(note => note.text.includes('(' + url + ')'));
    assert.ok(file?.text.includes(`第${i + 1}课模拟摘要`), 'B 站笔记与分 P 链接不匹配');
  }
}

async function checkRestoredCard({ source, panel, authorizeTab, readStatus, expectReleased }, site, url) {
  const title = '信号与系统 2026-09-28第3-4节';
  const home = site + '/';
  const context = panel.context();
  await context.route(home, route => route.fulfill({
    contentType: 'text/html; charset=utf-8',
    body: '<div class="recent-learning"><ul><li><span title="' + title + '">' + title + '</span></li></ul></div>' +
      '<script>document.querySelector("li").onclick=()=>{window.touched=true;window.open(' + JSON.stringify(url) + ')}</script>',
  }));
  await source.goto(home);
  await panel.bringToFront();
  await panel.reload();
  await panel.locator('#refresh-courses:enabled').click();
  await panel.locator('#refresh-courses:enabled').waitFor();
  assert.equal(await source.evaluate(() => !!window.touched), false, '识别不会触发页面点击');
  const catalog = () => panel.evaluate(async () => (await chrome.storage.local.get('tongjiCatalog')).tongjiCatalog);
  assert.equal((await catalog()).filter(e => e.title === title && !e.url).length, 1);
  await source.goto('https://www.youtube.com/watch?v=KJIHGFEDCBA');
  await panel.bringToFront();
  await panel.reload();
  const pending = panel.locator('#course-list li').filter({ hasText: title });
  await revealCourse(pending);
  await pending.locator('.pending-link').waitFor();
  await pending.locator('.course-play:enabled').waitFor();
  const before = context.pages().length;
  await authorizeTab();
  await pending.locator('.course-play').evaluate(button => button.click());
  const state = await until(readStatus, s => ['error','running'].includes(s.status), '动态课次核对超时', 32000);
  assert.equal(state.status, 'running', JSON.stringify(state));
  assert.equal(state.courseUrl, url);
  assert.equal((await catalog()).filter(e => e.title === title && e.url === url).length, 1);
  await debugMessage(panel, 'stop');
  await expectReleased('动态课次转送未释放');
  assert.equal(context.pages().length, before, '后台查找完成后应关闭临时标签页');
  await context.unroute(home);
  process.stdout.write('动态卡片只读识别、关闭原页面后找回及回放地址补全通过\n');
}

// The player only mounts up to six items in the current group. No replay URL
// exists in the markup. One lesson opens asynchronously, another navigates in place.
function mountCatalogue(active, dates, unavailable = -1) {
  const groups = dates.length === 10 ? [[0, 1, 2, 3, 4, 5], [6, 7, 8, 9]]
    : active === 0 ? [[0, 1], [2], [3]] : [[3, 0], [1], [2]];
  if (dates.length === 5) groups[0].push(4);
  const wrapper = document.querySelector('.course-catalogue-wrapper > .item-wrapper');
  wrapper.addEventListener('click', () => sessionStorage.setItem('catalogueTouched', 'yes'), true);
  function show(page) {
    const items = groups[page];
    const left = document.createElement('span');
    left.className = 'scroll_btn left_btn';
    left.textContent = '上一组';
    if (!page) left.style.display = 'none';
    left.onclick = () => show(page - 1);
    wrapper.replaceChildren(left);
    for (let i = 0; i < (page === groups.length - 1 ? 4 : 6); i++) {
      const index = items[i];
      const date = dates[index] ?? '2026-12-' + String(1 + page * 6 + i).padStart(2, '0') + '第3-4节';
      const status = index === undefined ? (i % 2 ? '未开始' : '无回放')
        : index === unavailable ? '无回放' : index === active ? '当前播放' : '';
      const item = document.createElement('div');
      item.className = 'catalogue-item';
      item.innerHTML = '<p class="catalogue_name">' + date + '</p>' + (status ? '<span>' + status + '</span>' : '');
      if (dates.length !== 10) item.onclick = () => {
        if (index === unavailable || index === 4) return; // The fifth lesson never produces a URL.
        const replay = new URL(location.href);
        replay.searchParams.set('sub_id', String(601 + index));
        if (index === 2) {
          setTimeout(() => window.open(replay.href, '_blank'), 140);
          return;
        }
        location.href = replay.href;
      };
      wrapper.append(item);
    }
    const right = document.createElement('span');
    right.className = 'scroll_btn right_btn';
    right.textContent = '下一组';
    right.onclick = () => show((page + 1) % groups.length);
    wrapper.append(right);
  }
  show(0);
}

async function checkDynamicSeries({ source, panel, worker, course, authorizeTab, readStatus, expectReleased }, subject, lesson) {
  const context = panel.context();
  const rows = ['05', '12', '19', '26'].map((day, i) => {
    const date = '2026-11-' + day + '第3-4节';
    const page = new URL(course.url);
    page.searchParams.set('sub_id', String(601 + i));
    return { date, title: subject + ' ' + date, url: page.href };
  });
  const [old, first, second, current] = rows;
  const video = lesson.replace('<audio ', '<video id="cmc_player_video" ').replace('</audio>', '</video>');
  const matches = (url) => rows.some((entry) => entry.url === url.href);
  await context.route(matches, (route) => {
    const entry = rows.find((item) => item.url === route.request().url());
    const lateHeading = entry === second ? `<script>
      const heading = document.querySelector('.course_name');
      heading.removeAttribute('title');
      setTimeout(() => heading.title = ${JSON.stringify(entry.title)}, 950);
    </script>` : '';
    const body = video + `
      <div class="header-info"><p class="course_name" title="${entry.title}">${subject}</p></div>
      ${lateHeading}
      <div class="course-catalogue-wrapper"><div class="item-wrapper"></div></div>
      <script>(${mountCatalogue})(${rows.indexOf(entry)}, ${JSON.stringify(rows.map(item => item.date))});</script>`;
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body });
  });
  const identify = async (tab, active) => {
    const refresh = panel.locator('#refresh-courses:enabled');
    const dates = tab.locator('.catalogue-item .catalogue_name');
    const initial = await dates.allTextContents();
    assert.equal(initial.length, 6);
    assert.equal(initial[0], active.date);
    await refresh.click();
    await refresh.waitFor({ timeout: 20000 });
    assert.equal(tab.url(), active.url, '识别时不能点击同标签页跳转的目录项');
    assert.deepEqual(await dates.allTextContents(), initial, '识别后应恢复初始目录组');
    const catalog = await panel.evaluate(async () => (await chrome.storage.local.get('tongjiCatalog')).tongjiCatalog);
    const entries = catalog.filter(item => item.name === subject);
    assert.equal(entries.length, 4, '应读取全部三组课次并排除未开始和无回放的条目');
    for (const item of rows) {
      const known = item === old || item === active;
      assert.deepEqual(entries.filter(row => row.title === item.title).map(row => row.url), [known ? item.url : ''],
        '每个已识别课次应仅保留一个链接或一条待核对引用：' + item.title);
    }
  };
  await source.goto('about:blank');
  const original = await context.newPage();
  await original.goto(old.url);
  await panel.bringToFront();
  await panel.reload();
  // Start where users actually are, on one open lesson with old courses in
  // storage. The batch picker should work without identifying or typing first.
  const catalogBefore = await panel.evaluate(async () => (await chrome.storage.local.get('tongjiCatalog')).tongjiCatalog);
  await selectSeries(panel, worker, subject, old.title);
  await panel.locator('#batch-lessons label').filter({ hasText: second.title }).waitFor();
  assert.equal(await panel.locator('#batch-lessons label').count(), 4);
  assert.ok((await panel.locator('#batch-group').textContent()).includes(subject));
  assert.equal(await panel.locator('#batch-lessons :checked').count(), 0);
  assert.deepEqual(await panel.evaluate(async () => (await chrome.storage.local.get('tongjiCatalog')).tongjiCatalog), catalogBefore);
  assert.equal(await original.locator('.catalogue_name').first().innerText(), old.date);
  await panel.locator('#batch-back').click();
  await identify(original, old);
  await original.close();
  await source.goto(current.url);
  const visits = [];
  const recordVisit = (frame) => { if (frame === source.mainFrame()) visits.push(frame.url()); };
  source.on('framenavigated', recordVisit);
  await panel.bringToFront();
  await panel.reload();
  await panel.locator('#refresh-courses:enabled').waitFor();
  const list = panel.locator('#course-list li');
  await list.filter({ hasText: first.title }).first().waitFor({ state: 'attached' });
  for (const { title } of rows) {
    assert.equal(await list.filter({ hasText: title }).count(), 1, '已保存和当前页面的同一课次应合并：' + title);
  }
  const activeFolder = courseFolder(panel, subject, current.title);
  const otherFolder = courseFolder(panel, '信号与系统');
  await otherFolder.locator('.folder-toggle').waitFor();
  assert.equal(await activeFolder.locator('.folder-toggle').getAttribute('aria-expanded'), 'true', '当前回放所在课程应展开');
  assert.equal(await otherFolder.locator('.folder-toggle').getAttribute('aria-expanded'), 'false', '其余课程应默认折叠');
  if (preview) {
    await activeFolder.locator('.folder-toggle').click();
    await panel.locator('main').screenshot({ path: join(scratch, 'preview-folders.png') });
    await activeFolder.locator('.folder-toggle').click();
  }
  // Pick a collapsed, non-current class while both folders are present.
  const otherTitle = '信号与系统 2026-09-28第3-4节';
  await selectSeries(panel, worker, '信号与系统', otherTitle);
  assert.equal(await panel.locator('#batch-lessons label').filter({ hasText: otherTitle }).count(), 1);
  assert.equal(await panel.locator('#batch-lessons label').filter({ hasText: subject }).count(), 0);
  await panel.locator('#batch-back').click();
  await identify(source, current);
  // A missing first lesson must still fail before asking the recorder.
  const stale = subject + ' 2026-11-27第3-4节';
  const beforeFailure = await worker.evaluate(() => globalThis.calls);
  const beforeLookup = context.pages().length;
  await source.bringToFront();
  for (const [invalid, explanation] of [
    [{ title: old.title, url: old.url }, /重复/],
    [{ title: first.title, url: first.url.replace('course_id=112', 'course_id=777') }, /教学班/],
  ]) {
    const rejected = await debugMessage(panel, 'batch', {
      courseName: subject, lessons: [{ title: old.title, url: old.url }, invalid],
    });
    assert.equal(rejected.status, 'error');
    assert.match(rejected.error, explanation);
    assert.deepEqual(await worker.evaluate(() => globalThis.calls), beforeFailure);
    assert.equal(source.url(), current.url);
    await debugMessage(panel, 'clearError');
  }
  const failed = await debugMessage(panel, 'batch', {
    courseName: subject, lessons: [
      { title: stale, url: current.url, card: { tabId: 7, doc: 'old', key: 'stale', kind: 'catalogue', name: subject } },
      { title: old.title, url: old.url },
    ],
  });
  assert.equal(failed.status, 'error');
  assert.ok(failed.error.includes(stale) && failed.error.includes('未找到') && !failed.error.includes('登录'), failed.error);
  assert.ok(failed.lookupFailedAt > 0, '上次失败须与当前播放器状态区分');
  assert.deepEqual(await worker.evaluate(() => globalThis.calls), beforeFailure);
  assert.equal(context.pages().length, beforeLookup);
  assert.equal(source.url(), current.url);
  const wrong = current.url.replace('course_id=112', 'course_id=777').replace('sub_id=604', 'sub_id=644');
  const right = current.url.replace('sub_id=604', 'sub_id=644');
  const history = await panel.evaluate(async () => (await chrome.storage.local.get('courseProgress')).courseProgress ?? []);
  const addProgress = (url) => panel.evaluate(async ({ title, url, history }) => {
    const entry = { title, url, seconds: 29, duration: 45, updated: Date.now() };
    await chrome.storage.local.set({ courseProgress: [entry, ...history] });
  }, { title: stale, url, history });
  await addProgress(wrong);
  assert.equal((await readStatus()).status, 'error', '别班的同名课次不能解除错误');
  await addProgress(right);
  const recovered = await readStatus();
  assert.equal(recovered.status, 'stopped', '同班同课次已有直链后不应残留上次错误');
  assert.equal(recovered.error, undefined);
  assert.deepEqual(await worker.evaluate(() => globalThis.calls), beforeFailure, '恢复链接不自动开启录音');
  await panel.evaluate(courseProgress => chrome.storage.local.set({ courseProgress }), history);
  await panel.bringToFront();
  await panel.locator('#course-search').fill('热工学');
  await selectSeries(panel, worker, subject, current.title);
  const labels = panel.locator('#batch-lessons label');
  await labels.first().waitFor();
  assert.equal(await labels.filter({ hasText: current.title }).locator('.current-replay').count(), 1);
  for (const { title } of rows) {
    assert.equal(await labels.filter({ hasText: title }).count(), 1, '连播勾选列表课次缺失或重复：' + title);
  }
  assert.equal(await labels.filter({ hasText: '2026-12-' }).count(), 0, '未开始和无回放课次不应进入勾选列表');
  for (const item of [second, first]) await labels.filter({ hasText: item.title }).locator('input').check();
  assert.equal(await panel.locator('#batch-lessons :checked').count(), 2);
  const start = panel.locator('#batch-start:enabled');
  await start.waitFor();
  if (preview) await panel.locator('main').screenshot({ path: join(scratch, 'preview-series.png') });
  const before = await readNotes(panel);
  const pageCount = context.pages().length;
  await worker.evaluate(() => { globalThis.calls = []; globalThis.recorderMode = 'check-source'; });
  // Authorize while only the original matches the URL used by Target.getTargets.
  const duplicate = await context.newPage();
  await authorizeTab();
  await duplicate.goto(current.url);
  // Show the same dynamic lesson in both copies. The other selection is still
  // on the next carousel page and requires lookup in a temporary tab.
  for (const tab of [source, duplicate]) {
    await tab.locator('.scroll_btn.right_btn').evaluate(button => button.click());
    assert.equal(await tab.locator('.catalogue_name').first().innerText(), first.date);
    await tab.evaluate(() => sessionStorage.removeItem('catalogueTouched'));
  }
  await source.bringToFront();
  await start.evaluate((button) => button.click());
  for (const item of [first, second]) {
    const state = await until(readStatus, s => s.status === 'error' || (s.status === 'running' && s.courseUrl === item.url),
      '同标签动态目录未启动目标课次 ' + item.title, 35000);
    assert.equal(state.status, 'running', JSON.stringify(state));
    assert.equal(await worker.evaluate(() => globalThis.preflightUrl), item === first ? current.url : first.url,
      '每节助手预检结束前应停在上一节所在页面');
    assert.equal(source.url(), item.url);
    await source.waitForFunction(() => {
      const player = document.querySelector('#cmc_player_video');
      return player && !player.paused && player.currentTime > 0.1;
    });
    await source.locator('#cmc_player_video').evaluate(player => { player.currentTime = player.duration - 0.1; });
  }
  const notes = await until(() => readNotes(panel), files => files.length >= before.length + 2 && files.every(f => f.text),
    '动态目录两节连播未完成笔记写入', 20000);
  await expectReleased('动态目录连播未释放采集');
  source.off('framenavigated', recordVisit);
  assert.deepEqual(visits, [first.url, second.url], '原页面只应在正式播放时按顺序跳转两次');
  assert.equal(await source.evaluate(() => sessionStorage.getItem('catalogueTouched')), null, '播放预检不应操作原页目录');
  assert.equal(duplicate.url(), current.url, '同课次副本不应跳转');
  assert.equal(await duplicate.evaluate(() => sessionStorage.getItem('catalogueTouched')), null, '预检不应操作副本目录');
  await duplicate.close();
  assert.equal(context.pages().length, pageCount, '动态课次核对后应关闭临时页面');
  assert.equal(notes.length, before.length + 2);
  for (const [i, item] of [first, second].entries()) {
    const matching = notes.filter(note => note.text.includes(item.url));
    assert.equal(matching.length, 1);
    assert.ok(matching[0].text.includes(item.title) && matching[0].text.includes(`第${i + 1}课模拟摘要`));
  }
  assert.deepEqual(await worker.evaluate(() => globalThis.calls),
    ['check', 'lesson', 'confirm', 'finish', 'check', 'lesson', 'confirm', 'finish']);

  // This new card has no cached link when the user checks it. A matching
  // progress record arrives after selection, while the active player changes.
  const date = '2026-11-30第3-4节';
  const extra = { date, title: subject + ' ' + date, url: current.url.replace('sub_id=604', 'sub_id=605') };
  rows.push(extra);
  await source.goto(current.url);
  await panel.bringToFront();
  await panel.reload();
  await list.filter({ hasText: extra.title }).waitFor({ state: 'attached' });
  await selectSeries(panel, worker, subject, extra.title);
  const checked = labels.filter({ hasText: extra.title }).locator('input');
  await checked.check();
  await source.bringToFront();
  await source.goto(old.url);
  await panel.evaluate(async ({ title, url }) => {
    const { courseProgress = [] } = await chrome.storage.local.get('courseProgress');
    const entry = { title, url, seconds: 20, duration: 45, updated: Date.now() };
    await chrome.storage.local.set({ courseProgress: [entry, ...courseProgress] });
  }, extra);
  await worker.evaluate(() => { globalThis.calls = []; delete globalThis.preflightUrl; });
  await authorizeTab();
  assert.equal(await checked.isChecked(), true, '进度更新不应取消勾选');
  const stopTracking = await trackNewTabs(panel);
  await start.evaluate(button => button.click());
  const resolved = await until(readStatus, s => s.status === 'error' || s.status === 'running',
    '未能使用勾选后保存的回放进度', 30000);
  assert.equal(resolved.status, 'running', JSON.stringify(resolved));
  assert.equal(await worker.evaluate(() => globalThis.preflightUrl), old.url);
  assert.equal(resolved.courseUrl, extra.url);
  assert.equal(source.url(), extra.url);
  assert.deepEqual(await stopTracking(), [], '已有匹配进度时不应创建临时查找页');
  await source.waitForFunction(() => {
    const player = document.querySelector('#cmc_player_video');
    return player && !player.paused && player.currentTime > 0.1;
  });
  await source.locator('#cmc_player_video').evaluate(player => { player.currentTime = player.duration - 0.1; });
  await expectReleased('使用新进度连播结束后未释放采集');
  assert.deepEqual(await worker.evaluate(() => globalThis.calls), ['check', 'lesson', 'confirm', 'finish']);
  assert.equal((await readNotes(panel)).filter(note => note.text.includes(extra.url)).length, 1);
  await worker.evaluate(() => { globalThis.recorderMode = 'ready'; });
  await context.unroute(matches);
  process.stdout.write('动态目录跨页去重、预检不跳转、两节连播、逐节笔记及勾选后新增进度直达通过\n');
}

async function checkSequentialLookup({ source, panel, worker, course, authorizeTab, readStatus, expectReleased }, subject, lesson) {
  const context = panel.context();
  const dates = Array.from({ length: 10 }, (_, i) =>
    new Date(Date.UTC(2026, 2, 2 + i * 7)).toISOString().slice(0, 10) + '第3-4节');
  const first = subject + ' ' + dates[0];
  const second = subject + ' ' + dates[1];
  const url = course.url.replace('course_id=112', 'course_id=723').replace('sub_id=445', 'sub_id=601');
  const matches = page => page.href === url;
  const frameUrl = 'https://course-widget.example.invalid/frame';
  await context.route(frameUrl, route => route.fulfill({
    contentType: 'text/html', body: '<!doctype html><p id="widget">Third-party course widget</p>',
  }));
  const shell = '<video id="cmc_player_video" preload="none"></video><iframe src="' + frameUrl + '"></iframe>';
  const video = lesson.replace('<audio ', shell + '<video id="tongji-replay" ').replace('</audio>', '</video>');
  const lookups = [];
  let expired = false;
  let empty = true;
  await context.route(matches, async route => {
    // The selected second lesson is no longer available on a fresh directory
    // read. Record whether the first file is complete at the time of lookup.
    if (expired) lookups.push((await readNotes(panel)).some(note =>
      note.text.includes(url) && note.text.includes('第1课模拟摘要')));
    const body = (empty ? '<!doctype html><meta charset=utf-8>' + shell : video) + `
      <div class="header-info"><p class="course_name" title="${first}">${subject}</p></div>
      <div class="course-catalogue-wrapper"><div class="item-wrapper"></div></div>
      <script>(${mountCatalogue})(0, ${JSON.stringify(dates)}, ${expired ? 1 : -1});</script>`;
    await route.fulfill({ contentType: 'text/html; charset=utf-8', body });
  });
  // The third-party frame has no extension host permission. With only the
  // empty player on the main page, cancelling must not click the recorder.
  await source.goto(url);
  await source.frameLocator('iframe').locator('#widget').waitFor({ state: 'attached' });
  await worker.evaluate(() => { globalThis.calls = []; });
  await authorizeTab();
  const attempt = debugMessage(panel, 'course', { course: { url, title: first } });
  const waiting = await until(readStatus, state => state.status === 'error' || state.preparing?.includes('播放器'),
    '无源回放页未进入等待播放器阶段');
  if (waiting.status !== 'error') {
    await Promise.race([attempt, delay(1000)]);
    await debugMessage(panel, 'stop');
  }
  assert.equal((await attempt).status, 'error');
  assert.deepEqual(await worker.evaluate(() => globalThis.deviceEvents), ['probe'], '无源页不能切换设备');
  await expectReleased('取消无源播放器后未释放采集');
  assert.deepEqual(await worker.evaluate(() => globalThis.calls), ['check'], '无可用媒体时不得请求微信录音');
  await debugMessage(panel, 'clearError');
  empty = false;
  await source.goto(url);
  await source.frameLocator('iframe').locator('#widget').waitFor({ state: 'attached' });
  const replay = source.locator('#tongji-replay');
  await panel.bringToFront();
  await panel.reload();
  await selectSeries(panel, worker, subject, first);
  const labels = panel.locator('#batch-lessons label');
  assert.equal(await labels.count(), 10);
  assert.equal(await labels.filter({ hasText: first }).locator('.current-replay').count(), 1);
  assert.equal(await labels.filter({ hasText: second }).count(), 1);
  await panel.locator('#batch-all').click();
  assert.equal(await panel.locator('#batch-lessons :checked').count(), 10);
  expired = true;

  // Change only the muted flag of the mock tab in the disposable profile.
  await source.bringToFront();
  const tabId = await worker.evaluate(async url => {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (tab?.url !== url) throw new Error('模拟回放页未处于前台');
    await chrome.tabs.update(tab.id, { muted: true });
    return tab.id;
  }, url);
  const muted = () => worker.evaluate(async id => (await chrome.tabs.get(id)).mutedInfo?.muted, tabId);
  const retry = panel.locator('#recheck-recorder:enabled');
  const input = panel.locator('#recorder-check-status');
  await until(muted, Boolean, '模拟课程标签页未静音');
  await retry.evaluate(button => button.click());
  await input.filter({ hasText: '标签页已静音' }).waitFor();
  assert.equal(await panel.locator('#batch-start').isDisabled(), true);
  assert.equal(await muted(), true, '初次检查不能自行改变静音状态');
  await replay.evaluate(player => player.play());
  await retry.evaluate(button => button.click());
  await input.filter({ hasText: '录音输入就绪' }).waitFor();
  await until(muted, value => value === false, '用户确认后未解除模拟页静音');
  assert.ok(await replay.evaluate(player => player.paused), '取消网页静音前应先暂停正在播放的课程');
  assert.equal(await panel.locator('#batch-lessons :checked').count(), 10, '恢复静音后应保留十节勾选');

  const start = panel.locator('#batch-start:enabled');
  await start.waitFor();
  const before = await readNotes(panel);
  const pageCount = context.pages().length;
  await worker.evaluate(() => { globalThis.calls = []; });
  await authorizeTab();
  // The user invokes the popup while the current lesson is already playing.
  // Starting a series must rewind that player, not wait for the later URLs.
  await replay.evaluate(async player => {
    player.currentTime = 12;
    await player.play();
  });
  const stopTracking = await trackNewTabs(panel);
  await start.evaluate(button => button.click());
  const state = await until(readStatus, s => ['error', 'running'].includes(s.status), '十节全选未启动首课', 15000);
  assert.equal(state.status, 'running', JSON.stringify(state));
  assert.equal(state.courseUrl, url);
  assert.equal(source.url(), url);
  await source.waitForFunction(() => {
    const player = document.querySelector('#tongji-replay');
    return player && !player.paused && player.currentTime > 0.1;
  });
  assert.deepEqual(await worker.evaluate(() => globalThis.calls), ['check', 'lesson', 'confirm']);
  assert.deepEqual(await worker.evaluate(() => globalThis.deviceEvents.slice(-4)),
    ['route', 'routed', 'lesson', 'confirm'], '首节开录前应完成设备切换并保持租约');
  assert.ok(await source.locator('#cmc_player_video').evaluate(player => player.paused && !player.currentSrc),
    '播放器占位元素应保持空闲');
  assert.ok(await replay.evaluate(player => player.currentTime < 5),
    '当前播放页启动连播须从头录制首课');
  assert.deepEqual(await stopTracking(), [], '首课可直接播放时不应提前打开后续查找页');
  assert.deepEqual(lookups, []);
  await replay.evaluate(player => { player.currentTime = player.duration - 0.1; });

  const failure = await until(readStatus, s => s.status === 'error', '第二节无回放时未停止连播', 15000);
  assert.ok(failure.error.includes(second), failure.error);
  assert.match(failure.error, /已保存\s*1\s*\/\s*10\s*份/);
  assert.doesNotMatch(failure.error, /手动结束/);
  assert.ok(failure.lookupFailedAt > 0, '换节后的回放查找错误应与本次录音输入检查分开显示');
  assert.ok(!failure.canRecover, '尚未录音的第二节不应提示补存');
  await expectReleased('第二节查找失败后未释放采集');
  assert.deepEqual(await worker.evaluate(() => globalThis.calls), ['check', 'lesson', 'confirm', 'finish'],
    '未找到下一节前不得再次调用录音助手');
  assert.ok(lookups.length && lookups.every(Boolean), '必须先写完首课笔记才能查找下一节');
  assert.equal(context.pages().length, pageCount, '查找失败应关闭临时页');
  assert.equal(source.url(), url, '查找失败应保留首课页面');
  const notes = await readNotes(panel);
  assert.deepEqual(notes.filter(note => !note.text.includes(url)), before);
  assert.equal(notes.length, before.length + 1);
  const saved = notes.find(note => note.text.includes(url));
  assert.ok(saved?.text.includes(first) && saved.text.includes('第1课模拟摘要'));
  await debugMessage(panel, 'clearError');
  await context.unroute(matches);
  await context.unroute(frameUrl);
  process.stdout.write('十节全选、标签页解除静音、首节直达、先保存再找下一节及失败停播通过\n');
}

async function checkRecognition(panel, site) {
  // Keep this page separate from the favorites, progress and batch fixtures.
  const title = '传感器原理 2026-10-09第1-2节';
  const url = site + '/livingroom?course_id=812&sub_id=501&tenant_code=222';
  const row = panel.locator('#course-list li').filter({ hasText: title });
  const recognize = panel.locator('#refresh-courses:enabled');
  const stored = () => panel.evaluate(async (url) => {
    const { tongjiCatalog = [] } = await chrome.storage.local.get('tongjiCatalog');
    return tongjiCatalog.filter((entry) => entry.url === url).map((entry) => entry.title);
  }, url);
  const openSource = async () => {
    const tab = await panel.context().newPage();
    await tab.route(url, (route) => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: '<div class="header-info"><p class="course_name" title="' + title + '">传感器原理</p></div>',
    }));
    await tab.goto(url);
    await panel.bringToFront();
    await panel.reload();
    await revealCourse(row);
    await row.locator('.course-open').waitFor();
    await recognize.waitFor();
    assert.equal((await recognize.textContent()).trim(), '识别课程');
    return tab;
  };
  const previewSource = await openSource();
  assert.deepEqual(await stored(), [], '仅预览不应写入已识别课程');
  await previewSource.close();
  await panel.reload();
  await panel.locator('#course-list .course-pin[aria-pressed="true"]').first().waitFor({ state: 'attached' });
  assert.equal(await row.count(), 0, '关闭预览来源后不应保留预览课程');

  const source = await openSource();
  for (let i = 0; i < 2; i++) {
    await recognize.click();
    await recognize.waitFor();
    assert.deepEqual(await stored(), [title], '本机应仅保存一份已识别课次');
    assert.equal(await row.count(), 1, '重复识别不应增加重复课次');
  }
  await source.close();
  await panel.reload();
  await revealCourse(row);
  await row.locator('.course-open').waitFor();
  assert.equal(await row.count(), 1, '关闭来源页后应仍有且仅有一条已识别课次');
  const favorites = await panel.evaluate(async () => (await chrome.storage.local.get('courseFavorites')).courseFavorites);
  assert.ok(!favorites.some((entry) => entry.url === url), '识别不应自动收藏');
  process.stdout.write('同济预览、主动识别、去重和弹窗重开后保留通过\n');
}

async function checkResume({ source, panel, worker, course, authorizeTab, readStatus, expectReleased }, saveNote = false) {
  const calls = () => worker.evaluate(() => globalThis.calls);
  const before = await calls();
  const readProgress = () => panel.evaluate(async (url) => {
    const { courseProgress = [] } = await chrome.storage.local.get('courseProgress');
    return courseProgress.find((entry) => entry.url === url);
  }, course.url);
  const checkPosition = async (page) => {
    await page.waitForFunction(() => {
      const player = document.querySelector('audio');
      return player && !player.paused && player.currentTime >= 19;
    });
    const position = await page.locator('audio').evaluate((player) => player.currentTime);
    assert.ok(position < 25, `未从约 20 秒处继续播放，实际为 ${position} 秒`);
  };

  // Watch in a normal tab first. No extension command writes the checkpoint.
  await source.bringToFront();
  await source.goto(course.url);
  await source.locator('audio').evaluate((player) => player.play());
  await source.waitForFunction(() => document.querySelector('audio').currentTime > 0.15);
  await source.locator('audio').evaluate(async (player) => {
    const seeked = new Promise((resolve) => player.addEventListener('seeked', resolve, { once: true }));
    player.currentTime = 20;
    await seeked;
    player.pause();
  });
  const saved = await until(readProgress, (entry) => entry && Math.abs(entry.seconds - 20) < 1,
    '同济课次暂停后未保存 20 秒进度');
  assert.ok(saved.title && saved.duration > 20 && saved.updated > 0);
  await source.goto(new URL('/', course.url).href);
  await panel.bringToFront();
  await panel.reload();
  const row = panel.locator('#course-list li:has(.course-resume)').filter({ hasText: course.title });
  await panel.locator('#refresh-courses:enabled').waitFor();
  await revealCourse(row);
  await row.locator('.course-play:enabled').waitFor();
  if (!saveNote) {
    await panel.locator('#course-list .course-source').first().waitFor({ state: 'attached' });
    const [listening] = await Promise.all([
      panel.context().waitForEvent('page'),
      row.locator('.course-resume').click(),
    ]);
    await listening.waitForURL((url) => url.href === course.url);
    await checkPosition(listening);
    await listening.locator('audio').evaluate((player) => player.pause());
    await listening.close();
    assert.deepEqual(await calls(), before, '只继续听时不应调用录音助手');
    await expectReleased('只继续听时不应采集标签页');

    await panel.bringToFront();
    await panel.reload();
    await panel.locator('#refresh-courses:enabled').waitFor();
    await revealCourse(row);
    await row.locator('.course-play:enabled').waitFor();
  }
  const single = panel.locator('#save-single');
  assert.equal(await single.isChecked(), false, '单节保存不应默认勾选');
  if (saveNote) await single.check();
  await authorizeTab();
  await row.locator('.course-play').evaluate((button) => button.click());
  assert.equal(await single.isChecked(), false, '提交后应立即复位本次保存选项');
  const state = await until(readStatus, (s) => s.status === 'error' || s.status === 'running',
    '继续播放并录音超时', 30000);
  assert.equal(state.status, 'running', JSON.stringify(state));
  assert.equal(source.url(), course.url);
  assert.equal(state.courseUrl, course.url);
  await checkPosition(source);
  assert.deepEqual(await calls(), [...before, 'check', saveNote ? 'lesson' : 'start', 'confirm']);
  await source.locator('audio').evaluate((player) => { player.currentTime = player.duration - 0.1; });
  await source.waitForFunction(() => document.querySelector('audio').ended);
  await until(readProgress, (entry) => !entry, '课次播完后仍保留续听进度');
  await expectReleased('续听播放结束后未释放采集');
  if (!saveNote) process.stdout.write('同济课程进度、只继续听、续听并模拟录音和播完清理通过\n');
}

async function checkBatch({ source, panel, worker, subject, urls, authorizeTab, readStatus, expectReleased }) {
  const batch = {
    courseName: subject,
    lessons: urls.map((url, i) => ({ url, title: subject + ' ' + (i ? '10月15日' : '10月8日') + ' 第1–2节' })),
  };
  const before = await worker.evaluate(() => globalThis.calls);
  await source.bringToFront();
  await source.goto(new URL('/', urls[0]).href);
  const address = source.url();
  for (const [type, request] of [['batch', batch], ['course', { course: batch.lessons[0], saveNote: true }]]) {
    const missing = await debugMessage(panel, type, request);
    assert.equal(missing.status, 'error');
    assert.match(missing.error, /笔记文件夹/);
    assert.equal(source.url(), address, '缺少文件夹时不得跳转');
    assert.deepEqual(await worker.evaluate(() => globalThis.calls), before, '缺少文件夹时不得启动录音助手');
    await expectReleased('缺少文件夹时不得采集标签页');
    await debugMessage(panel, 'clearError');
  }
  // The throwaway extension's origin-private directory is the only writable
  // destination. Exercise chooseFolder and its IndexedDB handoff to the worker.
  const options = await panel.context().newPage();
  await options.addInitScript(() => {
    navigator.mediaDevices.enumerateDevices = async () => [];
    navigator.mediaDevices.getUserMedia = async () => { throw new Error('笔记测试不得打开麦克风'); };
  });
  await options.goto(new URL('options.html#notes', panel.url()).href);
  await options.evaluate(() => {
    globalThis.diagnosticCalls = [];
    chrome.runtime.sendNativeMessage = async (_host, { action, speakers }) => {
      if (action === 'probe') {
        if (speakers !== true) throw new Error('设置页检查需要 speakers:true');
        globalThis.diagnosticCalls.push('check');
        return { state: globalThis.mockInput ?? 'ready' };
      }
      globalThis.diagnosticCalls.push(action);
      if (action === 'inspect') return globalThis.mockWindow ?? { state: 'found' };
      throw new Error('设置页检查不能请求录音');
    };
    Object.defineProperty(window, 'showDirectoryPicker', {
      value: async () => (await navigator.storage.getDirectory()).getDirectoryHandle('mock-notes', { create: true }),
    });
  });
  await options.locator('#choose-folder').click();
  await options.locator('#folder-status').filter({ hasText: '可写入「mock-notes」' }).waitFor();
  if (preview) await options.screenshot({ path: join(scratch, 'preview-settings.png'), fullPage: true });
  const diagnostic = options.locator('#recorder-status');
  await options.locator('#check-recorder').click();
  await diagnostic.filter({ hasText: '已找到「开始录音」。未启动录音' }).waitFor();
  await options.evaluate(() => { globalThis.mockWindow = { message: '未找到录音笔窗口。' }; });
  await options.locator('#check-recorder').click();
  await diagnostic.filter({ hasText: '录音输入就绪。未找到录音笔窗口' }).waitFor();
  await options.evaluate(() => { globalThis.mockInput = 'recording'; });
  await options.locator('#check-recorder').click();
  await diagnostic.filter({ hasText: '微信正在使用 CABLE Output 录音' }).waitFor();
  assert.deepEqual(await options.evaluate(() => globalThis.diagnosticCalls), ['check', 'inspect', 'check', 'inspect', 'check']);
  await options.close();

  await panel.bringToFront();
  await panel.reload();
  await panel.locator('#course-search').fill('热工学');
  await worker.evaluate(() => { globalThis.recorderMode = 'wrong-input'; });
  await selectSeries(panel, worker, subject, batch.lessons[0].title, 'CABLE Output');
  const lessons = panel.locator('#batch-lessons input[type=checkbox]');
  const start = panel.locator('#batch-start');
  assert.equal(await lessons.count(), 2);
  assert.equal(await start.isDisabled(), true, '课次不应默认勾选');
  await panel.locator('#batch-all').click();
  assert.equal(await panel.locator('#batch-lessons :checked').count(), 2);
  await panel.locator('#batch-all').click();
  assert.equal(await start.isDisabled(), true);
  // The queue follows lesson dates, independently of page order and click order.
  await lessons.nth(1).check();
  await lessons.nth(0).check();
  assert.equal(await panel.locator('#batch-lessons :checked').count(), 2);
  assert.equal(await start.isDisabled(), true, '输入不是 CABLE Output 时即使已有勾选也不能启动');
  assert.equal(source.url(), address, '检查输入不应导航');
  await expectReleased('检查输入时不应采集标签页');
  await worker.evaluate(() => { globalThis.recorderMode = 'ready'; });
  await panel.locator('#recheck-recorder:enabled').click();
  await panel.locator('#recorder-check-status').filter({ hasText: '录音输入就绪' }).waitFor();
  assert.deepEqual(await worker.evaluate(() => globalThis.calls), [...before, 'check', 'check']);
  assert.equal(await panel.locator('#batch-lessons :checked').count(), 2, '重试不应清空勾选');
  await panel.locator('#batch-start:enabled').waitFor();
  if (preview) await panel.locator('main').screenshot({ path: join(scratch, 'preview-batch.png') });
  await worker.evaluate(() => { globalThis.calls = []; });
  await authorizeTab();
  await start.evaluate((button) => button.click());
  for (const url of urls) {
    const state = await until(readStatus, (s) => s.status === 'error'
      || (s.status === 'running' && s.courseUrl === url), '连播未启动目标课次', 30000);
    assert.equal(state.status, 'running', JSON.stringify(state));
    assert.equal(source.url(), url);
    await checkQuietOutput(panel, state);
    await source.waitForFunction(() => {
      const player = document.querySelector('audio');
      return player && !player.paused && player.currentTime > 0.1;
    });
    await source.locator('audio').evaluate((player) => { player.currentTime = player.duration - 0.1; });
  }

  const notes = await until(() => readNotes(panel), (files) => files.length >= 2 && files.every((file) => file.text),
    '连播后未写入两份完整笔记', 20000);
  assert.equal(notes.length, 2);
  for (const [index, url] of urls.entries()) {
    const note = notes.find((file) => file.text.includes(url));
    assert.ok(note && note.folder === subject && note.name.includes(subject), '未找到对应课程回放的 Markdown 文件');
    assert.ok(note.text.includes('## 摘要') && note.text.includes(`第${index + 1}课模拟摘要`), '摘要与课次不匹配');
  }
  assert.deepEqual(await worker.evaluate(() => globalThis.calls),
    ['check', 'lesson', 'confirm', 'finish', 'check', 'lesson', 'confirm', 'finish']);
  await expectReleased('连播结束后未释放采集');
  await worker.evaluate(() => { globalThis.calls = []; globalThis.recorderMode = 'hold-summary'; });
  await authorizeTab();
  assert.equal((await debugMessage(panel, 'batch', batch)).status, 'running');
  await source.locator('audio').evaluate((player) => { player.currentTime = player.duration - 0.1; });
  await until(() => worker.evaluate(() => globalThis.calls.at(-1)), (action) => action === 'finish', '未进入等待笔记状态');
  assert.ok(await worker.evaluate(() => !globalThis.deviceEvents.includes('restore')), '等待摘要时仍应保持设备租约');
  const cancellation = await Promise.race([
    debugMessage(panel, 'stop'),
    delay(3000).then(() => null),
  ]);
  assert.equal(cancellation?.status, 'error', '等待摘要时应能立即取消连播');
  assert.match(cancellation.error, /取消连播/);
  assert.deepEqual(await readNotes(panel), notes, '取消本节不应写入或更改文件');
  assert.equal(source.url(), urls[0], '取消后不应启动下一节');
  await expectReleased('取消等待微信摘要后未释放采集');
  await debugMessage(panel, 'clearError');
  await worker.evaluate(() => { globalThis.calls = []; globalThis.recorderMode = 'summary-error'; });
  await authorizeTab();
  assert.equal((await debugMessage(panel, 'batch', batch)).status, 'running');
  await source.locator('audio').evaluate((player) => { player.currentTime = player.duration - 0.1; });
  await until(readStatus, (s) => s.status === 'error' && s.canRecover, '未提示本节补存');
  await expectReleased('读取摘要失败后未释放采集');
  assert.deepEqual(await readNotes(panel), notes, '失败时不得写入错误摘要');
  assert.equal(source.url(), urls[0], '摘要失败不应开始下一节');
  const recovery = await panel.context().newPage();
  await recovery.goto(new URL('options.html#recover', panel.url()).href);
  await recovery.locator('#manual-note[open]').waitFor();
  assert.equal(await recovery.locator('#note-course').inputValue(), subject);
  assert.equal(await recovery.locator('#note-url').inputValue(), urls[0]);
  assert.equal(await recovery.locator('#note-title').inputValue(), batch.lessons[0].title);
  assert.equal(await recovery.locator('#note-summary').inputValue(), '');
  await recovery.close();
  await debugMessage(panel, 'clearError');
  await worker.evaluate(() => { globalThis.calls = []; globalThis.recorderMode = 'ready'; });
  process.stdout.write('热工学别名搜索、勾选顺序、逐课模拟录音和两份 OPFS Markdown 笔记通过\n');
}

async function checkResumeFirst({ source, panel, worker, course, authorizeTab, readStatus, expectReleased }, subject, nextUrl) {
  const urls = [course.url, nextUrl];
  await source.goto(new URL('/', course.url).href);
  await panel.evaluate(async entries => {
    const { courseProgress = [] } = await chrome.storage.local.get('courseProgress');
    const saved = entries.map(entry => ({ ...entry, seconds: 20, duration: 45, updated: Date.now() }));
    await chrome.storage.local.set({ courseProgress: [...saved, ...courseProgress.filter(old =>
      !saved.some(entry => entry.url === old.url))] });
  }, [course, { url: nextUrl, title: subject + ' 10月15日 第1–2节' }]);
  await panel.bringToFront();
  await panel.reload();
  await panel.locator('#course-search').fill('热工学');
  await panel.locator('#course-list li').filter({ hasText: course.title }).locator('.course-resume').waitFor({ state: 'attached' });
  await selectSeries(panel, worker, subject, course.title);
  const resume = panel.locator('#resume-first');
  assert.equal(await resume.isVisible(), false);
  await panel.locator('#batch-all').click();
  assert.equal(await panel.locator('#batch-lessons :checked').count(), 2);
  await resume.waitFor();
  assert.equal(await resume.isChecked(), false, '首节续录必须由用户选择');
  assert.match(await panel.locator('#resume-first-label').innerText(), /00:15/);
  await resume.check();
  if (preview) await panel.locator('main').screenshot({ path: join(scratch, 'preview-resume.png') });
  await panel.locator('#batch-start:enabled').waitFor();
  await authorizeTab();
  await panel.locator('#batch-start').evaluate(button => button.click());
  for (const [index, url] of urls.entries()) {
    const state = await until(readStatus, s => s.status === 'error' || (s.status === 'running' && s.courseUrl === url),
      '首节续录连播未启动目标课次', 30000);
    assert.equal(state.status, 'running', JSON.stringify(state));
    assert.equal(source.url(), url);
    const seconds = await source.locator('audio').evaluate(player => player.currentTime);
    assert.ok(index ? seconds < 3 : seconds >= 14.8 && seconds < 18,
      '进度均为 20 秒时，首节应从约 15 秒续录，次节应从头录。实际为 ' + seconds);
    await source.locator('audio').evaluate(player => { player.currentTime = player.duration - 0.1; });
  }
  await expectReleased('首节续录任务未释放');
  assert.equal((await readStatus()).status, 'stopped');
  assert.deepEqual(await worker.evaluate(() => globalThis.calls.splice(0)),
    ['check', 'check', 'lesson', 'confirm', 'finish', 'check', 'lesson', 'confirm', 'finish']);
  process.stdout.write('首节续录默认不勾选、回退 5 秒及后续课次从头录制通过\n');
}

async function checkInterruptedRecording({ source, panel, worker, authorizeTab, readStatus, expectReleased, course }, nextUrl) {
  const lessons = [course, { ...course, url: nextUrl, title: '示例课 10月15日 第1–2节' }];
  const before = await readNotes(panel);
  await worker.evaluate(() => { globalThis.calls = []; globalThis.recorderMode = 'mid-lesson-stop'; });
  await authorizeTab();
  const start = await debugMessage(panel, 'batch', { courseName: '模拟提前结束', lessons });
  assert.equal(start.status, 'running', JSON.stringify(start));
  await source.locator('audio').evaluate(player => { player.currentTime = 20; });
  await until(() => panel.evaluate(async url => (await chrome.storage.local.get('courseProgress'))
    .courseProgress?.find(item => item.url === url)?.seconds, course.url),
  seconds => seconds >= 19 && seconds < 30, '未保留中断前进度');
  await worker.evaluate(() => { globalThis.dropRecorder(); delete globalThis.dropRecorder; });
  const failure = await until(readStatus, result => result.status === 'error', '微信提前停录未停止转送');
  assert.equal(failure.canRecover, true);
  assert.match(failure.error, /微信录音已中断或切换。视频进度/);
  assert.equal(source.url(), course.url, '微信提前停录不能跳过当前课');
  assert.ok(await source.locator('audio').evaluate(player => player.paused && !player.ended));
  await expectReleased('微信提前停录后仍然采集');
  assert.deepEqual(await worker.evaluate(() => globalThis.calls), ['check', 'lesson', 'confirm']);
  assert.deepEqual(await readNotes(panel), before);
  // Lose the session-only error as on browser exit. No note text should be retained.
  await panel.evaluate(() => chrome.storage.session.remove(['routeStartError', 'unfinishedNote']));
  const after = await readStatus();
  assert.match(after.batch, /第 1\/2 节.*第 1 段.*视频进度.*微信录音中断/);
  assert.ok(!after.batch.includes(course.url) && !after.batch.includes(course.title));
  await debugMessage(panel, 'clearError');
  assert.equal((await readStatus()).batch, undefined);
  await worker.evaluate(() => { globalThis.recorderMode = 'ready'; globalThis.calls = []; });
  process.stdout.write('微信提前停录后停在原课、保留进度和最近中断阶段通过\n');
}

async function checkSegmentedBatch({ source, panel, worker, authorizeTab, readStatus, expectReleased }) {
  const first = sampleLesson(6.5);
  const rest = sampleLesson(2.5);
  for (const fail of [false, true]) {
    const courseName = fail ? '分段中断演示课' : '分段连播演示课';
    const lessons = Array.from({ length: longRun && !fail ? 10 : 2 }, (_, i) => ({
      title: `${courseName} 2026-11-${String(i + 1).padStart(2, '0')}第3-4节`,
      url: `https://look.tongji.edu.cn/livingroom?course_id=${fail ? 907 : 906}&sub_id=${801 + i}&tenant_code=222`,
    }));
    const urls = lessons.map(lesson => lesson.url);
    const matches = url => urls.includes(url.href);
    const visits = [];
    const notes = async () => (await readNotes(panel)).filter(file => file.folder === courseName);
    await source.route(matches, route => {
      const url = route.request().url();
      visits.push(url);
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: url === urls[0] ? first : rest });
    });
    await worker.evaluate(() => {
      globalThis.calls = [];
      globalThis.testSegmentMs = 4000;
      globalThis.recorderMode = 'hold-segment';
    });
    await authorizeTab();
    const started = await debugMessage(panel, 'batch', { courseName, lessons });
    assert.equal(started.status, 'running', JSON.stringify(started));
    assert.equal(started.courseUrl, urls[0]);
    await until(() => worker.evaluate(() => !!globalThis.pendingSummary), Boolean, '首段到时未请求摘要', 12000);
    const checkpoint = await source.locator('audio').evaluate(player => {
      if (!player.paused || player.ended) return -1;
      globalThis.segmentPlayer = player;
      player.addEventListener('playing', () => { globalThis.continuedAt = player.currentTime; }, { once: true });
      return player.currentTime;
    });
    assert.ok(checkpoint > 3 && checkpoint < 5.5, '首段未在播放约 4 秒时暂停，实际为 ' + checkpoint);
    assert.equal((await readTestOutputs(panel)).cableGain, 0, '等摘要期间必须暂停转送');
    await until(() => panel.evaluate(async url => {
      const { courseProgress = [] } = await chrome.storage.local.get('courseProgress');
      return courseProgress.find(entry => entry.url === url)?.seconds;
    }, urls[0]), seconds => Math.abs(seconds - checkpoint) < 0.25, '未保存分段暂停时的续听位置');
    assert.deepEqual(await notes(), []);
    assert.deepEqual(await worker.evaluate(() => globalThis.calls), ['check', 'lesson', 'confirm', 'finish']);
    await worker.evaluate(() => {
      delete globalThis.testSegmentMs;
      globalThis.recorderMode = 'hold-continuation';
      globalThis.pendingSummary();
      delete globalThis.pendingSummary;
    });
    await until(() => worker.evaluate(() => !!globalThis.pendingContinuation), Boolean, '第一段保存后未请求同节续录');
    const partial = await notes();
    assert.equal(partial.length, 1, '第二段开录前应已写入首段');
    assert.ok(partial[0].text.includes('第1课模拟摘要') && partial[0].text.includes(urls[0]));
    assert.deepEqual(visits, [urls[0]]);
    assert.ok(await source.locator('audio').evaluate((player, at) =>
      player === globalThis.segmentPlayer && player.paused && Math.abs(player.currentTime - at) < 0.1, checkpoint),
      '等待微信确认期间应保持原播放器和暂停位置');
    await worker.evaluate(fail => {
      globalThis.recorderMode = fail ? 'summary-error' : 'ready';
      globalThis.pendingContinuation();
      delete globalThis.pendingContinuation;
    }, fail);
    await source.waitForFunction(() => Number.isFinite(globalThis.continuedAt));
    const resumedAt = await source.evaluate(() => globalThis.continuedAt);
    assert.ok(Math.abs(resumedAt - checkpoint) < 0.5, '同节续录不能快进或回到开头，实际从 ' + resumedAt + ' 秒开始');
    assert.equal((await readTestOutputs(panel)).cableGain, 1, '续录应恢复转送');

    // No seeks or playback-rate changes. Let each remaining clip end naturally.
    const recordings = fail ? 2 : lessons.length + 1;
    await until(() => worker.evaluate(() => globalThis.calls.filter(action => action === 'finish').length),
      count => count >= recordings, '分段连播未自动结束', recordings * 8000);
    await expectReleased('分段录音结束后未释放转送');
    assert.deepEqual(await worker.evaluate(() => globalThis.calls),
      Array.from({ length: recordings }, () => ['check', 'lesson', 'confirm', 'finish']).flat());
    const result = await readStatus();
    const saved = await notes();
    if (fail) {
      assert.equal(result.status, 'error');
      assert.equal(result.canRecover, true, '第二段摘要失败应允许补存');
      assert.match(result.error, /前\s*1\s*段已保存/);
      assert.deepEqual(saved, partial, '后段失败不得丢弃或修改已写入的第一段');
      assert.deepEqual(visits, [urls[0]], '分段保存失败不能跳转到下一课');
      await debugMessage(panel, 'clearError');
    } else {
      assert.equal(result.status, 'stopped', JSON.stringify(result));
      assert.deepEqual(visits, urls, '续录不应刷新页面或重复打开同一节');
      assert.equal(saved.length, lessons.length, '每节应只写入一份 Markdown');
      for (const [i, lesson] of lessons.entries()) {
        const file = saved.find(note => note.text.includes(lesson.url));
        assert.ok(file?.text.includes(lesson.title), '笔记标题与回放链接应匹配');
        assert.deepEqual(file.text.match(/第\d+课模拟摘要/g),
          i ? [`第${i + 2}课模拟摘要`] : ['第1课模拟摘要', '第2课模拟摘要']);
        if (!i) assert.equal(file.name, partial[0].name, '第二段应追加至首段文件');
      }
      assert.ok(await panel.evaluate(async urls => {
        const { courseProgress = [] } = await chrome.storage.local.get('courseProgress');
        return !courseProgress.some(item => urls.includes(item.url));
      }, urls), '全部自然播完后不应遗留续听进度');
    }
    await source.unroute(matches);
    await worker.evaluate(() => { globalThis.recorderMode = 'ready'; globalThis.calls = []; });
  }
  process.stdout.write(`首课分段原位续录、${longRun ? 10 : 2} 节自然连播、逐课合并笔记及后段失败保留首段通过\n`);
}

function readNotes(panel) {
  return panel.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const target = await root.getDirectoryHandle('mock-notes');
    const result = [];
    for await (const directory of target.values()) {
      if (directory.kind !== 'directory') continue;
      for await (const file of directory.values()) {
        if (file.kind === 'file' && file.name.endsWith('.md')) {
          result.push({ folder: directory.name, name: file.name, text: await (await file.getFile()).text() });
        }
      }
    }
    return result.sort((a, b) => a.folder.localeCompare(b.folder) || a.name.localeCompare(b.name));
  });
}

async function checkSingleNote(session) {
  const { source, panel, worker, course, authorizeTab, readStatus, expectReleased } = session;
  const before = await readNotes(panel);
  await checkResume(session, true);
  const calls = () => worker.evaluate(() => globalThis.calls);
  assert.deepEqual(await calls(), ['check', 'lesson', 'confirm', 'finish']);
  const after = await until(() => readNotes(panel), (files) =>
    files.length > before.length && files.every((file) => file.text), '单节录音未写入笔记');
  const isNew = (file) => !before.some((old) => old.folder === file.folder && old.name === file.name);
  assert.deepEqual(after.filter((file) => !isNew(file)), before, '单节导出不应覆盖已有笔记');
  const added = after.filter(isNew);
  assert.equal(added.length, 1);
  assert.ok(added[0].text.includes(course.url) && added[0].text.includes('## 摘要')
    && added[0].text.includes('第1课模拟摘要'), '单节笔记的课次或摘要不匹配');

  // Reuse the same popup, without a reload that could mask a sticky checkbox.
  await source.goto(new URL('/', course.url).href);
  await panel.bringToFront();
  const row = panel.locator('#course-list li').filter({ hasText: course.title });
  await revealCourse(row);
  const play = row.locator('.course-play:enabled');
  await play.waitFor();
  assert.equal(await panel.locator('#save-single').isChecked(), false);
  await authorizeTab();
  await play.evaluate((button) => button.click());
  const state = await until(readStatus, (s) => s.status === 'error' || s.status === 'running',
    '单节保存后的普通录音启动超时', 30000);
  assert.equal(state.status, 'running', JSON.stringify(state));
  assert.equal(source.url(), course.url);
  await source.locator('audio').evaluate((player) => { player.currentTime = player.duration - 0.1; });
  await expectReleased('普通录音结束后未释放采集');
  assert.deepEqual(await calls(), ['check', 'lesson', 'confirm', 'finish', 'check', 'start', 'confirm']);
  assert.deepEqual(await readNotes(panel), after, '下一次普通录音不应自动保存笔记');
  process.stdout.write('单节保存、继续播放、笔记防覆盖和下次默认不保存通过\n');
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
    if (coursesOnly) {
      await change('connected');
      await page.locator('#save-settings:enabled').waitFor();
      await monitor.selectOption('');
      await save.click();
      await page.locator('#save-status').filter({ hasText: '已保存' }).waitFor();
      const settings = await page.evaluate(async () => (await chrome.storage.local.get('routeSettings')).routeSettings);
      assert.deepEqual(settings, { cableDeviceId: original, monitorDeviceId: '', monitorVolume: 0 });
      assert.equal((await debugMessage(page, 'status')).monitorVolume, 0);
      await page.evaluate(async routeSettings => {
        await chrome.storage.local.set({ routeSettings });
        await chrome.storage.local.remove('quietMonitor');
      }, saved);
    }
  } finally {
    await page.close();
  }
}
