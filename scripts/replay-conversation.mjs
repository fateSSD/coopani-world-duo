/** Node 26 + tsx. CORTICO_ROOT points at static build/cortico, DUO_LIFE_DIR at source.
 * DUO_LIFE_CANDIDATE points at extracted Life 3.17.0-p1.3.
 * node --import <tsx-url> scripts/replay-conversation.mjs <extracted-package> <pair|two|three|silent|priority> [--baseline]
 * Real timers, Core, Coo Persona, tool calls and settlements. Only the model and initial stimulus are synthetic.
 */
import './loopback-only.mjs';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { registerHooks } from 'node:module';
import { stripTypeScriptTypes } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const [pkg, mode] = process.argv.slice(2);
const baseline = process.argv.includes('--baseline');
const pair = mode === 'pair';
const single = mode==='silent' || mode==='priority';
assert.ok(['pair','two','three','silent','priority'].includes(mode));
const read = f => JSON.parse(readFileSync(f, 'utf8'));
const script = ['河畔那棵梅树开了几朵？', '有五朵，还有两个小花苞。', '我去找张卡片画下来。', '我来准备水彩笔。'];
const load = (...segments) => import(pathToFileURL(resolve(...segments)).href);
const log = (...a) => console.log(new Date().toISOString(), ...a);

async function child(root, id) {
  const src = process.env.CORTICO_ROOT;
  registerHooks({resolve(s,ctx,next) {
    return next(s.startsWith('cortico/') ? pathToFileURL(join(src,'src',s.slice(8))).href : s,ctx);
  }});
  const { Core } = await load(src,'src/core/core.ts');
  const { CORE_DEFAULTS } = await load(src,'src/core/config.ts');
  const { unknownMeters } = await load(src,'src/core/generation.ts');
  const { Cormini } = await load(src,'bots/cormini/persona/persona.ts');
  const { coopanionPersona } = await load(src,'../../node_modules/cortico-bot-coo/src/persona.ts');
  const { default: def } = await load(pkg,read(join(pkg,'package.json')).main);
  const rootDir = join(root,id), dataDir = join(rootDir,'data'), memoryDir = join(rootDir,'memory');
  mkdirSync(dataDir,{recursive:true});
  // In the three-seat test A and the *unselected* C also share the original
  // two-pet room. Only B (lounge-only, same display name as C) may get A's post.
  const cfg = { ...def.defaults(), enabled:true, mode: pair || (mode==='three' && id!=='b') ? 'local' : 'lounge',
    hubDir:join(root,'pair'),petId:id,petName:id==='a'?'甲':'同名',wakeTier:'full' };
  const world = def.create({cfg,dataDir,botDir:rootDir,packageDir:pkg,repoRoot:root,botName:cfg.petName});
  const ui = (op,args={})=>world.webUi('zh').invoke('main','lounge',[{op,...args}]);
  const tools = world.tools();
  assert.deepEqual(tools.map(({name})=>name),read(join(pkg,'describe.json')).tools.map(t=>t.name));
  let signal;
  const fixture = {id:'fixture',start:async host=>{signal=host},stop:async()=>{},tools:()=>[],envPromptVars:()=>null};
  const worlds = [world,fixture];
  const persona = new (coopanionPersona(Cormini))({memoryDir,worlds});
  const config = { ...structuredClone(CORE_DEFAULTS), activeProvider:'fixture',
    providers:{fixture:{kind:'fixture',spec:{model:'controlled'}}} };
  config.logging.stdout = 'error';
  let target, recording=false, calls=0, turns=0, firstCall=true;
  const traces=[];
  const llm = { async respond(req,{context}) {
    if (mode==='three' && id==='c') assert.ok(script.every(line=>!JSON.stringify(req.input).includes(line)));
    if (firstCall) {
      assert.match(JSON.stringify(req.input),/多宠同居/);
      assert.equal(req.tools.filter(t=>t.name.startsWith('duo_')).length,8);
      if(!baseline) assert.match(JSON.stringify(req.tools.find(t=>t.name==='duo_say')),/replyTo/);
      firstCall=false;
      log(id, '8 Duo tools, ENV present, pid',process.pid,dataDir);
    }
    calls++;
    let name = 'end_turn', args = {};
    const last = req.input.at(-1);
    if (last.type==='function_call_output') {
      const tool = req.input.find(t=>t.type==='function_call' && t.call_id===last.call_id)?.name;
      const text = last.output;
      if (tool==='duo_status') {
        const dest = pair ? {scope:'room',targetPetId:'b'} :
          {scope:'lounge',loungeKey:JSON.parse(text.slice(text.indexOf('{'))).loungeKey,audience:target,requestId:'start_001'};
        assert.ok(text.includes(pair?'（b ·':target));
        name='duo_say'; args={...dest,text:script[0]};
      } else if (tool==='duo_say') {
        log(id,'receipt',text);
        traces.push({receipt:text});
      } else if (tool==='external_event_frame' && text.includes('begin-fixture')) {
        name='duo_status';args={scope:pair?'room':'lounge'};
      } else if (tool==='external_event_frame' && context.at(-1).context.frame.events.some(e=>e.source==='duo')) {
        const index=script.findIndex(line=>text.includes(line));
        log(id,'actual request',text);
        traces.push({index,text,at:Date.now()});
        if (index>=0 && !single && index<3) {
          // Use only reply arguments in the received frame. Old pair allowed an implicit roommate.
          const reply = baseline ? {} : JSON.parse(text.match(/duo_say (\{[^{}\n]+\})/)[1]);
          name='duo_say'; args={...reply,text:script[index+1]};
        }
      }
    }
    if (name!=='end_turn') {
      log(id,'controlled model calls',name,args);
      traces.push({name,args});
      if(name==='duo_say') turns++;
    }
    const responseId=crypto.randomUUID(), origin={provider:'fixture',model:'controlled'};
    return {origin,response:{id:responseId,status:'completed',output:[{
      type:'function_call',status:'completed',id:crypto.randomUUID(),name,call_id:crypto.randomUUID(),arguments:JSON.stringify(args)
    }]},attempts:[{id:responseId,generationId:responseId,ordinal:1,startedAt:new Date().toISOString(),
      origin,responseId,outcome:'completed',elapsedMs:1,meters:unknownMeters(),charges:[]}]};
  }};
  const core=new Core({rootDir,dataDir,memoryDir,config,repoRoot:root,packageDir:pkg},{worlds,persona,llm});
  assert.deepEqual(await core.start(),[]);
  const lifeRoot=process.env.DUO_LIFE_DIR;
  const {LifeWorld}=await load(lifeRoot,'src/world.ts');
  const {LIFE_DEFAULTS}=await load(lifeRoot,'src/config.ts');
  const life=new LifeWorld({cfg:{...LIFE_DEFAULTS(),enabled:true},dataDir,botName:'合成'});
  const fixedRoot=process.env.DUO_LIFE_CANDIDATE;
  const fixedDef=(await load(fixedRoot,'src/world.ts')).LifeWorld;
  const fixed=new fixedDef({cfg:{...(await load(fixedRoot,'src/config.ts')).LIFE_DEFAULTS,
    enabled:true,curiosityHeartbeatMode:'active',curiositySingleSpendCap:30},dataDir,botName:'合成'});
  // Compare the exact v3.16.1 per-record predicate to polling the entire untouched session.
  const code=readFileSync(join(lifeRoot,'src/world.ts'),'utf8');
  const classifier=code.slice(code.indexOf('const HUMAN_FRAME_EVENT_TYPES ='),code.indexOf('const SESSION_READ_CHUNK_BYTES ='));
  const {isHumanSessionRecord}=await import('data:text/javascript,'+encodeURIComponent(
    stripTypeScriptTypes(classifier)+'\nexport {isHumanSessionRecord}'));
  let fullBatchHuman=0;
  process.on('message',async ({op,args})=>{
    try {
      let result;
      if(op==='init') {
        assert.ok(calls>0);
        life.pollSessionHumanInput();
        fixed.pollSessionHumanInput();
        const start=Date.now();
        fixed.state.curiosityHeartbeat={lastDeliveredAtMs:start,idleTurnStartedAtMs:start};
        fixed.curiosityIdleTurnActive=true;
        fixed.curiosityIdleTurnStartedMs=start;
        fixed.state.money.ownCash=500;
        recording=true;
        calls=0;
        fullBatchHuman=0;
      } else if (op==='begin') {
        target=args.target;
        await signal.pushEvent({source:'fixture',type:'fixture.begin',ts:new Date().toISOString(),text:'begin-fixture'},{trigger:'flush'});
      } else if (op==='state') {
        const events=core.session.records.flatMap(r=>r.context.frame?.events??[]).filter(e=>e.source==='duo');
        if(recording&&life.pollSessionHumanInput()) fullBatchHuman++;
        if(recording) {
          assert.equal(fixed.pollSessionHumanInput(),false);
          assert.ok(!fixed.sessionPoll.directAtMs && !fixed.sessionPoll.firstTakeoverMs && !fixed.lastCuriosityEventMs);
          assert.equal(fixed.captureSpendSource(new Date()).idle,true);
          assert.equal(fixed.guardAutonomousSpend(31,new Date(),'fixture').ok,false);
        }
        const records=readFileSync(join(dataDir,'session-main.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
        const frames=records.filter(r=>r.context?.frame?.events.some(e=>e.source==='duo'));
        const notices=records.filter(r=>r.item.role==='user'&&JSON.stringify(r.item).includes('new event'));
        result={calls,turns,traces,events,ready:!firstCall,fullBatchHuman,
          noticeHuman:notices.filter(isHumanSessionRecord).length,frameHuman:frames.some(isHumanSessionRecord)};
      } else if(op==='user') {
        recording=false;
        result=Date.now();
        await signal.pushEvent({source:'desktop-pet',type:'desktop-pet.message',ts:new Date().toISOString(),
          text:'priority-fixture'},{trigger:'flush'});
        await delay(400);
        assert.equal(fixed.pollSessionHumanInput(),true);
        fixed.noteHumanSessionInput(new Date());
        assert.equal(fixed.captureSpendSource(new Date()).idle,false);
        log('desktop-pet priority fixture delivered, human takeover active');
      } else if(op==='isolation') {
        const invoke=(method,...args)=>world.webUi('zh').invoke('main',method,args);
        const feed=await invoke('humanFeed',50);
        const snapshot=await invoke('snapshot');
        assert.deepEqual(snapshot.snapshot.pets.map(p=>p.petId).sort(),['a','c']);
        const visible=[JSON.stringify(feed), JSON.stringify(snapshot)];
        if(id==='c') visible.push(readFileSync(join(dataDir,'session-main.jsonl'),'utf8'));
        for(const f of ['duo-public.json','keepsake-inbox/duo-digest.jsonl']) {
          if(existsSync(join(dataDir,f))) visible.push(readFileSync(join(dataDir,f),'utf8'));
        }
        assert.ok(script.every(line=>!visible.join('').includes(line)));
        log(id,'verified A+C pair, no lounge text in feed, projection or digest; C session isolated');
      } else if(op==='control') {
        for(const source of ['life','journey','desktop-pet']) {
          const before=fixed.lastCuriosityEventMs;
          await signal.pushEvent({source,type:source+'.message',ts:new Date().toISOString(),text:'synthetic positive control'},{trigger:'flush'});
          await delay(350);
          const direct=source==='desktop-pet';
          assert.equal(fixed.pollSessionHumanInput(),direct);
          if(direct) fixed.noteHumanSessionInput(new Date());
          else assert.ok(fixed.lastCuriosityEventMs>before);
          assert.equal(fixed.captureSpendSource(new Date()).idle,!direct);
        }
        log(id,'Life candidate controls passed: Life/Journey filter and fresh human takeover');
      } else if(op==='stop') {
        await core.stop();
      } else result=await ui(op,args);
      process.send({result});
    } catch(error) { process.send({error:error.stack}); }
  });
  process.send({result:true});
}

async function parent() {
  const root=mkdtempSync(join(tmpdir(),'duo-core-'));
  log(mode,root,'package',resolve(pkg), read(join(pkg,'package.json')).version);
  const peers=[];
  async function open(id) {
    const p=fork(import.meta.filename,process.argv.slice(2),{
      windowsHide:true,env:{...process.env,USERPROFILE:root,HOME:root,APPDATA:root,LOCALAPPDATA:root,DUO_FIXTURE:JSON.stringify([root,id])}
    });
    const call=(op,args={})=>new Promise((yes,no)=>{
      const timer=setTimeout(()=>no(Error('fixture timeout '+id+'/'+op)),20000);
      p.once('message',m=>{clearTimeout(timer); m.error?no(Error(m.error)):yes(m.result)});
      if(op) p.send({op,args});
    });
    peers.push({p,call});
    await call();
    return call;
  }
  const states=()=>Promise.all(peers.map(({call})=>call('state')));
  try {
    const a=await open('a'), b=await open('b');
    if(mode==='three') await open('c');
    for(let i=0;i<30 && !(await states()).every(s=>s.ready);i++) await delay(100);
    let target;
    if(!pair) {
      await a('create');
      for(let i=1;i<peers.length;i++) {
        const {code}=await a('invite',{key:(await a('status')).key});
        const {me}=await peers[i].call('join',{code});
        if(i===1) target=me;
        for(const {call} of peers.slice(0,i+1)) await call('approve',{key:(await call('status')).key,candidate:me});
      }
      if(!baseline) for(const {call} of peers) await call('listen',{key:(await call('status')).key,enabled:true});
    }
    for(const {call} of peers) await call('init');
    await a('begin',{target});
    const expected=(baseline&&!pair)?0:single?1:3;
    let humanAt;
    if(mode==='priority') {
      await delay(15000);
      assert.equal((await states())[1].events.length,0);
      humanAt=await b('user');
    }
    const end=Date.now()+(pair?30000:expected===0?31000:110000);
    let state;
    do {
      await delay(500);
      state=await states();
      assert.ok(state.every(s=>!s.frameHuman),'Life classified a Duo frame as human');
      if(expected && state.reduce((n,s)=>n+s.events.length,0)>=expected &&
          state.flatMap(s=>s.traces).filter(t=>t.receipt).length>=(single?1:4)) break;
    } while(Date.now()<end);
    await delay(expected && !pair ? 28000 : 6500);
    state=await states();
    log('result',state.map(s=>({calls:s.calls,sends:s.turns,frames:s.events.map(e=>e.type),
      frameHuman:s.frameHuman,noticeHuman:s.noticeHuman,fullBatchHuman:s.fullBatchHuman})));
    assert.deepEqual(state.map(s=>s.turns),[expected===3?2:1,expected===3?2:0,...(mode==='three'?[0]:[])]);
    assert.deepEqual(state.map(s=>s.traces.filter(t=>'index'in t).map(t=>t.index)),
      [expected===3?[1]:[],expected===3?[0,2]:expected?[0]:[],...(mode==='three'?[[]]:[])]);
    assert.ok(state.every(s=>!s.frameHuman));
    if(state.some(s=>s.fullBatchHuman)) log('LIMIT: Life 3.16.1 sees a human via the separate Coo user-role system notice.');
    if(humanAt) {
      const delayMs=state[1].traces.find(t=>t.index===0).at-humanAt;
      assert.ok(delayMs>=30000);
      log('real Core synthetic human took priority, subsequent Duo input after ms',delayMs);
    } else log('3.17.0-p1.3: no human, no Life/Journey filter, still idle, 31 > 30 rejected');
    if(mode==='three') {
      await a('isolation');
      await peers[2].call('isolation');
    }
    if(!humanAt) await b('control');
    assert.ok(state.flatMap(s=>s.traces).filter(t=>t.receipt).every(t=>/已发送|已存入/.test(t.receipt)));
    if(mode==='three') assert.equal(state[2].calls,0);
    if(expected && !humanAt) assert.ok(state[1].fullBatchHuman>0 && state[1].noticeHuman>0);
    if(expected===0) assert.equal(state[1].calls,0);
    log('PASS',mode);
    await Promise.all(peers.map(({call})=>call('stop')));
  } finally {
    for(const {p} of peers) p.kill();
  }
}
if(process.env.DUO_FIXTURE) await child(...JSON.parse(process.env.DUO_FIXTURE));
else await parent();
