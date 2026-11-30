const test=require('node:test');
const assert=require('node:assert/strict');
const mongo=require('./mongodb-observer.cjs');
const {specification}=require('./mongodb-observer-schema.cjs');
const protocol=require('./external-observer-protocol.cjs');
test('Mongo port requires bounded no-retry options and fixes the namespace',()=>{
  let selected;
  const client={options:{retryWrites:false,retryReads:false,serverSelectionTimeoutMS:3000,socketTimeoutMS:3000},db:name=>{selected=name;return {collection:name=>name};}};
  assert.equal(mongo.mongoPort(client).collection('registry'),'registry');
  assert.throws(()=>mongo.mongoPort(client).collection('unrelated'));
  assert.throws(()=>mongo.mongoPort(client).collection('ai_os_development_observer_registry'));
  assert.equal(selected,'ai-os');
  assert.throws(()=>mongo.mongoPort({...client,options:{...client.options,retryWrites:true}}));
  assert.throws(()=>mongo.mongoPort({...client,options:{...client.options,socketTimeoutMS:0}}));
});
test('bootstrap is disabled, creates no users, roles split registry/heartbeat/history',()=>{
  const s=specification('b'.repeat(64),new Date());
  assert.equal(s.database,'ai-os');
  assert.ok(s.roles.every(r=>r.privileges.every(p=>p.resource.db==='ai-os'&&Object.values(mongo.COLLECTIONS).includes(p.resource.collection))));
  assert.equal(s.apply,false);assert.equal(s.users_created,0);assert.equal(s.seeds.registry.enabled,false);
  assert.equal(s.seeds.heartbeats.heartbeat,null);assert.equal(s.seeds.reservations.last_attempt,null);
  assert.deepEqual(Object.keys(s.collections).sort(),['heartbeats','notices','receipts','registry','reservations']);
  for(const role of s.roles){
    assert.ok(role.privileges.every(p=>!p.actions.includes('remove')&&!p.actions.includes('dropCollection')));
    assert.deepEqual(role.privileges.find(p=>p.resource.collection===mongo.COLLECTIONS.registry).actions,['find']);
    for(const p of role.privileges.filter(p=>[mongo.COLLECTIONS.notices,mongo.COLLECTIONS.receipts].includes(p.resource.collection)))assert.deepEqual(p.actions,['find','insert']);
  }
  assert.throws(()=>specification('invalid',new Date()));
});
test('disabled production cannot be bypassed by manual test input',async()=>{
  const store={collection:()=>({aggregate:()=>({next:async()=>({_id:protocol.MONITOR,scope:'production',enabled:false,
    binding_sha256:'b'.repeat(64),observe_since:new Date(0),observer_now:new Date(1000000)})})})};
  assert.equal((await mongo.ingest(store,{}, {allowManualTest:true})).action,'ingress-disabled');
  assert.equal((await mongo.observe(store,()=>assert.fail('send'),{allowManualTest:true})).action,'observer-disabled');
});
test('unavailable state neither creates replacement collections nor exposes errors',async()=>{
  const store={collection:()=>{throw Error('PRIVATE_MONGO_ERROR');}};
  const results=[await mongo.ingest(store,{}),await mongo.observe(store,()=>assert.fail('send'))];
  assert.equal(results[0].action,'heartbeat-refused');assert.equal(results[1].action,'observer-state-unavailable');
  assert.ok(!JSON.stringify(results).includes('PRIVATE'));
});
test('Mongo and historical PG adapter share the exact safe protocol',()=>{
  const old=require('./external-observer.cjs');assert.equal(old.packet,protocol.packet);
  assert.equal(old.boundedSend,protocol.boundedSend);
});

function delayedHeartbeatStore({badHash=false,badReceipt=false}={}){
  const binding='b'.repeat(64),sent=1_800_000_000,now=sent+31;
  const old={schema_version:1,monitor_id:protocol.MONITOR,binding_sha256:binding,sequence:1,
    cycle_id:'1'.repeat(32),cycle_finished_at:sent-0.01,sent_at:sent,monitor:'alive',delivery:'idle-unverified',issues:[]};
  let doc={_id:protocol.MONITOR,binding_sha256:binding,revision:1,heartbeat:{packet:old,
    packet_sha256:badHash?'0'.repeat(64):protocol.hash(old),received_at:badReceipt?new Date(NaN):new Date((sent+30.083)*1000)}};
  let writes=0;
  const registry={_id:protocol.MONITOR,scope:'production',enabled:true,ingress_verified:true,external_host_verified:true,
    fallback_verified:true,binding_sha256:binding,observe_since:new Date((sent-1000)*1000),observer_now:new Date(now*1000)};
  const store={collection:name=>{
    if(name==='registry')return {aggregate:()=>({next:async()=>structuredClone(registry)})};
    if(name==='heartbeats')return {findOne:async()=>structuredClone(doc),updateOne:async(filter,pipeline)=>{
      assert.equal(filter.revision,doc.revision);assert.equal(filter.binding_sha256,binding);writes++;
      const h=pipeline[0].$set.heartbeat;doc={...doc,revision:doc.revision+1,heartbeat:{packet:h.packet.$literal,
        packet_sha256:h.packet_sha256.$literal,received_at:new Date(now*1000)}};
      return {acknowledged:true,modifiedCount:1};
    }};
    if(name==='reservations')return {findOne:async()=>({_id:protocol.MONITOR,binding_sha256:binding,revision:1,
      last_attempt:{notice_id:'a'.repeat(64),at:new Date(registry.observer_now.getTime()-1000)}})};
    throw Error('Unexpected collection or alert path');
  }};
  return {store,old,now,next:{...old,sequence:2,cycle_id:'2'.repeat(32),cycle_finished_at:now-0.01,sent_at:now},
    advance:seconds=>{registry.observer_now=new Date((now+seconds)*1000);},writes:()=>writes};
}
test('a heartbeat delayed 30.083s at persistence remains readable and cannot permanently block its successor',async()=>{
  const f=delayedHeartbeatStore(),next=structuredClone(f.next),send=()=>assert.fail('No alert required');
  assert.equal((await mongo.observe(f.store,send)).action,'no-alert');
  assert.equal((await mongo.ingest(f.store,f.next)).action,'heartbeat-recorded');
  assert.equal(f.writes(),1);assert.deepEqual(f.next,next);
  assert.equal((await mongo.observe(f.store,send)).action,'no-alert');
  assert.equal((await mongo.ingest(f.store,f.next)).action,'duplicate-no-refresh');assert.equal(f.writes(),1);
});
test('stored-read correction does not admit an old incoming packet or corrupt stored heartbeat',async()=>{
  const stale=delayedHeartbeatStore();
  assert.equal((await mongo.ingest(stale.store,{...stale.next,sent_at:stale.old.sent_at,cycle_finished_at:stale.old.cycle_finished_at})).action,'heartbeat-refused');
  assert.equal(stale.writes(),0);
  for(const options of [{badHash:true},{badReceipt:true}]){
    const f=delayedHeartbeatStore(options);
    assert.equal((await mongo.observe(f.store,()=>assert.fail('No send for invalid stored state'))).action,'observer-state-unavailable');
    assert.equal((await mongo.ingest(f.store,f.next)).action,'heartbeat-refused');assert.equal(f.writes(),0);
  }
});
test('a delayed stored heartbeat still becomes stale against the current observer clock',async()=>{
  const f=delayedHeartbeatStore();f.advance(200);
  const result=await mongo.observe(f.store,()=>assert.fail('Existing cooldown must prevent a send'));
  assert.equal(result.action,'cooldown');assert.deepEqual(result.issues,['heartbeat-stale']);assert.equal(f.writes(),0);
});
