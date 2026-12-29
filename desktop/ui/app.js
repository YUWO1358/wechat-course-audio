import { CourseBrowser, inputUrl, platformFor, platforms } from './browser.js?v=0.4.0.19';
import { scan, control, resolveCard, sameBiliPart } from './player.js?v=0.4.0.19';
import { playQueue } from './queue.js?v=0.4.0.19';
import { audioProgress, fillAudio, recordAudio } from './audio.js?v=0.4.0.19';
import { tongjiCards } from './lib/tongji.js';
import { correctedPosition, recordingHistory, lastRecording, recordingReason } from './history.js?v=0.4.0.19';
import { renderNote } from './lib/notes.js';
import { progressUrl, formatTime } from './lib/progress.js';
import { biliPart, courseName } from './lib/series.js';
import { makeDeskControl, newId, lessonId } from './desk-control.js?v=0.4.0.19';
import { installMcpSetup } from './mcp-setup.js?v=0.4.0.19';
import { studyLibrary } from './study-library.js?v=0.4.0.19';
import { captureMissing, resumableTask, taskArchive, updateEstimate } from './workflow.js?v=0.4.0.19';
import { learningPages } from './learning.js?v=0.4.0.19';
import { speechQueue } from './local-queue.js?v=0.4.0.19';
import { setupHub } from './setup-hub.js?v=0.4.0.19';

const $ = id => document.getElementById(id);
const select = selector => document.querySelector(selector);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const pending = new Map();
let serial = 0;
function call(action, args = {}) {
  return new Promise((resolve, reject) => {
    const id = ++serial;
    const expire = () => {
      if (pending.delete(id)) reject(new Error('内置浏览器未响应，请重试。'));
    };
    // Do not time out device cleanup, folder dialogs, or summary generation here.
    const timeout = action.startsWith('catalogue') || action === 'networkCheck' ||
        action === 'navigate' && platformFor(args.url) === platforms[0] ? setTimeout(expire, 17500)
      : ['navigate', 'nav', 'stopLoading', 'place', 'mute', 'init', 'appearance', 'pulse', 'hold'].includes(action)
        ? setTimeout(expire, 10000) : null;
    pending.set(id, { resolve, reject, timeout });
    try { window.chrome.webview.postMessage({ action, id, ...args }); }
    catch (error) { pending.delete(id); clearTimeout(timeout); reject(error); }
  });
}

const run = (fn, ...args) => call('run', { script: '(' + fn.toString() + ')(...' + JSON.stringify(args) + ')' });
async function player(action, options) {
  try { return await control(run, action, options); }
  catch (error) {
    if (action === 'status' && !error.code && browser.page.state === 'error') error.code = 'pagefault';
    throw error;
  }
}
let address = '', pageTitle = '', folder = '', view = 'home', previous = 'home', task = null;
let unresolved = [], noticeTimer, scanning = null, saveSingle = false, epoch = 0;
let courses = new Map(), collectionOffer = null;
let lastResult = null, deskControl = null;
const selected = new Set();
const collapsed = new Set();
const searchCollapsed = new Set();
const platform = url => biliPart(url) ? 'B 站' : url.startsWith('https://look.tongji.edu.cn/') ? '同济' : 'YouTube';
const browser = new CourseBrowser(call, pageChanged);
const study = studyLibrary({ call, all: () => courses, groups, groupKey, vault: () => folder });
let workspace, discoverTimer, allowDiscovery = false;
let speech, hub, identifiedGroup;
function statusChanged() {
  if (deskControl) window.chrome.webview.postMessage({ action: 'statusChanged' });
}

window.chrome.webview.addEventListener('message', ({ data }) => {
  if (data.id) {
    const handler = pending.get(data.id);
    pending.delete(data.id);
    clearTimeout(handler?.timeout);
    if (data.error) handler?.reject(new Error(data.error));
    else handler?.resolve(data.value);
    return;
  }
  switch (data.type) {
    case 'localProgress': speech?.progress(data); break;
    case 'modelProgress': hub?.progress(data); break;
    case 'transferProgress': hub?.transferProgress(data); break;
    case 'controlUnavailable':
      $('allowControl').checked = false;
      $('allowControl').disabled = true;
      notice('本机控制暂时不可用，仍可在工作台操作。', true);
      break;
    case 'deskCommand':
      if (deskControl) deskControl(data.tool, data.args, data.expiresAt).then(reply =>
        window.chrome.webview.postMessage({ action: 'deskReply', nonce: data.nonce, ...reply }));
      break;
    case 'interrupt':
      if (task) task.warning = data.error;
      task?.abort(new Error(data.error));
      notice(data.error, true);
      break;
    case 'browser': browser.receive(data); break;
  }
});

function notice(text = '', error = false, collection = null) {
  $('organizeScan').hidden = true;
  clearTimeout(noticeTimer);
  collectionOffer = collection;
  $('addCollection').hidden = !collection;
  if (collection) $('addCollection').textContent = '加入合集 · ' + collection.videos.length + ' 条';
  $('notice').hidden = !text;
  select('#notice span').textContent = text;
  select('#notice > svg use').setAttribute('href', error ? '#i-alert' : '#i-check');
  $('notice').classList.toggle('error', error);
  if (text && !error && !collection) noticeTimer = setTimeout(() => notice(), 7000);
}
function bind(id, handler, event = 'click') {
  $(id).addEventListener(event, async e => {
    try { await handler(e); } catch (error) { notice(error.message, true); }
  });
}
function node(type, text = '', name = '') {
  const el = document.createElement(type);
  el.textContent = text;
  el.className = name;
  return el;
}
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(svg.namespaceURI, 'use');
  use.setAttribute('href', '#i-' + name);
  svg.append(use);
  return svg;
}
function checkbox(label, checked, change) {
  const input = node('input');
  input.type = 'checkbox';
  input.checked = checked;
  input.setAttribute('aria-label', label);
  input.onchange = () => { change(input.checked); render(); };
  return input;
}

function place() {
  const { x, y, width: w, height: h } = $('stage').getBoundingClientRect();
  const visible = view === 'web' && browser.page.state === 'ready';
  const background = view === 'tasks' && !!task && !task.audioOnly;
  call('place', { x, y, w, h, visible, background }).catch(error => notice(error.message, true));
}
function applySound() {
  const quiet = $('quiet').checked;
  select('#sound use').setAttribute('href', quiet ? '#i-muted' : '#i-volume');
  if (!task) {
    const silent = quiet || view !== 'web' || browser.page.state !== 'ready';
    call('mute', { quiet: silent }).catch(error => notice(error.message, true));
  }
}
function show(next) {
  if (view !== next) workspace?.silence?.();
  if (next === 'settings' && view !== 'settings') previous = view;
  if (next !== view) notice();
  view = next;
  const web = view === 'web';
  if (!web && !task) {
    browser.stop();
    invalidateScan();
    if (previous === 'web' && browser.page.state !== 'ready') previous = 'home';
  }
  document.body.dataset.view = view;
  $('landing').hidden = view !== 'home';
  $('setup').hidden = !['home','settings'].includes(view);
  $('heading').hidden = web;
  $('heading').textContent = view === 'settings' ? '设置' : '工作台';
  $('webAddress').hidden = $('switcher').hidden = !web;
  const dest = web ? $('webAddress') : $('homeAddress');
  if ($('addressBar').parentElement !== dest) dest.append($('addressBar'));
  $('stage').classList.toggle('web', web);
  $('stage').scrollTop = 0;
  $('appearance').hidden = $('more').hidden = $('return').hidden = view !== 'settings';
  if (view === 'settings') updateNetwork();
  $('setupHeading').textContent = view === 'settings' ? '录音与笔记' : '录音准备';
  $('home').setAttribute('aria-current', view === 'home' ? 'page' : 'false');
  $('settings').setAttribute('aria-current', view === 'settings' ? 'page' : 'false');
  $('url').value = web ? browser.page.url : '';
  workspace?.view(view);
  render();
  paintBrowser();
  applySound();
}
function stopLoading() {
  if (task) return;
  browser.stop();
  show('home');
}
function paintBrowser() {
  const page = browser.page;
  const loading = page.state === 'loading';
  const ready = page.state === 'ready';
  const error = page.state === 'error';
  const active = platformFor(page.url);
  $('page').hidden = !ready || view === 'web';
  if (!$('page').hidden) {
    select('#page use').setAttribute('href', '#i-' + (active?.icon || 'link'));
    $('page').title = active ? '回到网页 · ' + active.name : '回到已打开的网页';
    $('page').setAttribute('aria-label', $('page').title);
  }
  $('webState').hidden = view !== 'web' || ready;
  $('webState').classList.toggle('failed', error);
  $('stage').classList.toggle('reader', view === 'web' && ready);
  $('webAddress').classList.toggle('loading', loading);
  $('back').disabled = !ready || !page.back;
  $('forward').disabled = !ready || !page.forward;
  $('reload').disabled = page.state === 'idle';
  $('reload').title = loading ? '停止加载' : '刷新';
  $('reload').setAttribute('aria-label', $('reload').title);
  select('#reload use').setAttribute('href', loading ? '#i-close' : '#i-reload');
  for (const button of $('switcher').children) {
    button.setAttribute('aria-current', active?.url === button.dataset.url ? 'page' : 'false');
  }
  if (loading || error) {
    const name = active?.name === 'YouTube' ? ' YouTube' : active?.name || '网页';
    $('webTitle').textContent = (error ? '无法打开' : page.retry ? '正在重新连接' : '正在打开') + name;
    const route = page.route || page.retry;
    $('webMessage').textContent = error ? page.error :
      page.document ? '已连接同济，正在加载课程页面资源。' :
      page.retry ? '第一次连接未成功，正在' + (route === 'campus' ? '用普通网卡直连。' : '用系统网络重试。') :
      route === 'campus' && !page.slow ? '正在通过普通网卡连接同济，不更改系统网络。' :
      task ? '正在连接课程页面，可以在下方结束任务。' :
      page.extended ? '已延长 30 秒。你仍然可以直接切换平台。' :
      page.slow ? '连接比平时慢。可以延长等待时间，或直接切换平台。' : '随时可以停止加载或切换平台。';
    $('waitLonger').hidden = !loading || !page.slow || page.extended || !!task;
    $('retry').hidden = !error || task;
    $('networkSettings').hidden = !error || active !== platforms[0] || !!task;
    $('cancelPage').hidden = !loading || task;
    $('toHome').hidden = !!task;
  }
  place();
}
function invalidateScan() {
  clearTimeout(discoverTimer);
  ++epoch;
  scanning?.controller.abort();
  scanning = null;
  select('#scan span').textContent = '识别课程';
  $('scan').title = '识别当前课程和同济目录中的其他回放';
  $('scan').classList.remove('scanning');
}
function pageChanged(page) {
  if (page.state === 'error' && task && !task.canSave && !task.signal.aborted) task.abort(new Error(page.error));
  const next = page.state === 'ready' ? page.url : '';
  const changed = address !== next;
  if (page.state === 'loading' || (changed && !sameBiliPart(address, next))) {
    if (collectionOffer || scanning) notice();
    invalidateScan();
    unresolved = [];
  }
  address = next;
  pageTitle = page.title || '';
  if (view === 'web' && document.activeElement !== $('url')) $('url').value = page.url;
  if (changed) render();
  else refresh();
  paintBrowser();
  if (changed || !next) applySound();
  if (changed && next === platforms[0].url && !task && allowDiscovery) scheduleDiscovery();
}
// A school sign-in may complete after the page reports ready. Probe only
// the visible home page, with bounded retries. Never open it at startup.
function scheduleDiscovery() {
  clearTimeout(discoverTimer);
  const at = epoch;
  const visibleHome = () => $('autoCourses').checked && view === 'web' && address === platforms[0].url &&
    at === epoch && !task && !scanning && !select('dialog[open]') && !workspace?.blocked;
  const probe = async attempt => {
    if (!visibleHome()) return;
    try {
      const cards = await run(tongjiCards, null);
      if (!visibleHome()) return;
      if (Array.isArray(cards) && cards.some(card => !card.unavailable && ['week','recent'].includes(card.kind))) {
        try { await identify(true, null, true); }
        catch { if (!scanning && view === 'web' && address === platforms[0].url) notice('自动识别未完成，可点「识别课程」重试。', true); }
        return;
      }
    } catch { /* Stay quiet on a login page or an unsupported layout. */ }
    if (attempt < 2 && visibleHome()) discoverTimer = setTimeout(() => probe(attempt + 1), 5000);
  };
  discoverTimer = setTimeout(() => probe(0), 2200);
}
function setFolder(value) {
  folder = value || '';
  $('folder').textContent = folder || '单次录音默认保存在微信，连播时需要选择文件夹';
  $('folder').title = folder;
  $('choose').textContent = folder ? '更换文件夹' : '选择文件夹';
}
async function choose() {
  if (speech?.busy) throw new Error('请先暂停转写，再更换笔记库。');
  setFolder(await call('folder'));
}
function write(entries = courses) {
  try { localStorage.setItem('courses', JSON.stringify([...entries.values()])); }
  catch { throw new Error('无法保存到课程库，请检查本机剩余空间。'); }
}
function preference(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}
function savePreference(key, value) {
  try { localStorage.setItem(key, value); return true; }
  catch {
    if (!['speechQueue.v1','speechProgress.v1','recentTask'].includes(key))
      notice('偏好设置暂时无法保存，本次仍可继续使用。', true);
    return false;
  }
}
async function updateNetwork() {
  const page = browser.page;
  $('retrySchool').hidden = !['error','ready'].includes(page.state) || platformFor(page.url) !== platforms[0];
  try {
    const status = await call('networkStatus');
    $('networkHint').textContent = browser.mode === 'system' || status?.available || status?.supported && browser.mode !== 'auto'
      ? { auto: '优先走 Wi-Fi 或有线网络，连接失败时用系统网络重试一次。',
          campus: '仅使用普通网卡连接同济看课。失败时不自动换线。',
          system: '默认沿用 Windows 网络。能正常看课时无需调整。' }[browser.mode]
      : status?.hint || '仅影响内置浏览器中的同济网站。';
  } catch { $('networkHint').textContent = '无法读取网络状态，尝试使用系统网络。'; }
}
function configureAppearance() {
  // Keep the embedded website's profile independent of the local workbench.
  const systemDark = matchMedia('(prefers-color-scheme: dark)');
  const contrast = matchMedia('(forced-colors: active)');
  const choices = [...document.querySelectorAll('input[name="appearance"]')];
  const saved = preference('appearance');
  const initial = choices.find(item => item.value === saved) || choices[0];
  initial.checked = true;
  const apply = () => {
    const mode = choices.find(item => item.checked)?.value || 'system';
    const dark = mode === 'system' ? systemDark.matches : mode === 'dark';
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    // Older Windows versions can keep their native caption colors.
    call('appearance', { dark }).catch(() => {});
  };
  for (const item of choices) item.addEventListener('change', () => {
    if (item.checked) { apply(); savePreference('appearance', item.value); }
  });
  systemDark.addEventListener('change', apply);
  contrast.addEventListener('change', apply);
  apply();
}
function rememberFolders() {
  savePreference('collapsed', JSON.stringify([...collapsed]));
}
function load() {
  try {
    for (const item of JSON.parse(localStorage.getItem('courses') || '[]')) {
      if (typeof item?.url !== 'string' || typeof item.title !== 'string' || typeof item.group !== 'string') continue;
      if (item.url === progressUrl(item.url) && item.url && item.title && item.group) courses.set(item.url, item);
    }
  } catch { notice('课程库读取失败，请重新识别。', true); }
  try {
    const keys = new Set([...courses.values()].map(groupKey));
    for (const key of JSON.parse(preference('collapsed') || '[]')) if (keys.has(key)) collapsed.add(key);
  } catch { /* Ignore malformed display preferences, never discard courses. */ }
  $('continue').checked = preference('resume') !== 'off';
  $('singleDefault').checked = saveSingle = preference('singleSave') === 'on';
  $('archiveAudio').checked = preference('archiveAudio') === 'on';
  $('copyOriginal').checked = preference('copyOriginal') !== 'off';
  $('autoCourses').checked = preference('autoCourses') !== 'off';
  $('minimizeToTray').checked = preference('minimizeToTray') === 'on';
  if ($('minimizeToTray').checked) call('minimizeToTray', { enabled:true }).catch(()=>{});
  const interval = preference('interval');
  $('interval').value = ['30', '45', '60', '120'].includes(interval) ? interval : '30';
}
function groupKey(item) {
  const part = biliPart(item.url);
  if (part && item.collection?.id) return 'collection:' + item.collection.id;
  if (platform(item.url) === '同济') {
    const params = new URL(item.url).searchParams;
    return 'tj:' + params.get('tenant_code') + ':' + params.get('course_id');
  }
  return part ? 'bili:' + part.id : platform(item.url) + ':' + item.group;
}
function groups(query = '') {
  const result = new Map();
  for (const item of courses.values()) {
    const key = groupKey(item);
    const alias = /工程热力学与传热学|热工基础/.test(item.group) ? '热工学' : '';
    if (!(item.title + item.group + platform(item.url) + alias).toLowerCase().includes(query)) continue;
    if (!result.has(key)) result.set(key, []);
    result.get(key).push(item);
  }
  for (const items of result.values()) {
    items.sort((a, b) => a.collection && b.collection ? a.collection.order - b.collection.order :
      biliPart(a.url) ? biliPart(a.url).part - biliPart(b.url).part :
      a.title.localeCompare(b.title, 'zh-CN', { numeric: true }));
  }
  return result;
}
function listSelection() {
  return [...groups().values()].flat().filter(item => selected.has(item.url));
}
function render() {
  $('welcome').hidden = !!courses.size;
  const library = $('library');
  const top = library.scrollTop;
  const focus = document.activeElement?.dataset.focusKey;
  library.replaceChildren();
  $('clear').hidden = !selected.size;
  const query = $('search').value.toLowerCase().trim();
  const folded = query ? searchCollapsed : collapsed;
  const results = groups(query);
  const matches = query ? [...results.values()].reduce((sum, list) => sum + list.length, 0) : courses.size;
  $('count').textContent = (query ? matches + ' / ' : '') + courses.size + ' 节';
  $('count').title = query ? '找到 ' + matches + ' 节，共 ' + courses.size + ' 节' : '';
  const current = progressUrl(address);
  for (const [key, items] of results) {
    const group = node('div', '', 'group');
    const header = node('div', '', 'row');
    const check = checkbox('全选' + items[0].group, items.every(item => selected.has(item.url)), active => {
      for (const { url } of items) active ? selected.add(url) : selected.delete(url);
    });
    check.indeterminate = !check.checked && items.some(item => selected.has(item.url));
    check.dataset.focusKey = 'group:' + key;
    const toggle = node('button');
    toggle.title = items[0].group + (key.startsWith('tj:') ? ' · 教学班 ' + key.split(':').at(-1) : '');
    toggle.append(icon('folder'), node('span', items[0].group), node('small', items.length + ' 节'), icon('forward'));
    toggle.dataset.focusKey = 'folder:' + key;
    toggle.setAttribute('aria-expanded', !folded.has(key));
    toggle.onclick = () => {
      folded.has(key) ? folded.delete(key) : folded.add(key);
      if (!query) rememberFolders();
      render();
    };
    header.append(check, toggle);
    group.append(header);
    if (!folded.has(key)) for (const item of items) {
      const row = node('div', '', 'lesson' + (current === item.url ? ' active' : ''));
      const pick = checkbox(item.title, selected.has(item.url), active => active ? selected.add(item.url) : selected.delete(item.url));
      pick.dataset.focusKey = 'pick:' + item.url;
      const link = node('button');
      link.dataset.focusKey = 'open:' + item.url;
      if (current === item.url) link.setAttribute('aria-current', 'true');
      link.title = item.title + '\n' + item.url;
      const name = item.title.startsWith(item.group) ? item.title.slice(item.group.length).trim() : '';
      const status = item.done ? '已听完' : item.seconds > 0 ? formatTime(item.seconds) + ' / ' + formatTime(item.duration) : '未开始';
      const label = item.collection ? item.collection.order + '. ' + item.title : name || item.title;
      link.append(node('b', label), node('small', platform(item.url) + ' · ' + status));
      link.onclick = () => openLink(item.url);
      const remove = node('button', '', 'remove');
      remove.append(icon('close'));
      remove.title = '移除课程和进度';
      remove.setAttribute('aria-label', '移除「' + item.title + '」和进度');
      remove.onclick = () => {
        if (!confirm('从课程库移除「' + item.title + '」和进度？已保存的笔记会保留。')) return;
        selected.delete(item.url); courses.delete(item.url);
        try { write(); } catch { notice('本次移除无法保存，请检查本机可用空间。', true); }
        render();
      };
      if (item.seconds && !item.done && item.duration > 0) {
        const progress = node('progress');
        progress.max = item.duration;
        progress.value = item.seconds;
        progress.setAttribute('aria-label', '已听进度');
        link.append(progress);
      }
      row.append(pick, link, remove);
      group.append(row);
    }
    library.append(group);
  }
  if (unresolved.length && view === 'web') {
    library.append(node('h3', '需打开后再次识别'));
    for (const card of unresolved) {
      const button = node('button', card.title, 'cardLink');
      button.onclick = async () => {
        const seen = epoch;
        try { await resolveCard(run, card.key); if (epoch === seen) notice('进入回放页后，再点一次「识别课程」。'); }
        catch (error) { if (epoch === seen) notice(error.message, true); }
      };
      library.append(button);
    }
  }
  if (!library.childElementCount) {
    const empty = node('div', '', 'empty');
    const symbol = node('i');
    symbol.append(icon('library'));
    empty.append(symbol, node('strong', query ? '未找到课程' : '还没有课程'),
      node('p', query ? '换个关键词试试' : '打开视频，点「识别课程」\n即可在这里勾选连播。'));
    library.append(empty);
  }
  library.scrollTop = top;
  if (focus) library.querySelector('[data-focus-key="' + CSS.escape(focus) + '"]')?.focus({ preventScroll: true });
  const recent = [...courses.values()].filter(item => item.seconds && !item.done).sort((a,b) => b.updated - a.updated)[0];
  $('recent').hidden = !recent;
  $('resume').hidden = !recent;
  if (recent) {
    const action = $('continue').checked ? '继续上次' : '从头播放';
    const context = recent.collection ? [recent.group, '第 ' + recent.collection.order + ' 集'] : [];
    $('resumeContext').textContent = [action, ...context].join(' · ');
    select('#resume b').textContent = recent.title;
    $('resume').title = [action, ...context, recent.title].join(' · ');
    $('resumeProgress').value = recent.duration > 0 ? Math.min(1, recent.seconds / recent.duration) : 0;
    $('resumeTime').textContent = formatTime(recent.seconds) + ' / ' + formatTime(recent.duration);
    $('resume').onclick = () => start(false, [recent]);
    $('resumeRecord').title = '从 ' + formatTime(Math.max(0, recent.seconds - 3)) + ' 续录，按段写入笔记库';
    const unfinished=lastRecording(preference('recentTask'),courses,formatTime);
    const reviewing=unfinished?.remaining.includes(recent.url) && resumableTask(preference('recentTask'),courses)?.study;
    if (reviewing) $('resumeRecord').title='到录制任务核对原转写方式和音频缺口';
    $('resumeRecord').onclick = () => reviewing ? show('tasks') : start(true, [recent], { resumeAndSave: true });
  }
  renderHistory();
  refresh();
}
function renderHistory() {
  const last = lastRecording(preference('recentTask'), courses, formatTime);
  $('historyLine').hidden = !last;
  $('unfinished').hidden = !last?.remaining.length || !!task;
  if (!last) return;
  $('historyTitle').textContent = '最近录音 · ' + last.title;
  $('historyText').textContent = last.description;
  const studyJob=resumableTask(preference('recentTask'),courses)?.study;
  $('repeatPart').hidden = !!studyJob || last.missingFrom === null;
  if (last.missingFrom !== null) {
    $('repeatPart').textContent = '从 ' + formatTime(Math.max(0, last.missingFrom - 3)) + ' 补录';
    $('repeatPart').title = '从未确认写入的这段重新录音，在笔记库新建一篇笔记';
  }
  $('unfinishedTitle').textContent = '未完成 · ' + last.title;
  $('unfinishedText').textContent = last.text;
  $('resumeQueue').textContent = (studyJob?'查看并继续 · ':'恢复勾选 · ') + last.remaining.length + ' 节';
}
async function showPending() {
  const n = await call('pendingNotes');
  $('pendingLine').hidden = n === 0;
  $('retrySave').disabled = n < 1;
  $('pendingText').textContent = n < 0 ? '暂存目录暂时不可用' : '有 ' + n + ' 段笔记待写入';
}
function update(title, text) {
  $('title').textContent = $('title').title = title;
  $('detail').textContent = $('detail').title = text;
  // Independent recording reports every sample through the footer. Refresh
  // the task card from the same controller, including partial-lesson seeks.
  if (task) workspace?.progress();
}
function refresh() {
  const count = selected.size, multi = count > 1;
  const active = view === 'web' && progressUrl(address);
  select('footer').hidden = !task && ((!count && !active) || !['web','home'].includes(view));
  $('scan').disabled = !!task || view !== 'web' || !platformFor(address);
  $('addCollection').disabled = !!task || !!scanning;
  $('record').disabled = $('play').disabled = !!scanning || (!count && !active);
  $('dual').hidden = count !== 2 || !listSelection().every(item => item.url.startsWith('https://look.tongji.edu.cn/livingroom?'));
  $('dual').disabled = !!scanning;
  if (task) return;
  $('saveLabel').hidden = multi;
  $('save').checked = multi || saveSingle;
  select('#record span').textContent = multi ? '连播并录音' : '播放并录音';
  select('#play span').textContent = multi ? '只连播' : '只播放';
  const title = count ? (multi ? '已选 ' + count + ' 节课' : listSelection()[0]?.title) :
    active && (courses.get(active)?.title || pageTitle);
  const interval = '每 ' + $('interval').value + ' 分钟保存一段摘要';
  update(title || '当前课次', multi ? '按顺序连播，' + interval :
    $('save').checked ? interval + '，写入同一篇笔记' : '仅保留在微信，勾选「存入笔记库」可保存摘要');
}

function navigate(url, direction = 'open') {
  notice();
  $('url').blur();
  const opened = browser.open(url, direction, task ? Math.max(35000, browser.waitFor(url)) : undefined);
  if (!task || view !== 'tasks') show('web');
  return opened;
}
function openLink(url) {
  if (task) return;
  selected.clear();
  return navigate(url);
}
function openInput(event) {
  event?.preventDefault();
  if (task) return;
  return openLink(inputUrl($('url').value));
}
async function openLesson(url) {
  if (address && browser.page.state === 'ready' && progressUrl(url) === progressUrl(address)) {
    if (view !== 'tasks') show('web');
    return;
  }
  if (!await navigate(url)) throw new Error(browser.page.error || '本节课未能打开，已停止任务。');
  if (!platformFor(address)) throw new Error('网页已跳转。请先在内置浏览器完成登录或验证，再开始播放。');
}
function hasCollection(collection) {
  const first = courses.get(collection.videos[0].url);
  return !!first?.collection && collection.videos.every((row, index) => {
    const item = courses.get(row.url);
    return item?.group === collection.name && item.collection?.id === first.collection.id && item.collection.order === index + 1;
  });
}

function cancelScan() {
  if (task || !scanning) return;
  invalidateScan();
  notice('已取消识别，原有课程和进度已保留。');
  refresh();
}
function scanOptions(request) {
  const { signal } = request.controller;
  return {
    signal, expand: true, library: [...courses.values()],
    status(text) {
      if (scanning !== request) return;
      notice(text);
      clearTimeout(noticeTimer);
    },
    async lookup(source, visit) {
      signal.throwIfAborted();
      const key = crypto.randomUUID();
      const close = () => call('catalogueClose', { key }).catch(() => {});
      const evaluate = (action, fn, args) => {
        signal.throwIfAborted();
        return call(action, { key, script: '(' + fn.toString() + ')(...' + JSON.stringify(args) + ')' });
      };
      signal.addEventListener('abort', close, { once: true });
      try {
        await call('catalogueOpen', { key, source });
        await visit((fn, ...args) => evaluate('catalogueRun', fn, args), card => evaluate('cataloguePick', tongjiCards, [card]));
      } finally {
        signal.removeEventListener('abort', close);
        await close();
      }
    }
  };
}
async function identify(announce = true, requested = null, automatic = false) {
  clearTimeout(discoverTimer);
  if (scanning) throw new Error('正在识别课程，请稍候。');
  if (!address || view !== 'web') throw new Error('请先打开课程页面。');
  const before = courses.size;
  const request = scanning = { at: epoch, controller: new AbortController() };
  $('scan').classList.add('scanning');
  select('#scan span').textContent = '取消识别';
  $('scan').title = '停止本次识别，保留已有课程';
  refresh();
  try {
    const result = await scan(run, announce ? scanOptions(request) : undefined);
    if (scanning !== request || request.at !== epoch) return;
    if (requested) {
      if (collectionOffer !== requested) return;
      // The website can replace the right-hand list without a navigation.
      // Only import the exact, complete list the user was offered.
      if (JSON.stringify(result.collection) !== JSON.stringify(requested))
        throw new Error('网页中的合集已变化，请重新识别后再加入。');
    }
    const entries = requested ? requested.videos : result.courses;
    const collectionId = requested ? crypto.randomUUID() : null;
    const updated = new Map(courses);
    const expanded = new Set();
    for (const [index, row] of entries.entries()) {
      const url = progressUrl(row.url);
      if (!url) {
        if (requested) throw new Error('合集内存在无法核对的地址，已取消加入。');
        continue;
      }
      const part = biliPart(url);
      const known = courses.get(url);
      const other = !requested && part && [...updated.values()].find(c => !c.collection && biliPart(c.url)?.id === part.id);
      const heading = /https?:|@|学号|手机号|邮箱|(?:token|ticket|session)=/i.test(pageTitle) ? '' :
        pageTitle.replace(/_哔哩哔哩.*$/i, '').trim().slice(0, 110);
      const group = requested ? requested.name : known?.collection ? known.group :
        part ? (other?.group || heading || row.title) : courseName(row);
      const item = { ...known, url, group, title: row.title };
      if (requested) item.collection = { id: collectionId, order: index + 1 };
      updated.set(url, item);
      expanded.add(groupKey(item));
    }
    // Commit all rows together. A storage failure leaves the existing library intact.
    if (entries.length) write(updated);
    courses = updated;
    unresolved = result.unresolved;
    if (!automatic) {
      for (const key of expanded) collapsed.delete(key);
      rememberFolders();
      $('search').value = '';
      searchCollapsed.clear();
      if (announce) setCompact(false);
    }
    render();
    const offerPlan = () => {
      if (!expanded.size) return;
      identifiedGroup = expanded.size === 1 ? [...expanded][0] : null;
      $('organizeScan').textContent = identifiedGroup ? '整理这门课' : '核对录制范围';
      $('organizeScan').hidden = false;
    };
    if (automatic) {
      const added = courses.size - before;
      notice((added ? '已加入 ' + added + ' 个新课次。' : '已核对同济课程。') + result.hint);
      offerPlan();
      return entries.length;
    }
    if (announce) {
      const collection = result.collection;
      if (entries.length && !requested && platform(entries[0].url) === '同济') {
        const key = groupKey(courses.get(result.current?.url || entries[0].url));
        const group = $('library').querySelector('[data-focus-key="folder:' + CSS.escape(key) + '"]')?.closest('.group');
        group?.scrollIntoView({ block: 'start' });
        group?.querySelector('.active')?.scrollIntoView({ block: 'nearest' });
      }
      if (requested) {
        notice('已将 ' + entries.length + ' 条视频归入「' + requested.name + '」。在左侧勾选后即可连播。');
        $('library').querySelector('[data-focus-key="folder:collection:' + collectionId + '"]')?.scrollIntoView({ block: 'nearest' });
      } else if (collection && !hasCollection(collection)) {
        notice('已加入当前视频。可将「' + collection.name + '」按网页顺序归入同一文件夹，保留已有进度。', false, collection);
      } else {
        notice((entries.length ? '已识别 ' + entries.length + ' 节课。' : '') + result.hint, !entries.length);
      }
      offerPlan();
    }
    return announce ? entries.length : result.current && courses.get(result.current.url);
  } catch (error) {
    if (scanning === request) throw error;
  } finally {
    if (scanning === request) invalidateScan();
    refresh();
    statusChanged();
  }
}

function busy(value) {
  document.body.classList.toggle('busy', value);
  for (const el of document.querySelectorAll('aside,#webAddress,#switcher,#landing,#setup')) el.inert = value;
  $('actions').hidden = $('sound').hidden = value;
  $('taskBadge').hidden = $('stop').hidden = !value;
  $('time').hidden = true;
  $('stop').disabled = false;
  select('#stop span').textContent = '结束任务';
  $('taskBadge').textContent = task?.record ? '准备录音' : '准备播放';
  $('taskBadge').classList.remove('recording');
  refresh();
  paintBrowser();
  workspace?.progress();
  statusChanged();
}
async function start(record, override, { resumeAndSave = false, probeRate = 0, resumeFrom, plan, taskId } = {}) {
  if (task || scanning) return;
  notice();
  const controller = task = new AbortController();
  controller.record = record;
  controller.taskId = taskId || newId();
  controller.initiator = taskId ? 'mcp' : 'desktop';
  controller.study = !!plan?.study;
  controller.local = !!plan?.local;
  controller.autoLocal = controller.local || !!plan?.autoLocal;
  const copyOriginal = controller.study && !controller.local && $('copyOriginal').checked;
  const transcriptStats = () => controller.study ? {
    copyOriginal, local:controller.local, autoLocal:controller.autoLocal,
    transcriptCount: controller.transcriptCount || 0, missingTranscripts: controller.missingTranscripts || 0
  } : {};
  controller.coverage = plan?.coverage;
  controller.stage = 'preparing';
  busy(true);
  let entries = override || listSelection();
  const save = controller.save = record && (plan?.save ?? (entries.length > 1 || saveSingle || resumeAndSave));
  const backupAudio = controller.backupAudio = save && (plan?.backupAudio ?? $('archiveAudio').checked);
  const splitMinutes = plan?.splitMinutes ?? Number($('interval').value);
  const audioWarnings = [];
  let deferredCount = 0, savedCount = 0;
  controller.splitMinutes = save ? splitMinutes : null;
  let lastWrite = 0, history, logged = -1, noteWork = Promise.resolve(), noteWarning = false;
  const plannedNotes = new Set();
  const prepareNotes = item => {
    if (!controller.study || !item || plannedNotes.has(item.url)) return;
    plannedNotes.add(item.url);
    noteWork = noteWork.then(async () => {
      const id = await lessonId(item.url);
      await study.rebuild(groups().get(groupKey(item)), id);
    }).catch(() => { noteWarning = true; });
  };
  try {
    update(record ? '准备录音' : '准备播放', '正在核对课次');
    if (!entries.length) {
      const current = await identify(false);
      controller.signal.throwIfAborted();
      if (!current) throw new Error('请打开具体回放，或从左侧勾选需要播放的课次。');
      entries = [current];
    }
    if (save && !folder) {
      if (plan) throw new Error('笔记库不可用，请先检查保存位置。');
      update('选择笔记库', '将按课程和日期保存 Markdown');
      await choose();
      if (!folder) throw new Error('尚未选择笔记库，已取消录音。');
    }
    controller.signal.throwIfAborted();
    if (save) await call('checkFolder');
    if (record) $('quiet').checked = true;
    controller.signal.throwIfAborted();
    await call('mute', { quiet: $('quiet').checked });
    controller.signal.throwIfAborted();
    controller.total = entries.length;
    controller.entries = entries;
    if (controller.study) show('tasks');
    const ids = record ? await Promise.all(entries.map(entry => lessonId(entry.url))) : [];
    controller.signal.throwIfAborted();
    updateEstimate(controller);
    if (record) history = recordingHistory(entries, save, state => {
      const ok=savePreference('recentTask', JSON.stringify({
        ...state, taskId: controller.taskId, initiator: controller.initiator, study: controller.study, ...transcriptStats(),
        backupAudio, splitMinutes: save ? splitMinutes : 120
      }));
      controller.historyWarning=!ok;
      return ok;
    });
    const operations = {
      lessons: entries, record, save, resume: plan ? !plan.fromStart : resumeAndSave || $('continue').checked, resumeFrom, signal: controller.signal,
      call, open: openLesson, control: player, update, splitMinutes,
      lessonIds: ids, ranges: controller.coverage?.ranges, durations: controller.coverage?.durations,
      pauseRequested: () => !!controller.pausing || controller.study && !!controller.graceful,
      backupAudio, copyOriginal,
      audioResult: audio => { if (audio.warning) audioWarnings.push(audio.warning); },
      async reopen(url) {
        if ((address && progressUrl(address) !== url) || !await navigate(url) || progressUrl(address) !== url)
          throw new Error('原回放未能重新打开，请核对登录和课次。本段笔记已保留。');
      },
      clock: probeRate > 1 ? () => performance.now() * probeRate : undefined,
      async delay(ms) {
        if (!record || await call('pulse', { ms }) !== true) await delay(ms);
      },
      stopRequested: () => !!controller.graceful,
      checkpoint(stage, detail) {
        controller.stage = stage;
        if (stage === 'opening') {
          controller.position = controller.part = null;
          controller.index = detail.index + 1;
          controller.lessonId = ids[detail.index] ?? null;
          controller.duration = entries[detail.index].duration;
          updateEstimate(controller);
        }
        if (detail.part) controller.part = detail.part;
        if (stage === 'starting') controller.position = detail.from;
        clearInterval(controller.waitTimer);
        if (probeRate) call('testProgress', { event: stage, seconds: detail.to ?? detail.from ?? 0 });
        if (stage === 'reopening') controller.position = null;
        if (controller.study && !controller.local && ['saved','deferred'].includes(stage)) {
          const key = detail.transcript ? 'transcriptCount' : 'missingTranscripts';
          controller[key] = (controller[key] || 0) + 1;
        }
        history?.checkpoint(stage, detail);
        // Queue the exact file committed by this recording. Earlier WAVs in
        // the same lesson are a separate opt-in, even during a gap repair.
        if (controller.autoLocal && ['saved','deferred'].includes(stage) && !detail.transcript) {
          const row=entries[controller.index-1], audioId=detail.audioId;
          if (!/^[a-f0-9]{32}$/.test(audioId)) noteWarning=true;
          else noteWork=noteWork.then(()=>speech.add([row],{
            automatic:true, missing:!controller.local, onlyAudio:audioId,
            terms:preference('vocab.'+groupKey(row)) || ''
          })).catch(()=>{noteWarning=true;});
        }
        if (stage === 'deferred') controller.deferredCount = ++deferredCount;
        if (stage === 'saved') controller.savedCount = ++savedCount;
        workspace?.progress();
        statusChanged();
        if (stage === 'finishing' && save) {
          const since = Date.now();
          const message = $('detail').textContent;
          let beat = 0;
          $('taskBadge').textContent = '等待微信整理';
          controller.waitTimer = setInterval(() => {
            if (task !== controller || controller.signal.aborted) {
              clearInterval(controller.waitTimer);
              return;
            }
            const elapsed = Math.max(0, Math.floor((Date.now() - since) / 1000));
            if (elapsed >= beat + 10) { history?.heartbeat(); beat = elapsed; }
            $('detail').textContent = $('detail').title = message + ' · 已等 ' + formatTime(elapsed)
              + (controller.graceful ? ' · 保存后结束' : ' · 保存后继续')
              + (elapsed >= 90 && backupAudio ? ' · 超时且 WAV 完整时先留待补记录' : '');
          }, 1000);
        }
        if (stage === 'writing') $('taskBadge').textContent = '写入笔记库';
        controller.canSave = save && ['playing','recovering','finishing','writing','saved'].includes(stage);
        if (!controller.graceful && !controller.signal.aborted)
          select('#stop span').textContent = controller.canSave ? '结束并保存' : '结束任务';
      },
      phase(state) {
        $('taskBadge').classList.toggle('recording', state === '录音中');
        $('taskBadge').textContent = backupAudio && state === '录音中' ? '微信 + WAV' : state;
        if (state === '打开回放') $('time').hidden = true;
      },
      progress(item, status) {
        $('time').hidden = false;
        $('time').value = Math.min(1, status.seconds / status.duration);
        Object.assign(item, { seconds: status.seconds, duration: status.duration, done: false, updated: Date.now() });
        controller.position = status.seconds;
        controller.duration = status.duration;
        updateEstimate(controller);
        workspace?.progress();
        if (probeRate && Math.floor(status.seconds / 60) > logged) {
          logged = Math.floor(status.seconds / 60);
          call('testProgress', { event: 'media', seconds: status.seconds });
        }
        if (Date.now() - lastWrite >= 5000) {
          history?.progress(status.seconds);
          write();
          lastWrite = Date.now();
        }
      },
      async complete(item, status) {
        if (controller.study) {
          item.duration = status.duration;
          const report = await study.report([item]);
          if (!report.lessons[0]?.recordingComplete) throw new Error('音频区间未完整写入，请补录缺失部分。');
          prepareNotes(item);
        }
        Object.assign(item, { seconds: status.duration, duration: status.duration, done: true, updated: Date.now() });
        history?.progress(status.duration);
        controller.position = null;
        selected.delete(item.url);
        write(); render();
      }
    };
    let file = '';
    // Do not touch the recorder or its audio route if a new resumable task
    // cannot be saved. An older checkpoint is still intact in that case.
    if (record && history.checkpoint('opening', { index: 0 })===false && save) {
      history=null;
      throw new Error('无法保存录课任务，尚未开录。请检查系统盘剩余空间和应用数据目录。');
    }
    const independent = first => captureMissing({ items: entries, first, controller, call, study, update, history,
      complete: operations.complete, checkpoint: operations.checkpoint,
      async ensureSchool() {
        clearInterval(controller.waitTimer);
        $('taskBadge').textContent = controller.local ? '本地录制' : '独立保存音频';
        if (!address.startsWith('https://look.tongji.edu.cn/') || browser.page.state !== 'ready') {
          if (!await navigate(platforms[0].url)) throw new Error('请先登录同济看课。');
          show('tasks');
        }
      }
    });
    try {
      if (controller.local) {
        await speech.ready();
        await independent(0);
      } else {
        if (controller.study) {
        update('正在检查录音环境', '核对声卡、微信录音笔和已有音频');
        const ready = await call('studyReady');
        controller.signal.throwIfAborted();
        if (ready === 'blocked') throw new Error('请先确认微信未在录音并恢复上次设备。');
        if (ready !== 'ready') throw new Error('微信录音笔或虚拟声卡不可用。');
        }
        file = await playQueue(operations);
      }
    } catch (error) {
      const first = Math.max(0, (controller.index || 1) - 1);
      if (!controller.study || controller.local || controller.signal.aborted || controller.graceful || controller.warning ||
        !entries.slice(first).every(i => i.url.startsWith('https://look.tongji.edu.cn/livingroom?')) ||
        !/微信|声卡|录音笔|虚拟线|音频区间未完整|音频或区间凭据/.test(error.message) ||
        /暂缓|请手动确认|先确认微信|设备已切换|多个音源|会话已切换|加密暂存/.test(error.message)) throw error;
      await independent(first);
    }
    if (controller.study) {
      controller.stage = 'organizing';
      $('taskBadge').textContent = '复习索引';
      workspace?.progress();
      statusChanged();
      await noteWork;
    }
    history?.finish('complete');
    if (record) lastResult = { taskId: controller.taskId, kind: 'recording', outcome: 'complete', savedCount, deferredCount,
      study: controller.study, ...transcriptStats(), fallback: !!controller.fallback, noteWarning, audioWarnings: audioWarnings.length };
    const written = deferredCount ? deferredCount + ' 段微信摘要待补，音频和回听链接已保存。' : '笔记已保存。';
    if (controller.autoLocal) notice('已核对 ' + entries.length + ' 讲音频。' + (noteWarning ?
      '有转写或笔记待重试，请在课程库核对。' : '请在录制任务查看本地转写进度。'), noteWarning);
    else if (controller.study) notice('已核对 ' + entries.length + ' 讲音频。' +
      (controller.fallback ? '部分课次仅保存了 WAV。' : '') +
      (controller.missingTranscripts ? controller.missingTranscripts + ' 段未取得原文。' : '') +
      (noteWarning ? '复习笔记待重试。' : '请在课程库查看摘要、转录和复习笔记的覆盖情况。'),
      noteWarning || !!controller.fallback || !!controller.missingTranscripts);
    else notice('已完成 ' + entries.length + ' 节课。' + (file ? written + (audioWarnings.length
      ? audioWarnings.length + ' 段音频需核对。' + audioWarnings[0]
      : (backupAudio && !deferredCount ? '音频已分段保存。' : '') + '最后一篇为 ' + file)
      : record ? '请在微信 AI 录音笔查看。' : ''), !!(audioWarnings.length || deferredCount));
  } catch (error) {
    clearInterval(controller.waitTimer);
    await controller.cancellation;
    const message = controller.warning || (controller.signal.aborted && error.name !== 'Error' ? controller.signal.reason.message : error.message);
    if (controller.position != null) history?.progress(controller.position);
    const outcome = !controller.warning && error.name === 'AbortError' ?
      controller.pausing ? 'paused' : controller.cancelled ? 'cancelled' : 'stopped' : 'failed';
    if (savedCount || deferredCount) prepareNotes(entries[(controller.index || 1) - 1]);
    await noteWork;
    history?.finish(outcome, message);
    if (record) lastResult = { taskId: controller.taskId, kind: 'recording', outcome, savedCount, deferredCount, audioWarnings: audioWarnings.length,
      study: controller.study, ...transcriptStats(), fallback: !!controller.fallback, noteWarning, reason: outcome === 'failed' ? recordingReason(message) : '' };
    if (view === 'web' && browser.page.state === 'idle') show('home');
    if (view!=='web' || controller.warning || browser.page.error !== message) notice(message, !!controller.warning || error.name !== 'AbortError');
  } finally {
    clearInterval(controller.waitTimer);
    clearTimeout(controller.stopTimer);
    try { write(); } catch { notice('课程进度未能写入本机，请检查剩余空间。', true); }
    if (record) {
      if (controller.historyWarning && lastResult) lastResult.historyWarning=true;
      rememberResult(controller);
    }
    task = null;
    if (record) saveSingle = $('singleDefault').checked;
    busy(false);
    applySound();
    render();
    workspace?.finished(controller);
    if (save) await showPending().catch(()=>notice('无法核对待补存笔记，请检查应用数据目录。',true));
    if (controller.historyWarning && history)
      notice('最近的任务进度未能保存。请先核对笔记库和微信，勿按原进度直接续录。',true);
  }
}

async function startAudio(items, taskId, coverage = null) {
  if (task || scanning || (items.length !== 2 && !(taskId && (items.length === 1 ||
      coverage && items.length > 2 && items.length <= 120)))) return;
  const controller = task = new AbortController();
  controller.dual = true;
  controller.total = items.length;
  controller.taskId = taskId || newId();
  controller.initiator = taskId ? 'mcp' : 'desktop';
  controller.stage = 'preparing';
  busy(true);
  notice();
  $('quiet').checked = true;
  const label = items.length > 2 ? '原音队列' : items.length === 2 ? '双路录音' : '保存音频';
  $('taskBadge').textContent = label;
  try {
    if (!folder && !taskId) await choose();
    if (!folder) throw new Error('尚未选择课程库。');
    controller.signal.throwIfAborted();
    await call('checkFolder');
    await call('mute', { quiet: true });
    controller.signal.throwIfAborted();
    if (!address || !address.startsWith('https://look.tongji.edu.cn/') || browser.page.state !== 'ready') {
      if (!await navigate(platforms[0].url)) throw new Error('请先登录同济看课。');
    }
    controller.signal.throwIfAborted();
    const ids = await Promise.all(items.map(item => lessonId(item.url)));
    controller.signal.throwIfAborted();
    controller.entries = items;
    const capture = coverage ? fillAudio : recordAudio;
    const states = await capture({ items, call, lessonIds: ids, coverage, signal: controller.signal, onUpdate(rows) {
      const prior = controller.lanes, confirmed = controller.audioConfirmed;
      Object.assign(controller, audioProgress(rows, coverage));
      controller.lessonId = ids[controller.index - 1];
      controller.stage = rows.some(row => row.stage === 'playing') ? 'playing'
        : rows.some(row => ['opening', 'queued', 'retrying'].includes(row.stage)) ? 'opening' : 'finishing';
      controller.savedCount = rows.filter(row => row.stage === 'saved').length;
      const live = rows.filter(row => ['playing','opening','retrying'].includes(row.stage));
      controller.audioConfirmed = live.length > 0 && live.every(row =>
        row.stage === 'playing' && row.heard && row.audioSeconds > 0);
      const stages = { opening: '打开回放', retrying: '等待重试', queued: '排队中', saved: '已保存', failed: '已中断', stopped: '已停止' };
      const text = (rows.length > 2 ? live : rows).map(row => (rows.indexOf(row) + 1) +
        (rows.length > 2 ? ' 讲 ' : ' 路 ') + (row.part > 1 ? '第 ' + row.part + ' 段 ' : '') +
        (stages[row.stage] || formatTime(row.seconds) + ' / ' + formatTime(row.duration))).join('   ·   ');
      update(label + ' · 仅保存 WAV', (rows.length > 2 ? '已存 ' + controller.savedCount + '/' + rows.length +
        ' · 等待 ' + controller.queuedCount + (controller.failedCount ? ' · 中断 ' + controller.failedCount : '') + '　' : '') + text);
      $('title').title = rows.map((row, i) => (i + 1) + ' 路 ' + row.title).join('\\n');
      $('time').hidden = false;
      $('time').value = rows.reduce((sum, row) => sum + (row.duration ? row.seconds / row.duration : 0), 0) / items.length;
      savePreference('audioProgress', JSON.stringify({ stamp: Date.now(), taskId: controller.taskId,
          rows: rows.map(({ title, seconds, duration, stage, audioSeconds, audioId, from, part, savedParts, retries, issue }, i) => ({
          lessonId: ids[i], course: items[i].group, title, seconds, duration, stage, audioSeconds, audioId,
            from, part: part || 1, savedParts: savedParts ?? Number(stage === 'saved'), retries: retries || 0, issue: issue || ''
        })) }));
      if (prior !== controller.lanes || confirmed !== controller.audioConfirmed) statusChanged();
    } });
    const success = states.filter(s => s.stage === 'saved');
    const error = states.find(s => s.stage === 'failed');
    for (const state of success) selected.delete(items[states.indexOf(state)].url);
    const detail = error ? error.title + ' · ' + error.reason : controller.signal.aborted ? '未录完的部分已保留。' : '请在各课程的「音频」文件夹查看。';
    lastResult = { taskId: controller.taskId, kind: 'audio', savedCount: success.length,
      outcome: error ? 'failed' : controller.signal.aborted ? controller.cancelled ? 'cancelled' : 'stopped' : 'complete' };
    notice('已完整保存 ' + success.length + ' / ' + items.length + ' 节。' + detail, !!error);
    return states;
  } catch (error) {
    lastResult = { taskId: controller.taskId, kind: 'audio', savedCount: 0,
      outcome: controller.signal.aborted ? 'stopped' : 'failed' };
    notice(error.message, error.name !== 'AbortError');
  }
  finally {
    await controller.cancellation;
    rememberResult(controller);
    task = null;
    busy(false);
    render();
    workspace?.finished(controller);
  }
}
bind('dual', () => {
  if (task || scanning) return;
  const [one, two] = listSelection();
  if (!one || !two) return;
  $('dualFirst').textContent = '1 路　' + one.title;
  $('dualSecond').textContent = '2 路　' + two.title;
  $('dualPath').textContent = folder ? '保存位置　' + folder + ' / 课程名 / 音频' : '开始时请选择课程库。';
  $('dualConfirm').showModal();
});
bind('dualCancel', () => $('dualConfirm').close());
bind('dualStart', () => { $('dualConfirm').close(); return startAudio(listSelection()); });

function rememberResult(controller) {
  if (lastResult?.taskId !== controller.taskId) return;
  const prior = taskArchive(preference('taskArchive')).filter(row => row.taskId !== controller.taskId);
  const item = controller.entries?.[(controller.index || 1) - 1];
  const title = (item?.title || '').slice(0, 160);
  savePreference('taskArchive', JSON.stringify([{ ...lastResult, stamp: Date.now(), title,
    total: controller.total, index: controller.index || 1 }, ...prior].slice(0, 50)));
}
function cancelPending(id) {
  const raw = preference('recentTask');
  if (task || !id || resumableTask(raw, courses)?.taskId !== id) throw new Error('任务已变化。');
  const previous = JSON.parse(raw);
  if (!savePreference('recentTask', JSON.stringify({ ...previous, stamp: Date.now(), outcome: 'cancelled' })))
    throw new Error('无法保存取消状态，原任务仍保留。请先检查系统盘剩余空间。');
  lastResult = { taskId: id, kind: 'recording', outcome: 'cancelled', savedCount: previous.savedCount || 0 };
  rememberResult({ taskId: id, index: previous.index + 1, total: previous.urls.length, entries: previous.urls.map(url => courses.get(url)) });
  render();
  workspace?.progress();
}
function requestStop(name) {
  if (!task || task.graceful || task.signal.aborted || task.stage === 'organizing') return;
  task.pausing = name === 'pause_recording';
  task.cancelled = name === 'cancel_recording';
  statusChanged();
  return stopTask(true);
}

async function stopTask(safe = false) {
  if (!task) return;
  if (safe && (task.graceful || task.signal.aborted)) return;
  if ((task.canSave || safe && task.record && ['starting','playing','recovering','finishing','writing'].includes(task.stage)) && !task.graceful) {
    const current = task;
    current.graceful = true;
    workspace?.progress();
    $('stop').disabled = true;
    select('#stop span').textContent = '正在保存…';
    current.stopTimer = setTimeout(() => {
      if (current !== task || current.signal.aborted) return;
      $('stop').disabled = false;
      select('#stop span').textContent = '放弃本段并停止';
    }, 6000);
    return;
  }
  $('stop').disabled = true;
  select('#stop span').textContent = '正在结束…';
  const current = task;
  if (current.dual || current.local) {
    current.abort(new DOMException('音频录制已停止。', 'AbortError'));
    browser.stop();
    current.cancellation = call('cancel').catch(() => {});
    return;
  }
  current.abort(new DOMException(current.record ? '任务已结束。未导出的录音请到微信查看。' : '已停止播放。', 'AbortError'));
  browser.stop();
  invalidateScan();
  current.cancellation = call('cancel').catch(error => { current.warning = error.message; });
  await current.cancellation;
}
bind('stop', () => stopTask());
bind('pauseTask', () => requestStop('pause_recording'));
bind('viewTask', () => show('tasks'));

function setCompact(value) {
  document.body.classList.toggle('compact', value);
  $('fold').title = value ? '展开侧栏' : '收起侧栏';
  $('fold').setAttribute('aria-label', $('fold').title);
  $('fold').setAttribute('aria-expanded', String(!value));
  if ((preference('compact') === 'on') !== value) savePreference('compact', value ? 'on' : 'off');
  place();
}
function refreshPage() {
  if (task) return;
  if (browser.page.state === 'loading') return stopLoading();
  if (browser.page.state === 'error') return navigate(browser.page.url);
  if (address) return navigate(address, 'reload');
}
bind('home', () => show('home'));
bind('coursesPage', () => {
  const items = listSelection();
  if (items.length && items.every(item => groupKey(item) === groupKey(items[0]))) workspace.course(groupKey(items[0]), true);
  else workspace.course(undefined);
});
bind('tasksPage', () => show('tasks'));
bind('toHome', () => show('home'));
bind('page', () => show('web'));
bind('return', () => show(previous));
bind('settings', () => show(view === 'settings' ? previous : 'settings'));
bind('networkSettings', () => {
  show('settings');
  $('networkMode').focus();
});
bind('networkMode', () => {
  browser.mode = $('networkMode').value;
  savePreference('networkMode', browser.mode);
  $('networkResult').textContent = '已保存。下一次打开同济时使用新设置。';
  return updateNetwork();
}, 'change');
bind('retrySchool', () => {
  if (!task && platformFor(browser.page.url) === platforms[0]) return navigate(browser.page.url);
});
bind('networkCheck', async () => {
  if (task) return;
  $('networkCheck').disabled = $('networkMode').disabled = true;
  $('networkResult').textContent = '正在检查同济公开首页…';
  try {
    await updateNetwork();
    $('networkResult').textContent = await call('networkCheck', { mode: browser.mode });
  } catch (error) { $('networkResult').textContent = error.message; }
  finally { $('networkCheck').disabled = $('networkMode').disabled = false; }
});
bind('fold', () => setCompact(!document.body.classList.contains('compact')));
bind('expand', () => setCompact(false));
bind('retry', refreshPage);
bind('waitLonger', () => browser.extend());
bind('cancelPage', stopLoading);
bind('dismiss', () => notice());
bind('clear', () => { selected.clear(); render(); });
bind('search', () => { searchCollapsed.clear(); render(); }, 'input');
bind('scan', () => scanning ? cancelScan() : identify());
bind('quickPlan', () => {
  const key = selected.size && new Set([...selected].map(url=>courses.get(url)).filter(Boolean).map(groupKey));
  if (key?.size===1) workspace.course([...key][0], true);
  else if (!courses.size) openLink(platforms[0].url);
  else workspace.course(undefined);
});
bind('organizeScan', () => {
  if (!task && !scanning) workspace.course(identifiedGroup || undefined);
});
bind('addCollection', () => { if (collectionOffer && !task && !scanning) return identify(true, collectionOffer); });
bind('urlForm', openInput, 'submit');
bind('url', () => $('url').select(), 'focus');
bind('play', () => start(false));
bind('record', () => start(true));
bind('quiet', applySound, 'change');
bind('save', () => { saveSingle = $('save').checked; refresh(); }, 'change');
bind('archiveAudio', () => savePreference('archiveAudio', $('archiveAudio').checked ? 'on' : 'off'), 'change');
bind('copyOriginal', () => savePreference('copyOriginal', $('copyOriginal').checked ? 'on' : 'off'), 'change');
bind('autoCourses', () => savePreference('autoCourses', $('autoCourses').checked ? 'on' : 'off'), 'change');
bind('minimizeToTray', async () => {
  const enabled = $('minimizeToTray').checked;
  await call('minimizeToTray', { enabled });
  savePreference('minimizeToTray', enabled ? 'on' : 'off');
}, 'change');
bind('continue', () => savePreference('resume', $('continue').checked ? 'on' : 'off'), 'change');
bind('interval', () => { savePreference('interval', $('interval').value); refresh(); }, 'change');
bind('repeatPart', () => {
  const last = lastRecording(preference('recentTask'), courses, formatTime);
  if (!last || last.missingFrom === null || task) return;
  return start(true, [last.item], { resumeAndSave: true, resumeFrom: last.missingFrom });
});
bind('singleDefault', () => {
  saveSingle = $('singleDefault').checked;
  savePreference('singleSave', saveSingle ? 'on' : 'off');
  refresh();
}, 'change');
bind('resumeQueue', () => {
  const last = lastRecording(preference('recentTask'), courses, formatTime);
  if (!last?.remaining.length || task) return;
  if (resumableTask(preference('recentTask'),courses)?.study) return show('tasks');
  selected.clear();
  for (const url of last.remaining) {
    selected.add(url);
    collapsed.delete(groupKey(courses.get(url)));
  }
  saveSingle = last.save;
  $('search').value = '';
  setCompact(false);
  render();
  notice('已勾选余下的 ' + selected.size + ' 节。' + ($('continue').checked ? '确认后可继续录音。' : '续听已关闭，将从头播放。'));
});
bind('retrySave', async () => {
  if (task) return;
  $('retrySave').disabled = true;
  try {
    if (!folder) await choose();
    if (!folder) return;
    const file = await call('retrySave');
    notice('已补存至 ' + file);
  } finally { await showPending(); }
});
function resetNotePosition() {
  const item = courses.get($('noteLesson').value);
  $('noteEnd').value = '';
  $('noteEndLabel').hidden = !(item?.duration > 0) || !!item.done;
  $('noteEndHint').textContent = '仅填已核对的视频位置。留空保留原进度 ' + formatTime(item?.seconds || 0) + '。';
}
bind('noteLesson', resetNotePosition, 'change');
bind('manualNote', () => {
  if (task) return;
  if (!courses.size) throw new Error('请先在播放页识别需要补存的课程。');
  const list = [...courses.values()].sort((a,b) => (b.updated || 0) - (a.updated || 0));
  $('noteLesson').replaceChildren(...list.map(item => new Option(item.title, item.url)));
  if (selected.size === 1) $('noteLesson').value = [...selected][0];
  $('noteBody').value = '';
  resetNotePosition();
  $('pasteTarget').textContent = folder ? '将按课名和日期另存至 ' + folder : '保存时选择笔记库';
  $('pasteError').hidden = true;
  $('pasteNote').showModal();
});
function closeNote() {
  // The native dialog close event runs in a later task. Discard the pasted
  // text synchronously so a just-closed dialog never retains a note.
  $('noteBody').value = '';
  $('noteEnd').value = '';
  $('pasteNote').close();
}
bind('discardNote', closeNote);
bind('pasteNote', event => {
  event.preventDefault();
  if (!$('saveNote').disabled) closeNote();
}, 'cancel');
bind('saveNote', async () => {
  const item = courses.get($('noteLesson').value);
  const summary = $('noteBody').value.trim();
  $('saveNote').disabled = $('discardNote').disabled = true;
  $('noteBody').readOnly = $('noteEnd').readOnly = $('noteLesson').disabled = true;
  try {
    if (!item || !summary) throw new Error('请选择课次并粘贴对应的微信摘要。');
    const corrected = $('noteEndLabel').hidden ? null : correctedPosition($('noteEnd').value, item.duration);
    if (!folder) await choose();
    if (!folder) throw new Error('请选择保存笔记的本地文件夹。');
    await call('checkFolder');
    const note = renderNote({ title: item.title, course: item.group, url: item.url, started: Date.now(), summary, transcript: '' });
    note.content = note.content.replace('- 录音开始　', '- 手动补存　');
    if (corrected !== null) note.content = note.content.replace('- 手动补存　', '- 已核对视频进度　' + formatTime(corrected) + '\n- 手动补存　');
    note.stem += ' 补存';
    const file = await call('save', { ...note, append: false });
    closeNote();
    if (corrected !== null) {
      const updated = new Map(courses);
      updated.set(item.url, { ...item, seconds: corrected, updated: Date.now() });
      try { write(updated); }
      catch { notice('已补存至 ' + file + '，但未能更正进度。', true); return; }
      courses = updated;
      render();
    }
    notice('已补存至 ' + file + (corrected !== null ? '，续听进度已更新至 ' + formatTime(corrected) : ''));
  } catch (error) {
    $('pasteError').textContent = error.message;
    $('pasteError').hidden = false;
    if (error.message.includes('已在本机加密暂存')) {
      closeNote();
      notice(error.message, true);
      await showPending();
    }
  } finally {
    $('saveNote').disabled = $('discardNote').disabled = false;
    $('noteBody').readOnly = $('noteEnd').readOnly = $('noteLesson').disabled = false;
  }
});
bind('choose', choose);
bind('open', () => show('notes'));
bind('inspect', async () => {
  $('inspect').disabled = true;
  try { notice(await call('inspect')); }
  finally { $('inspect').disabled = false; }
});
bind('recover', async () => {
  if (!confirm('请先在微信录音笔确认已经停录，包括暂停中的录音。现在检查并恢复原来的麦克风和扬声器吗？')) return;
  $('recover').disabled = true;
  try { await call('recover'); await verify(); notice('已完成恢复检查，请确认 Windows 声音设置。'); }
  finally { $('recover').disabled = false; }
});
async function verify() {
  if ($('verify').disabled || task) return;
  $('verify').disabled = true;
  $('deviceLine').dataset.state = 'checking';
  $('device').textContent = '正在检查虚拟扬声器和麦克风…';
  try {
    $('device').textContent = await call('probe') || '虚拟扬声器和麦克风已就绪';
    $('deviceLine').dataset.state = 'ready';
    $('verify').textContent = '重新检查';
  } catch (error) {
    $('deviceLine').dataset.state = 'error';
    $('device').textContent = error.message;
    $('verify').textContent = '重试';
  } finally { $('verify').disabled = false; }
}
bind('verify', verify);
bind('reload', refreshPage);
for (const direction of ['back', 'forward']) bind(direction, () => navigate(address, direction));
function createPlatforms() {
  for (const [i, item] of platforms.entries()) {
    const card = node('button');
    const mark = node('i');
    mark.append(icon(item.icon));
    const labels = node('span');
    labels.append(node('strong', item.name), node('small', ['课程目录与回放', '合集与分 P', '单个视频'][i]));
    card.append(mark, labels);
    select('.platforms').append(card);
    const tab = node('button');
    tab.append(icon(item.icon), node('span', item.name));
    $('switcher').append(tab);
    for (const link of [tab, card]) {
      link.dataset.url = item.url;
      link.onclick = () => openLink(item.url);
    }
  }
}
document.addEventListener('keydown', event => {
  if (event.isComposing || task || select('dialog[open]')) return;
  if (event.key === 'Escape') {
    if (scanning) cancelScan();
    else if (browser.page.state === 'loading') stopLoading();
    else if (view === 'settings') show(previous);
    else notice();
  } else if (event.ctrlKey && event.key.toLowerCase() === 'l' && view !== 'settings') {
    event.preventDefault();
    $('url').focus(); $('url').select();
  } else if (event.key === 'F5' && view === 'web') {
    event.preventDefault();
    refreshPage();
  }
});

new ResizeObserver(place).observe($('stage'));
async function selfTest() {
  const chooseMode = mode => select('input[name="appearance"][value="' + mode + '"]').click();
  chooseMode('light');
  await delay(500);
  await call('snapshot');
  const wait = async (condition, error, ms = 5000) => {
    const end = performance.now() + ms;
    while (!await condition()) {
      if (performance.now() > end) throw new Error(error + ' · ' + browser.page.state + ' · ' + (browser.page.error || ''));
      await delay(30);
    }
  };
  const status = () => call('testStatus');
  const [school, bili, youtube] = platforms;
  const click = (target, where) => select(where + ' button[data-url="' + target.url + '"]').click();
  const shown = target => async () => address === target.url && (await status()).visible;
  if (browser.mode !== 'system') throw new Error('首次启动应沿用系统网络。');
  $('openHub').click();
  await wait(()=>$('setupHub').open,'未打开安装向导');
  $('checkEnvironment').click();
  await wait(()=>!$('checkEnvironment').disabled,'运行环境检查超时',60000);
  if ($('promptWithCheck').hidden || !$('environmentReport').textContent.includes('WebView2'))
    throw new Error('运行环境检查没有返回结果。');
  $('promptWithCheck').click();
  await wait(()=>$('promptTask').value==='diagnose','未生成排障提示词');
  if (!$('promptText').value.includes('FilesMatch') || /[a-z]:\\/i.test($('promptText').value))
    throw new Error('排障提示词缺少当前检查结果或包含本机目录。');
  $('closeHub').click();
  $('networkMode').value = 'auto';
  $('networkMode').dispatchEvent(new Event('change'));
  click(school, '.platforms');
  await wait(async () => (await status()).waiting === 1, '未触发模拟慢连接', 12000);
  if (!(await status()).campus) throw new Error('同济没有应用独立连接设置。');
  await call('snapshot');
  $('home').click();
  click(bili, '.platforms');
  await wait(shown(bili), '返回工作台后未切到 B 站', 12000);
  if ((await status()).campus) throw new Error('B 站没有恢复系统连接。');
  click(school, '#switcher');
  await wait(async () => (await status()).waiting === 2, '未再次触发慢连接');
  click(youtube, '#switcher');
  await wait(shown(youtube), '直接切换平台失败');
  await wait(async () => (await status()).replied === 2, '慢连接未完成');
  if (address !== youtube.url || !$('notice').hidden) throw new Error('旧页面覆盖了当前页面。');
  // Several commands arrive at the host before the first NavigationStarting callback.
  for (let i = 0; i < 6; i++) click(i % 2 ? youtube : school, '#switcher');
  click(bili, '#switcher');
  await wait(shown(bili), '连续切换平台未打开最后一次选择', 9000);
  browser.timeout = 850;
  if (await navigate(youtube.url + 'timeout') || !browser.page.error?.includes('超时')) throw new Error('网页超时保护无效。');
  browser.timeout = 18000;
  await call('snapshot');
  await navigate(bili.url + 'retry');
  await wait(() => browser.page.state === 'error', 'HTTP 503 未显示重试');
  $('retry').click();
  await wait(() => address === bili.url + 'retry', '重试没有重新加载');
  await wait(async () => (await status()).waiting === (await status()).replied, '仍有旧请求未结束');
  // Validate commands on the actual controller, including restoring it after a fault.
  await navigate(youtube.url);
  await wait(() => browser.page.back, '后退不可用');
  if (!await navigate(address, 'back') || address !== bili.url + 'retry') throw new Error('后退未返回上一页。');
  await wait(() => browser.page.forward, '前进不可用');
  if (!await navigate(address, 'forward') || address !== youtube.url) throw new Error('前进未返回原网页。');
  if (!await navigate(address, 'reload') || address !== youtube.url) throw new Error('刷新失败。');
  await call('testBrowserFailure');
  await wait(() => browser.page.state === 'error' && !$('retry').hidden, '浏览器故障时未显示恢复入口');
  $('retry').click();
  await wait(shown(youtube), '重建浏览器后网页未能恢复', 9000);
  if (!(await status()).muted) throw new Error('自测必须保持静音。');
  $('home').click();
  $('settings').click();
  await delay(100);
  await call('snapshot');
  $('mcpSetupOpen').click();
  for (const mode of ['control', 'read']) {
    $('mcpMode').value = mode;
    $('mcpMode').dispatchEvent(new Event('change'));
    $('mcpTest').click();
    await wait(() => !$('mcpTest').disabled, 'MCP 自检未结束', 16000);
    if ($('mcpResult').dataset.state !== 'success') throw new Error($('mcpResult').textContent);
    if (mode === 'control') await call('snapshot');
  }
  $('mcpClose').click();
  $('return').click();
  setFolder((await call('init')).folder);
  const sample = 'https://www.bilibili.com/video/BV1B12345678/';
  $('url').value = sample.replace('/video/', '/zh-Hans/video/') + '?trackid=web_pegasus_example';
  await openInput();
  if ($('scan').disabled || select('footer').hidden) throw new Error('B 站简体中文播放页未启用课程操作。');
  $('scan').click();
  await wait(() => !scanning, 'B 站课程识别未完成');
  if (courses.size !== 2 || !courses.has(sample) || !courses.has(sample + '?p=2'))
    throw new Error('B 站分 P 地址识别失败。' + select('#notice span').textContent);
  select('.group .row input').click();
  await call('snapshot');
  if (selected.size !== 2 || !$('save').checked) throw new Error('连播未启用本地笔记。');
  await start(true);
  await call('snapshot');
  const message = select('#notice span').textContent;
  if (selected.size || ![...courses.values()].every(item => item.done)) throw new Error(message);
  $('url').value = 'https://look.tongji.edu.cn/livingroom?course_id=11&sub_id=12&tenant_code=1';
  await openInput();
  setFolder('');
  if ($('save').checked) throw new Error('单次不应强制导出');
  await start(true);
  if (courses.size !== 3 || !courses.get(progressUrl(address))?.done) throw new Error(select('#notice span').textContent);
  const single = select('#notice span').textContent;
  setFolder((await call('init')).folder);
  const dual = await startAudio([12, 13].map((id, index) => ({
    group: '分路自测', title: '分路自测 2026-10-0' + (index+1) + '第1-2节',
    url: 'https://look.tongji.edu.cn/livingroom?course_id=11&sub_id=' + id + '&tenant_code=1'
  })));
  if (!dual || dual.some(row => row.stage !== 'saved'))
    throw new Error('分路自测未保存。' + JSON.stringify(dual || select('#notice span').textContent));
  await call('testAudio');
  setFolder('');
  $('url').value = 'https://www.bilibili.com/zh-Hans/video/BV1C12345676/?trackid=sample';
  await openInput();
  $('scan').click();
  await wait(() => !scanning && !$('addCollection').hidden, '没有提供 B 站合集选项');
  if (courses.size !== 4 || selected.size) throw new Error('未经确认导入了合集。');
  $('addCollection').click();
  await wait(() => !scanning && courses.size === 9, 'B 站合集未完整导入');
  const list = [...groups().values()].find(items => items[0]?.group === '工程热力学入门');
  if (list?.length !== 6 || selected.size || task || list[5].url !== progressUrl(address)
    || list.some((item, i) => !item.url.endsWith('/BV1C1234567' + (i + 1) + '/')))
    throw new Error('B 站合集顺序、当前视频或任务状态错误。');
  $('home').click();
  $('search').value = '工程热力学入门';
  render();
  await delay(100);
  await call('snapshot');
  $('settings').click();
  chooseMode('dark');
  if (document.documentElement.dataset.theme !== 'dark' || preference('appearance') !== 'dark')
    throw new Error('外观选择没有生效或保存。');
  await delay(180);
  await call('snapshot');
  // Show a partial lesson only in the isolated preview. Never persist it to the library.
  Object.assign(list[5], { seconds: 1185, duration: 2960, updated: Date.now(), done: false });
  $('return').click();
  if ($('resume').hidden || Math.abs($('resumeProgress').value - 1185 / 2960) > .001)
    throw new Error('回到工作台后没有显示最近播放进度。');
  await delay(180);
  await call('snapshot');
  chooseMode('light');
  const cataloguePage = n => 'https://look.tongji.edu.cn/livingroom?course_id=55&sub_id=' + n + '&tenant_code=222';
  await openLink(cataloguePage(3));
  $('scan').click();
  await wait(() => scanning, '未开始目录识别');
  $('scan').click();
  if (scanning || courses.size !== 9) throw new Error('取消识别未保留原课程库。');
  $('scan').click();
  await wait(() => !scanning, '完整目录超时', 35000);
  if (address !== cataloguePage(3) || unresolved.length || courses.size !== 15
    || ![1,2,3,4,5,6].every(n => courses.get(cataloguePage(n))?.title === '人工智能基础 2026-10-0' + n +
      (n===4 ? '第08:00:04' : '第1-2节') && courses.get(cataloguePage(n)).group === '人工智能基础')
    || await run(() => document.querySelector('p.catalogue_name').innerText) !== '2026-10-03第1-2节')
    throw new Error('同济翻页/动态回放地址未完全核对。' + select('#notice span').textContent
      + ' ' + JSON.stringify([...courses.values()].filter(item => item.url.includes('course_id=55'))));
  await call('snapshot');
  await call('testVault');
  setFolder((await call('init')).folder);
  const long = 'https://look.tongji.edu.cn/livingroom?course_id=73&sub_id=10&tenant_code=222';
  await openLink(long);
  $('save').click();
  const interrupted = start(true);
  const advanced = () => task?.canSave && task.position > 1.1;
  await wait(advanced, '同济录音没有开始', 9000);
  await call('testBrowserFailure');
  await wait(() => JSON.parse(preference('recentTask')).part === 2 && advanced(), '未能重开原课次并恢复录音', 14000);
  await call('testBrowserFailure');
  await interrupted;
  const item = courses.get(long);
  if (item?.done !== false || item.seconds <= 0 || !select('#notice span').textContent.includes('中断前的摘要已保存'))
    throw new Error('没有导出内置浏览器中断前的摘要。' + select('#notice span').textContent);
  $('home').click();
  if ($('unfinished').hidden || !$('unfinishedText').textContent.includes('已写至') || !$('unfinishedText').textContent.includes('课程页面'))
    throw new Error('中断后未显示笔记写入进度。');
  $('resumeQueue').click();
  if (!selected.has(long) || !$('save').checked) throw new Error('未恢复勾选和本地笔记。');
  $('clear').click();
  await delay(140);
  await call('snapshot');
  $('resumeRecord').click();
  await wait(advanced, '未能从工作台续录', 11000);
  $('stop').click();
  await wait(() => !task, '结束并保存未结束');
  if (item.done || !select('#notice span').textContent.includes('本段已保存')) throw new Error('主动结束未保留本段笔记。');
  $('home').click();
  $('settings').click();
  $('singleDefault').click();
  if (!saveSingle || preference('singleSave') !== 'on') throw new Error('单节默认存入笔记库没有保存。');
  $('singleDefault').click();
  if (saveSingle || preference('singleSave') !== 'off') throw new Error('无法关闭单节默认存入笔记库。');
  $('manualNote').click();
  if (!$('pasteNote').open || $('noteLesson').value !== long) throw new Error('补存时未选中刚刚中断的课次。');
  $('noteBody').value = '手动测试摘要';
  $('noteEnd').value = '00:12';
  $('saveNote').click();
  await wait(() => !$('pasteNote').open, '手工补存未成功');
  if ($('noteBody').value || !select('#notice span').textContent.includes('已补存')) throw new Error('补存后未清空摘要。');
  if (courses.get(long)?.seconds !== 12 || $('noteEnd').value) throw new Error('补存进度未确认。');
  await call('testDone', { success: true, message: message + '\n' + single + '\n合集已核对 6 条。同济目录三屏 6 节，已恢复原页。中断导出、续录、补存和加密重试通过。' });
}
async function testLecture(config) {
  setFolder(config.folder);
  for (const n of [1001, 1002]) {
    await openLink('https://look.tongji.edu.cn/livingroom?course_id=22&sub_id=' + n + '&tenant_code=222');
    if (!await identify(false)) throw new Error('长课测试页面未就绪。');
  }
  const rows = [...courses.values()];
  await start(true, rows, { probeRate: config.lectureRate });
  const success = rows.length === 2 && rows.every(item => item.done) && Math.abs(rows[0].duration - 5994.539) < .1;
  await call('testDone', { success, message: select('#notice span').textContent + '\n' + JSON.stringify(rows) });
}
function installLearning() {
  async function launch(items, recent = null, mode = 'study') {
    if (task || scanning || !items?.length) return;
    if (!folder) await choose();
    if (!folder) return;
    if (recent && !recent.study) {
      const last = lastRecording(preference('recentTask'), courses, formatTime);
      if (!last?.remaining.length) throw new Error('找不到最近的任务。');
      return start(true, items, { plan:{ save:true, backupAudio:recent.backupAudio ?? $('archiveAudio').checked,
        splitMinutes:recent.splitMinutes || 30 }, resumeFrom:last.missingFrom ?? undefined });
    }
    const coverage = await study.remap(items);
    if (!coverage.items.length) { api.notice('已确认全部课次的音频完整，无需重复录制。'); return; }
    const local = recent ? !!recent.local : mode==='local';
    const autoLocal = recent ? !!recent.autoLocal : mode==='hybrid';
    if (local && coverage.items.some(item=>!item.url.startsWith('https://look.tongji.edu.cn/livingroom?')))
      throw new Error('独立录制目前支持同济回放。其他平台请先用微信录制并保存 WAV。');
    if (local || autoLocal) await speech.ready();
    return start(true,coverage.items,{ plan:{ study:true, local, autoLocal, save:true, backupAudio:true, coverage, splitMinutes:recent?.splitMinutes || 30 } });
  }
  const api = {
    groups, groupKey, study, show, launch, call, choose, notice, cancelPending, preference, savePreference,
    configure:tab=>hub.open(tab),
    openLesson:openLink, openFolder:()=>call('open'), school:()=>openLink(platforms[0].url), stop:requestStop,
    state:()=>({ view,folder,task,courses,selected,history:preference('recentTask'),copyOriginal:$('copyOriginal').checked }),
    resume(id) {
      const history = preference('recentTask');
      if (resumableTask(history,courses)?.taskId !== id) throw new Error('当前任务已变化。');
      const last = lastRecording(history,courses,formatTime);
      return launch(last.remaining.map(url=>courses.get(url)),JSON.parse(history));
    }
  };
  speech = speechQueue({ ...api, read:preference, save:savePreference, changed:statusChanged, finished:()=>workspace?.transcribed() });
  api.speech = speech;
  workspace = learningPages(api);
}

function installDeskControl(config) {
  const toggle = $('allowControl');
  try {
    const remembered = localStorage.getItem('allowControl');
    toggle.checked = remembered === 'on' || (remembered === null && config.controlRequested);
  } catch {
    toggle.checked=false;
    notice('无法读取控制偏好，本次未启用本机 MCP 控制。',true);
  }
  const api = {
    state: () => ({
      enabled: toggle.checked, task, lastResult, courses, selected, groups: groups(), history: preference('recentTask'),
      resumable: task ? null : resumableTask(preference('recentTask'), courses),
      current: view === 'web' ? progressUrl(address) : null,
      platform: ['tongji','bilibili','youtube'][platforms.indexOf(platformFor(address))] ?? null,
      folder, archive: $('archiveAudio').checked, minutes: Number($('interval').value), singleSave: saveSingle,
      copyOriginal: $('copyOriginal').checked,
      scanning: !!scanning, loading: browser.page.state === 'loading',
      blocked: !!select('dialog[open]') || $('inspect').disabled || $('recover').disabled || !!workspace?.blocked,
      page: browser.page.state, canScan: view === 'web' && !!platformFor(address) && browser.page.state === 'ready'
    }),
    open: url => { $('quiet').checked = true; return openLink(url); },
    openPlatform: key => api.open(platforms[['tongji','bilibili','youtube'].indexOf(key)].url),
    scan: () => identify(true),
    start(plan, taskId) {
      selected.clear();
      for (const item of plan.items) selected.add(item.url);
      $('search').value = '';
      $('quiet').checked = true;
      render();
      const work = plan.audioOnly ? startAudio(plan.items, taskId, plan.coverage)
        : start(true, plan.items, { plan, taskId, resumeFrom: plan.resumeFrom });
      work.catch(() => notice('录音状态未确认，请检查任务和笔记库。', true));
      if (task?.taskId !== taskId) throw new Error('busy');
    },
    study, speech, terms:items=>preference('vocab.'+groupKey(items[0])) || '',
    cancelPending, changed: statusChanged, stop: (_task, name) => requestStop(name)
  };
  deskControl = makeDeskControl(api);
  toggle.addEventListener('change', () => {
    if (!savePreference('allowControl', toggle.checked ? 'on' : 'off')) {
      toggle.checked=false;
      notice('本次已关闭本机 MCP 控制，但偏好未能保存。请在 AI 客户端改为只读，并在下次启动时核对开关。',true);
    }
    deskControl = makeDeskControl(api); // revoke outstanding previews
  });
}

function seedControlTest(config) {
  setFolder(config.folder);
  const urls = [10, 11, 12].map(n => 'https://look.tongji.edu.cn/livingroom?course_id=73&sub_id=' + n + '&tenant_code=222');
  urls.forEach((url, i) => courses.set(url, { url, group: '联调课程', title: '联调课程 2026-10-0' + (i+1) + '第1-2节',
    done: i === 0, seconds: [2,9.25,0][i], duration: [2,22,2][i], updated: 1 }));
  write();
  savePreference('recentTask', JSON.stringify({ urls, save: true, index: 1, stage: 'saved', outcome: 'stopped',
    part: 1, seconds: 9.25, savedTo: 9.25, savedCount: 1, stamp: Date.now() }));
  render();
}

async function init() {
  configureAppearance();
  const mode = preference('networkMode');
  browser.mode = ['campus','auto'].includes(mode) ? mode : 'system';
  $('networkMode').value = browser.mode;
  const config = await call('init');
  allowDiscovery = !config.test;
  installMcpSetup(config.mcpCommand, call);
  createPlatforms();
  $('version').textContent = config.version || '';
  setFolder(config.test ? '' : config.folder);
  load();
  installLearning();
  hub = setupHub({ config, speech, call, notice, show, choose, getFolder:()=>folder, hasTask:()=>!!(task || scanning),
    refresh:()=>workspace?.refresh().catch(e=>notice(e.message,true)) });
  await speech.inspect().catch(()=>{});
  const previousResult = taskArchive(preference('taskArchive'))[0];
  if (previousResult) {
    const { title, ...result } = previousResult;
    lastResult = result;
  }
  await showPending().catch(()=>notice('暂时无法读取待补存的笔记，请核对本地应用数据目录及其权限。',true));
  setCompact(preference('compact') === 'on');
  show('home');
  await call('appReady');
  verify();
  if (config.test && config.controlTest) seedControlTest(config);
  if (!config.test || config.controlTest) {
    installDeskControl(config);
    await call('controlReady');
    return;
  }
  if (config.test) {
    try { if (config.lectureRate) await testLecture(config); else await selfTest(); }
    catch (error) { await call('testDone', { success: false, message: error.message + '\n' + error.stack }); }
  }
}
init().catch(error => notice(error.message, true));
