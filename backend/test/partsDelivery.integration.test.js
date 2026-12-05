const test=require('node:test');const assert=require('node:assert/strict');
const {randomUUID}=require('crypto');const {Pool}=require('pg');const express=require('express');
const {ensureDelivery,savePart,applyCarrier}=require('../src/services/partsDelivery');
const url=process.env.PARTS_TEST_DATABASE_URL;
for(const idType of ['TEXT','UUID']) test(`parts delivery lifecycle and boundaries (${idType})`,{skip:!url},async t=>{
  const address=new URL(url);assert.ok(['127.0.0.1','localhost'].includes(address.hostname)&&address.pathname==='/revv_parts_test');
  const root=new Pool({connectionString:url,ssl:false});const schema=`delivery_${randomUUID().replaceAll('-','')}`;await root.query(`CREATE SCHEMA ${schema}`);
  const db=new Pool({connectionString:url,ssl:false,options:`-c search_path=${schema}`});let server;
  t.after(async()=>{if(server)await new Promise(r=>server.close(r));await db.end();await root.query(`DROP SCHEMA ${schema} CASCADE`);await root.end();});
  await db.query(`CREATE TABLE shops(id ${idType} PRIMARY KEY, is_internal_test_shop BOOLEAN NOT NULL DEFAULT FALSE,name TEXT,phone TEXT,address TEXT,city TEXT,state TEXT,zip TEXT,tracking_api_key TEXT,sms_notifications_enabled BOOLEAN,email_notifications_enabled BOOLEAN);
    CREATE TABLE users(id ${idType} PRIMARY KEY,shop_id ${idType},role TEXT,customer_id ${idType},revoke_all_before TIMESTAMPTZ);
    CREATE TABLE revoked_tokens(id TEXT,token_jti TEXT);
    CREATE TABLE customers(id ${idType},shop_id ${idType},name TEXT,phone TEXT,email TEXT,sms_consent BOOLEAN,sms_consent_at TIMESTAMPTZ,sms_consent_method TEXT,sms_consent_by TEXT,email_consent BOOLEAN,preferred_contact_method TEXT);
    CREATE TABLE vehicles(id ${idType},shop_id ${idType},year TEXT,make TEXT,model TEXT,color TEXT,plate TEXT,vin TEXT);
    CREATE TABLE repair_orders(id ${idType} PRIMARY KEY,shop_id ${idType},customer_id ${idType},vehicle_id ${idType},ro_number TEXT,status TEXT,job_type TEXT,intake_date TEXT,estimated_delivery TEXT,actual_delivery TEXT,notes TEXT,parts_cost REAL,labor_cost REAL,total REAL,created_at TIMESTAMPTZ DEFAULT NOW());
    CREATE TABLE parts_orders(id ${idType} PRIMARY KEY,shop_id ${idType},ro_id ${idType},part_name TEXT,part_number TEXT,vendor TEXT,quantity INTEGER,unit_cost REAL,status TEXT,ordered_date TEXT,expected_date TEXT,received_date TEXT,notes TEXT,tracking_number TEXT,carrier TEXT,tracking_status TEXT,tracking_detail TEXT,tracking_updated_at TEXT,created_at TIMESTAMPTZ DEFAULT NOW(),updated_at TIMESTAMPTZ DEFAULT NOW());
    CREATE TABLE portal_tokens(id TEXT,token TEXT,ro_id ${idType},shop_id ${idType},created_at TIMESTAMPTZ,expires_at TIMESTAMPTZ);
    CREATE TABLE ro_photos(id TEXT,ro_id ${idType},photo_url TEXT,caption TEXT,photo_type TEXT,created_at TIMESTAMPTZ);
    CREATE TABLE job_status_log(ro_id ${idType},to_status TEXT,note TEXT,created_at TIMESTAMPTZ);
    CREATE TABLE ro_ratings(ro_id ${idType},rating INTEGER);`);
  const a=idType==='TEXT'?'shop-a':randomUUID(),b=idType==='TEXT'?'shop-b':randomUUID(),ro=randomUUID(),otherRo=randomUUID(),user=randomUUID(),customer=randomUUID(),vehicle=randomUUID();
  await db.query('INSERT INTO shops(id,name) VALUES($1,$3),($2,$3)',[a,b,'Test shop']);
  await db.query("INSERT INTO repair_orders(id,shop_id,status,customer_id,vehicle_id) VALUES($1,$2,'parts',$4,$5),($3,$2,'closed',$4,$5)",[ro,a,otherRo,customer,vehicle]);
  await db.query('INSERT INTO customers(id,shop_id,name) VALUES($1,$2,$3)',[customer,a,'Synthetic customer']);
  await db.query('INSERT INTO vehicles(id,shop_id) VALUES($1,$2)',[vehicle,a]);
  const legacy=randomUUID();await db.query("INSERT INTO parts_orders(id,shop_id,ro_id,part_name,status,quantity) VALUES($1,$2,$3,'Legacy','received',3)",[legacy,a,ro]);
  await ensureDelivery(db);await ensureDelivery(db);
  await t.test('migration preserves legacy received counts and is idempotent',async()=>{assert.equal((await db.query('SELECT received_quantity FROM parts_orders WHERE id=$1',[legacy])).rows[0].received_quantity,3);});
  const dbPath=require.resolve('../src/db');require.cache[dbPath]={id:dbPath,filename:dbPath,loaded:true,exports:{pool:db,dbGet:async(s,p)=>(await db.query(s,p)).rows[0],dbAll:async(s,p)=>(await db.query(s,p)).rows,dbRun:(s,p)=>db.query(s,p)}};
  for(const module of ['../src/middleware/auth','../src/routes/parts','../src/routes/tracking','../src/routes/portal'])delete require.cache[require.resolve(module)];
  // No customer messages or provider requests are needed for these lifecycle tests.
  for(const [name,exports] of [['notifications',{createNotification:async()=>{throw Error('unexpected notification')}}],['customerBilling',{createPaymentCheckoutLinkForRo:async()=>{},ensureTrackingToken:async()=>{}}],['mediaStorage',{discardUploadedMedia:async()=>{},persistUploadedFile:async()=>{}}]]) {const path=require.resolve('../src/services/'+name);require.cache[path]={id:path,filename:path,loaded:true,exports};}
  process.env.JWT_SECRET='delivery-test-only';const app=express();app.use(express.json());app.use('/parts',require('../src/routes/parts'));app.use('/tracking',require('../src/routes/tracking'));app.use('/api/portal',require('../src/routes/portal'));
  server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));const base=`http://127.0.0.1:${server.address().port}`;
  const authenticate=require('../src/middleware/auth'), sessions=new Map();
  for(const [role,shop] of [['admin',a],['customer',a],['admin',b]]) {
    const account={id:role==='admin'&&shop===a?user:randomUUID(),shop_id:shop,role,customer_id:role==='customer'?customer:null};
    await db.query('INSERT INTO users(id,shop_id,role,customer_id) VALUES($1,$2,$3,$4)',[account.id,shop,role,account.customer_id]);
    sessions.set(`${shop}:${role}`,await authenticate.issueSessionToken(account));
  }
  const token=(role='admin',shop=a)=>{assert.ok(sessions.has(`${shop}:${role}`));return sessions.get(`${shop}:${role}`);};
  const api=async(path,{method='GET',body,auth=token()}={})=>{const r=await fetch(base+path,{method,headers:{'Content-Type':'application/json',...(auth?{Authorization:`Bearer ${auth}`}:{})},body:body?JSON.stringify(body):undefined});return {status:r.status,data:await r.json()}};
  let part;
  await t.test('staff creation records supplier and history; customer cannot mutate',async()=>{
    assert.equal((await api(`/parts/ro/${ro}`,{method:'POST',body:{part_name:'Lamp'},auth:token('customer')})).status,403);
    assert.equal((await api('/tracking/poll-shop',{method:'POST',auth:token('customer')})).status,403);
    const res=await api(`/parts/ro/${ro}`,{method:'POST',body:{part_name:'Lamp',quantity:4,vendor:'PRIVATE',supplier_order_ref:'PRIVATE',unit_cost:100,notes:'PRIVATE',customer_note:'Waiting for lamp',expected_date:'2026-10-01',eta_source:'supplier',tracking_number:'1Z999AA10123456784'}});assert.equal(res.status,201);part=res.data;
    assert.equal((await api(`/parts/${part.id}/delivery-history`)).data.events.length,1);
  });
  await t.test('cross-shop reads and writes are denied',async()=>{
    for(const path of [`/parts/ro/${ro}`,`/parts/${part.id}/delivery-history`])assert.equal((await api(path,{auth:token('admin',b)})).status,404);
    assert.equal((await api(`/parts/${part.id}`,{method:'PUT',body:{vendor:'wrong'},auth:token('admin',b)})).status,404);
    await api(`/parts/${part.id}`,{method:'DELETE',auth:token('admin',b)});assert.ok((await api(`/parts/ro/${ro}`)).data.parts.some(p=>p.id===part.id));
  });
  await t.test('partial receipt and ETA updates persist with history; stale edits conflict',async()=>{
    const body={status:'partially_received',received_quantity:2,expected_date:'2026-10-03',eta_source:'supplier',delivery_revision:part.delivery_revision};
    const results=await Promise.all([api(`/parts/${part.id}/delivery`,{method:'PUT',body}),api(`/parts/${part.id}/delivery`,{method:'PUT',body})]);assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);part=results.find(r=>r.status===200).data;
    assert.equal(part.received_quantity,2);assert.equal(part.received_date,null);assert.equal((await api(`/parts/${part.id}/delivery-history`)).data.events.length,2);
  });
  await t.test('carrier delivered never receives units; old concurrent observation is discarded',async()=>{
    const captured={...part};await applyCarrier(db,captured,{tracking_status:'delivered',tracking_detail:'PRIVATE carrier address'});
    await applyCarrier(db,captured,{tracking_status:'in_transit',tracking_detail:'older observation'});
    part=(await db.query('SELECT * FROM parts_orders WHERE id=$1',[part.id])).rows[0];assert.equal(part.tracking_status,'delivered');assert.equal(part.status,'partially_received');assert.equal(part.received_quantity,2);
    const oldTracking={...part};part=await savePart(db,a,user,{tracking_number:'NEW'}, {id:part.id});await applyCarrier(db,oldTracking,{tracking_status:'delivered'});assert.equal((await db.query('SELECT tracking_status FROM parts_orders WHERE id=$1',[part.id])).rows[0].tracking_status,null);
  });
  await t.test('customer portal exposes safe parts and tenant-scoped tokens',async()=>{
    await db.query("INSERT INTO portal_tokens(id,token,ro_id,shop_id) VALUES('ok','safe-token',$1,$2),('wrong','wrong-shop',$1,$3)",[ro,a,b]);
    const result=await api('/api/portal/track/safe-token',{auth:null});assert.equal(result.status,200);assert.equal(result.data.parts_summary.waiting,true);assert.ok(!JSON.stringify(result.data.parts).includes('PRIVATE'));assert.equal(result.data.parts.find(p=>p.part_name==='Lamp').received_quantity,2);
    assert.equal((await api('/api/portal/track/wrong-shop',{auth:null})).status,404);
    const mine=await api('/api/portal/my-ros',{auth:token('customer')});assert.equal(mine.status,200);assert.ok(!JSON.stringify(mine.data).includes('PRIVATE'));
  });
  await t.test('explicit notification saves safely with consent suppression; duplicate event claims are atomic',async()=>{
    const {notifyPartUpdate}=require('../src/services/partsNotifications');
    const res=await api(`/parts/${part.id}/delivery`,{method:'PUT',body:{delivery_revision:part.delivery_revision,customer_note:'Date confirmation pending',notify_customer:true}});
    assert.equal(res.status,200);part=res.data;assert.equal(part.notification.status,'complete');assert.ok(part.notification.channels.every(c=>c.reason==='no_consent'));
    assert.equal((await db.query('SELECT COUNT(*)::int AS n FROM parts_delivery_notifications')).rows[0].n,1);
    const history=(await api(`/parts/${part.id}/delivery-history`)).data.events;assert.equal(history.find(e=>e.revision===part.delivery_revision).notification.status,'complete');
    const unchanged=await api(`/parts/${part.id}/delivery`,{method:'PUT',body:{delivery_revision:part.delivery_revision,customer_note:'Date confirmation pending',notify_customer:true}});assert.equal(unchanged.data.notification.reason,'no_customer_change');
    const privateEdit=await api(`/parts/${part.id}/delivery`,{method:'PUT',body:{delivery_revision:part.delivery_revision,notes:'PRIVATE supplier update',notify_customer:true}});part=privateEdit.data;assert.equal(part.notification.reason,'no_customer_change');
    assert.equal((await db.query('SELECT COUNT(*)::int AS n FROM parts_delivery_notifications')).rows[0].n,1);
    await db.query("UPDATE customers SET phone='+15555550101',email='synthetic@example.test',sms_consent=TRUE,sms_consent_at=NOW(),sms_consent_method='verbal',sms_consent_by=$3,email_consent=TRUE,preferred_contact_method='both' WHERE id=$1 AND shop_id=$2",[customer,a,user]);
    const prev=part.delivery_revision;part=await savePart(db,a,user,{customer_note:'New estimated date being checked',delivery_revision:prev},{id:part.id,requireRevision:true});
    let sends=0;const providers={sendSMS:async()=>{sends++;return {ok:true,sid:'SM0123456789abcdef0123456789abcdef'}},sendMail:async()=>{sends++;return {id:'01234567-89ab-cdef-0123-456789abcdef'}}};
    const results=await Promise.all([notifyPartUpdate(db,a,part,prev,providers),notifyPartUpdate(db,a,part,prev,providers)]);
    assert.equal(sends,2);assert.ok(results.some(r=>r.reason==='already_requested'));
    assert.equal((await notifyPartUpdate(db,b,part,prev,providers)).reason,'no_customer_change');assert.equal(sends,2);
    const invalid=await api(`/parts/${part.id}/delivery`,{method:'PUT',body:{delivery_revision:part.delivery_revision,notify_customer:'true'}});assert.equal(invalid.status,400);
  });
  await t.test('API and history exclude malformed provider references while the save succeeds',async()=>{
    const freshCustomer=randomUUID();
    await db.query("INSERT INTO customers(id,shop_id,phone,email,sms_consent,sms_consent_at,sms_consent_method,sms_consent_by,email_consent,preferred_contact_method) VALUES($1,$2,'+15555550102','fresh@example.test',TRUE,NOW(),'verbal',$3,TRUE,'both')",[freshCustomer,a,user]);
    await db.query('UPDATE repair_orders SET customer_id=$3 WHERE id=$1 AND shop_id=$2',[ro,a,freshCustomer]);
    const paths=['sms','mailer'].map(name=>require.resolve('../src/services/'+name));
    const cached=paths.map(path=>require.cache[path]);
    const exports=[{sendSMS:async()=>({ok:true,sid:{toString(){assert.fail('no coercion')}}})},{sendMail:async()=>({id:'SECRET'.repeat(1000)})}];
    paths.forEach((path,i)=>{require.cache[path]={id:path,filename:path,loaded:true,exports:exports[i]}});
    try {
      const result=await api(`/parts/${part.id}/delivery`,{method:'PUT',body:{delivery_revision:part.delivery_revision,customer_note:'Synthetic updated arrival',notify_customer:true}});
      assert.equal(result.status,200);part=result.data;
      assert.deepEqual(part.notification.channels,[{channel:'sms',status:'unknown',reason:'verify_before_retry'},{channel:'email',status:'unknown',reason:'verify_before_retry'}]);
      const stored=(await db.query('SELECT result FROM parts_delivery_notifications WHERE shop_id=$1 AND part_id=$2 AND revision=$3',[String(a),String(part.id),part.delivery_revision])).rows[0].result;
      const history=(await api(`/parts/${part.id}/delivery-history`)).data.events.find(e=>e.revision===part.delivery_revision).notification;
      assert.deepEqual(stored,part.notification);assert.deepEqual(history,stored);assert.ok(!JSON.stringify(history).includes('SECRET'));
    } finally {paths.forEach((path,i)=>{if(cached[i])require.cache[path]=cached[i];else delete require.cache[path]});}
  });
  await t.test('flagged and missing shop policy preserve notification history without provider calls',async()=>{
    const {notifyPartUpdate}=require('../src/services/partsNotifications');
    const snapshot=async()=>({
      notifications:(await db.query('SELECT * FROM parts_delivery_notifications ORDER BY shop_id,part_id,revision')).rows,
      cooldowns:(await db.query('SELECT * FROM parts_notification_cooldowns ORDER BY shop_id,customer_id,channel')).rows,
    });
    const before=await snapshot(),providers={sendSMS:()=>assert.fail('Policy denied SMS'),sendMail:()=>assert.fail('Policy denied email')};
    await db.query('UPDATE shops SET is_internal_test_shop=TRUE WHERE id=$1',[a]);
    try {
      assert.deepEqual(await notifyPartUpdate(db,a,part,part.delivery_revision-1,providers),
        {status:'suppressed',reason:'INTERNAL_TEST_SHOP',channels:[]});
      assert.deepEqual(await notifyPartUpdate(db,randomUUID(),part,part.delivery_revision-1,providers),
        {status:'suppressed',reason:'SHOP_POLICY_UNAVAILABLE',channels:[]});
      assert.deepEqual(await snapshot(),before);
    } finally {await db.query('UPDATE shops SET is_internal_test_shop=FALSE WHERE id=$1',[a]);}
  });
  await t.test('received and cancelled orders leave pending board; no inventory side effect',async()=>{
    assert.ok((await api('/parts/all-pending')).data.parts.some(p=>p.id===part.id));
    part=await savePart(db,a,user,{status:'received',received_quantity:4,delivery_revision:part.delivery_revision},{id:part.id,requireRevision:true});assert.ok(part.received_date);
    assert.ok(!(await api('/parts/all-pending')).data.parts.some(p=>p.id===part.id));
    const cancelled=await savePart(db,a,user,{part_name:'Cancelled',status:'cancelled'},{roId:ro});await applyCarrier(db,{...cancelled,tracking_number:null},{tracking_status:'delivered'});assert.equal((await db.query('SELECT status FROM parts_orders WHERE id=$1',[cancelled.id])).rows[0].status,'cancelled');
    assert.equal((await db.query("SELECT to_regclass('parts_inventory') AS table_name")).rows[0].table_name,null);
  });
});
