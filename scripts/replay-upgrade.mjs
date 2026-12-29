/** Run against unmodified extracted packages. Only writes a fresh synthetic tmpdir.
 * node --import <tsx URL> scripts/replay-upgrade.mjs <0.5.0 package> <candidate package> [<0.5.1 package>]
 */
import './loopback-only.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';

const root=mkdtempSync(join(tmpdir(),'duo-upgrade-'));
const [a,b,hub,room]=['a','b','pair','lounge'].map(id=>join(root,id));
for (const path of [a,b]) mkdirSync(path);
const [oldPkg,newPkg,priorPkg]=process.argv.slice(2);
const read=(pkg,file)=>JSON.parse(readFileSync(resolve(pkg,file),'utf8'));
const load=(pkg,file)=>import(pathToFileURL(resolve(pkg,file)).href);
let last;
for (const dir of [oldPkg,newPkg]) {
  const {version,main}=read(dir,'package.json');
  const {default:def}=await load(dir,main);
  const world=def.create({cfg:def.defaults(),dataDir:a,botDir:a,packageDir:dir,repoRoot:root});
  const tools=world.tools().map(({name,parameters,description})=>({name,parameters,description}));
  const declared=read(dir,'describe.json').tools.map(({name,parameters,description})=>({name,parameters,description}));
  assert.deepEqual(tools,declared);
  assert.equal(tools.length,8);
  const names=tools.map(t=>t.name);
  if(last) assert.deepEqual(names,last);
  last=names;
  const say=tools.find(t=>t.name==='duo_say').parameters.properties;
  console.log(version,names,'duo_say',Object.keys(say));
  assert.equal('replyTo' in say,dir===newPkg);
}
assert.equal(read(oldPkg,'package.json').version,'0.5.0');
const {LocalLounge:OldLounge}=await load(oldPkg,'src/lounge.ts');
const {LocalLounge:NewLounge}=await load(newPkg,'src/lounge.ts');
const {DuoHubStore:OldHub}=await load(oldPkg,'src/hub-store.ts');
const {DuoHubStore:NewHub}=await load(newPkg,'src/hub-store.ts');
const now=Date.now();
const panel=(x,op,args={})=>x.run({op,key:x.run().key,...args},'同名',true,now);
const oldA=new OldLounge(a,room), oldB=new OldLounge(b,room);
panel(oldA,'create');
const {code}=panel(oldA,'invite');
const {me:candidate}=panel(oldB,'join',{code});
for(const x of [oldA,oldB]) panel(x,'approve',{candidate});
const send={op:'send',key:oldA.run().key,target:oldB.run().me,requestId:'old_post',text:'旧版客厅留言'};
oldA.run(send,'',false,now);
const newA=new NewLounge(a,room), newB=new NewLounge(b,room);
assert.equal(newB.run().listening,false);
assert.equal(newB.run({op:'inbox'}).messages[0].body,send.text);
assert.equal(newA.run({op:'inbox'}).messages[0].delivery,'旧版留言，交付回执不明');
for (const x of [newA,newB]) panel(x,'listen',{enabled:true});
assert.equal(newB.run({op:'pick'}).messages.length,0);
newA.run({...send,requestId:'new_post',canWake:true,text:'新增定向话'},'',false,now+21000);
assert.deepEqual(newB.run({op:'pick'},'',false,now+22000).messages.map(m=>m.body),['新增定向话']);
assert.deepEqual(oldB.run({op:'inbox'},'',false,now+22000).messages.map(m=>m.body),[send.text,'新增定向话']);
console.log('Lounge migration: old seat and mail preserved, opt-in off, no historical wake, old inbox readable');

// Both legacy revisions happen before either new instance polls the lounge.
const c=join(root,'c');
mkdirSync(c);
const oldC=new OldLounge(c,room);
const guest=panel(oldC,'join',{code:panel(newA,'invite').code});
for (const x of [newA,newB,oldC]) panel(x,'approve',{candidate:guest.me});
panel(oldC,'leave');
assert.equal(newB.run().listening,false);
assert.equal(newA.run().listening,false);
assert.equal(newA.run({op:'inbox'}).messages[1].delivery,'仅作留言');
for(const x of [newA,newB]) panel(x,'listen',{enabled:true});
assert.deepEqual(newB.run({op:'pick'},'',false,now+43000).messages,[]);
assert.equal(newB.run({op:'inbox'}).messages.length,2);
oldA.run({...send,key:oldA.run().key,text:'旧版继续写入',requestId:'old_again'},'',false,now+45000);
assert.equal(newB.run({op:'inbox'}).messages.length,3);
assert.deepEqual(newB.run({op:'pick'},'',false,now+66000).messages,[]);
console.log('0.5.0 changed the roster twice before polling: same names and seats, zero inherited grants or wakes.');

if (priorPkg) {
  assert.equal(read(priorPkg,'package.json').version,'0.5.1');
  const {LocalLounge:Prior}=await load(priorPkg,'src/lounge.ts');
  const other=join(root,'prior-room');
  const [x,y]=[a,b].map(dir=>new Prior(dir,other));
  panel(x,'create');
  const {me}=panel(y,'join',{code:panel(x,'invite').code});
  for(const actor of [x,y]) panel(actor,'approve',{candidate:me});
  for(const actor of [x,y]) panel(actor,'listen',{enabled:true});
  const address={op:'send',key:x.run().key,target:me,canWake:true};
  const settled=x.run({...address,text:'旧会话回执',requestId:'ack_prior'},'',false,now);
  y.run({op:'received',key:y.run().key,id:settled.sent});
  x.run({...address,text:'旧未投',requestId:'wait_prior'},'',false,now+21000);
  assert.deepEqual(y.run({op:'inbox'}).messages.map(m=>m.live),[2,1]);
  const [u,v]=[a,b].map(dir=>new NewLounge(dir,other));
  assert.ok(!v.run().listening && !u.run().listening);
  assert.deepEqual(v.run({op:'inbox'}).messages.map(m=>m.live),[2,0]);
  assert.deepEqual(u.run({op:'inbox'}).messages.map(m=>m.delivery),['已进入会话','旧版留言，交付回执不明']);
  for (const actor of [u,v]) panel(actor,'listen',{enabled:true});
  assert.deepEqual(v.run({op:'pick'},'',false,now+45000).messages,[]);
  x.run({...address,text:'旧端重写',requestId:'reopen_old'},'',false,now+45000);
  assert.equal(y.run({op:'inbox'}).messages.length,3);
  assert.deepEqual(v.run({op:'pick'},'',false,now+66000).messages,[]);
  panel(y,'listen',{enabled:false});
  panel(y,'listen',{enabled:true});
  assert.equal(v.run().listening,false);
  assert.equal(v.run({op:'inbox'}).messages[0].live,2);
  const mixed=u.run({...address,text:'新版发往旧授权席',requestId:'mixed_seats',canWake:true},'',false,now+67000);
  assert.equal(mixed.delivery,'仅作留言');
  assert.deepEqual(y.run({op:'pick'},'',false,now+90000).messages,[]);
  panel(v,'listen',{enabled:true});
  const post=u.run({...address,text:'新授权待投',requestId:'current_pending',canWake:true},'',false,now+790000);
  assert.equal(post.delivery,'等待核对');
  assert.equal(v.run({op:'pick'},'',false,now+811000).messages.length,1);
  assert.deepEqual(y.run({op:'pick'},'',false,now+811000).messages,[]);
  v.run({op:'handoff',key:v.run().key,id:post.sent,attempt:'inflight'},'',false,now+811000);
  assert.deepEqual(y.run({op:'pick'},'',false,now+811000).messages,[]);
  assert.equal(y.run({op:'inbox'}).messages.at(-1).body,'新授权待投');
  new OldLounge(a,other).run({op:'send',key:u.run().key,target:v.run().me,text:'人工插话',requestId:'manual_stop'},'',true,now+811000);
  v.run({op:'received',key:v.run().key,id:post.sent,attempt:'inflight'},'',false,now+811001);
  assert.equal(u.run({op:'inbox'}).messages.find(p=>p.id===post.sent).delivery,'交付回执不明');
  assert.deepEqual(v.run({op:'pick'},'',false,now+811002).messages,[]);
  console.log('0.5.1 old receipt survives. Old pending posts, new legacy writes and legacy opt-ins do not wake a new receiver.');
}

let store=new OldHub(hub);
const pet=petId=>({petId,petName:'同名',wakeTier:'full',updatedAtMs:now});
const inbox={petId:'b',scope:'room',unreadOnly:true};
try {
  for(const id of ['a','b']) store.upsertPet(pet(id));
  assert.ok(store.submitMessage({originPetId:'a',targetPetId:'b',text:'原室友的问候'},now).accepted);
} finally {store.close()}
store=new NewHub(hub);
try {
  const original=store.queryInbox(inbox)[0];
  assert.equal(original.text,'原室友的问候');
  assert.throws(()=>store.upsertPet(pet('human')));
  const answer={originPetId:'b',targetPetId:'a',requestId:'answer_'+original.eventId,replyTo:original.eventId,text:'本机回复'};
  assert.ok(store.submitMessage(answer).accepted);
  assert.ok(store.submitMessage(answer).accepted);
  assert.equal(store.queryInbox({...inbox,petId:'a'}).length,1);
  assert.ok(store.removePet('b'));
  store.upsertPet(pet('b'));
  assert.equal(store.queryInbox(inbox).length,0);
  assert.throws(()=>store.submitMessage(answer));
} finally {store.close()}
store=new OldHub(hub);
try {
  assert.equal(store.listPets().length,2);
  assert.equal(store.queryInbox(inbox)[0].text,'原室友的问候');
} finally {store.close()}
console.log('Pair migration: one idempotent reply, explicit seat removal retires old routes in new version, old archive retained.');
console.log('PASS upgrade',root);
