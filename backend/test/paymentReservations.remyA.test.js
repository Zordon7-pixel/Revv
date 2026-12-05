'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const roles = require('../src/middleware/roles');

// No dotenv, production database module, Stripe SDK or outbound transport is loaded.
function load(file, mocks) {
  const filename = path.resolve(__dirname, '../src', file), module = { exports: {} }, local = createRequire(filename);
  vm.runInThisContext(`(function(require,module,exports,__dirname){${fs.readFileSync(filename, 'utf8')}\n})`, { filename })(name => {
    if (Object.hasOwn(mocks, name)) return mocks[name];
    if (['express','uuid','crypto','node:crypto','jsonwebtoken'].includes(name)) return local(name);
    throw Error(`Unmocked dependency ${name}`);
  }, module, module.exports, path.dirname(filename));
  return module.exports;
}
function providers() {
  const objects = new Map(), calls = [], deliveries = [];
  const control = { configured: true, failCancel: false, pendingCancel: false };
  const retrieve = async id => { calls.push(['retrieve',id]); assert.ok(objects.has(id)); return {...objects.get(id)}; };
  const cancel = async id => {
    calls.push(['cancel',id]);
    if (control.failCancel) throw Error('SECRET PRIVATE PROVIDER DETAIL');
    const o=objects.get(id); assert.ok(o);
    if (!control.pendingCancel && o.status !== 'succeeded') o.status='canceled';
    return {...o};
  };
  const client = {
    paymentIntents: { retrieve, cancel },
    checkout: { sessions: {
      retrieve,
      create: async (args, opts) => {
        calls.push(['createCheckout',args,opts]);
        const o={id:`cs_${randomUUID()}`,status:'open',payment_status:'unpaid',amount_total:args.line_items[0].price_data.unit_amount,
          currency:'usd',metadata:args.metadata,payment_intent:null,url:'https://mock.invalid/pay',expires_at:Math.floor(Date.now()/1000)+86400};
        objects.set(o.id,o); return {...o};
      },
      expire: async id => {
        calls.push(['expire',id]);
        if(control.failCancel) throw Error('SECRET PRIVATE PROVIDER DETAIL');
        const o=objects.get(id); assert.ok(o);
        if(!control.pendingCancel && o.status==='open') o.status='expired';
        return {...o};
      },
    } },
  };
  return { objects, calls, deliveries, control, stripe: {
    getStripeClient: () => control.configured ? client : null,
    createPaymentIntent: async (amount,currency,metadata,key) => {
      calls.push(['createIntent',amount,key]);
      const o={id:`pi_${randomUUID()}`,status:'requires_payment_method',amount,currency,metadata,client_secret:'MOCK_SECRET'};
      objects.set(o.id,o);return {...o};
    },
    constructWebhookEvent: body => body,
  } };
}
function wire(db, p, auth = (_q,_s,next)=>next()) {
  const money=load('services/roMoney.js',{'../db':db});
  const policy=load('services/shopPolicy.js',{'../db':db});
  const notifications=load('services/notifications.js',{'../db':db});
  const reservations=load('services/paymentReservations.js',{'../db':db,'./shopPolicy':policy,'./roMoney':money,'./stripe':p.stripe,'./notifications':notifications});
  const billing=load('services/customerBilling.js',{'../db':db,'./stripe':p.stripe,'./roMoney':money,
    './shopPolicy':policy,'./paymentReservations':reservations,'./mailer':{sendMail:async()=>{}},'./emailTemplates':{}});
  const shared={'../db':db,'../middleware/auth':auth,'../middleware/roles':roles,
    '../services/shopPolicy':policy,'../services/paymentReservations':reservations,'../services/roMoney':money,'../services/customerBilling':billing};
  const payments=load('routes/payments.js',{...shared,'../services/stripe':p.stripe,
    '../services/customerBilling':{...billing,sendClosedPaidInvoiceEmail:async args=>{
      try {return await billing.sendClosedPaidInvoiceEmail(args);} finally {p.control.afterInvoice?.();}
    }},
    '../services/notifications':{createNotification:async(...args)=>p.deliveries.push(['notification',...args])},
    '../services/mailer':{sendMail:async(...args)=>p.deliveries.push(['mail',...args])},
    '../services/emailTemplates':{paymentConfirmationEmail:()=>({subject:'Synthetic payment',html:'Synthetic payment'})}});
  const mocks={...shared, '../middleware/roLimitGuard':(_q,_s,next)=>next(),
    'express-rate-limit':()=> (_q,_s,next)=>next(), './insuranceOcr':{insuranceOcrLimiter:(_q,_s,next)=>next()},
    '../services/panelEstimatorApproval':{panelPublicHandler:()=> (_q,_s,next)=>next(),publicRequestError:()=> (_q,_s,next)=>next(),noStore:(_q,_s,next)=>next()},
    '../services/profit':load('services/profit.js',{'../db':db,'./shopPolicy':policy,'./panelEstimator':{}}), '../services/roMoney':money,
    '../services/panelEstimatorEconomics':{selectedEconomics:async()=>new Map(),redactSelectedRO:r=>r},
    '../services/sms':{isConfiguredForShop:async()=>false},
    '../services/mailer':{sendMail:async()=>{}},'../services/emailTemplates':{statusChangeEmail:()=>({subject:'Status',html:'Status'})},
    '../services/ownerActivity':{recordOwnerActivity:()=>{}},
    '../services/notifications':{createNotification:async()=>{}},
  };
  for(const name of ['customerConsent','deliveryFees','quickbooks','customerOptInConfirmation']) mocks[`../services/${name}`]={};
  return {payments,ros:load('routes/ros.js',mocks),reservations,billing,money};
}
async function invoke(router, route, body={}, role='owner', shop='shop') {
  const layer=router.stack.find(l=>l.route?.path===route);
  const req={body,params:{id:'ro',roId:'ro'},headers:{'stripe-signature':'mock'},user:{id:'actor',role,shop_id:shop}};
  const res={statusCode:200,headers:{},set(key,value){this.headers[key]=value;return this;},status(n){this.statusCode=n;return this;},json(body){this.body=body;return this;}};
  const pending=[];let i=0;
  const next=()=>{const result=layer.route.stack[i++]?.handle(req,res,next);if(result?.then)pending.push(result);};
  next();await Promise.all(pending);return res;
}
function memoryFixture() {
  const state={shops:[{id:'shop',is_internal_test_shop:false},{id:'other',is_internal_test_shop:false}],ro:{id:'ro',shop_id:'shop',ro_number:'TEST',status:'ready',payment_status:'unpaid',amount_paid_cents:0},attempts:[],ledger:[],audit:[],investigations:[],notifications:[]};
  const queries=[];
  const query=async(sql,a=[])=> {
    queries.push(sql);let rows=[];
    if (/SELECT id::text AS id, is_internal_test_shop FROM shops/.test(sql)) rows=state.shops.filter(r=>r.id===a[0]);
    else if (/SELECT id::text AS id, shop_id::text AS shop_id FROM repair_orders/.test(sql)) rows=state.ro.id===a[0] && state.ro.shop_id===a[1]?[state.ro]:[];
    else if (/SELECT \* FROM repair_orders/.test(sql)) rows=a[1] && a[1]!=='shop'?[]:[state.ro];
    else if (/SELECT \* FROM ro_payment_attempts/.test(sql)) {
      rows=state.attempts.filter(r=> /WHERE id =/.test(sql)?r.id===a[0]:/WHERE shop_id =/.test(sql)?
        (r.stripe_payment_intent_id===a[2] || r.stripe_checkout_session_id===a[3]):true);
      rows=rows.map(r=>({...r}));
    } else if (/SELECT \* FROM ro_payments/.test(sql)) rows=state.ledger.filter(r=>/WHERE stripe_payment_intent_id/.test(sql)?r.stripe_payment_intent_id===a[0]:true);
    else if (/SUM\(amount_cents\)/.test(sql)) rows=[{paid_cents:state.ledger.filter(r=>r.status==='succeeded').reduce((n,r)=>n+r.amount_cents,0)}];
    else if (/to_regclass/.test(sql)) rows=[{revisions:null,pointer:false}];
    else if (/FROM estimate_line_items/.test(sql)) rows=[{subtotal:100,taxable_subtotal:0,line_count:1}];
    else if (/COALESCE\(tax_rate/.test(sql)) rows=[{tax_rate:0}];
    else if (/INSERT INTO ro_payment_attempts/.test(sql)) state.attempts.push({id:a[0],shop_id:a[1],ro_id:a[2],idempotency_key:a[3],amount_cents:a[4],kind:a[5],status:'reserved',created_at:new Date()});
    else if (/UPDATE ro_payment_attempts SET status/.test(sql)) {
      const r=state.attempts.find(r=>r.id===a[1]); if(!['settled','released'].includes(r.status))r.status=a[0];
    } else if (/UPDATE ro_payment_attempts SET/.test(sql)) {
      const r=state.attempts.find(r=>r.id===a[3]);r.stripe_payment_intent_id ||= a[0];r.stripe_checkout_session_id ||= a[1];
      if(!['settled','released'].includes(r.status))r.status=a[2];
    } else if (/INSERT INTO ro_payment_attempt_audit/.test(sql)) state.audit.push({id:a[0],shop_id:a[1],ro_id:a[2],attempt_id:a[3],actor_id:a[4],action:a[5],prior_state:a[6],outcome:a[7],created_at:new Date()});
    else if (/INSERT INTO ro_payment_investigations/.test(sql)) {
      if(!state.investigations.some(r=>r.shop_id===a[1] && r.attempt_id===a[3])) {
        const row={id:a[0],shop_id:a[1],ro_id:a[2],attempt_id:a[3],event_type:a[4]};state.investigations.push(row);rows=[row];
      }
    }
    else if (/SELECT id FROM users/.test(sql)) rows=[{id:'actor'},{id:'admin'}];
    else if (/INSERT INTO notifications/.test(sql)) state.notifications.push({id:a[0],shop_id:a[1],user_id:a[2],title:a[3],body:a[4],ro_id:a[5]});
    else if (/INSERT INTO ro_payments/.test(sql)) state.ledger.push({id:a[0],shop_id:a[1],ro_id:a[2],stripe_payment_intent_id:a[3],amount_cents:a[4],currency:'usd',status:'succeeded'});
    else if (/UPDATE ro_payments SET status = 'succeeded'/.test(sql)) state.ledger.find(r=>r.id===a[1]).status='succeeded';
    else if (/UPDATE ro_payments SET status = 'failed'/.test(sql)) {const r=state.ledger.find(r=>r.id===a[0]);if(r.status!=='succeeded')r.status='failed';}
    else if (/UPDATE repair_orders SET payment_status/.test(sql)) Object.assign(state.ro,{payment_status:a[0],amount_paid_cents:a[6],payment_received:a[2]});
    else if (/UPDATE repair_orders\s+SET payment_received/.test(sql)) Object.assign(state.ro,{payment_status:'paid',amount_paid_cents:a[3],payment_received:1});
    return {rows,rowCount:rows.length};
  };
  const db={pool:{connect:async()=>({query,release(){}})},dbGet:async(sql,a)=>/row_to_json|quickbooks|invoice_emailed/.test(sql)?null:/portal_tokens/.test(sql)?{token:'mock'}:(await query(sql,a)).rows[0],dbAll:async(sql,a)=>(await query(sql,a)).rows,dbRun:query};
  const p=providers();return {...wire(db,p),...p,state,queries,db};
}
const reserveIntent=f=>invoke(f.payments,'/intent',{ro_id:'ro'});
const cash=f=>invoke(f.ros,'/:id/mark-paid',{payment_method:'cash'});
const webhook=(f,type,o)=>f.reservations.settlePaymentEvent({type,data:{object:{...o}}});
const held=f=>f.state.attempts.filter(a=>!['settled','released'].includes(a.status)).reduce((n,a)=>n+Number(a.amount_cents),0);

for (const [label, status, context, createsLink] of [
  ['unpaid delivery', 'delivery', {}, true],
  ['paid delivery', 'delivery', {payment_status:'paid'}, false],
  ['succeeded delivery', 'delivery', {payment_status:'succeeded'}, false],
  ['email consent withheld', 'delivery', {customer_email_consent:false}, false],
  ['shop email disabled', 'delivery', {email_notifications_enabled:false}, false],
  ['no tenant customer email', 'delivery', {customer_email:null}, false],
  ['repair is not ready for pickup', 'repair', {}, false],
]) test(`status email contract: ${label}`,async()=>{
  const f=memoryFixture(),dbGet=f.db.dbGet;
  f.db.dbGet=async(sql,a)=>/SELECT ro\.ro_number, ro\.payment_status/.test(sql)
    ? {ro_number:'TEST',payment_status:'unpaid',customer_email:'local@example.invalid',customer_name:'Local',
      customer_email_consent:true,email_notifications_enabled:true,...context}
    : dbGet(sql,a);
  f.ros=wire(f.db,f).ros;
  const response=await invoke(f.ros,'/:id/status',{status});
  assert.equal(response.statusCode,200,JSON.stringify(response.body));
  // All adapters are in-memory promises; let the real queued email callback finish.
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.calls.filter(c=>c[0]==='createCheckout').length,createsLink?1:0);
  assert.equal(f.state.attempts.length,createsLink?1:0);
  if(createsLink) {
    assert.equal(f.state.attempts[0].status,'open');assert.equal(held(f),10000);
    assert.equal((await cash(f)).statusCode,200);assert.equal(held(f),0);
    assert.equal(f.state.attempts[0].status,'released');assert.equal(f.state.audit[0].action,'mark_paid');
  }
});
test('status route rejects the unsupported ready alias before writing or creating Checkout',async()=>{
  const f=memoryFixture(),response=await invoke(f.ros,'/:id/status',{status:'ready'});
  assert.equal(response.statusCode,400);assert.deepEqual(response.body,{error:'Invalid status'});
  assert.equal(f.queries.length,0);assert.equal(f.calls.length,0);
});

for(const kind of ['intent','checkout']) test(`${kind}: missing Stripe configuration creates no reservation`,async()=>{
  const f=memoryFixture();f.control.configured=false;
  const result=kind==='intent'?await reserveIntent(f):await f.billing.createPaymentCheckoutLinkForRo({roId:'ro',shopId:'shop'});
  assert.equal(kind==='intent'?result.statusCode:result.ok,kind==='intent'?503:false);
  assert.equal(f.state.attempts.length,0);assert.equal(f.calls.length,0);
});
for(const type of ['payment_intent.payment_failed','payment_intent.canceled','checkout.session.expired']) test(`${type}: release only terminal objects, retain history, fresh retry identity`,async()=>{
  const f=memoryFixture(), checkout=type.startsWith('checkout');
  if(checkout) await f.billing.createPaymentCheckoutLinkForRo({roId:'ro',shopId:'shop'});else await reserveIntent(f);
  const a=f.state.attempts[0],o=f.objects.get(checkout?a.stripe_checkout_session_id:a.stripe_payment_intent_id);
  if(type.endsWith('.expired'))o.status='expired';if(type.endsWith('.canceled'))o.status='canceled';
  await webhook(f,type,o);await webhook(f,type,o);
  assert.equal(held(f),0);assert.equal(a.status,'released');assert.equal(f.state.audit.length,1);
  assert.ok(['canceled','expired'].includes(o.status));
  const retry=await reserveIntent(f);assert.equal(retry.statusCode,200);assert.equal(held(f),10000);
  assert.equal(f.state.attempts.length,2);assert.notEqual(f.state.attempts[1].idempotency_key,a.idempotency_key);
  await webhook(f,type,o);assert.equal(a.status,'released');assert.equal(held(f),10000);
});
for(const type of ['payment_intent.payment_failed','checkout.session.async_payment_failed']) {
  for(const lookup of ['metadata','provider']) test(`Checkout ${type}, ${lookup} lookup: decline holds capacity and same-session retry settles once`,async()=>{
    const f=memoryFixture();await f.billing.createPaymentCheckoutLinkForRo({roId:'ro',shopId:'shop'});
    const a=f.state.attempts[0],session=f.objects.get(a.stripe_checkout_session_id);
    const intent={id:'pi_checkout_retry',amount:10000,currency:'usd',status:'requires_payment_method',metadata:{...session.metadata}};
    session.payment_intent=intent.id;f.objects.set(intent.id,intent);
    if(lookup==='provider') {
      // A prior unpaid completion binds the intent; subsequent legacy events may
      // identify it by provider ID without the attempt metadata.
      await webhook(f,'checkout.session.completed',session);
      delete intent.metadata.paymentAttemptId;delete session.metadata.paymentAttemptId;
    }
    const failure=structuredClone(type.startsWith('checkout')?session:intent);
    const beforeCalls=f.calls.length;
    for(let i=0;i<2;i++)await webhook(f,type,failure);
    assert.equal(f.calls.length,beforeCalls,'failure must not call provider reconciliation');
    assert.equal(session.status,'open');assert.equal(intent.status,'requires_payment_method');
    assert.equal(a.status,'open');assert.equal(a.stripe_payment_intent_id,intent.id);
    assert.equal(a.stripe_checkout_session_id,session.id);assert.equal(held(f),10000);
    const balance=await f.reservations.withLockedRo('ro','shop',(client,ro)=>f.reservations.getPaymentBalance(client,ro));
    assert.equal(balance.occupiedCents,10000);assert.equal(balance.availableCents,0);
    assert.equal((await reserveIntent(f)).statusCode,409);assert.equal(f.state.attempts.length,1);
    assert.equal(f.state.audit.length,0);assert.equal(f.state.ledger.length,0);
    intent.status='succeeded';intent.amount_received=10000;session.status='complete';session.payment_status='paid';
    for(const event of ['checkout.session.completed','payment_intent.succeeded','checkout.session.async_payment_succeeded']) {
      await webhook(f,event,event.startsWith('checkout')?session:intent);
    }
    await webhook(f,type,failure);
    assert.equal(f.calls.length,beforeCalls);assert.equal(held(f),0);assert.equal(a.status,'settled');
    assert.equal(f.state.attempts.length,1);assert.equal(f.state.ledger.length,1);
    assert.equal(f.state.ledger[0].status,'succeeded');assert.equal(f.state.ro.amount_paid_cents,10000);
  });
}
test('untracked Checkout async failure stays held and open for subsequent success',async()=>{
  const f=memoryFixture(),s={id:'cs_legacy_retry',amount_total:10000,currency:'usd',status:'open',payment_status:'unpaid',
    payment_intent:null,metadata:{roId:'ro',shopId:'shop'}};
  await webhook(f,'checkout.session.async_payment_failed',s);
  assert.equal(f.calls.length,0);assert.equal(held(f),10000);assert.equal(f.state.attempts[0].kind,'checkout');
  s.payment_intent='pi_legacy_retry';s.status='complete';s.payment_status='paid';
  await webhook(f,'checkout.session.completed',s);await webhook(f,'checkout.session.completed',s);
  assert.equal(held(f),0);assert.equal(f.state.ledger.length,1);assert.equal(f.state.ro.amount_paid_cents,10000);
});
for(const kind of ['intent','checkout']) test(`${kind}: 24h lazy expiry confirms cancellation under shared lock`,async()=>{
  const f=memoryFixture();if(kind==='intent')await reserveIntent(f);else await f.billing.createPaymentCheckoutLinkForRo({roId:'ro',shopId:'shop'});
  assert.equal((await reserveIntent(f)).statusCode,409);assert.equal(f.calls.some(c=>['cancel','expire'].includes(c[0])),false);
  f.state.attempts[0].created_at=new Date(Date.now()-86400001);
  assert.equal((await reserveIntent(f)).statusCode,200);assert.equal(f.state.attempts[0].status,'released');assert.equal(held(f),10000);
  assert.equal(f.state.audit[0].action,'expiry');
});
test('old unidentified creation stays protected; late provider binding can reconcile',async()=>{
  const f=memoryFixture(),a=await f.reservations.reservePayment({roId:'ro',shopId:'shop',kind:'intent'});
  f.state.attempts[0].created_at=new Date(0);
  assert.equal((await reserveIntent(f)).statusCode,409);assert.equal(held(f),10000);assert.equal(f.state.attempts[0].status,'unknown');
  const o=await f.stripe.createPaymentIntent(10000,'usd',f.reservations.metadataFor(a),a.idempotencyKey);
  await f.reservations.recordProviderResult(a,o);
  assert.equal((await cash(f)).statusCode,200);assert.equal(held(f),0);
});
for(const initial of ['retryable','unknown']) test(`old ${initial} card: cancel before reallocating, no old secret reuse`,async()=>{
  const f=memoryFixture();await reserveIntent(f);const a=f.state.attempts[0];a.status=initial;
  const id=a.stripe_payment_intent_id;assert.equal((await reserveIntent(f)).statusCode,200);
  assert.equal(f.objects.get(id).status,'canceled');assert.equal(a.status,'released');assert.equal(f.state.attempts.length,2);
  assert.ok(f.calls.findIndex(c=>c[0]==='cancel')<f.calls.findLastIndex(c=>c[0]==='createIntent'));
});
for(const kind of ['intent','checkout']) test(`${kind}: cash cancels/expires and audits without deleting attempts`,async()=>{
  const f=memoryFixture();if(kind==='intent')await reserveIntent(f);else await f.billing.createPaymentCheckoutLinkForRo({roId:'ro',shopId:'shop'});
  assert.equal((await cash(f)).statusCode,200);assert.equal(held(f),0);assert.equal(f.state.ro.amount_paid_cents,10000);
  assert.equal(f.state.attempts.length,1);assert.equal(f.state.audit[0].actor_id,'actor');assert.equal(f.state.audit[0].prior_state,'open');
  assert.equal(f.state.audit[0].outcome,'released');assert.equal(f.state.audit[0].action,'mark_paid');
});
for(const uncertain of ['error','pending']) test(`cash cancel ${uncertain}: durable uncertainty and safe retry`,async()=>{
  const f=memoryFixture();await reserveIntent(f);f.control[uncertain==='error'?'failCancel':'pendingCancel']=true;
  assert.equal((await cash(f)).statusCode,409);assert.equal(f.state.ro.amount_paid_cents,0);assert.equal(held(f),10000);
  assert.equal(f.queries.at(-1),'COMMIT');assert.equal(f.state.attempts[0].status,'unknown');assert.equal(f.state.audit[0].outcome,'unknown');
  assert.equal((await reserveIntent(f)).statusCode,409);assert.equal(f.state.attempts.length,1);
  f.control.failCancel=false;f.control.pendingCancel=false;
  assert.equal((await cash(f)).statusCode,200);assert.equal(held(f),0);assert.equal(f.state.audit.at(-1).outcome,'released');
  assert.doesNotMatch(JSON.stringify(f.state.audit),/SECRET|PRIVATE|client_secret|email/);
});
test('failed webhook with uncertain cancellation retains capacity until canceled webhook',async()=>{
  const f=memoryFixture();await reserveIntent(f);const o=f.objects.get(f.state.attempts[0].stripe_payment_intent_id);
  f.control.failCancel=true;await webhook(f,'payment_intent.payment_failed',o);
  assert.equal(held(f),10000);assert.equal(f.state.attempts[0].status,'unknown');
  o.status='canceled';await webhook(f,'payment_intent.canceled',o);assert.equal(held(f),0);
});
test('completed unpaid checkout with processing intent remains held on failed cancellation',async()=>{
  const f=memoryFixture();await f.billing.createPaymentCheckoutLinkForRo({roId:'ro',shopId:'shop'});
  const s=f.objects.get(f.state.attempts[0].stripe_checkout_session_id);
  s.status='complete';s.payment_intent='pi_processing';
  f.objects.set(s.payment_intent,{id:s.payment_intent,amount:10000,currency:'usd',status:'processing'});f.control.pendingCancel=true;
  await webhook(f,'checkout.session.completed',s);assert.equal(held(f),10000);
  assert.equal((await cash(f)).statusCode,409);assert.equal(f.state.ro.amount_paid_cents,0);
});
test('expired Checkout also cancels its attached retryable intent',async()=>{
  const f=memoryFixture();await f.billing.createPaymentCheckoutLinkForRo({roId:'ro',shopId:'shop'});
  const s=f.objects.get(f.state.attempts[0].stripe_checkout_session_id);s.status='expired';s.payment_intent='pi_attached';
  f.objects.set(s.payment_intent,{id:s.payment_intent,amount:10000,currency:'usd',status:'requires_payment_method'});
  await webhook(f,'checkout.session.expired',s);assert.equal(held(f),0);assert.equal(f.objects.get(s.payment_intent).status,'canceled');
});
test('provider settled before webhook: reconcile ledger exactly once; cash cannot duplicate it',async()=>{
  const f=memoryFixture();await reserveIntent(f);const o=f.objects.get(f.state.attempts[0].stripe_payment_intent_id);
  o.status='succeeded';o.amount_received=10000;
  assert.equal((await cash(f)).statusCode,400);assert.equal(held(f),0);assert.equal(f.state.ro.amount_paid_cents,10000);assert.equal(f.state.ledger.length,1);
  await webhook(f,'payment_intent.succeeded',o);await webhook(f,'payment_intent.payment_failed',o);
  assert.equal(f.state.ledger.length,1);assert.equal(f.state.ro.amount_paid_cents,10000);assert.equal(f.state.attempts[0].status,'settled');
});
for(const role of ['owner','admin','assistant','superadmin','technician','staff','customer']) test(`staff reconcile exact role ${role}; body cannot override`,async()=>{
  const f=memoryFixture();await reserveIntent(f);const result=await invoke(f.payments,'/reconcile/:roId',{role:'owner',shop_id:'shop'},role);
  const allowed=['owner','admin'].includes(role);assert.equal(result.statusCode,allowed?200:403);
  assert.equal(f.state.audit.length,allowed?1:0);assert.equal(held(f),allowed?0:10000);
});
test('staff reconcile wrong tenant causes no provider calls or audit',async()=>{
  const f=memoryFixture();await reserveIntent(f);const before=f.calls.length;
  assert.equal((await invoke(f.payments,'/reconcile/:roId',{shop_id:'shop'},'owner','other')).statusCode,404);
  assert.equal(f.calls.length,before);assert.equal(f.state.audit.length,0);
});
test('staff cancellation failure commits audit then retry succeeds with prior state',async()=>{
  const f=memoryFixture();await reserveIntent(f);f.control.failCancel=true;
  assert.equal((await invoke(f.payments,'/reconcile/:roId')).statusCode,409);assert.equal(f.queries.at(-1),'COMMIT');
  f.control.failCancel=false;assert.equal((await invoke(f.payments,'/reconcile/:roId')).statusCode,200);
  assert.deepEqual(f.state.audit.map(a=>[a.prior_state,a.outcome]),[['open','unknown'],['unknown','released']]);
});

for (const kind of ['intent','checkout']) test(`${kind}: aged but cancellation-uncertain provider keeps capacity`,async()=>{
  const f=memoryFixture();if(kind==='intent')await reserveIntent(f);else await f.billing.createPaymentCheckoutLinkForRo({roId:'ro',shopId:'shop'});
  f.state.attempts[0].created_at=new Date(0);f.control.failCancel=true;
  assert.equal((await reserveIntent(f)).statusCode,409);assert.equal(held(f),10000);assert.equal(f.state.attempts.length,1);
  assert.equal(f.state.audit[0].action,'expiry');assert.equal(f.state.audit[0].outcome,'unknown');assert.equal(f.queries.at(-1),'COMMIT');
});
test('legacy failed ledger acquires a retained attempt and releases only after confirmed cancellation',async()=>{
  const f=memoryFixture();f.state.ledger.push({id:'old',shop_id:'shop',ro_id:'ro',stripe_payment_intent_id:'pi_old',amount_cents:10000,status:'failed'});
  f.objects.set('pi_old',{id:'pi_old',amount:10000,currency:'usd',status:'requires_payment_method'});
  assert.equal((await cash(f)).statusCode,200);assert.equal(f.state.ledger.length,1);assert.equal(f.state.ledger[0].status,'failed');
  assert.equal(f.state.attempts.length,1);assert.equal(f.state.attempts[0].status,'released');assert.equal(f.objects.get('pi_old').status,'canceled');
});
test('untracked failed webhook persists valid prior state and a terminal release',async()=>{
  const f=memoryFixture(),o={id:'pi_old',amount:10000,currency:'usd',status:'requires_payment_method',metadata:{roId:'ro',shopId:'shop'}};
  f.objects.set(o.id,o);await webhook(f,'payment_intent.payment_failed',o);
  assert.equal(f.state.attempts.length,1);assert.equal(held(f),0);assert.equal(f.state.audit[0].prior_state,'reserved');
});
test('mixed partial attempts reconcile settled card plus cash remainder without double counting',async()=>{
  const f=memoryFixture();const a=await invoke(f.payments,'/intent',{ro_id:'ro',amount:3000,allow_partial:true});
  const o=f.objects.get(a.body.paymentIntentId);o.status='succeeded';o.amount_received=3000;
  // Separate open Checkout holds the other 7000 until cash reconciliation.
  await f.billing.createPaymentCheckoutLinkForRo({roId:'ro',shopId:'shop'});
  assert.equal((await cash(f)).statusCode,200);assert.equal(held(f),0);assert.equal(f.state.ro.amount_paid_cents,10000);
  assert.equal(f.state.ledger.length,1);assert.equal(f.state.ledger[0].amount_cents,3000);
  await webhook(f,'payment_intent.succeeded',o);assert.equal(f.state.ro.amount_paid_cents,10000);
});
test('provider identity or amount mismatch never releases or leaks details',async()=>{
  for(const bad of [{id:'pi_wrong'},{amount:9999},{currency:'eur'}]) {
    const f=memoryFixture();await reserveIntent(f);Object.assign(f.objects.get(f.state.attempts[0].stripe_payment_intent_id),bad);
    assert.equal((await cash(f)).statusCode,409);assert.equal(held(f),10000);assert.equal(f.state.audit[0].outcome,'unknown');
    assert.equal(f.calls.some(c=>c[0]==='cancel'),false);
  }
});
test('creation response after confirmed release cannot hand out an old client secret',async()=>{
  const f=memoryFixture(),a=await f.reservations.reservePayment({roId:'ro',shopId:'shop',kind:'intent'});
  const o=await f.stripe.createPaymentIntent(10000,'usd',f.reservations.metadataFor(a),a.idempotencyKey);
  f.objects.get(o.id).status='canceled';await webhook(f,'payment_intent.canceled',f.objects.get(o.id));
  assert.equal(held(f),0);await assert.rejects(f.reservations.recordProviderResult(a,o),e=>e.status===409);
});
test('staff cannot claim unidentified historical pointers or pending state reconciled',async()=>{
  for(const state of [{stripe_payment_intent_id:'pi_missing'},{payment_status:'pending'}]) {
    const f=memoryFixture();Object.assign(f.state.ro,state);
    assert.equal((await invoke(f.payments,'/reconcile/:roId')).statusCode,409);
    assert.equal((await cash(f)).statusCode,409);
  }
});

test('status refresh is tenant-scoped, read-only, uncached and reports authoritative collection capacity', async () => {
  const f=memoryFixture();
  let r=await invoke(f.payments,'/ro/:roId');
  assert.equal(r.statusCode,200);assert.equal(r.headers['Cache-Control'],'no-store');
  assert.deepEqual(r.body.collectionBalance,{remainingCents:10000,canCollect:true});
  await reserveIntent(f);
  const calls=f.calls.length;
  r=await invoke(f.payments,'/ro/:roId');
  assert.deepEqual(r.body.collectionBalance,{remainingCents:10000,canCollect:false});
  assert.equal(f.calls.length,calls);assert.equal(f.state.audit.length,0);
  assert.equal((await invoke(f.payments,'/ro/:roId',{},'owner','other')).statusCode,404);
  assert.equal((await invoke(f.payments,'/reconcile/:roId')).statusCode,200);
  r=await invoke(f.payments,'/ro/:roId');
  assert.deepEqual(r.body.collectionBalance,{remainingCents:10000,canCollect:true});
  assert.equal((await cash(f)).statusCode,200);
  r=await invoke(f.payments,'/ro/:roId');
  assert.equal(r.body.paymentStatus,'paid');assert.deepEqual(r.body.collectionBalance,{remainingCents:0,canCollect:false});
});
test('status refresh refuses inconsistent paid status and sanitizes unexpected storage errors', async () => {
  const f=memoryFixture();f.state.ro.payment_status='paid';
  assert.equal((await invoke(f.payments,'/ro/:roId')).statusCode,409);
  f.db.pool.connect=async()=>{throw Error('SECRET provider pi_private');};
  const r=await invoke(f.payments,'/ro/:roId');
  assert.equal(r.statusCode,500);assert.deepEqual(r.body,{error:'Could not load payments'});
});

for (const [status, paid, remaining, canCollect] of [
  ['partial', 2500, 7500, true], ['paid', 10000, 0, false], ['succeeded', 10000, 0, false],
  ['unknown', 2500, 7500, false],
]) test(`status refresh ${status} preserves money and only advertises verified collection`, async () => {
  const f=memoryFixture();
  Object.assign(f.state.ro,{payment_status:status,amount_paid_cents:paid});
  const before=JSON.stringify(f.state);
  const r=await invoke(f.payments,'/ro/:roId');
  assert.equal(r.statusCode,200);assert.equal(r.body.paymentStatus,status);
  assert.deepEqual(r.body.collectionBalance,{remainingCents:remaining,canCollect});
  assert.equal(JSON.stringify(f.state),before);assert.equal(f.calls.length,0);
  assert.ok(f.queries.includes('BEGIN ISOLATION LEVEL READ COMMITTED'));
  assert.match(f.queries.find(sql=>sql.includes('FOR UPDATE')), /id = \$1 AND shop_id = \$2 FOR UPDATE/);
  assert.equal(f.queries.at(-2),'COMMIT');
  assert.equal(f.queries.at(-1),'SELECT id::text AS id, is_internal_test_shop FROM shops WHERE id::text = $1');
});

test('status refresh keeps unknown attempts held and unidentified pending state fails closed', async () => {
  const f=memoryFixture();await reserveIntent(f);
  f.state.attempts[0].status='unknown';
  let r=await invoke(f.payments,'/ro/:roId');
  assert.equal(r.statusCode,200);
  assert.deepEqual(r.body.collectionBalance,{remainingCents:10000,canCollect:false});
  assert.equal(held(f),10000);
  const unidentified=memoryFixture();unidentified.state.ro.payment_status='pending';
  r=await invoke(unidentified.payments,'/ro/:roId');
  assert.equal(r.statusCode,409);assert.deepEqual(r.body,{error:'Could not load payments'});
  assert.equal(unidentified.calls.length,0);
});

const TEST_DATABASE='postgresql://revv_panel@127.0.0.1:55459/revv_panel_test';
test('late success commits one investigation and in-app alerts before deliberate refusal; repeats preserve every financial fact',async()=>{
  const f=memoryFixture();await reserveIntent(f);
  assert.equal((await invoke(f.payments,'/reconcile/:roId')).statusCode,200);
  const a=f.state.attempts[0],o={...f.objects.get(a.stripe_payment_intent_id),status:'succeeded',amount_received:10000};
  const before=structuredClone({ro:f.state.ro,attempts:f.state.attempts,ledger:f.state.ledger,audit:f.state.audit});
  const calls=f.calls.length;
  for(let i=0;i<3;i++) {
    await assert.rejects(webhook(f,'payment_intent.succeeded',o),e=>e instanceof f.reservations.PaymentError && e.status===409);
    assert.equal(f.queries.at(-1),'COMMIT');
  }
  assert.equal(f.state.investigations.length,1);assert.equal(f.state.notifications.length,2);
  assert.equal(f.state.investigations[0].attempt_id,a.id);
  assert.deepEqual({ro:f.state.ro,attempts:f.state.attempts,ledger:f.state.ledger,audit:f.state.audit},before);
  assert.equal(f.calls.length,calls);assert.equal(held(f),0);
  assert.ok(f.queries.findIndex(q=>q.includes('INSERT INTO ro_payment_investigations'))<f.queries.findIndex(q=>q.includes('INSERT INTO notifications')));
});
for(const bad of [{id:'pi_wrong'},{amount:9999},{amount_received:9999},{currency:'eur'}]) test(`released mismatch ${JSON.stringify(bad)} refuses before investigation`,async()=>{
  const f=memoryFixture();await reserveIntent(f);await invoke(f.payments,'/reconcile/:roId');
  const o={...f.objects.get(f.state.attempts[0].stripe_payment_intent_id),status:'succeeded',amount_received:10000,...bad};
  const queryCount=f.queries.length;
  await assert.rejects(webhook(f,'payment_intent.succeeded',o),e=>e.status===409);
  const queries=f.queries.slice(queryCount);
  if(queries.length)assert.equal(queries.at(-1),'ROLLBACK');
  assert.equal(f.state.investigations.length,0);assert.equal(f.state.notifications.length,0);
});
test('notification SQL failure is thrown and rolls back instead of committing the expected refusal',async()=>{
  const f=memoryFixture();await reserveIntent(f);await invoke(f.payments,'/reconcile/:roId');
  const connect=f.db.pool.connect;
  f.db.pool.connect=async()=>{const client=await connect();return {...client,query:async(sql,args)=>{
    if(sql.includes('INSERT INTO notifications'))throw Error('synthetic notification failure');
    return client.query(sql,args);
  }};};
  const o={...f.objects.get(f.state.attempts[0].stripe_payment_intent_id),status:'succeeded',amount_received:10000};
  await assert.rejects(webhook(f,'payment_intent.succeeded',o),/synthetic notification failure/);
  assert.equal(f.queries.at(-1),'ROLLBACK'); // Real rollback atomicity is covered by the PG suite.
});
test('real PostgreSQL mounted ready -> auto link -> cash, audit/tenant/concurrency witnesses', {timeout:60000}, async t=>{
  assert.equal(process.env.PANEL_ESTIMATOR_TEST_DATABASE_URL,TEST_DATABASE,'Dedicated loopback test DB only');
  const {Pool}=require('pg'),express=require('express'),jwt=require('jsonwebtoken');
  const config={host:'127.0.0.1',port:55459,user:'revv_panel',database:'revv_panel_test',password:async()=>'',ssl:false,connectionTimeoutMillis:2000,statement_timeout:7000};
  const admin=new Pool(config),previousSecret=process.env.JWT_SECRET;
  process.env.JWT_SECRET='synthetic-remy-phase-a-jwt-secret';
  try {
    for(const type of ['TEXT','UUID']) await t.test(type,async t=>{
      const schema=`remy_a_${randomUUID().replaceAll('-','')}`;let raw,server,created=false;
      try {
        await admin.query(`CREATE SCHEMA ${schema}`);created=true;
        raw=new Pool({...config,options:`-c search_path=${schema}`,max:10});
        await raw.query(`CREATE TABLE shops(id ${type} PRIMARY KEY,name TEXT DEFAULT 'Synthetic',is_internal_test_shop BOOLEAN NOT NULL DEFAULT FALSE,phone TEXT,address TEXT,city TEXT,state TEXT,zip TEXT,tax_rate NUMERIC DEFAULT 0,email_notifications_enabled BOOLEAN DEFAULT TRUE);
          CREATE TABLE customers(id ${type} PRIMARY KEY,shop_id ${type},name TEXT,phone TEXT,email TEXT,email_consent BOOLEAN DEFAULT TRUE,preferred_contact_method TEXT);
          CREATE TABLE vehicles(id ${type} PRIMARY KEY,year INTEGER,make TEXT,model TEXT,color TEXT,plate TEXT,vin TEXT);
          CREATE TABLE users(id ${type} PRIMARY KEY,shop_id ${type},role TEXT,revoke_all_before TIMESTAMPTZ);
          CREATE TABLE notifications(id TEXT PRIMARY KEY,shop_id ${type},user_id ${type},type TEXT,title TEXT,body TEXT,ro_id ${type},read BOOLEAN DEFAULT FALSE,created_at TIMESTAMPTZ DEFAULT NOW());
          CREATE TABLE revoked_tokens(id TEXT,token_jti TEXT);
          CREATE TABLE repair_orders(id ${type} PRIMARY KEY,shop_id ${type},customer_id ${type},vehicle_id ${type},ro_number TEXT DEFAULT 'SYNTHETIC',
            status TEXT DEFAULT 'repair',payment_status TEXT DEFAULT 'unpaid',payment_received INTEGER DEFAULT 0,
            stripe_payment_intent_id TEXT,payment_received_at TEXT,payment_method TEXT,paid_at TEXT,paid_amount INTEGER,invoice_emailed_at TEXT,actual_delivery TEXT,updated_at TIMESTAMPTZ);
          CREATE TABLE estimate_line_items(id TEXT PRIMARY KEY,shop_id ${type},ro_id ${type},type TEXT,total NUMERIC,taxable BOOLEAN DEFAULT FALSE);
          CREATE TABLE job_status_log(id TEXT PRIMARY KEY,ro_id ${type},from_status TEXT,to_status TEXT,changed_by TEXT,note TEXT,created_at TIMESTAMPTZ DEFAULT NOW());
          CREATE TABLE portal_tokens(id TEXT PRIMARY KEY,ro_id ${type},shop_id ${type},token TEXT,created_at TIMESTAMPTZ DEFAULT NOW(),expires_at TIMESTAMPTZ);
          CREATE TABLE parts_orders(id TEXT PRIMARY KEY,ro_id ${type},shop_id ${type},status TEXT,quantity INTEGER,created_at TIMESTAMPTZ DEFAULT NOW());
          CREATE TABLE ro_photos(id TEXT PRIMARY KEY,ro_id ${type},photo_url TEXT,caption TEXT,photo_type TEXT,created_at TIMESTAMPTZ DEFAULT NOW());
          CREATE TABLE ro_ratings(ro_id ${type},rating INTEGER)`);
        const migration=require('../src/db/paymentReservations');await migration.up(raw);await migration.up(raw);
        const shop=randomUUID(),other=randomUUID(),actor=randomUUID(),customer=randomUUID(),foreign=randomUUID();
        await raw.query('INSERT INTO shops(id) VALUES ($1),($2)',[shop,other]);
        await raw.query("INSERT INTO users(id,shop_id,role) VALUES ($1,$2,'owner')",[actor,shop]);
        await raw.query("INSERT INTO customers(id,shop_id,name,email) VALUES ($1,$2,'Local','local@example.invalid'),($3,$4,'Foreign','foreign@example.invalid')",[customer,shop,foreign,other]);
        // Presentation enrichment and unrelated QuickBooks settings alone are stubbed.
        // All RO lifecycle, customer joins, money, ledger, attempts and audit use real SQL.
        let lockWitness;
        const observedPool={query:(sql,args)=>raw.query(sql,args),connect:async()=>{
          const client=await raw.connect();
          return {release:()=>client.release(),query:async(sql,args)=>{
            const witness=lockWitness;
            if(witness && /SELECT \* FROM repair_orders.*FOR UPDATE/s.test(sql) && args?.[0]===witness.ro) {
              witness.started();
              const result=await client.query(sql,args);
              await witness.locked();
              return result;
            }
            return client.query(sql,args);
          }};
        }};
        const db={pool:observedPool,dbGet:async(sql,a)=>/row_to_json|quickbooks_sync_enabled/.test(sql)?null:(await raw.query(sql,a)).rows[0],
          dbAll:async(sql,a)=>(await raw.query(sql,a)).rows,dbRun:(sql,a)=>raw.query(sql,a)};
        const p=providers(),auth=load('middleware/auth.js',{'../db':db}),f=wire(db,p,auth);
        const delivery=require('../src/services/partsDelivery');await delivery.ensureDelivery(raw);
        const noDelivery=()=>{p.deliveries.push(['unexpected']);throw Error('Unexpected media/customer delivery');};
        const portal=load('routes/portal.js',{'../db':{...db,pool:raw},'../middleware/auth':auth,
          '../services/customerConsent':{hasConfirmedSmsConsent:()=>false},'../services/partsDelivery':delivery,
          '../services/notifications':{createNotification:noDelivery},'../services/customerBilling':f.billing,
          '../services/mediaStorage':{discardUploadedMedia:noDelivery,persistUploadedFile:noDelivery},
          path,fs:{mkdirSync(){}},multer:require('multer'),'express-rate-limit':require('express-rate-limit')});
        const app=express();app.use(express.json());app.use('/api/ros',f.ros);app.use('/api/payments',f.payments);app.use('/api/portal',portal);
        server=app.listen(0,'127.0.0.1');await once(server,'listening');
        const accounts = new Map([[`${shop}:owner`, Promise.resolve({ id: actor, shop_id: shop, role: 'owner' })]]);
        const sessionToken = async (role, tenant) => {
          const key = `${tenant}:${role}`;
          if (!accounts.has(key)) accounts.set(key, (async () => {
            const account = { id: randomUUID(), shop_id: tenant, role };
            await raw.query('INSERT INTO users(id,shop_id,role) VALUES ($1,$2,$3)', [account.id,tenant,role]);
            return account;
          })());
          const account = await accounts.get(key);
          // Unknown roles have no legitimate issuer; use complete signed negative claims.
          if (!auth.normalizeRole(role)) return jwt.sign({ ...account, jti: randomUUID() }, process.env.JWT_SECRET, { expiresIn: '5m' });
          return auth.issueSessionToken(account);
        };
        const token=(role='owner',tenant=shop)=>sessionToken(role,tenant);
        const request=async(method,url,body={},role='owner',tenant=shop,bearer)=>{
          const r=await fetch(`http://127.0.0.1:${server.address().port}${url}`,{method,headers:{'content-type':'application/json','stripe-signature':'synthetic-mocked-signature',...(role === null ? {} : {authorization:`Bearer ${bearer ?? await token(role,tenant)}`})},...(method === 'GET' ? {} : {body:JSON.stringify(body)})});
          return {status:r.status,body:await r.json()};
        };
        const makeRo=async(c=customer)=>{
          const id=randomUUID();await raw.query('INSERT INTO repair_orders(id,shop_id,customer_id) VALUES ($1,$2,$3)',[id,shop,c]);
          await raw.query("INSERT INTO estimate_line_items(id,shop_id,ro_id,type,total) VALUES ($1,$2,$3,'labor',100)",[randomUUID(),shop,id]);return id;
        };
        const snapshot=async id=>{
          const ro=(await raw.query('SELECT * FROM repair_orders WHERE id=$1 AND shop_id=$2',[id,shop])).rows[0];
          const attempts=(await raw.query('SELECT * FROM ro_payment_attempts WHERE ro_id=$1 AND shop_id=$2 ORDER BY created_at',[id,shop])).rows;
          const audit=(await raw.query('SELECT * FROM ro_payment_attempt_audit WHERE ro_id=$1 AND shop_id=$2 ORDER BY created_at',[id,shop])).rows;
          const ledger=(await raw.query('SELECT * FROM ro_payments WHERE ro_id=$1 AND shop_id=$2',[id,shop])).rows;
          const held=attempts.filter(a=>!['settled','released'].includes(a.status)).reduce((n,a)=>n+Number(a.amount_cents),0);
          assert.ok(Number(ro.amount_paid_cents)+held<=10000);return {ro,attempts,audit,ledger,held};
        };
        // Direct persisted evidence, independent of service-returned balances. Include
        // all tenants and history so a denied request cannot hide a misplaced write.
        const persisted=async()=>{
          const result={};
          for(const table of ['repair_orders','ro_payment_attempts','ro_payments','ro_payment_attempt_audit',
            'ro_payment_investigations','job_status_log','notifications','portal_tokens','estimate_line_items','parts_delivery_events']) {
            result[table]=(await raw.query(`SELECT * FROM ${table} ORDER BY id`)).rows;
          }
          return result;
        };
        const waitFor=async(promise,label)=>{
          let timer;
          try {return await Promise.race([promise,new Promise((_,reject)=>{
            timer=setTimeout(()=>reject(Error(`Timed out waiting for ${label}`)),5000);
          })]);} finally {clearTimeout(timer);}
        };
        const endpoints=[
          {name:'intent',url:()=>'/api/payments/intent',body:ro=>({ro_id:ro})},
          {name:'create-intent',url:()=>'/api/payments/create-intent',body:ro=>({roId:ro})},
          {name:'link',url:ro=>`/api/payments/link/${ro}`,body:()=>({})},
        ];
        const deniedRoles=['assistant','staff','employee','technician','customer','superadmin'];
        const deny=async(endpoint,ro,status,{role='owner',tenant=shop,bearer}={})=>{
          const before=await persisted(),calls=p.calls.length,deliveries=p.deliveries.length;
          const result=await request('POST',endpoint.url(ro),{...endpoint.body(ro),role:'owner',shop_id:shop},role,tenant,bearer);
          assert.equal(result.status,status,JSON.stringify(result));
          assert.deepEqual(await persisted(),before,'denial must preserve persisted money, capacity and every history row');
          assert.equal(p.calls.length-calls,0,'denial must make zero Stripe/provider calls');
          assert.equal(p.deliveries.length,deliveries,'denial must not notify or deliver mail');
          assert.doesNotMatch(JSON.stringify(result.body),new RegExp(`${ro}|${shop}|${customer}|pi_|cs_|MOCK_SECRET|local@example`));
          return result;
        };
        await t.test('production payment migration installs enabled financial and immutable history triggers',async()=>{
          const triggers=(await raw.query(`SELECT c.relname,t.tgname,t.tgenabled FROM pg_trigger t
            JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
            WHERE n.nspname=$1 AND NOT t.tgisinternal ORDER BY c.relname,t.tgname`,[schema])).rows;
          for(const [table,names] of [
            ['repair_orders',['revv_financial_birth','revv_financial_guard','revv_money_floor']],
            ['shops',['revv_financial_guard','revv_money_floor']],
            ['estimate_line_items',['revv_financial_guard','revv_money_floor']],
            ['ro_payments',['revv_financial_guard','revv_financial_no_truncate']],
            ['ro_payment_attempts',['revv_financial_guard','revv_financial_no_truncate']],
            ['ro_payment_attempt_audit',['revv_audit_immutable']],
            ['ro_payment_investigations',['revv_investigation_immutable']],
          ]) for(const name of names) assert.ok(triggers.some(t=>t.relname===table&&t.tgname===name&&t.tgenabled==='O'),`${table}.${name}`);
          // The legacy optional customer column stays absent: actual row-JSON auth
          // must work without inventing a schema upgrade for ordinary staff.
          assert.equal((await raw.query("SELECT 1 FROM information_schema.columns WHERE table_schema=$1 AND table_name='users' AND column_name='customer_id'",[schema])).rowCount,0);
        });
        for(const endpoint of endpoints) {
          await t.test(`${endpoint.name}: persisted flagged shop denies without financial or provider effects`,async()=>{
            const ro=await makeRo();
            await raw.query('UPDATE shops SET is_internal_test_shop=TRUE WHERE id=$1',[shop]);
            try {
              const result=await deny(endpoint,ro,409);
              assert.equal(result.body.reason,'INTERNAL_TEST_SHOP');
            } finally {
              await raw.query('UPDATE shops SET is_internal_test_shop=FALSE WHERE id=$1',[shop]);
            }
          });
          for(const role of ['owner','admin']) await t.test(`${endpoint.name}: actual issuer ${role} financial positive`,async()=>{
            const ro=await makeRo(),calls=p.calls.length;
            const result=await request('POST',endpoint.url(ro),endpoint.body(ro),role);
            assert.equal(result.status,200,JSON.stringify(result));
            const state=await snapshot(ro);
            assert.equal(state.held,10000);assert.equal(state.attempts.length,1);
            assert.equal(state.attempts[0].status,'open');assert.equal(state.ro.amount_paid_cents,0);
            assert.equal(state.ledger.length,0);assert.equal(state.audit.length,0);
            assert.equal(p.calls.length-calls,1);
            if(endpoint.name==='link') {
              assert.equal(result.body.checkoutUrl,'https://mock.invalid/pay');
              const tracking=(await raw.query('SELECT * FROM portal_tokens WHERE token=$1',[result.body.trackingToken])).rows;
              assert.equal(tracking.length,1);assert.equal(tracking[0].ro_id,ro);assert.equal(tracking[0].shop_id,shop);
              const call=p.calls.at(-1);
              assert.equal(call[0],'createCheckout');
              assert.ok(call[1].success_url.endsWith(`/track/${tracking[0].token}?payment=success`));
              assert.ok(call[1].cancel_url.endsWith(`/track/${tracking[0].token}?payment=cancelled`));
            } else assert.equal(result.body.amountCents,10000);
          });
          for(const role of deniedRoles) await t.test(`${endpoint.name}: current persisted ${role} denied without effects`,async()=>{
            await deny(endpoint,await makeRo(),403,{role});
          });
          await t.test(`${endpoint.name}: valid cross-shop owner sees only 404 and no effects`,async()=>{
            const result=await deny(endpoint,await makeRo(),404,{tenant:other});
            assert.deepEqual(result.body,{error:'Repair order not found'});
          });
          for(const invalid of ['unknown','malformed','expired','revoked','deleted','demoted','tenantchanged','logout-all']) {
            await t.test(`${endpoint.name}: ${invalid} old session rejected; independently issued permission works`,async()=>{
              // Each negative begins with a real current owner and a full issued
              // session. None can fail merely because exp or jti was omitted.
              const account={id:randomUUID(),shop_id:shop,role:'owner'};
              await raw.query('INSERT INTO users(id,shop_id,role) VALUES($1,$2,$3)',[account.id,shop,account.role]);
              const issued=await auth.issueSessionToken(account),claims=jwt.verify(issued,process.env.JWT_SECRET);
              assert.ok(claims.jti&&Number.isInteger(claims.iat)&&claims.exp>claims.iat&&claims.issued_at_us);
              let bearer=issued;
              if(invalid==='unknown') {
                await raw.query("UPDATE users SET role='unknown' WHERE id=$1",[account.id]);
                bearer=jwt.sign({...claims,role:'unknown'},process.env.JWT_SECRET);
              } else if(invalid==='malformed') bearer=jwt.sign({...claims,issued_at_us:'not-microseconds'},process.env.JWT_SECRET);
              else if(invalid==='expired') {
                const iat=claims.iat-7200;
                bearer=jwt.sign({...claims,iat,exp:iat+3600,issued_at_us:String(BigInt(iat)*1000000n)},process.env.JWT_SECRET);
              } else if(invalid==='revoked') await raw.query('INSERT INTO revoked_tokens(id,token_jti) VALUES($1,$2)',[randomUUID(),claims.jti]);
              else if(invalid==='deleted') await raw.query('DELETE FROM users WHERE id=$1',[account.id]);
              else if(invalid==='demoted') await raw.query("UPDATE users SET role='staff' WHERE id=$1",[account.id]);
              else if(invalid==='tenantchanged') await raw.query('UPDATE users SET shop_id=$2 WHERE id=$1',[account.id,other]);
              else await raw.query('UPDATE users SET revoke_all_before=clock_timestamp() WHERE id=$1',[account.id]);
              const ro=await makeRo();
              await deny(endpoint,ro,401,{bearer});
              if(invalid==='demoted') {
                // A new session for the demoted account authenticates, but still
                // has no financial permission. Independent admin below is valid.
                const fresh=await auth.issueSessionToken({...account,role:'staff'});
                await deny(endpoint,ro,403,{bearer:fresh});
              }
              if(invalid==='tenantchanged') {
                const fresh=await auth.issueSessionToken({...account,shop_id:other});
                await deny(endpoint,ro,404,{bearer:fresh});
              }
              // Logout-all and individual revocation allow a new session on the
              // same current account; all other controls use an independent admin.
              const fresh=['logout-all','revoked'].includes(invalid)
                ? await auth.issueSessionToken(account) : await token('admin');
              assert.notEqual(jwt.decode(fresh).jti,claims.jti);
              const response=await request('POST',endpoint.url(ro),endpoint.body(ro),'admin',shop,fresh);
              assert.equal(response.status,200,JSON.stringify(response));
              assert.equal((await snapshot(ro)).held,10000);
              await deny(endpoint,ro,401,{bearer});
            });
          }
        }
        await t.test('public Checkout tracking token and mounted webhook succeed without a staff session',async()=>{
          const ro=await makeRo();
          const created=await request('POST',`/api/payments/link/${ro}`,{},'admin');
          assert.equal(created.status,200,JSON.stringify(created));
          const before=await persisted(),calls=p.calls.length;
          const tracked=await request('GET',`/api/portal/track/${created.body.trackingToken}`,{},null);
          assert.equal(tracked.status,200,JSON.stringify(tracked));
          assert.equal(tracked.body.ro.id,ro);assert.equal(tracked.body.shop.id,shop);
          assert.deepEqual(await persisted(),before);assert.equal(p.calls.length,calls);
          const state=await snapshot(ro),session=p.objects.get(state.attempts[0].stripe_checkout_session_id);
          session.status='complete';session.payment_status='paid';session.payment_intent=`pi_${randomUUID()}`;
          const event={type:'checkout.session.completed',data:{object:{...session}}};
          // This harness mocks the external signature adapter. The existing late
          // success suite separately verifies actual Stripe signatures offline.
          let invoiceDone;
          const invoiceComplete=new Promise(resolve=>{invoiceDone=resolve;});
          p.control.afterInvoice=invoiceDone;
          try {
            assert.equal((await request('POST','/api/payments/webhook',event,null)).status,200);
            await waitFor(invoiceComplete,'mock invoice callback');
            assert.equal((await request('POST','/api/payments/webhook',event,null)).status,200);
          } finally {delete p.control.afterInvoice;}
          const settled=await snapshot(ro);assert.equal(settled.held,0);assert.equal(settled.ledger.length,1);
          assert.equal(settled.ro.amount_paid_cents,10000);assert.equal(settled.attempts[0].status,'settled');
        });
        await t.test('controlled row lock: authorized financial race plus all denied roles adds no capacity or provider effects',async()=>{
          const ro=await makeRo(),defer=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
          const acquired=defer(),release=defer(),secondStarted=defer();let starts=0,locks=0;
          lockWitness={ro,started(){if(++starts===2)secondStarted.resolve();},async locked(){if(++locks===1){acquired.resolve();await release.promise;}}};
          const before=await persisted(),calls=p.calls.length;
          const first=request('POST','/api/payments/intent',{ro_id:ro});
          let second;
          try {
            await waitFor(acquired.promise,'authorized RO lock');
            second=request('POST','/api/payments/create-intent',{roId:ro},'admin');
            await waitFor(secondStarted.promise,'second financial request');
            for(const endpoint of endpoints) for(const role of deniedRoles) await deny(endpoint,ro,403,{role});
            assert.deepEqual(await persisted(),before);assert.equal(p.calls.length,calls);
          } finally {release.resolve();lockWitness=null;await Promise.allSettled([first,second]);}
          const responses=await Promise.all([first,second]);
          assert.deepEqual(responses.map(r=>r.status).sort(),[200,409]);
          assert.equal(p.calls.length-calls,1);
          const state=await snapshot(ro);assert.equal(state.held,10000);assert.equal(state.attempts.length,1);
          assert.equal(state.ledger.length,0);assert.equal(state.audit.length,0);
        });
        await t.test('real row-lock transaction rolls back new reservation and audit together with production triggers enabled',async()=>{
          const ro=await makeRo(),before=await persisted(),calls=p.calls.length;
          await assert.rejects(f.reservations.withLockedRo(ro,shop,async client=>{
            const attempt=randomUUID();
            await client.query("INSERT INTO ro_payment_attempts(id,shop_id,ro_id,idempotency_key,amount_cents,kind) VALUES($1,$2,$3,$4,10000,'intent')",[attempt,shop,ro,randomUUID()]);
            await client.query("INSERT INTO ro_payment_attempt_audit(id,shop_id,ro_id,attempt_id,actor_id,action,prior_state,outcome) VALUES($1,$2,$3,$4,$5,'test','reserved','unknown')",[randomUUID(),shop,ro,attempt,actor]);
            throw Error('controlled rollback');
          }),/controlled rollback/);
          assert.deepEqual(await persisted(),before);assert.equal(p.calls.length,calls);
          assert.equal((await request('POST','/api/payments/intent',{ro_id:ro})).status,200);
          assert.equal((await snapshot(ro)).held,10000);
        });
        await t.test('real ready status route auto-creates Checkout then cash expires it; history and audit persist',async()=>{
          const ro=await makeRo();
          // The public API's ready-for-pickup status is delivery, not ready.
          const response=await request('PUT',`/api/ros/${ro}/status`,{status:'delivery'});
          assert.equal(response.status,200,JSON.stringify(response.body));
          assert.equal(response.body.status,'delivery');assert.match(response.body.actual_delivery,/^\d{4}-\d{2}-\d{2}$/);
          let before;const end=Date.now()+3000;
          do {before=await snapshot(ro);if(before.attempts[0]?.status==='open')break;await new Promise(r=>setTimeout(r,10));}while(Date.now()<end);
          assert.equal(before.attempts.length,1);assert.equal(before.attempts[0].status,'open');assert.equal(before.held,10000);
          const session=before.attempts[0].stripe_checkout_session_id;assert.ok(session);
          assert.equal((await request('POST',`/api/ros/${ro}/mark-paid`,{payment_method:'cash'})).status,200);
          const after=await snapshot(ro);assert.equal(after.held,0);assert.equal(after.ro.amount_paid_cents,10000);
          assert.equal(p.objects.get(session).status,'expired');assert.equal(after.attempts.length,1);assert.equal(after.attempts[0].status,'released');
          assert.equal(after.audit.length,1);assert.equal(after.audit[0].actor_id,actor);assert.equal(after.audit[0].prior_state,'open');
          assert.equal(after.audit[0].action,'mark_paid');assert.equal(after.audit[0].outcome,'released');assert.ok(after.audit[0].created_at);
          await f.reservations.settlePaymentEvent({type:'checkout.session.expired',data:{object:p.objects.get(session)}});
          assert.equal((await snapshot(ro)).audit.length,1);
          for(const sql of ['UPDATE ro_payment_attempt_audit SET outcome=outcome WHERE ro_id=$1','DELETE FROM ro_payment_attempt_audit WHERE ro_id=$1','DELETE FROM ro_payment_attempts WHERE ro_id=$1']) {
            await assert.rejects(raw.query(sql,[ro]),/RO_HISTORY_PROTECTED/);
          }
          assert.equal((await request('DELETE',`/api/ros/${ro}`)).status,409);
        });
        await t.test('authenticated exact roles, forged body role/tenant, and foreign tenant are refused',async()=>{
          const ro=await makeRo();assert.equal((await request('POST','/api/payments/intent',{ro_id:ro})).status,200);
          assert.equal((await request('POST',`/api/payments/reconcile/${ro}`,{role:'owner'},null)).status,401);
          const calls=p.calls.length;
          for(const role of ['assistant','superadmin','technician','staff','customer']) assert.equal((await request('POST',`/api/payments/reconcile/${ro}`,{role:'owner',shop_id:shop},role)).status,403);
          assert.equal((await request('POST',`/api/payments/reconcile/${ro}`,{shop_id:shop},'owner',other)).status,404);
          assert.equal((await snapshot(ro)).audit.length,0);
          assert.equal(p.calls.length,calls);
          assert.equal((await request('POST',`/api/payments/reconcile/${ro}`,{},'admin')).status,200);
          assert.equal((await snapshot(ro)).held,0);
        });
        for (const mode of ['failCancel', 'pendingCancel']) await t.test(`reconcile ${mode} keeps occupied funds; explicit verified release permits new identity`, async () => {
          const ro=await makeRo();await request('POST','/api/payments/intent',{ro_id:ro});
          p.control[mode]=true;
          try {
            const r=await request('POST',`/api/payments/reconcile/${ro}`);
            assert.equal(r.status,409);assert.doesNotMatch(JSON.stringify(r.body),/SECRET|PRIVATE|pi_|cs_/);
            const state=await snapshot(ro);
            assert.equal(state.held,10000);assert.equal(state.ro.amount_paid_cents,0);assert.equal(state.ledger.length,0);
            assert.equal(state.audit.at(-1).outcome,'unknown');
            const refreshed=await request('GET',`/api/payments/ro/${ro}`);
            assert.equal(refreshed.status,200);assert.deepEqual(refreshed.body.collectionBalance,{remainingCents:10000,canCollect:false});
            assert.equal((await request('POST','/api/payments/intent',{ro_id:ro})).status,409);
          } finally {p.control[mode]=false;}
          assert.equal((await request('POST',`/api/payments/reconcile/${ro}`,{},'owner')).status,200);
          const refreshed=await request('GET',`/api/payments/ro/${ro}`);
          assert.equal(refreshed.status,200);assert.equal(refreshed.body.roId,ro);assert.equal(refreshed.body.paymentStatus,'unpaid');
          assert.deepEqual(refreshed.body.collectionBalance,{remainingCents:10000,canCollect:true});
          assert.equal((await request('GET',`/api/payments/ro/${ro}`,{},'owner',other)).status,404);
          assert.equal((await request('POST','/api/payments/intent',{ro_id:ro})).status,200);
          const state=await snapshot(ro);assert.equal(state.attempts.length,2);assert.equal(state.held,10000);
          assert.notEqual(state.attempts[0].idempotency_key,state.attempts[1].idempotency_key);
        });
        await t.test('Checkout decline keeps persisted capacity; retry on same session settles once',async()=>{
          const ro=await makeRo();await f.billing.createPaymentCheckoutLinkForRo({roId:ro,shopId:shop});
          const before=await snapshot(ro),attempt=before.attempts[0],session=p.objects.get(attempt.stripe_checkout_session_id);
          const intent={id:`pi_${randomUUID()}`,amount:10000,currency:'usd',status:'requires_payment_method',metadata:{...session.metadata}};
          session.payment_intent=intent.id;p.objects.set(intent.id,intent);
          const calls=p.calls.length,decline=structuredClone(intent);
          for(const type of ['payment_intent.payment_failed','checkout.session.async_payment_failed']) {
            for(let i=0;i<2;i++)await f.reservations.settlePaymentEvent({type,data:{object:type.startsWith('checkout')?session:decline}});
          }
          const failed=await snapshot(ro);
          assert.equal(failed.held,before.held);assert.equal(failed.held,10000);assert.equal(failed.attempts.length,1);
          assert.equal(failed.attempts[0].status,'open');assert.equal(failed.attempts[0].stripe_payment_intent_id,intent.id);
          assert.equal(failed.attempts[0].stripe_checkout_session_id,session.id);
          assert.equal(failed.audit.length,0);assert.equal(p.calls.length,calls);assert.equal(session.status,'open');
          assert.equal((await request('POST','/api/payments/intent',{ro_id:ro})).status,409);
          intent.status='succeeded';intent.amount_received=10000;session.status='complete';session.payment_status='paid';
          for(const type of ['checkout.session.completed','payment_intent.succeeded','checkout.session.async_payment_succeeded']) {
            await f.reservations.settlePaymentEvent({type,data:{object:type.startsWith('checkout')?session:intent}});
          }
          await f.reservations.settlePaymentEvent({type:'payment_intent.payment_failed',data:{object:decline}});
          const settled=await snapshot(ro);
          assert.equal(settled.attempts.length,1);assert.equal(settled.attempts[0].id,attempt.id);
          assert.equal(settled.attempts[0].status,'settled');assert.equal(settled.held,0);
          assert.equal(settled.ledger.length,1);assert.equal(settled.ro.amount_paid_cents,10000);assert.equal(p.calls.length,calls);
        });
        await t.test('cash cancellation failure persists uncertainty/audit across connections; retry succeeds',async()=>{
          const ro=await makeRo();await request('POST','/api/payments/intent',{ro_id:ro});p.control.failCancel=true;
          try {
            assert.equal((await request('POST',`/api/ros/${ro}/mark-paid`)).status,409);
            const s=await snapshot(ro);assert.equal(s.ro.amount_paid_cents,0);assert.equal(s.held,10000);assert.equal(s.attempts[0].status,'unknown');
            assert.equal(s.audit[0].outcome,'unknown');assert.equal(s.audit[0].actor_id,actor);assert.doesNotMatch(JSON.stringify(s.audit),/SECRET|PRIVATE/);
          } finally {p.control.failCancel=false;}
          assert.equal((await request('POST',`/api/ros/${ro}/mark-paid`)).status,200);
          const s=await snapshot(ro);assert.equal(s.held,0);assert.equal(s.audit.length,2);assert.equal(s.audit[1].prior_state,'unknown');
        });
        await t.test('parallel reservations and concurrent manual settlement obey one capacity limit',async()=>{
          const ro=await makeRo();const results=await Promise.all([request('POST','/api/payments/intent',{ro_id:ro}),request('POST','/api/payments/intent',{ro_id:ro})]);
          assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);assert.equal((await snapshot(ro)).held,10000);
          const [manual,retry]=await Promise.all([request('POST',`/api/ros/${ro}/mark-paid`),request('POST','/api/payments/intent',{ro_id:ro})]);
          assert.equal(manual.status,200);assert.ok([400,409].includes(retry.status));assert.equal((await snapshot(ro)).held,0);
        });
        await t.test('provider settlement before delayed webhook is reconciled once',async()=>{
          const ro=await makeRo();const r=await request('POST','/api/payments/intent',{ro_id:ro});const o=p.objects.get(r.body.paymentIntentId);
          o.status='succeeded';o.amount_received=10000;
          assert.equal((await request('POST',`/api/payments/reconcile/${ro}`)).status,200);
          await f.reservations.settlePaymentEvent({type:'payment_intent.succeeded',data:{object:o}});
          await f.reservations.settlePaymentEvent({type:'payment_intent.payment_failed',data:{object:o}});
          const s=await snapshot(ro);assert.equal(s.held,0);assert.equal(s.ledger.length,1);assert.equal(s.ro.amount_paid_cents,10000);
          const refreshed=await request('GET',`/api/payments/ro/${ro}`);
          assert.equal(refreshed.status,200);assert.equal(refreshed.body.paymentStatus,'paid');
          assert.deepEqual(refreshed.body.collectionBalance,{remainingCents:0,canCollect:false});
        });
        await t.test('cross-tenant customer cannot reach manual link, auto link or billing invoice',async()=>{
          const ro=await makeRo(foreign),before=p.calls.length;
          const response=await request('PUT',`/api/ros/${ro}/status`,{status:'delivery'});
          assert.equal(response.status,200,JSON.stringify(response.body));assert.equal(response.body.status,'delivery');
          // Flush the queued real status-email read before inspecting the provider boundary.
          await new Promise(r=>setTimeout(r,30));assert.equal(p.calls.length,before);
          assert.equal((await request('POST',`/api/payments/link/${ro}`)).status,200);
          const call=p.calls.findLast(c=>c[0]==='createCheckout');assert.equal(call[1].customer_email,undefined);
          assert.equal(call[1].payment_intent_data.receipt_email,undefined);assert.equal(call[1].line_items[0].price_data.product_data.description,undefined);
          assert.deepEqual(await f.billing.sendClosedPaidInvoiceEmail({roId:ro,shopId:shop}),{sent:false,reason:'no_customer_email'});
        });
      } finally {
        if(server)await new Promise(r=>server.close(r));if(raw)await raw.end();if(created)await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      }
    });
  } finally {
    await admin.end();if(previousSecret===undefined)delete process.env.JWT_SECRET;else process.env.JWT_SECRET=previousSecret;
  }
});

for (const flag of [true, null]) for (const route of ['/:id/mark-paid', '/:id/approve-estimate']) {
  test(`persisted policy ${flag}: real RO ${route} stops before locked writes`, async () => {
    const f = memoryFixture();
    f.state.shops = flag === null ? [] : [{ id: 'shop', is_internal_test_shop: flag }];
    const result = await invoke(f.ros, route, { payment_method: 'cash', is_internal_test_shop: false, plan: 'agency' });
    assert.equal(result.statusCode, flag === true ? 409 : 503);
    assert.equal(f.calls.length, 0);
    assert.equal(f.queries.filter(sql => /^\s*(INSERT|UPDATE|DELETE)/.test(sql)).length, 0);
    assert.equal(f.queries.at(-1), 'ROLLBACK');
  });
}

for (const unavailable of [false, true]) test(`status refresh rechecks persisted policy after COMMIT: ${unavailable ? 'unavailable' : 'flagged'}`, async () => {
  const f = memoryFixture();
  const connect = f.db.pool.connect;
  f.db.pool.connect = async () => {
    const client = await connect(), query = client.query;
    client.query = async (sql, params) => {
      const result = await query(sql, params);
      if (sql === 'COMMIT') {
        if (unavailable) f.state.shops = [];
        else f.state.shops[0].is_internal_test_shop = true;
      }
      return result;
    };
    return client;
  };
  const r = await invoke(f.payments, '/ro/:roId');
  assert.equal(r.statusCode, unavailable ? 503 : 409);
  const reason = unavailable ? 'SHOP_POLICY_UNAVAILABLE' : 'INTERNAL_TEST_SHOP';
  assert.deepEqual(r.body, { error: reason, reason, suppressed: true, excluded: true });
  assert.equal(f.queries.at(-2), 'COMMIT');
  assert.equal(f.queries.at(-1), 'SELECT id::text AS id, is_internal_test_shop FROM shops WHERE id::text = $1');
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.state.audit, []);
  assert.deepEqual(f.state.ledger, []);
  assert.equal(f.state.ro.amount_paid_cents, 0);
});
