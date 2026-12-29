/** Run against unmodified extracted packages. Only writes a fresh synthetic tmpdir.
 * node --import <tsx URL> scripts/replay-upgrade.mjs <0.5.0 package> <candidate package>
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
const [oldPkg,newPkg]=process.argv.slice(2);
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
for (const x of [newA,newB]) panel(x,'listen',{enabled:true});
assert.equal(newB.run({op:'pick'}).messages.length,0);
newA.run({...send,requestId:'new_post',canWake:true,text:'新增定向话'},'',false,now+21000);
assert.deepEqual(newB.run({op:'pick'},'',false,now+22000).messages.map(m=>m.body),['新增定向话']);
assert.deepEqual(oldB.run({op:'inbox'},'',false,now+22000).messages.map(m=>m.body),[send.text,'新增定向话']);
console.log('Lounge migration: old seat and mail preserved, opt-in off, no historical wake, old inbox readable');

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
