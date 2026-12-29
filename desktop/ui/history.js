// Keep the phase and the last confirmed write separate. A playhead position
// does not imply a completed recording or an exported summary.
const labels = {
  opening: '打开回放', starting: '等待微信开始录音', playing: '录音中', recovering: '恢复播放',
  finishing: '等待微信整理', writing: '写入笔记库', saved: '本段已写入', deferred: '音频已保存，微信摘要待补',
  reopening: '重新打开原课次', complete: '本节完成'
};

export function recordingReason(message) {
  // Don't persist arbitrary WebView errors, URLs, paths or note contents.
  if (/已暂缓恢复默认麦克风/.test(message)) return '已暂缓恢复默认麦克风，请确认微信停录后点「恢复设备」';
  if (/无法定位到指定时间/.test(message)) return '播放器未定位到续录位置，请等待加载后重试';
  if (/网站暂时无法提供服务|HTTP 5\d\d/.test(message)) return '课程网站暂时不可用，请稍后重试';
  if (/未能打开|登录或验证|请先?登录同济/.test(message)) return '未能打开课程，请确认同济登录状态';
  if (/内置浏览器未响应/.test(message)) return '内置浏览器加载超时';
  if (/多个音源/.test(message)) return '检测到多个音源，已阻止录音';
  if (/请手动确认微信 AI 录音笔是否仍在录音/.test(message)) return '未确认微信已停录，请立即检查录音笔';
  if (/加密暂存/.test(message)) return '笔记库写入失败，摘要已暂存';
  if (/微信录音已结束，未取得/.test(message)) return '微信录音已结束，本段摘要未确认';
  message = message.split(' 中断前的摘要已保存到 ')[0];
  if (/录音已中断|录音已意外结束|录音已切换/.test(message)) return '微信录音中断或会话已切换';
  if (/音频设备|声音设备|虚拟|声卡|麦克风/.test(message)) return '录音设备不可用或已切换';
  if (/没有前进|播放停滞/.test(message)) return '视频长时间没有前进';
  if (/未检测到网页声音/.test(message)) return '网页长时间没有声音';
  if (/网页|网络|课程页/.test(message)) return '课程页面未能响应';
  if (/缓冲|播放失败|播放器|音视频|音源/.test(message)) return '播放器未能继续播放';
  if (/切换|跳转|页面已变化/.test(message)) return '课程或播放页面已切换';
  if (/写入|文件|笔记库/.test(message)) return '笔记未写入，请检查笔记库';
  if (/微信|摘要|笔记|录音笔/.test(message)) return '微信录音或摘要未确认，请到录音笔核对';
  return '任务意外中断';
}

// Never infer video time from recording length. A pasted summary can
// optionally be accompanied by an explicitly verified replay position.
export function correctedPosition(input, duration) {
  const text = input.normalize('NFKC').trim();
  if (!text) return null;
  const match = /^(?:(\d{1,3}):)?(\d{1,2}):([0-5]\d)$/.exec(text);
  if (!match || (match[1] && Number(match[2]) >= 60))
    throw new Error('请按分:秒或时:分:秒填写，例如 54:33。');
  const seconds = Number(match[1] || 0) * 3600 + Number(match[2]) * 60 + Number(match[3]);
  if (!Number.isFinite(duration) || seconds >= duration || seconds <= 0)
    throw new Error('请填写本节回放范围内的时间，或留空保留现有进度。');
  return seconds;
}

export function recordingHistory(lessons, save, persist) {
  // Retain opaque file identities only. Resolve names inside the selected
  // vault at query time, never persist an export path or summary here.
  const id = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value) ? value : null;
  const state = {
    urls: lessons.map(item => item.url), save, index: 0, stage: 'opening', outcome: 'active',
    part: 0, seconds: 0, startedAt: 0, savedTo: 0, savedCount: 0, deferred: [], audioTo: 0,
    reason: '', stageSince: Date.now(), audioKey: null, receipts: []
  };
  const flush = () => persist({ ...state, stamp: Date.now() });
  return {
    checkpoint(stage, detail = {}) {
      if (stage === 'opening') {
        state.index = detail.index;
        state.recoveryAnchor = detail.recoveryAnchor ?? null;
        state.audioTo = state.savedTo = state.part = state.seconds = state.startedAt = 0;
      }
      if (stage === 'opening' || stage === 'starting') state.audioKey = null;
      if (stage === 'playing') state.audioKey = id(detail.audioKey);
      if (stage === 'saved' || stage === 'deferred') {
        state.receipts = [...state.receipts.slice(-299), {
          index: state.index + 1, part: detail.part, from: detail.from, to: detail.to, deferred: stage === 'deferred',
          noteId: id(detail.noteId), audioId: id(detail.audioId),
          audioWarning: !!detail.audioWarning
        }];
      }
      if (stage === 'saved') {
        state.savedTo = detail.to;
        state.savedCount++;
      }
      if (stage === 'deferred') {
        state.audioTo = detail.to;
        state.deferred = [...state.deferred, { index: state.index + 1, part: detail.part,
          from: detail.from, to: detail.to, recordedAt: detail.recordedAt }];
      }
      if (state.stage !== stage) state.stageSince = Date.now();
      state.stage = stage;
      if (stage === 'starting') state.startedAt = detail.from;
      state.part = detail.part ?? state.part;
      state.seconds = detail.to ?? detail.from ?? state.seconds;
      return flush();
    },
    progress(seconds) {
      state.seconds = seconds;
      return flush();
    },
    heartbeat() {
      // A pending summary has no media progress. Do not report a confirmed
      // save or a fresh playhead just because the workbench is responsive.
      if (state.outcome === 'active' && state.stage === 'finishing') return flush();
    },
    finish(outcome, message = '') {
      state.outcome = outcome;
      if (outcome === 'failed') state.reason = recordingReason(message);
      return flush();
    }
  };
}

export function lastRecording(raw, courses, formatTime) {
  let state;
  try { state = JSON.parse(raw); } catch { return; }
  if (!state || !Array.isArray(state.urls) || !Number.isInteger(state.index) || !Number.isFinite(state.stamp)
    || !(state.stage in labels) || !Number.isFinite(state.seconds) || !Number.isFinite(state.savedTo)) return;
  const item = courses.get(state.urls[state.index]);
  if (!item) return;
  const done = state.outcome === 'complete';
  const first = state.index + (state.stage === 'complete' ? 1 : 0);
  const remaining = done || state.outcome === 'cancelled' ? [] : state.urls.slice(first).filter(url => courses.has(url));
  const result = done ? '已完成' : state.outcome === 'paused' ? '已暂停' : state.outcome === 'cancelled' ? '已取消'
    : state.outcome === 'stopped' ? '已停止' : state.outcome === 'failed' ? String(state.reason || '上次录音未完成')
    : '上次退出时处于「' + labels[state.stage] + '」';
  const position = state.seconds > 0 ? '播放到 ' + formatTime(state.seconds) : labels[state.stage];
  const deferred = Array.isArray(state.deferred) ? state.deferred : [];
  const audioTo = Number.isFinite(state.audioTo) ? state.audioTo : 0;
  const notes = !state.save ? '未启用本地笔记，请在微信查看'
    : state.local && state.savedTo > 0 ? '本节音频已保存至 ' + formatTime(state.savedTo)
    : audioTo > state.savedTo ? '本节音频已保存至 ' + formatTime(audioTo)
    : state.savedTo > 0 ? '本节笔记已写至 ' + formatTime(state.savedTo)
    : '本节尚无写入确认';
  const pending = deferred.length ? ' · ' + deferred.length + ' 段微信摘要待补' : '';
  const info = [position, notes].join(' · ') + pending;
  const when = new Date(state.stamp).toLocaleString('zh-CN', { hour12: false, dateStyle: 'short', timeStyle: 'short' });
  const lastStart = Math.max(audioTo, state.savedTo, state.startedAt || 0);
  const gap = !done && !!state.save && state.stage !== 'complete' && state.seconds > lastStart + 3
    && !result.includes('暂存') && ['playing','recovering','finishing','writing'].includes(state.stage);
  const retry = !done && ['opening', 'starting'].includes(state.stage) && Number.isFinite(state.recoveryAnchor)
    && state.recoveryAnchor >= 0 && state.recoveryAnchor <= item.seconds;
  return { title: item.title, item, remaining, missingFrom: gap ? lastStart : retry ? state.recoveryAnchor : null, save: !!state.save, text: result + '\n' + info,
    description: when + ' · ' + result + '\n' + info + ' · 共保存 ' + state.savedCount + (state.local ? ' 段音频' : ' 段摘要') };
}
