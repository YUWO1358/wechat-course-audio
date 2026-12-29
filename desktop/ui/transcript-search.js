import { time, plain } from './study.js?v=0.4.0.19';

const compact = s => String(s || '').normalize('NFKC').toLocaleLowerCase().replace(/\s+/g,'');
const make = (name, text='', cls='') => {
  const node = document.createElement(name);
  node.className=cls; node.textContent=text; return node;
};

export function transcriptRows(lesson, clips) {
  const rows=[];
  for (const c of clips.filter(c=>c.valid && c.lessonId===lesson.lessonId).sort((a,b)=>a.from-b.from)) {
    const push = (src,text,from,to,approximate=false,review=false) => {
      const offset = Math.max(0,Math.min(c.audioSeconds,from));
      if (!text.trim() || !Number.isFinite(offset) || !Number.isFinite(to) || offset>=c.audioSeconds || to<=offset) return;
      rows.push({lesson,audioId:c.audioId,source:src,text:text.trim(),key:compact(text),review,
        timeline:c.from+offset,offset,seconds:Math.min(45,c.audioSeconds-offset,to-offset),approximate});
    };
    for (const s of c.localLines || []) push('local',s.text,s.from,s.to,false,s.review);
    const raw=c.wechatText || (!c.localSource && c.hasTranscript ? c.transcript : '') || '';
    if (!raw) continue;
    const wx=c.legacy ? raw : plain(raw);
    const spans=[], markers=[...wx.matchAll(/(?:^|\n)\s*\[(?:(\d{1,2}):)?(\d{1,2}):(\d{2})\]\s*/g)];
    const first=markers[0]?.index ?? wx.length;
    if (wx.slice(0,first).trim()) spans.push({text:wx.slice(0,first),from:0,approximate:true});
    for (const [i,m] of markers.entries()) {
      const clock=(+m[1]||0)*3600 + (+m[2])*60 + (+m[3]);
      const valid=clock<c.audioSeconds && +m[2]<60 && +m[3]<60;
      spans.push({text:wx.slice(m.index+m[0].length,markers[i+1]?.index),from:valid?clock:0,approximate:!valid});
    }
    for (const [n,p] of spans.entries()) {
      const next=spans[n+1]?.from;
      const end=next>p.from?next:c.audioSeconds;
      const text=p.text.replace(/\\([\\*_[\]()#+=~>!-])/g,'$1');
      push('wechat',text,p.from,end,p.approximate||end-p.from>45);
    }
  }
  return rows.sort((a,b)=>a.timeline-b.timeline || a.source.localeCompare(b.source));
}
export function matches(rows,query,source='both') {
  const key=compact(query);
  return rows.filter(r=>(source==='both'||r.source===source) && r.key.includes(key));
}

export function transcriptSearch(api) {
  let player, currentUrl, request=0;
  function silence() {
    ++request;
    if (player) { player.pause(); player.removeAttribute('src'); player.load(); }
    if (currentUrl) URL.revokeObjectURL(currentUrl);
    player=null;currentUrl=null;
  }
  function render(parent,result) {
    const section=make('section','','panel transcriptPanel');
    const head=make('div','','studyTitle');
    head.append(make('h2','全文搜索与回听'));
    const form=make('form','','transcriptForm');
    const input=make('input');input.type='search';input.maxLength=120;
    input.placeholder='搜本课原文，留空按时间浏览';
    input.setAttribute('aria-label','搜索转写全文');
    const source=make('select');source.setAttribute('aria-label','转写来源');
    for (const [key,label] of [['both','全部来源'],['wechat','微信原文'],['local','本地转写']]) {
      const o=make('option',label);o.value=key;source.append(o);
    }
    const button=make('button','搜索','primary');button.type='submit';
    const scope=make('select');scope.setAttribute('aria-label','搜索范围');
    for (const [key,label] of [['course','本门课'],['all','全部课程']]) {
      const o=make('option',label);o.value=key;scope.append(o);
    }
    form.append(input,scope,source,button);
    const status=make('p','点击结果从对应 WAV 回听。微信稿缺少句级时间时将从片段开头播放。','tip');
    status.setAttribute('role','status');
    const playback=make('div','','searchPlayer'), info=make('div'),audio=make('audio'),rate=make('select');
    audio.controls=true;audio.preload='none';rate.setAttribute('aria-label','回听速度');
    for (const n of [.75,1,1.25,1.5,2]) {
      const o=make('option',n+' 倍');o.value=n;rate.append(o);
    }
    rate.value='1';rate.onchange=()=>audio.playbackRate=+rate.value;
    playback.append(info,audio,rate);playback.hidden=true;
    const list=make('div','','searchHits');
    section.append(head,form,status,playback,list);parent.append(section);
    let rows,limit=24,searching=false,run=0,omitted='';
    function show() {
      if (!rows) return;
      const selected=matches(rows,input.value,source.value);
      status.textContent=selected.length ? '共 '+selected.length+' 段，按课程和原课时间排列。点击文字回听对应片段。'
        : '没有匹配的转写。可切换来源，或用「补缺失原文」处理已经录好的 WAV。';
      if (omitted) status.textContent+=' '+omitted;
      list.replaceChildren();
      for (const item of selected.slice(0,limit)) {
        const hit=make('button','','speechHit');
        const course=item.library.report?.course;
        const label=course && !item.lesson.title.includes(course)?course+' · '+item.lesson.title:item.lesson.title;
        const title=(item.source==='local'?'本地':'微信')+' · '+time(item.timeline)+'　'+label+
          (item.review?' · 请回听核对':'')+(item.approximate?' · 从本段开头试听':'');
        hit.append(make('small',title));
        const body=make('div'),query=input.value.trim();
        const pos=query?item.text.toLocaleLowerCase().indexOf(query.toLocaleLowerCase()):-1;
        if (pos>=0) {
          body.append(item.text.slice(0,pos),make('mark',item.text.slice(pos,pos+query.length)),item.text.slice(pos+query.length));
        } else body.textContent=item.text;
        hit.append(body);
        hit.onclick=async()=>{
          if (api.state().task) {api.notice('请等播放或录制结束，再回听。',true);return;}
          silence();
          const stamp=request;
          try {
            item.library.verify();
            playback.hidden=false; info.textContent='正在读取原音…';
            const b64=await api.call('speechListen',{folder:item.library.folder,lessons:[item.lesson],audioId:item.audioId,
              offset:item.offset,seconds:item.seconds});
            if (!section.isConnected || stamp!==request || api.state().task) return;
            item.library.verify();
            const raw=Uint8Array.from(atob(b64),c=>c.charCodeAt(0));
            currentUrl=URL.createObjectURL(new Blob([raw],{type:'audio/wav'}));
            player=audio;audio.src=currentUrl;audio.playbackRate=+rate.value;
            info.textContent=title;
            await audio.play();
          } catch(e) { if (stamp===request) info.textContent='未能播放。'+e.message; }
        };
        list.append(hit);
      }
      if (selected.length>limit) {
        const more=make('button','再显示 24 段','secondary');
        more.onclick=()=>{limit+=24;show();};list.append(more);
      }
    }
    // Only load one lesson of unabridged material at a time, and keep each
    // match bound to the course folder that supplied it. Never cache on disk.
    async function search(reload=false) {
      if (searching) return;
      const stamp=++run;
      searching=true;limit=24;
      button.textContent='停止';
      try {
        result.verify();
        if (!rows || reload) {
          silence();playback.hidden=true;rows=null;list.replaceChildren();
          const combined=[],failed=new Set();
          const sets=scope.value==='all'?[...api.groups().values()]:[null];
          for (const [i,items] of sets.entries()) {
            if (!section.isConnected || stamp!==run) return;
            let lib;
            try { lib=items?await api.study.query(items):result.reload?await result.reload():result; }
            catch (error) {
              if (!items) throw error;
              failed.add(items[0]?.group || '未知课程');
              continue;
            }
            const available=lib.lessons.filter(l=>lib.data.clips.some(c=>c.valid && c.lessonId===l.lessonId &&
              (c.hasTranscript || c.hasLocal || c.localSeconds>0)));
            for (const [j,lesson] of available.entries()) {
              if (!section.isConnected || stamp!==run) return;
              status.textContent='搜索中　课程 '+(i+1)+' / '+sets.length+'　课次 '+(j+1)+' / '+available.length;
              try {
                const data=await api.call('studyInventory',{folder:lib.folder,lessons:[lesson],details:true});
                lib.verify();
                for (const hit of transcriptRows(lesson,data.clips)) combined.push({...hit,library:lib});
              } catch (error) {
                if (!items) throw error;
                failed.add(items[0]?.group || '未知课程');
              }
            }
          }
          if (stamp!==run) return;
          omitted=failed.size?'有 '+failed.size+' 门课未能完整读取，请核对「'+[...failed].slice(0,2).join('」「')+'」等课程的笔记库。':'';
          rows=combined;
        }
        show();
      } catch(e){ if (stamp===run) status.textContent=e.message; }
      finally {if (stamp===run) {searching=false;button.textContent='搜索';}}
    }
    function stop(){
      run++;searching=false;button.textContent='搜索';status.textContent='已停止搜索。';
    }
    form.onsubmit=e=>{e.preventDefault(); if(searching) stop(); else search(true);};
    source.onchange=()=>{silence();playback.hidden=true;search();};
    scope.onchange=()=>{
      stop();rows=null;list.replaceChildren();silence();playback.hidden=true;
      input.placeholder=scope.value==='all'?'搜课程库原文':'搜本课原文，留空按时间浏览';
      status.textContent='点「搜索」查找所选范围的原文。';
    };
    input.oninput=()=>{if(rows){limit=24;show();}};
  }
  return {render,silence};
}
