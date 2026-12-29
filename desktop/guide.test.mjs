// Exercise the actual offline build with no server or external requests.
import test from 'node:test';
import assert from 'node:assert/strict';
import {chromium} from 'playwright-core';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtemp,realpath,readFile,mkdir,rm,writeFile,stat,rename,rmdir,readdir} from 'node:fs/promises';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {join,dirname,basename,delimiter} from 'node:path';
import {tmpdir} from 'node:os';
import {prompts, clients, configText, promptText} from './ui/prompts.js';

const generator=fileURLToPath(new URL('release.mjs',import.meta.url));
const channels=process.platform!=='win32'?['chrome']:
    process.env.COURSEDESK_TEST_CHROME==='1'?['msedge','chrome']:['msedge'];
async function environment(t,channel) {
    const parent=await realpath(tmpdir());
    const base=await mkdtemp(join(parent,'course-guide-'));
    t.after(async()=>{
        if (dirname(await realpath(base))!==parent || !basename(base).startsWith('course-guide-')) throw Error('Unexpected fixture root');
        await rm(base,{recursive:true,force:true,maxRetries:3});
    });
    const browser=await chromium.launch({headless:true,channel,args:['--mute-audio']});
    t.after(()=>browser.close());
    const page=await browser.newPage({viewport:{width:900,height:640},serviceWorkers:'block'});
    page.setDefaultTimeout(6000);
    const errors=[];
    await page.route(/^https?:/i,route=>{errors.push('Unexpected external request');return route.abort();});
    page.on('pageerror',e=>errors.push(e.message));
    page.on('console',m=>{if(m.type()==='error' && /security policy/i.test(m.text()))errors.push(m.text());});
    t.after(()=>{assert.deepEqual(errors,[]);});
    await page.addInitScript(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>window.copied=text}}));
    return {base,page};
}
function build(...args){
    execFileSync(process.execPath,[generator,...args],{windowsHide:true,timeout:45000});
}
async function noOverflow(page){
    for(const width of [320,360,640,820,1366]){
        await page.setViewportSize({width,height:670});
        const extra=await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth);
        assert.ok(extra<=1,'Horizontal overflow at '+width+' px, extra '+extra+' px');
    }
}
test('单独更新下载页时，缺素材或目标冲突均保留旧文档，重试后清单与实际文件一致',async t=>{
    const parent=await realpath(tmpdir());
    const base=await mkdtemp(join(parent,'course-docs-test-'));
    t.after(async()=>{
        if(dirname(await realpath(base))!==parent || !basename(base).startsWith('course-docs-test-')) throw Error('Unexpected test root');
        await rm(base,{recursive:true,force:true,maxRetries:3});
    });
    const version=(await readFile(new URL('CourseDesk.csproj',import.meta.url),'utf8')).match(/<Version>([^<]+)</)[1];
    const names=['AI-功能提示词.txt','下载与使用.html','SHA256SUMS.txt'];
    const media=JSON.parse(await readFile(new URL('package-layout.json',import.meta.url),'utf8')).offline;
    const command=()=>execFileSync(process.execPath,[generator,'--portal',base],{windowsHide:true,stdio:'pipe',timeout:30000});
    const text=name=>readFile(join(base,name),'utf8');
    for (const name of [...names,...media.slice(0,2),'wechat-course-audio-desktop-v'+version+'-windows-x64.zip'])
        await writeFile(join(base,name),'original '+name);
    assert.throws(command);
    for (const name of names) assert.equal(await text(name),'original '+name);
    await writeFile(join(base,media[2]),'1\n00:00:01,000 --> 00:00:03,000\n01　搜索与回听\n');
    await rename(join(base,names[2]),join(base,'original.txt'));
    await mkdir(join(base,names[2]));
    assert.throws(command);
    for (const name of names.slice(0,2)) assert.equal(await text(name),'original '+name);
    await rmdir(join(base,names[2]));
    await rename(join(base,'original.txt'),join(base,names[2]));
    command();
    const first=await text(names[2]);
    command();
    assert.equal(await text(names[2]),first);
    const rows=first.trim().split('\n');
    assert.equal(rows.length,6);
    for (const row of rows) {
        const [expected,name]=row.split('  ');
        assert.equal(createHash('sha256').update(await readFile(join(base,name))).digest('hex'),expected);
    }
    assert.equal((await readdir(base)).some(n=>n.startsWith('.course-docs-')),false);
});

for(const channel of channels){
    test(channel+' · 解压指引离线生成全部提示词，复制路径可移除，切换客户端收回控制',async t=>{
        const {base,page}=await environment(t,channel);
        const root=join(base,"本地课程 [新] & #3% O'Brien");
        await mkdir(root);
        build('--guide',root);
        const guide=join(root,'开始使用.html');
        const html=await readFile(guide,'utf8');
        assert.ok(!html.includes(root)&&!html.includes("O'Brien"));
        await page.goto(pathToFileURL(guide).href);
        const path=page.locator('#promptPath'),task=page.locator('#promptTask'),text=page.locator('#promptText');
        await task.waitFor();
        const client=page.locator('#promptClient'),access=page.locator('#promptAccess');
        const exe=join(root,'CourseDesk.exe');
        if(process.platform==='win32'){
            if(!await path.inputValue())await page.locator('#promptConfig').click();
            assert.equal(await path.inputValue(),exe);
            for(const [id] of clients){
                await client.selectOption(id);
                assert.equal(await access.inputValue(),'read');
                assert.ok((await text.inputValue()).includes(configText(id,exe,false)),id);
                await access.selectOption('control');
                assert.ok((await text.inputValue()).includes(configText(id,exe,true)),id);
            }
            await page.locator('#promptConfig').click();
            assert.equal(await path.inputValue(),'');
            assert.ok(!(await text.inputValue()).includes("O'Brien"));
        }
        await path.fill('relative/CourseDesk.exe');
        assert.ok(await page.locator('#copyPrompt').isDisabled());
        assert.equal(await text.inputValue(),'');
        await path.fill('');
        await client.selectOption('codex');
        await access.selectOption('read');
        const rows=await page.evaluate(()=>{
            const result=[];
            for(const item of document.querySelectorAll('#promptTask option')){
                const choice=document.getElementById('promptTask');
                choice.value=item.value;
                choice.dispatchEvent(new Event('change'));
                result.push([choice.value,document.getElementById('promptText').value]);
            }
            return result;
        });
        assert.equal(rows.length,prompts.length);
        for(const [id,value] of rows) assert.equal(value,promptText(id),id);
        await page.locator('[data-prompt=pilot]').first().click();
        await page.locator('#promptRange').fill('第九讲');
        await page.locator('#copyPrompt').click();
        assert.match(await page.evaluate(()=>window.copied),/第九讲.*禁止扩大/);
        await page.locator('[data-prompt=vpn]').click();
        assert.equal(await text.inputValue(),promptText('vpn'));
        // Restricted clipboard access must leave the complete text selected.
        await page.evaluate(()=>{
            navigator.clipboard.writeText=async()=>{throw new Error('Clipboard unavailable');};
            document.execCommand=()=>false;
        });
        await page.locator('#copyPrompt').click();
        assert.match(await page.locator('.promptResult').innerText(),/已全选/);
        assert.equal(await text.evaluate(el=>el.selectionEnd-el.selectionStart),promptText('vpn').length);
        await page.setViewportSize({width:375,height:780});
        const headerRows=await page.locator('header nav a').evaluateAll(nodes=>nodes.map(n=>n.offsetTop));
        assert.ok(new Set(headerRows).size<=2);
        assert.equal(headerRows[0],headerRows[2]);
        await page.locator('[data-answer="-1"]').click();
        assert.match(await page.locator('#sample [role=status]').innerText(),/答对了/);
        await noOverflow(page);
    });
    test(channel+' · 下载页不猜测安装目录，离线目录与更新中的下载页分别找对素材',async t=>{
        const {base,page}=await environment(t,channel);
        const folder=join(base,'临时分发'),media=join(base,'媒体');
        await mkdir(folder);await mkdir(media);
        const version=(await readFile(new URL('CourseDesk.csproj',import.meta.url),'utf8')).match(/<Version>([^<]+)</)[1];
        const offline=JSON.parse(await readFile(new URL('package-layout.json',import.meta.url),'utf8')).offline;
        for(const name of offline) await writeFile(join(media,name),name.endsWith('.srt')?'1\n00:00:01,000 --> 00:00:03,000\n01　搜索与回听\n':name);
        for(const name of ['wechat-course-audio-desktop-v'+version+'-windows-x64.zip','CourseDesk-v'+version+'-windows-x64-offline.zip','CourseDesk-v'+version+'-windows-x64-guided.zip'])
            await writeFile(join(folder,name),name);
        build('--portal',folder,media);
        const pagePath=join(folder,'下载与使用.html');
        for(const name of offline)await writeFile(join(folder,name),await readFile(join(media,name)));
        await page.goto(pathToFileURL(pagePath).href);
        await page.locator('#promptTask').waitFor();
        assert.equal(await page.locator('#promptPath').inputValue(),'');
        assert.equal(await page.locator('#promptAccess').inputValue(),'read');
        assert.ok(await page.locator('#sampleReplay').isVisible());
        const hashes=(await readFile(join(folder,'SHA256SUMS.txt'),'utf8')).trim().split('\n');
        assert.equal(hashes.length,8);
        const links=await page.locator('[download]').evaluateAll(nodes=>nodes.map(n=>n.getAttribute('href')));
        assert.ok(links.every(h=>h==='SHA256SUMS.txt'||hashes.some(r=>r.endsWith('  '+h))));
        assert.ok(links.includes('CourseDesk-v'+version+'-windows-x64-offline.zip'));
        assert.ok(links.includes('CourseDesk-v'+version+'-windows-x64-guided.zip'));
        await noOverflow(page);
        for(const mode of ['guided','offline']) {
            const file=join(media,'开始使用.html');
            build('--'+mode,media,file);
            await page.goto(pathToFileURL(file).href);
            assert.equal(await page.locator('meta[name="coursedesk-edition"]').getAttribute('content'),mode);
            assert.match(await page.locator('.downloads').innerText(),mode==='guided'?/带教程版已解压/:/离线整包已解压/);
            assert.ok(await page.locator('#sampleReplay').isVisible());
            await page.locator('[data-prompt="transfer"]').click();
            assert.equal(await page.locator('#promptTask').inputValue(),'transfer');
            assert.match(await page.locator('#promptText').inputValue(),/生成迁移校验/);
            await noOverflow(page);
        }
    });
}

// Opt in only for locally built or previously verified release files. This
// exercises the media decoder and inline CSP in the collected artifacts.
const candidates=process.env.COURSEDESK_TEST_GUIDES?.split(delimiter).filter(Boolean) || [];
for (const channel of channels) for (const [index,path] of candidates.entries()) {
    test(channel+' · 成品页面 '+(index+1)+' · 离线媒体、章节、教材回听及全部 AI 提示词',async t=>{
        const {page}=await environment(t,channel);
        const file=await realpath(path);
        assert.ok(['下载与使用.html','开始使用.html'].includes(basename(file)));
        await page.goto(pathToFileURL(file).href,{waitUntil:'domcontentloaded'});
        await page.locator('#promptTask').waitFor();
        const edition=await page.locator('meta[name="coursedesk-edition"]').getAttribute('content');
        assert.ok(['portal','desktop','guided','offline'].includes(edition));
        assert.equal(edition==='portal',basename(file)==='下载与使用.html');
        const root=dirname(file);
        for (const link of await page.locator('a[href],video[src]').evaluateAll(nodes=>nodes.map(n=>n.getAttribute('href')||n.getAttribute('src')))){
            if (link.startsWith('https://')) continue;
            if (link.startsWith('#')) {
                assert.equal(await page.locator(link).count(),1,link);
                continue;
            }
            assert.equal(basename(link),link);
            const path=join(root,link);
            assert.equal(await realpath(path),path);
            assert.ok((await stat(path)).size>0);
        }
        for (const {id} of prompts) {
            await page.locator('#promptTask').selectOption(id);
            const path=id==='connect'?await page.locator('#promptPath').inputValue():'';
            if (edition==='portal') assert.equal(path,'');
            const value=await page.locator('#promptText').inputValue();
            assert.equal(value,promptText(id,{command:path}),id);
        }
        await page.locator('[data-answer="1"]').click();
        assert.match(await page.locator('#sample [role=status]').innerText(),/相减的顺序/);
        await page.locator('[data-answer="-1"]').click();
        assert.match(await page.locator('#sample [role=status]').innerText(),/答对了/);
        await noOverflow(page);
        const video=page.locator('video');
        if (edition==='desktop') {
            assert.equal(await video.count(),0);
            assert.equal(await page.locator('#sampleReplay').isVisible(),false);
            return;
        }
        const chapters=page.locator('[data-jump]');
        assert.ok(await chapters.count()>=2);
        const check=async (button,seconds)=>{
            await button.click();
            await page.waitForFunction(time=>{
                const v=document.querySelector('video');
                return v.muted && !v.seeking && v.readyState>=2 && v.videoWidth>0 && v.duration>time &&
                    v.currentTime>=time+0.05 && v.currentTime<time+3;
            },seconds,{timeout:12000});
            await video.evaluate(v=>v.pause());
        };
        let prev=-1;
        for (const chapter of await chapters.all()) {
            const time=Number(await chapter.getAttribute('data-jump'));
            assert.ok(time>prev && time>=0);
            await check(chapter,time);
            prev=time;
        }
        const replay=page.locator('[data-jump][aria-label$="搜索与回听"]');
        assert.equal(await replay.count(),1);
        await check(page.locator('#sampleReplay'),Number(await replay.getAttribute('data-jump')));
        const size=await video.evaluate(v=>[v.videoWidth,v.videoHeight,Math.round(v.duration)]);
        t.diagnostic(edition+' · '+size[0]+'×'+size[1]+' · '+size[2]+' s · '+await chapters.count()+' chapters');
    });
}
