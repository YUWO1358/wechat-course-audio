import { prompts, clients, promptText, isDeskPath, acceptsCourse, acceptsRange, matchingPrompts } from './prompts.js?v=0.4.0.19';

export function mountPrompts(root,{command='',getCourse=()=>'',showPath=false}={}) {
  const make=(tag,text='',cls='')=>{
    const el=document.createElement(tag);
    if (cls) el.className=cls;
    if (text) el.textContent=text;
    return el;
  };
  const field=(name,element)=>{
    const label=make('label',name);
    label.append(element);return label;
  };
  const option=(parent,value,text)=>{
    const row=make('option',text);row.value=value;parent.append(row);
  };
  const filters=make('div','','promptFields');
  const lookup=make('input'),task=make('select');
  task.id='promptTask';lookup.type='search';lookup.id='promptSearch';lookup.placeholder='例如 单讲 补稿、换电脑';
  const client=make('select'),access=make('select'),course=make('input'),path=make('input');
  client.id='promptClient';access.id='promptAccess';
  for (const [value,title] of clients) option(client,value,title);
  option(access,'read','只读查询');option(access,'control','查询与控制');
  course.maxLength=160;course.placeholder='可留空，让 AI 先列课程';
  const range=make('input');
  course.id='promptCourse';range.id='promptRange';path.id='promptPath';
  range.maxLength=100;range.placeholder='例如 第 4 讲，或 10 月 16 日';
  path.placeholder='粘贴已解压的 CourseDesk.exe 完整路径，或留空让 AI 先查找';
  // Downloads under the usual Windows profile directory include an account
  // name. Require a local choice before including such a path in an AI chat.
  const desktopPath=isDeskPath(command)?command:'';
  const defaultPath=/\\(?:users|documents and settings)\\/i.test(desktopPath.normalize('NFKC'))?'':desktopPath;
  path.value=defaultPath;
  path.autocomplete=course.autocomplete=range.autocomplete='off';
  const pick=field('选择功能',task), found=make('span','','promptTotal');
  pick.prepend(found);
  filters.append(pick,field('查找提示词',lookup));
  const pair=make('div','','promptFields');
  const target=field('课名或关键词 · 可选',course),binary=field('本机程序位置 · 可选',path);
  const scope=field('限定课次或日期 · 可选',range);
  const selection=make('div','','promptFields');
  selection.append(target,scope);
  pair.append(field('我的 AI 客户端',client),field('接入权限',access));
  const info=make('p','','promptInfo');
  const text=make('textarea');text.id='promptText';text.readOnly=true;text.rows=9;text.spellcheck=false;
  text.setAttribute('aria-label','完整提示词');
  const tools=make('div','','promptButtons');
  const reset=make('button','配置连接','secondary');
  reset.id='promptConfig';
  const result=make('span','','promptResult'),copy=make('button','复制完整提示词','primary');
  result.setAttribute('role','status');copy.id='copyPrompt';
  tools.append(result,reset,copy);
  root.classList.add('promptView');
  root.append(filters,pair,selection,binary,info,text,tools);
  let version=0,diagnostic,previous;
  function render(){
    version++;
    const chosen=prompts.find(p=>p.id===task.value);
    const link=chosen?.level==='connect';
    if (previous!==chosen?.id) {
      if (!link) access.value='read';
      if (chosen?.id!=='diagnose') diagnostic=undefined;
      range.value='';
      previous=chosen?.id;
    }
    result.textContent='';
    copy.disabled=!chosen;
    pair.hidden=!link;binary.hidden=!link||!showPath;selection.hidden=!acceptsCourse(chosen);
    scope.hidden=!acceptsRange(chosen);
    target.style.gridColumn=scope.hidden?'1 / -1':'';
    reset.hidden=link && !path.value && !desktopPath;
    reset.textContent=link?(path.value?'移除本机路径':'填入本机路径'):'配置连接';
    const control=access.value==='control';
    const executable=path.value.trim().replace(/^"(.*)"$/,'$1');
    const invalid=link && showPath && executable && !isDeskPath(executable);
    path.setAttribute('aria-invalid',invalid?'true':'false');
    if (invalid) {
      copy.disabled=true;text.value='';
      info.textContent='请填写以 CourseDesk.exe 结尾的本机完整路径，或清空路径让 AI 帮你查找。';
      return;
    }
    if (!chosen) {
      text.value='';info.textContent='没有匹配的功能。请换个关键词。';return;
    }
    info.textContent=link
      ? (control?'允许控制时，客户端可以启动录音和转写。请只授权可信客户端，并在设置中打开「本机 MCP 控制」。':'只读模式可查课次和文件信息。需要 AI 操作工作台时选「查询与控制」。')+
        (path.value?' 复制前请核对是否愿意提供程序路径。':desktopPath?' 当前不附路径。如需按本机目录配置，点「填入本机路径」。':'')
      : ({guide:'操作指引 · AI 会按你当前的环境给出步骤。',read:'只读工具 · 可以检查本机服务和课程。',control:'需要查询与控制权限 · 首次使用请先配置连接。'})[chosen.level]+
        (!selection.hidden?' 填写的课程信息将包含在提示词中。':'')+
        (diagnostic?' 已附检查摘要，不含课名、文件名或本机路径。':'');
    text.value=promptText(chosen.id,{client:client.value,control,command:executable,
      course:selection.hidden?'':course.value,range:scope.hidden?'':range.value,report:diagnostic});
    text.scrollTop=0;
  }
  function filter(id){
    const selected=matchingPrompts(lookup.value);
    task.replaceChildren();
    for (const group of new Set(selected.map(p=>p.group))) {
      const choices=make('optgroup');choices.label=group;
      for (const p of selected.filter(p=>p.group===group)) option(choices,p.id,p.name);
      task.append(choices);
    }
    found.textContent=selected.length+' 项';
    if (selected.some(p=>p.id===id)) task.value=id;
    render();
  }
  function choose(id='connect',permission='read',report){
    lookup.value='';
    access.value=permission==='control'?'control':'read';
    diagnostic=id==='diagnose'?report:undefined;
    if (id!=='connect' && !course.value) course.value=getCourse()||'';
    filter(id);
  }
  task.onchange=render;
  lookup.oninput=()=>filter(task.value);
  course.oninput=range.oninput=path.oninput=access.onchange=render;
  client.onchange=()=>{access.value='read';render();};
  reset.onclick=()=>{
    if (task.value!=='connect') {choose('connect');return;}
    path.value=path.value?'':desktopPath;
    render();
  };
  copy.onclick=async()=>{
    if (!text.value || copy.disabled) return;
    const current=version;
    try {
      await navigator.clipboard.writeText(text.value);
      if (version!==current) return;
      result.textContent='已复制，请粘贴给自己的 AI。';
    } catch {
      if (version!==current) return;
      text.focus();text.select();
      let copied=false;
      try { copied=!!document.execCommand?.('copy'); } catch { /* Clipboard is locked down. */ }
      result.textContent=copied?'已复制。':'已全选，请按 Ctrl+C 复制。';
    }
  };
  choose();
  function resetPrivateFields(){
    // Never re-open a control-mode prompt or a prior lesson selection just
    // because someone else is the next person to use the workbench.
    course.value=range.value='';
    path.value=defaultPath;
    choose('connect');
  }
  return {choose,resetPrivateFields,clearReport(){if (diagnostic) {diagnostic=undefined;render();}}};
}
