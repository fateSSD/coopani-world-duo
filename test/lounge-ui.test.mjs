import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import pkg from '../package.json' with { type: 'json' };
import { promisify } from 'node:util';
import { DuoWorld, DUO_DEFAULTS } from '../src/index.ts';

const chrome = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/usr/bin/chromium', '/usr/bin/google-chrome'].find(p => p && existsSync(p));

function screen(dark,width,paired,normal) {
  return `<!doctype html><html lang="zh" data-color-mode="${dark ? 'dark':'light'}"><meta charset="utf-8">
  <style>
    :root { --ink:#182635; --ink-soft:#4a6072; --paper:#fafafa; --sheet:white; --sheet-2:#f0f4f7; --line:#c8d4dd; --line-2:var(--line); --accent:#19665e; --on-accent:white; }
    :root[data-color-mode="dark"] { color-scheme:dark; --ink:#ecf0f3; --ink-soft:#bdcbd1; --paper:#101921; --sheet:#192833; --sheet-2:#203441; --line:#49606e; --accent:#83dcc8; --on-accent:#101921; }
    main { width:${width}px; max-width:100%; }
    body { margin:0; background:var(--paper); }
    ${readFileSync(new URL('../' + pkg.cortico.webUiStyle, import.meta.url),'utf8')}
  </style><body><main></main>
  <script type="module">
  import panel from './panel.js';
  const root=document.querySelector('main');
  const checks=[];
  const normal=${normal};
  const key=async options=>{
    const el=field('draft');
    el.focus();
    const event=new KeyboardEvent('keydown',{bubbles:true,cancelable:true,key:'Enter',...options});
    el.dispatchEvent(event);
    await tick();
    return event.defaultPrevented;
  };
  const labels=()=>[...field('target').options].slice(2).map(o=>o.textContent);
  const folded=()=>!root.querySelector('[data-verify]').open && !root.querySelector('[data-verify] samp').getClientRects().length;
  const noCodes=()=>!/[0-9a-f]{8}/i.test(root.querySelector('[data-room]').innerText);

  function require(ok,name){if(!ok) throw Error(name);checks.push(name);}
  function invoke(method,args){
    require(Array.isArray(args),'array');
    const xhr = new XMLHttpRequest();
    xhr.open('POST','./rpc',false);
    xhr.send(JSON.stringify({method,args}));
    const data=JSON.parse(xhr.responseText);
    return data.error ? Promise.reject(Error(data.error)) : Promise.resolve(data.result);
  }
  const tick=async()=>{for(let i=0;i<15;i++)await Promise.resolve()};
  const click=async action=>{root.querySelector('[data-lounge-action="'+action+'"]').click();await tick()};
  const field=key=>root.querySelector('[data-lounge="'+key+'"]');
  function enter(key,value){
    const el=field(key);el.value=value;
    el.dispatchEvent(new Event(el.tagName==='SELECT'?'change':'input',{bubbles:true}));
  }
  try {
    panel.panels.main.mount({root,language:'zh',signal:new AbortController().signal,invoke,interval(){}});
    await tick();
    require(!!root.querySelector('[data-role=chat-input]')===${paired},'pair-visible-only-when-enabled');
    root.querySelector('[data-room]').open=true;
    require(root.querySelector('[data-guide]').textContent.includes('回退旧版前先退出客厅'),'rollback-advice');
    require(root.querySelector('[data-guide]').textContent.includes('新住户还需停用扩展'),'old-client-advice');
    await click('create');
    require(field('target').disabled && field('target').selectedOptions[0].textContent.includes('邀请'),'alone');
    for (let i=0;i<2;i++) {
      await click('invite');
      const code=root.querySelector('code').textContent;
      await invoke('apply',[code,i]);
      await click('refresh');
      await click('approve');
      require(field('target').options.length===i+3,'joined');
    }
    require(field('target').value==='','no-default');
    await click('listen');
    require(root.innerText.includes('关闭定向对聊') && root.innerText.includes('已授权对聊') && root.innerText.includes('仍需在多宠同居设置'),'consent-on');
    await click('listen');
    require(root.innerText.includes('开启定向对聊') && root.innerText.includes('本席定向对聊未开启'),'consent-off');
    require(folded() && noCodes(),'no-visible-id');
    if(normal) require(labels().join('/')==='小青/阿梨','plain-names');
    else require(new Set(labels()).size===2 && labels().every(n=>n.startsWith('小青 · ')),'different-badges');
    const initialLabels=labels();
    const verify=root.querySelector('[data-verify] summary');
    verify.click();
    require([...root.querySelectorAll('[data-verify] samp')].some(n=>n.textContent===field('target').options[2].value.slice(0,8)),'check-short-id');
    verify.click();
    require(folded(),'collapse-short-id');
    enter('draft','周末一起去公园吧');
    await click('send');
    require(field('draft').value.includes('公园')&&root.textContent.includes('请选择听众'),'draft');
    require(document.activeElement===field('target'),'target-focus');
    enter('target','all');
    require(!await key({}) && !await key({ctrlKey:true,isComposing:true}) && !await key({ctrlKey:true,repeat:true}),'no-accidental-send');
    require(field('draft').value.includes('公园'),'enter-preserves-text');
    require(await key({ctrlKey:true}),'keyboard-send');
    require(document.activeElement===field('draft'),'draft-focus');
    require(labels().join('|')===initialLabels.join('|'),'stable-badges');
    require(field('draft').value==='','sent');
    const target=field('target').options[2].value;
    enter('target',target);enter('kind','note');enter('draft','帮你留了一份点心');
    await click('send');
    await invoke('verify',[target]);
    require(root.querySelector('.duo-lounge-address strong').innerText.includes(initialLabels[0]),'first-target');
    if(normal) {
      await invoke('reply',[]);
      await click('refresh');
      require(root.querySelector('.duo-lounge-address strong').innerText.includes('发给 我'),'incoming-target');
      require(labels().join('/')==='小青/阿梨','still-plain');
      // Force the same short number and same badge prefix in a detached panel.
      const probe=document.createElement('div');
      const ids=['abcdef01-0000','abcdef01-1000','abcdef01-2000'].map(x=>x+'-4000-8000-000000000000');
      const members=[{id:'self',name:'橘子'},...ids.slice(0,2).map(id=>({id,name:'同名'}))];
      let poll;
      let state={loungeSupported:true,enabled:true,mode:'lounge'};
      const mock={state:'joined',me:'self',key:'fixture',members,unread:0,
        messages:[{sender:'self',target:ids[2],audience:'同名 · abcdef01',at:Date.now(),body:'仅历史'}]};
      panel.panels.main.mount({root:probe,language:'zh',signal:new AbortController().signal,
        interval(fn,ms){if(ms===4000)poll=fn},
        invoke:async method=>method==='snapshot'?state:structuredClone(mock)});
      await tick();
      const choices=()=>Object.fromEntries([...probe.querySelectorAll('[data-lounge=target] option')].slice(2).map(o=>[o.value,o.textContent]));
      const first=choices();
      require(first[ids[0]]!==first[ids[1]] && !first[ids[2]],'badge-collision');
      require(new Set([...probe.querySelectorAll('samp')].map(s=>s.textContent)).size===4,'unique-verification');
      require(probe.querySelector('.duo-lounge-address').textContent.includes('已退出'),'retired-short-id');
      members.reverse();poll();await tick();
      require(choices()[ids[0]]===first[ids[0]] && choices()[ids[1]]===first[ids[1]],'stable-after-reorder');
      state={mode:null,enabled:false,modeError:'联机模式无效，请在设置中重新选择。'};
      poll();await tick();
      require(probe.textContent.includes('联机模式无效')&&!probe.querySelector('[data-room],[data-role=chat-input]'),'invalid-mode-pauses-both');
    } else {
      enter('draft','等你回来再说');
      await invoke('depart',[target]);
      await click('send');
      require(root.textContent.includes('成员已变更'),'stale');
      require(field('notice').textContent.includes('草稿已保留') && document.activeElement===field('target'),'stale-focus');
      await click('refresh');
      require(!field('target').value&&field('draft').value==='等你回来再说','keep-draft');
      await click('invite');
      await invoke('apply',[root.querySelector('code').textContent,0]);
      await click('refresh');await click('approve');
      await invoke('checkReturn',[]);
      require(field('target').value==='' && field('draft').value==='等你回来再说','rejoin-draft');
      require([...field('target').options].every(o=>o.value!==target),'retired-id-not-offered');
      require(root.querySelector('.duo-lounge-address strong').innerText.includes('小青') && root.querySelector('.duo-lounge-address strong').innerText.includes('已退出'),'departed-history');
      require(root.querySelector('.duo-lounge-feed').innerText.includes('当时的大家'),'old-public-audience');
      require(!root.querySelector('.duo-lounge-people').innerText.includes('已退出'),'new-roster');
      require(new Set(labels()).size===2 && field('notice').innerText.includes('重选收件人'),'distinguish-after-rejoin');
    }
    require(folded() && noCodes(),'no-codes-after-refresh');
    require(!root.querySelector('img'),'escape');
    require(root.scrollWidth<=root.clientWidth && [...root.querySelectorAll('select,button,textarea,.duo-lounge-post,.duo-tag')].every(el=>el.getBoundingClientRect().right<=root.clientWidth+1),'no-overflow');
    document.body.dataset.pass='yes';
    document.body.dataset.width=root.clientWidth;
  }catch(e){ document.body.dataset.failure=String(e)+' '+String(e.stack).slice(0,260); }
  </script></body></html>`;
}

for (const [width,dark,paired=false,normal=false] of [[900,false],[360,false],[360,true],[900,true],[420,true,true],[420,false],[900,false,false,true]]) {
  test(`真实面板与合成实例 · ${width}px ${dark?'深色':'浅色'} · ${normal?'三人日常':'逐人确认与换人草稿'}及键盘`, { skip: !chrome, timeout: 60_000 }, async t => {
    const dir = mkdtempSync(join(tmpdir(),'lounge-browser-'));
    const users = ['a','b','c'].map((id,i) => {
      const dataDir = join(dir,id);
      mkdirSync(dataDir);
      const world = new DuoWorld({ dataDir, botDir:dataDir, repoRoot:dir, packageDir:dir,
        cfg:{ ...DUO_DEFAULTS(), hubDir:join(dir,'pair'),mode:paired && i<2?'local':'lounge',enabled:true,petId:id,petName:i===0?'橘子':normal && i===2?'阿梨':'小青'},
        pollMs:60_000, loungeDir:join(dir,'lounge') });
      return { world, call:(op,input={})=>world.webUi('zh').invoke('main','lounge',[{op,...input}]) };
    });
    const [a,b,c]=users;
    const path='/'+randomUUID()+'/';
    const server=createServer(async(req,res)=>{
      const json = data => {res.setHeader('content-type','application/json');res.end(JSON.stringify(data));};
      if(req.url===path) {res.setHeader('content-type','text/html; charset=utf-8');res.end(screen(dark,width,paired,normal));return;}
      if(req.url===path+'panel.js') {res.setHeader('content-type','text/javascript');res.end(readFileSync(new URL('../' + pkg.cortico.webUiClient,import.meta.url)));return;}
      if(req.url!==path+'rpc'||req.method!=='POST'){res.writeHead(404);res.end();return;}
      try {
        let body='';for await(const part of req)body+=part;
        const {method,args}=JSON.parse(body);
        if(method==='apply'){
          const applicant=users[args[1]+1];
          await applicant.call('join',{code:args[0]});
          for(const u of [b,c]){
            const {candidate,key}=await u.call('status');
            if(candidate)await u.call('approve',{candidate,key});
          }
        } else if(method==='verify'){
          assert.equal((await b.call('status')).me,args[0]);
          assert.equal((await b.call('inbox')).messages.length,2);
          assert.equal((await c.call('inbox')).messages.length,1);
        } else if(method==='reply'){
          await b.call('send',{key:(await b.call('status')).key,target:(await a.call('status')).me,
            requestId:'weekend-reply',text:'好呀，我带上野餐垫和水果。'});
        } else if(method==='depart'){
          await b.call('leave',{key:(await b.call('status')).key});
        } else if(method==='checkReturn'){
          assert.deepEqual((await b.call('inbox')).messages,[]);
          assert.equal((await c.call('inbox')).messages.length,1);
          assert.equal((await a.call('inbox')).messages.length,2);
        } else {
          assert.ok((paired?['snapshot','lounge','humanFeed']:['snapshot','lounge']).includes(method),method);
          return json({result:await a.world.webUi('zh').invoke('main',method,args)});
        }
        json({result:true});
      } catch(err){json({error:String(err)});}
    });
    t.after(async()=>{
      server.closeAllConnections();
      server.close();
      for(const u of users)await u.world.stop();
      rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});
    });
    for(const u of users)await u.world.start({log:{info(){},warn(){},error(){}}});
    if (paired) await a.world.tick();
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const png=join(process.env.DUO_LOUNGE_CAPTURE_DIR || dir,`lounge-${width}-${normal?'regular':dark?'dark':'light'}.png`);
    const {stdout}=await promisify(execFile)(chrome,[
      '--headless=new','--disable-gpu','--no-first-run','--no-default-browser-check','--disable-background-networking',
      '--disable-component-update','--disable-extensions','--disable-sync','--disable-breakpad',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--proxy-server=http://127.0.0.1:1','--proxy-bypass-list=127.0.0.1',
      '--user-data-dir='+join(dir,'profile'),'--dump-dom','--screenshot='+png,'--window-size='+(width+40)+',900',
      'http://127.0.0.1:'+server.address().port+path,
    ],{windowsHide:true,timeout:45_000,env:{...process.env,HOME:dir,USERPROFILE:dir,LOCALAPPDATA:dir,APPDATA:dir,TEMP:dir,TMP:dir}});
    const marker=stdout.match(/<body[^>]*>/)?.[0] || stdout.slice(-250);
    assert.ok(marker.includes('data-pass="yes"'),marker);
    assert.ok(marker.includes('data-width="'+width+'"'),marker);
    assert.ok(existsSync(png));
  });
}
