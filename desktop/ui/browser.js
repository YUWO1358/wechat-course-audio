export const platforms = [
  { name: '同济看课', url: 'https://look.tongji.edu.cn/', icon: 'school' },
  { name: '哔哩哔哩', url: 'https://www.bilibili.com/', icon: 'tv' },
  { name: 'YouTube', url: 'https://www.youtube.com/', icon: 'video' },
];

export function platformFor(url) {
  if (!url) return null;
  try {
    const host = new URL(url).hostname;
    if (host === 'look.tongji.edu.cn') return platforms[0];
    if (/^(?:(?:www|m)\.)?bilibili\.com$/.test(host) || host === 'b23.tv') return platforms[1];
    if (/^(?:(?:www|m)\.)?youtube\.com$/.test(host) || host === 'youtu.be') return platforms[2];
  } catch { /* Incomplete URLs are never treated as course sites. */ }
  return null;
}

export function inputUrl(text) {
  const value = text.trim();
  try {
    const page = new URL(/^https?:/i.test(value) ? value : 'https://' + value);
    if (page.protocol === 'https:' && !page.port && !page.username && !page.password &&
        value.length <= 4096 && !/[\\\x00-\x1f\x7f]/.test(value) && platformFor(page.href)) return page.href;
  } catch { /* Give the same actionable message for malformed links. */ }
  throw new Error('请粘贴同济、B 站或 YouTube 的 HTTPS 链接。');
}

// Command acknowledgements are deliberately separate from page readiness.
// A missing reply or a late navigation event must never lock out the next click.
export class CourseBrowser {
  constructor(call, change, timeout = 18000) {
    this.call = call;
    this.change = change;
    this.timeout = timeout;
    this.ticket = 0;
    this.page = { state: 'idle', url: '' };
    this.pending = null;
    this.target = '';
    this.mode = 'system';
  }

  publish(page) {
    this.page = page;
    this.change(page);
  }

  finish(ready) {
    clearTimeout(this.slowTimer);
    clearTimeout(this.timeoutTimer);
    this.pending?.(ready);
    this.pending = null;
  }

  scheduleTimeout() {
    const ticket = this.ticket;
    clearTimeout(this.timeoutTimer);
    this.timeoutTimer = setTimeout(() => {
      if (this.ticket !== ticket || this.page.state !== 'loading') return;
      if (this.switchRoute()) return;
      this.stop(this.page.document ? '已连接同济，课程页面资源加载超时。请检查同济连接或稍后重试。'
        : '网站响应超时。请检查网络后重试，也可以直接切换到其他平台。');
    }, Math.max(0, this.deadline - performance.now()));
  }

  waitFor(url) {
    // Campus sign-on may involve multiple slow TLS handshakes. Switching
    // platforms and Stop remain available throughout the whole wait.
    return platformFor(url) === platforms[0] ? Math.max(45000, this.timeout) : this.timeout;
  }

  watch(timeout) {
    const ticket = this.ticket;
    this.deadline = performance.now() + timeout;
    this.slowTimer = setTimeout(() => {
      if (this.ticket === ticket && this.page.state === 'loading') this.publish({ ...this.page, slow: true });
    }, 4000);
    this.scheduleTimeout();
  }

  extend() {
    if (this.page.state !== 'loading' || this.page.extended) return;
    this.deadline += 30000;
    this.scheduleTimeout();
    this.publish({ ...this.page, extended: true });
  }

  open(url, direction = 'open', timeout = this.waitFor(url)) {
    this.finish(false);
    const ready = new Promise(resolve => { this.pending = resolve; });
    // Back and forward targets become known only when WebView2 starts the navigation.
    this.target = direction === 'open' || direction === 'reload' ? url : '';
    this.attemptTime = timeout;
    this.request(url, direction);
    return ready;
  }

  request(url, direction, retry = '') {
    const ticket = ++this.ticket;
    clearTimeout(this.slowTimer);
    clearTimeout(this.timeoutTimer);
    this.publish({ state: 'loading', url, slow: false, retry });
    this.watch(this.attemptTime);
    const action = direction === 'open' ? 'navigate' : 'nav';
    this.call(action, { ticket, url, direction, mode: this.mode, retry }).catch(error => {
      if (ticket === this.ticket && this.page.state === 'loading') this.stop(error.message);
    });
  }

  // Keep the queue's original promise pending across a single transport retry.
  // The host grants canSwitch only for an explicit, canonical school GET.
  switchRoute() {
    const { state, retry, canSwitch, url, route } = this.page;
    if (this.mode !== 'auto' || state !== 'loading' || !this.pending || retry || !canSwitch ||
        this.target !== url || platformFor(url) !== platforms[0] || !['campus', 'system'].includes(route)) return false;
    this.request(url, 'open', route === 'campus' ? 'system' : 'campus');
    return true;
  }

  receive(message) {
    if (!this.ticket || this.ticket !== message.ticket || this.page.state === 'idle' || this.page.state === 'error') return;
    if (message.state === 'loading') {
      if (this.page.state !== 'loading') {
        this.target = message.url;
        this.watch(this.waitFor(message.url));
      }
      if (!this.target) this.target = message.url;
      this.publish({ state: 'loading', url: message.url, slow: !!this.page.slow, extended: !!this.page.extended,
        retry: this.page.retry, route: message.route, canSwitch: message.canSwitch === true,
        document: this.page.state === 'loading' && this.page.document });
    } else if (message.state === 'document') {
      if (this.page.state !== 'loading' || this.page.document || platformFor(this.page.url) !== platforms[0]) return;
      // A slow script bundle can take longer than the initial connection.
      // Grant the document a bounded extra window, never an open-ended wait.
      this.deadline += 30000;
      this.scheduleTimeout();
      this.publish({ ...this.page, document: true });
    } else if (message.state === 'ready') {
      // A Bilibili part change can update history without a new document.
      // After that change, recovery must reopen the part the user was viewing.
      if (this.page.state === 'ready' && platformFor(message.url)) this.target = message.url;
      this.finish(true);
      this.publish(message);
    } else if (message.state === 'error') {
      if (message.transport && this.switchRoute()) return;
      this.finish(false);
      this.publish({ state: 'error', url: this.target || this.page.url, error: message.error });
    }
  }

  stop(error = '') {
    if (this.page.state !== 'loading') return;
    this.finish(false);
    const url = this.target || this.page.url;
    this.call('stopLoading', { ticket: ++this.ticket }).catch(() => {});
    this.publish(error ? { state: 'error', url, error } : { state: 'idle', url: '' });
  }
}
