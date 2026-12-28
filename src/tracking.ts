import { progressUrl } from './progress.js';

interface PlayerSelection {
  media: HTMLMediaElement;
  restart: boolean;
  preparing?: boolean;
  sameSource(): boolean;
  valid(): boolean;
}

interface Players {
  scan(pinned?: HTMLMediaElement): { roots: (Document | ShadowRoot)[]; media?: HTMLMediaElement; status: string };
  selected?: PlayerSelection;
  biliKey?: (url: string) => string | null;
  biliMain?: (media: HTMLMediaElement) => boolean;
}

export type PlayerWindow = Window & { courseAudioPlayers?: Players };

// Inject only into the top document's isolated world. Same-origin frame
// documents are accessible from there, and an unrelated cross-origin frame
// cannot prevent the top-level script from running. Never return media URLs.
export function locatePlayers(select: boolean, pauseUrl?: string, expectedBili?: string): string {
  const scope = window as PlayerWindow;
  const biliHost = /^(?:(?:www|m)\.)?bilibili\.com$/;
  const bili = biliHost.test(location.hostname);
  // The injected player and progress watcher share this isolated-world
  // check. History navigation can change parts without changing documents.
  function biliKey(url: string): string | null {
    try {
      const page = new URL(url);
      if (page.protocol !== 'https:' || !biliHost.test(page.hostname) || page.username || page.password || page.port) return null;
      // Keep in sync with bilibiliCourse. This function runs in an isolated
      // document without access to extension or desktop module imports.
      const path = page.pathname.replace(/^\/(?:zh-(?:Hans|Hant|CN|TW|HK)|en(?:-US)?)\//i, '/');
      const id = /^\/video\/(BV[A-Za-z0-9]{10}|av[1-9]\d*)\/?$/.exec(path)?.[1];
      const params = page.searchParams;
      const part = params.get('p') ?? '1';
      if (!id || (id.startsWith('av') && !Number.isSafeInteger(Number(id.slice(2))))
        || !/^[1-9]\d*$/.test(part) || !Number.isSafeInteger(Number(part))
        || ['p', 't', 'bvid', 'aid'].some(key => params.getAll(key).length > 1)
        || (params.has('bvid') && (!id.startsWith('BV') || params.get('bvid') !== id))
        || (params.has('aid') && 'av' + params.get('aid') !== id)
        || params.has('cid') || params.has('ep_id')
        || /[?#&](?:p|t|bvid|aid|cid|ep_id)=/i.test(decodeURIComponent(page.hash))) return null;
      return id + ':' + part;
    } catch { return null; }
  }
  const biliSelector = '.bpx-player-video-wrap video,#bilibili-player video,.bilibili-player-video-wrap video,'
    + '.m-video-player video,.m-video-player-box video,video.bilibili-player-video';
  const seen = new WeakMap<HTMLMediaElement, { part: string; source: string; stream: HTMLMediaElement['srcObject'] }>();
  const preview = '[hidden],[inert],[aria-hidden="true"],[data-ad-slot],.video-ad,.advertisement,'
    + '.video-preview,.preview-video,.ytp-inline-preview,ytd-video-preview,.html5-video-player.ad-showing,'
    + '.html5-video-player.ad-interrupting'
    + (bili ? ',.bili-video-card,.video-page-card,.bili-video-preview,.bpx-player-video-preview' : '');
  const shown = (node: Element) => !node.closest(preview)
    && node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  const biliMain = (media: HTMLMediaElement) => media.localName === 'video' && media.matches(biliSelector)
    && !media.closest(preview);
  function switchingPart(part: string): boolean {
    // Only the multipart player's own counter identifies the part. The
    // active row's data-key is a content ID, and recommendations have lists too.
    const expected = Number(part.slice(part.lastIndexOf(':') + 1));
    for (const list of document.querySelectorAll('.video-pod .video-pod__list.multip')) {
      const pod = list.closest('.video-pod');
      if (!pod || !shown(pod) || pod.closest('.recommend-list,.recommend-video')) continue;
      const label = pod.querySelector('.video-pod__header .amt')?.textContent ?? '';
      const counter = label.normalize('NFKC').replace(/\s/g, '').replace(/^\((.*)\)$/, '$1');
      const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(counter);
      if (!match) continue;
      const current = Number(match[1]), total = Number(match[2]);
      if (Number.isSafeInteger(total) && current <= total && current !== expected) return true;
    }
    return false;
  }
  const source = (media: HTMLMediaElement) => media.currentSrc || media.getAttribute('src')?.trim() || '';
  const youtubeMain = '.html5-video-player video.html5-main-video';
  const ad = '.html5-video-player.ad-showing,.html5-video-player.ad-interrupting';
  const hasAudio = (media: HTMLMediaElement) => !media.srcObject || !('getAudioTracks' in media.srcObject)
    || media.srcObject.getAudioTracks().some((track) => track.enabled && track.readyState === 'live');
  const audible = (media: HTMLMediaElement) => !media.paused && !media.ended && !media.muted && media.volume > 0
    && media.readyState >= 1 && !media.error && hasAudio(media);
  function scan(pinned?: HTMLMediaElement) {
    const roots: (Document | ShadowRoot)[] = [document];
    const choices: { media: HTMLMediaElement; score: number }[] = [];
    const part = bili ? biliKey(location.href) : null;
    if (bili && !part) return { roots, status: 'changed' };
    if (part && switchingPart(part)) return { roots, status: 'biliSwitch' };
    let otherPlaying = false, switching = false;
    let blockedFrame = false, loading = false, muted = false, hidden = false, failed = false, silent = false;
    for (const root of roots) {
      if (root.querySelector(ad)) return { roots, status: 'advert' };
      const youtube = root.querySelector('.html5-video-player');
      for (const node of root.querySelectorAll<HTMLElement>('*')) {
        if (node.shadowRoot && !node.closest(preview)) roots.push(node.shadowRoot);
        if (node.localName === 'iframe' && shown(node)) {
          const frame = node as HTMLIFrameElement;
          if (frame.contentDocument) roots.push(frame.contentDocument);
          else blockedFrame = true;
        }
        // instanceof HTMLMediaElement fails for a media element in a child window.
        if (node.localName !== 'video' && node.localName !== 'audio') continue;
        const media = node as HTMLMediaElement;
        const main = bili ? biliMain(media) : media.id === 'cmc_player_video' || media.matches(youtubeMain);
        if (bili && !main) {
          // Muted previews are harmless. An audible recommendation would
          // also be recorded by tabCapture, even if hidden in the DOM.
          if (audible(media)) otherPlaying = true;
          continue;
        }
        const audio = node.localName === 'audio';
        const rect = media.getBoundingClientRect();
        if (media.closest(preview) || (youtube && !media.matches(youtubeMain))
          || (!audio && (!shown(media) || !rect.width || !rect.height))
          || (audio && !media.controls && media.paused && !main && media !== pinned && !shown(media))) {
          if (bili && audible(media)) otherPlaying = true;
          hidden = true;
          continue;
        }
        if (media.error) { failed = true; continue; }
        if (media.readyState < 1 || !(source(media) || media.srcObject)) { loading = true; continue; }
        if (part) {
          // On a part change the old media can outlive the old URL. Wait
          // for a new node or source before binding the next part.
          const prior = seen.get(media);
          if (prior && prior.part !== part && prior.source === source(media) && prior.stream === media.srcObject) {
            if (audible(media)) otherPlaying = true;
            switching = true;
            continue;
          }
          seen.set(media, { part, source: source(media), stream: media.srcObject });
        }
        if (!hasAudio(media)) { silent = true; continue; }
        if (media.muted || !media.volume) { muted = true; continue; }
        const score = Number(!media.paused && !media.ended) * 8 + Number(main) * 4
          + Number(rect.width >= 200 || (audio && media.controls)) * 2 + Number(media.duration >= 60);
        choices.push({ media, score });
      }
    }
    if (otherPlaying && choices.length) return { roots, status: 'multiple' };
    if (switching && !choices.length) return { roots, status: 'biliSwitch' };
    if (pinned && choices.some(({ media }) => media === pinned)) {
      if (choices.some(({ media }) => media !== pinned && !media.paused && !media.ended)) {
        return { roots, status: 'multiple' };
      }
      return { roots, media: pinned, status: 'ready' };
    }
    choices.sort((a, b) => b.score - a.score);
    const [first, second] = choices;
    // Tab capture mixes all audible sources. Never authorize a recording of
    // two playing elements or choose arbitrarily between equivalent players.
    if (second && (second.score >= 8 || second.score === first.score)) return { roots, status: 'multiple' };
    if (first) return { roots, media: first.media, status: 'ready' };
    return { roots, status: muted ? 'muted' : silent ? 'silent' : failed ? 'error' : loading ? 'loading'
      : blockedFrame ? 'frame' : hidden ? 'hidden' : bili ? 'biliMissing' : 'missing' };
  }
  const players: Players = scope.courseAudioPlayers ??= bili ? { scan, biliKey, biliMain } : { scan };
  if (pauseUrl) {
    if (location.href !== pauseUrl) return 'changed';
    const { media, status } = players.scan();
    if (!media) return status;
    if (!media.ended && !media.paused) media.pause();
    return media.paused || media.ended ? 'paused' : 'playing';
  }
  if (!select) return 'installed';
  const part = bili ? biliKey(location.href) : null;
  if ((bili && !part) || (expectedBili && (!part || part !== biliKey(expectedBili)))) return 'changed';
  const { media, status } = players.scan();
  if (!media) return status;
  const src = source(media);
  const stream = media.srcObject;
  const page = location.href;
  players.selected = {
    media, restart: media.ended,
    sameSource: () => source(media) === src && media.srcObject === stream
      && (!part || page === location.href || biliKey(location.href) === part),
    valid() {
      if (!media.isConnected || media.error || media.readyState < 1 || media.muted || !media.volume || !hasAudio(media)
        || !this.sameSource() || media.closest(preview)) return false;
      if ((bili && !biliMain(media)) || (media.localName === 'video' && !shown(media))) return false;
      let doc = media.ownerDocument;
      while (doc !== document) {
        const frame = doc.defaultView?.frameElement;
        if (!frame?.isConnected || !shown(frame)) return false;
        doc = frame.ownerDocument;
      }
      return !media.ownerDocument.querySelector(ad);
    },
  };
  return 'ready';
}

// For a manually routed tab there is no playLesson binding. Keep the pause
// scoped to the original top-level document and its unchanged address.
export async function pausePage(tabId: number, url: string, doc?: string): Promise<string> {
  const [frame] = await chrome.scripting.executeScript({
    target: doc ? { tabId, documentIds: [doc] } : { tabId, frameIds: [0] },
    injectImmediately: true, func: locatePlayers, args: [false, url],
  });
  return frame?.result ?? 'changed';
}

// Media events do not cross a shadow boundary. Keep one set of listeners per
// accessible root while reporting from the top frame of the verified lesson.
function observeProgress(url: string, title: string): void {
  const expected = new URL(url);
  const tongji = expected.hostname === 'look.tongji.edu.cn';
  const players = (window as PlayerWindow).courseAudioPlayers!;
  const part = players.biliKey?.(url);
  function matchesPage(): boolean {
    if (expected.hostname === 'www.bilibili.com') return !!part && players.biliKey?.(location.href) === part;
    const page = new URL(location.href);
    if (page.protocol !== 'https:' || page.username || page.password || page.port) return false;
    if (tongji) {
      return page.origin === expected.origin && page.pathname === '/livingroom'
        && ['course_id', 'sub_id', 'tenant_code'].every((key) =>
          page.searchParams.getAll(key).length === 1 && page.searchParams.get(key) === expected.searchParams.get(key));
    }
    if (!['youtube.com', 'www.youtube.com', 'm.youtube.com'].includes(page.hostname)) return false;
    const video = /^\/watch\/?$/.test(page.pathname) && page.searchParams.getAll('v').length === 1
      ? page.searchParams.get('v') : /^\/shorts\/([^/]+)\/?$/.exec(page.pathname)?.[1];
    return video === expected.searchParams.get('v');
  }
  if (!matchesPage()) return;

  interface Watcher {
    url: string;
    title: string;
    controller: AbortController;
    media?: HTMLMediaElement;
    source?: string;
    refresh(): void;
  }
  const scope = window as PlayerWindow & { courseAudioProgress?: Watcher };
  const old = scope.courseAudioProgress;
  if (old?.url === url) {
    if (title) old.title = title;
    old.refresh();
    return;
  }
  old?.controller.abort();
  // An SPA can change the address before replacing the old video. Ignore that
  // source until the new one loads, including the outgoing video's last pause.
  let outgoing = old?.media;
  const outgoingSource = old?.source;
  const watch: Watcher = { url, title, controller: new AbortController(), refresh };
  scope.courseAudioProgress = watch;
  const options = { capture: true, signal: watch.controller.signal };
  let lastSent = 0;
  let lastPosition = -1;

  function report(media: HTMLMediaElement, event: string): void {
    if (event === 'loadstart' || event === 'emptied') {
      if (outgoing === media) outgoing = undefined;
      if (watch.media === media) watch.media = undefined;
      return;
    }
    if (media === outgoing && media.currentSrc === outgoingSource) return;
    if (players.biliMain && !players.biliMain(media)) return;
    if (!media.isConnected || media.error || media.seeking || media.readyState < 1
      || media.muted || !media.volume || !Number.isFinite(media.duration) || media.duration <= 0) return;
    // Pausing and seeking the chosen player are part of preparation. A real
    // play event (including manual resume after cancellation) ends this guard.
    if (players.selected?.media === media && players.selected.preparing) {
      if (media.paused) return;
      players.selected.preparing = false;
    }
    if (media.ownerDocument.querySelector('.html5-video-player.ad-showing, .html5-video-player.ad-interrupting, .html5-video-player.ytp-live')) return;
    if (!matchesPage()) return;
    if (players.selected?.valid()) {
      if (media !== players.selected.media) return;
    } else if ((watch.media !== media || watch.source !== media.currentSrc) && players.scan().media !== media) return;
    if (watch.media !== media || watch.source !== media.currentSrc) {
      // Never treat metadata loading or an initial seek on an unplayed tab as progress.
      if (media.paused && !media.played.length) return;
      watch.media = media;
      watch.source = media.currentSrc;
      lastPosition = -1;
      lastSent = Date.now();
    }
    const ended = media.ended;
    const updated = Date.now();
    if (event === 'playing' || (event === 'timeupdate' && !ended && updated - lastSent < 5000)) return;
    const duration = media.duration;
    const seconds = ended ? duration : media.currentTime;
    if (!Number.isFinite(seconds) || seconds < 2 || seconds > duration || seconds === lastPosition) return;
    const heading = tongji ? document.querySelector<HTMLElement>('.header-info .course_name')?.title : '';
    const label = (heading || watch.title || document.title).replace(/\s+/g, ' ').trim().slice(0, 160);
    if (!label || /登录|统一身份认证/.test(label)) return;
    lastSent = updated;
    lastPosition = seconds;
    void chrome.runtime.sendMessage({
      target: 'background', type: 'progress', ended,
      entry: { url, title: label, seconds, duration, updated },
    }).catch(() => undefined);
  }

  function onMedia(event: Event): void {
    const target = event.target as Element | null;
    if (target?.localName === 'video' || target?.localName === 'audio') report(target as HTMLMediaElement, event.type);
  }
  const listening = new WeakSet<Document | ShadowRoot>();
  function refresh() {
    const { roots, media } = players.scan();
    for (const root of roots) {
      if (listening.has(root)) continue;
      listening.add(root);
      for (const event of ['playing', 'timeupdate', 'pause', 'seeked', 'ended', 'loadstart', 'emptied']) {
        root.addEventListener(event, onMedia, options);
      }
      root.addEventListener('load', (event) => {
        if ((event.target as Element | null)?.localName === 'iframe') refresh();
      }, options);
    }
    const current = players.selected?.valid() ? players.selected.media : media;
    if (current && !current.ended) report(current, 'initial');
  }
  function flush(): void {
    if (watch.media) report(watch.media, 'flush');
  }
  document.addEventListener('visibilitychange', () => { if (document.hidden) flush(); }, options);
  window.addEventListener('pagehide', flush, options);
  refresh();
}

export async function watchProgress(tabId: number, url: string, title?: string): Promise<void> {
  const key = progressUrl(url);
  if (!key) return;
  const [page] = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [0] }, injectImmediately: true, func: locatePlayers, args: [false],
  }).catch(() => []);
  if (!page?.documentId) return;
  await chrome.scripting.executeScript({
    target: { tabId, documentIds: [page.documentId] }, injectImmediately: true, func: observeProgress, args: [key, title ?? ''],
  }).catch(() => undefined);
}
