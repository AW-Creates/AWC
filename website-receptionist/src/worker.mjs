import {crewMediaResponse} from './crew-media.mjs';
import { estimate } from './offers.mjs';
import { MODEL, SYSTEM, guideAnswer } from './facts.mjs';
import {callbackStatus, createPublicCallback} from './crew-callback.mjs';
import {resolveRoute, handoff, publicGuideResponse, sanitizeEvent, FLAGSHIP, activeRole} from './crew-routing.mjs';

const ORIGIN = 'https://aw-creates-ventures.thesml.chatgpt.site';
const encoder = new TextEncoder();
const DAY = 86400;
const escape = s => String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const baseHeaders = { 'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff', 'Referrer-Policy':'strict-origin-when-cross-origin' };
function json(value, status=200) { return new Response(JSON.stringify(value), {status, headers:{...baseHeaders,'Content-Type':'application/json'}}); }
function page(body) { return new Response(body, {headers:{...baseHeaders,'Content-Type':'text/html; charset=utf-8'}}); }
class HttpError extends Error { constructor(status,message) {super(message);this.status=status;} }
export function monthKey(now=Date.now()) {
  const p = new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',year:'numeric',month:'2-digit'}).formatToParts(now);
  return `${p.find(x=>x.type==='year').value}-${p.find(x=>x.type==='month').value}`;
}
async function mac(secret, input) {
  const key=await crypto.subtle.importKey('raw',encoder.encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  return [...new Uint8Array(await crypto.subtle.sign('HMAC',key,encoder.encode(input)))].map(x=>x.toString(16).padStart(2,'0')).join('');
}
export async function tokenFor(secret, id, expires) { const p=`${id}.${expires}`; return `${p}.${await mac(secret,p)}`; }
async function sessionId(request,env) {
  const token=request.headers.get('X-AWC-Session') || '';
  const [id,expiry,sig,...rest]=token.split('.');
  if(rest.length || !/^[a-f0-9-]{36}$/.test(id||'') || !/^\d{10}$/.test(expiry||'') || !sig || Number(expiry)<Date.now()/1000) throw new HttpError(401,'Your conversation expired. Start a new conversation.');
  const expected=await mac(env.SESSION_SECRET,`${id}.${expiry}`);
  if(sig.length!==expected.length || [...sig].reduce((a,c,i)=>a|(c.charCodeAt(0)^expected.charCodeAt(i)),0)) throw new HttpError(401,'Invalid conversation. Start again.');
  return id;
}
async function counter(db,key,limit,expires) {
  return db.prepare('INSERT INTO counters(key,count,expires) VALUES(?,1,?) ON CONFLICT(key) DO UPDATE SET count=count+1 WHERE count < ? RETURNING count').bind(key,expires,limit).first();
}
async function rate(request,env,kind,limit,window) {
  const ip=request.headers.get('CF-Connecting-IP') || (env.LOCAL_PREVIEW==='true' ? '127.0.0.1' : null);
  if(!ip) throw new HttpError(503,'The service is temporarily unavailable. Please try again later.');
  const bucket=Math.floor(Date.now()/1000/window);
  const hash=await mac(env.SESSION_SECRET,`${bucket}:${ip}`);
  if(!await counter(env.DB,`${kind}:${hash}`,limit,(bucket+2)*window)) throw new HttpError(429,'Please wait before trying again.');
}
function sameOrigin(request,env) {
  const origin=request.headers.get('Origin');
  // True same-origin: the page and API are served by this Worker, so the
  // Origin must match the host actually serving the request. This covers
  // aw-creatives.com, www, the workers.dev validation URL, and the legacy
  // Sites host without hardcoding any one of them.
  const own=origin===new URL(request.url).origin;
  const local=env.LOCAL_PREVIEW==='true' && own && /^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(origin);
  if((!own && origin!==ORIGIN && !local) || !request.headers.get('Content-Type')?.startsWith('application/json')) throw new HttpError(403,'Request not allowed.');
}
async function body(request) {
  const reader=request.body?.getReader(); if(!reader) throw new HttpError(400,'Missing request.');
  let size=0,parts=[];
  while(true) {const {value,done}=await reader.read();if(done)break;size+=value.length;if(size>10000){await reader.cancel();throw new HttpError(413,'Please shorten your message.');}parts.push(value);}
  const bytes=new Uint8Array(size);let offset=0;for(const p of parts){bytes.set(p,offset);offset+=p.length;}
  try{return JSON.parse(new TextDecoder().decode(bytes));}catch{throw new HttpError(400,'Invalid request.');}
}
function clean(value,min,max) {if(typeof value!=='string' || value.trim().length<min || value.trim().length>max)throw new HttpError(400,'Please check the form fields.');return value.trim();}
async function cleanup(db) {
  const now=Math.floor(Date.now()/1000);
  await db.batch([db.prepare('DELETE FROM counters WHERE expires < ?').bind(now),db.prepare('DELETE FROM chat_sessions WHERE expires < ?').bind(now),db.prepare('DELETE FROM inquiries WHERE expires < ?').bind(now)]);
}
function owner(request,env) {
  return !!env.OWNER_EMAIL && request.headers.get('oai-authenticated-user-email')?.toLowerCase()===env.OWNER_EMAIL.toLowerCase() && !!request.headers.get('oai-authenticated-user-id');
}
async function notify(row,env) {
  if(!env.RESEND_API_KEY || !env.INQUIRY_TO || !env.MAIL_FROM) return {status:'not_configured',provider:null};
  try {
    const transcript=JSON.parse(row.transcript).map(t=>`${t.role}: ${t.content}`).join('\n\n');
    const r=await fetch('https://api.resend.com/emails',{method:'POST',headers:{Authorization:`Bearer ${env.RESEND_API_KEY}`,'Content-Type':'application/json','Idempotency-Key':`awc-${row.id}`},body:JSON.stringify({from:env.MAIL_FROM,to:[env.INQUIRY_TO],reply_to:row.email,subject:`AWC website inquiry ${row.id.slice(0,8)}`,text:`Reference: ${row.id}\nName: ${row.name}\nEmail: ${row.email}\nInterest: ${row.interest}\n\n${row.message}\n\nVisitor-consented conversation:\n${transcript||'(not attached)'}\n\nConsultation requests require your confirmation. This is an inquiry, not a booking.`,tags:[{name:'inquiry_id',value:row.id}]}),signal:AbortSignal.timeout(10000)});
    if(!r.ok)return {status:'failed',provider:null};const d=await r.json();return {status:'accepted',provider:d.id};
  }catch{return {status:'failed',provider:null};}
}
function inboxHTML(rows) {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AWC inquiry inbox</title><style>body{font:16px system-ui;margin:32px auto;max-width:900px;padding:16px;background:#fff9f8;color:#32181c}article{border:1px solid #cfb8bc;padding:20px;margin:18px 0;border-radius:12px}pre{white-space:pre-wrap;overflow-wrap:anywhere}a{color:#9d2440}</style><h1>AWC inquiry inbox</h1><p>Owner only. Requests need human confirmation. Email status 'accepted' means the sending service accepted the notification, not verified inbox receipt.</p><p><a href="/">Website</a> · <a href="/signout-with-chatgpt?return_to=/" target="_top">Sign out</a></p>${rows.map(r=>`<article><h2>${escape(r.interest)}</h2><p>${escape(r.name)} · ${escape(r.email)}</p><p>Reference: ${escape(r.id)}<br>${escape(new Date(r.created*1000).toISOString())}<br>Email: ${escape(r.mail_status)}</p><pre>${escape(r.message)}</pre><details><summary>Attached conversation</summary><pre>${escape(JSON.parse(r.transcript).map(t=>`${t.role}: ${t.content}`).join('\n\n'))}</pre></details></article>`).join('') || '<p>No inquiries yet.</p>'}</html>`;
}
export function voiceAvailable(env) {const cap=Number(env.CREW_VOICE_SESSION_CAP);return !(env.CREW_VOICE_BUSINESS_ID!=='aw_creatives' || env.CREW_VOICE_SPECIALIST_ID!=='awc_concierge' || !Number.isFinite(Date.parse(env.CREW_VOICE_EXPIRES_AT)) || Date.parse(env.CREW_VOICE_EXPIRES_AT)<=Date.now() || env.CREW_VOICE_ENABLED!=='true' || !env.RETELL_API_KEY || !/^agent_[a-zA-Z0-9]+$/.test(env.CREW_RETELL_AGENT_ID||'') || !env.CREW_RETELL_AGENT_VERSION || !/^[a-zA-Z0-9_-]{1,64}$/.test(env.CREW_VOICE_ALLOWANCE_ID||'') || env.CREW_VOICE_REVIEWED!=='true' || !Number.isInteger(cap) || cap<1 || cap>10);}
export function createWorker(html, assets={}) {
 return { async fetch(request,env,ctx) {
  try {
   const path=new URL(request.url).pathname;
   const media=await crewMediaResponse(request,env);if(media)return media;
   if(path==='/' && ['GET','HEAD'].includes(request.method)) return request.method==='HEAD'?new Response(null,{headers:baseHeaders}):page(html);
   if(assets[path] && ['GET','HEAD'].includes(request.method))return new Response(request.method==='HEAD'?null:assets[path],{headers:{...baseHeaders,'Content-Type':'application/javascript; charset=utf-8'}});
   if(path==='/favicon.ico')return new Response(null,{status:204});
   if(!env.DB || !env.SESSION_SECRET) throw new HttpError(503,'The service is being configured. Please try again later.');
   if(path==='/inbox' && request.method==='GET') {
     if(!request.headers.get('oai-authenticated-user-id'))return new Response(null,{status:303,headers:{...baseHeaders,Location:'/signin-with-chatgpt?return_to=%2Finbox'}});
     if(!owner(request,env))throw new HttpError(403,'This inbox is available only to the AWC owner.');
     const rows=await env.DB.prepare('SELECT * FROM inquiries WHERE expires > ? ORDER BY created DESC LIMIT 100').bind(Math.floor(Date.now()/1000)).all();return page(inboxHTML(rows.results));
   }
   if(!['/api/session','/api/chat','/api/inquiry','/api/estimate','/api/voice-session','/api/crew-handoff','/api/crew-select','/api/callback'].includes(path))return json({error:'Not found'},404);
   if(request.method!=='POST')return json({error:'Method not allowed'},405);
   sameOrigin(request,env);const input=await body(request);
   ctx?.waitUntil(cleanup(env.DB).catch(()=>{}));
   if(path==='/api/session') {
     await rate(request,env,'session',12,3600);const id=crypto.randomUUID(),expires=Math.floor(Date.now()/1000)+DAY;
     await env.DB.prepare('INSERT INTO chat_sessions(id,history,expires,busy_until) VALUES(?,?,?,0)').bind(id,'[]',expires).run();
     return json({token:await tokenFor(env.SESSION_SECRET,id,expires),voiceAvailable:voiceAvailable(env),aiAvailable:env.AI_ENABLED==='true' && !!env.OPENAI_API_KEY,crew:{business_id:'aw_creatives',specialist_role:'concierge',callAvailable:(await callbackStatus(env)).available,liveHandoffAvailable:false}});
   }
   const id=await sessionId(request,env);
   // The signed website session owns tenant and role; visitor fields never select a business.
   if(path==='/api/callback') {
     const active=await env.DB.prepare('SELECT history FROM chat_sessions WHERE id=? AND expires>?').bind(id,Math.floor(Date.now()/1000)).first();
     if(!active)throw new HttpError(401,'Your conversation expired. Start again.');
     if(activeRole(JSON.parse(active.history))!=='concierge')throw new HttpError(403,'This specialist is available in chat; Autumn voice requires explicit selection.');
     try {return json(await createPublicCallback({env,sessionId:id,input,request,rate,counter}));}catch(error){throw new HttpError(error.status||503,error.status?error.message:'Callback is unavailable. Please request a consultation.');}
   }
   if(path==='/api/crew-handoff'||path==='/api/crew-select') {
     if((path==='/api/crew-handoff'&&input.accept!==true) || typeof input.shareContext!=='boolean')throw new HttpError(400,'Accept the specialist handoff and choose whether to carry context.');
     await rate(request,env,path==='/api/crew-select'?'role-select':'handoff',path==='/api/crew-select'?12:6,60);
     const now=Math.floor(Date.now()/1000);
     const row=await env.DB.prepare('UPDATE chat_sessions SET busy_until=? WHERE id=? AND expires>? AND busy_until<? RETURNING history').bind(now+35,id,now,now).first();
     if(!row)throw new HttpError(409,'Please wait or start a new conversation.');
     try {
       const history=JSON.parse(row.history),previous=history.at(-1);
       if(history.length>=20)throw new HttpError(429,'This conversation has reached its limit. Please use the inquiry form.');
       if(path==='/api/crew-handoff'&&!previous?.handoffOffer)throw new HttpError(403,'No authorized handoff is pending.');
       const sourceRole=activeRole(history),targetRole=path==='/api/crew-select'?input.role:input.targetRole||previous?.handoffOffer?.target_role;
       if(!Object.hasOwn(FLAGSHIP.specialists,targetRole))throw new HttpError(400,'Unknown specialist role.');
       if(path==='/api/crew-handoff'&&(!previous?.handoffOffer||previous.handoffOffer.target_role!==targetRole||previous.specialist_role!==sourceRole))throw new HttpError(403,'No authorized handoff is pending.');
       const source=resolveRoute({role:sourceRole}),target=resolveRoute({role:targetRole});
       const carry=sourceRole===targetRole?{context:{intent:input.shareContext?history.filter(t=>t.role==='user').at(-1)?.content||'':'',transcript:[]}}:handoff({source,target,accepted:true,shareContext:input.shareContext,context:{channel:'chat',transcript:history,intent:history.filter(t=>t.role==='user').at(-1)?.content||''}});
       const response=publicGuideResponse(targetRole,'',guideAnswer,{introduction:true,intent:carry.context.intent});
       // New role sees only explicitly shared bounded context; old role records never enter its model context.
       const nextHistory=[{role:'assistant',content:response.answer,specialist_role:targetRole,handoff_context:carry.context}];
       await env.DB.prepare('UPDATE chat_sessions SET history=? WHERE id=?').bind(JSON.stringify(nextHistory),id).run();
       return json({...response,mode:'prepared_role_handoff',contextShared:input.shareContext,voiceAvailable:targetRole==='concierge'&&voiceAvailable(env),callAvailable:targetRole==='concierge'&&(await callbackStatus(env)).available,events:[sanitizeEvent('crew_specialist_handoff_accepted',source,{channel:'chat',target_role:targetRole}),sanitizeEvent('crew_specialist_handoff_completed',target,{channel:'chat',target_role:targetRole}),sanitizeEvent('crew_specialist_started',target,{channel:'chat'})]});
     } finally {await env.DB.prepare('UPDATE chat_sessions SET busy_until=0 WHERE id=?').bind(id).run();}
   }
   if(path==='/api/voice-session') {
     if(input.consent!==true)throw new HttpError(400,'Please agree to the voice demo disclosure.');
     const active=await env.DB.prepare('SELECT history FROM chat_sessions WHERE id=? AND expires>?').bind(id,Math.floor(Date.now()/1000)).first();
     if(!active)throw new HttpError(401,'Your conversation expired. Please start again.');
     if(activeRole(JSON.parse(active.history))!=='concierge')throw new HttpError(403,'This specialist is available in chat; Autumn voice requires explicit selection.');
     // Independent website agent, reviewed published version and finite allowance. Never reuse BrightHome implicitly.
     const cap=Number(env.CREW_VOICE_SESSION_CAP);
     if(!voiceAvailable(env))throw new HttpError(503,'Voice preview is not enabled yet. Explore Crew with Autumn’s text guide or send an inquiry.');
     await rate(request,env,'voice',2,3600);const dailyLimit=Number(env.CREW_PUBLIC_DAILY_SESSION_CAP||24);if(!Number.isInteger(dailyLimit)||dailyLimit<1||dailyLimit>100)throw new HttpError(503,'Crew is temporarily unavailable.');if(!await counter(env.DB,'crew-public-day:'+new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date()),dailyLimit,Math.floor(Date.now()/1000)+2*DAY))throw new HttpError(429,'Today’s Crew session limit is reached. Please use the contact form.');
     const now=Math.floor(Date.now()/1000);
     if(!await counter(env.DB,'voice-session:'+id,1,now+DAY))throw new HttpError(429,'This conversation already requested a voice session. Use the text guide or inquiry form.');
     // No refunds or retries: failed/abandoned creations consume allowance too.
     if(!await counter(env.DB,'voice-allowance:'+env.CREW_VOICE_ALLOWANCE_ID,cap,253402300799))throw new HttpError(429,'Voice demo allowance is exhausted. Please use the text guide.');
     let response;
     try {response=await fetch('https://api.retellai.com/v3/create-web-call',{method:'POST',headers:{Authorization:'Bearer '+env.RETELL_API_KEY,'Content-Type':'application/json'},body:JSON.stringify({agent_id:env.CREW_RETELL_AGENT_ID,agent_version:/^\d+$/.test(env.CREW_RETELL_AGENT_VERSION)?Number(env.CREW_RETELL_AGENT_VERSION):env.CREW_RETELL_AGENT_VERSION,agent_override:{agent:{max_call_duration_ms:120000,data_storage_setting:'basic_attributes_only',contact_memory_config:{enable_read:false,enable_update:false},pre_session_tools:[],post_session_tools:[]}},metadata:{channel:'crew-website',business_id:'aw_creatives',specialist_role:'concierge'},retell_llm_dynamic_variables:{business:'AW Creatives',business_id:'aw_creatives',specialist:'Autumn Winters',specialist_id:'awc_concierge',role:'Customer Experience',demo_id:''}}),signal:AbortSignal.timeout(15000)});}catch{throw new HttpError(503,'Voice connection failed. Please use the text guide.');}
     if(!response.ok)throw new HttpError(503,'Voice connection failed. Please use the text guide.');
     const data=await response.json();
     if(typeof data.access_token!=='string'||typeof data.call_id!=='string'||data.transport!=='gateway'||!Array.isArray(data.ice_servers)||!Number.isFinite(data.expires_at)||data.expires_at<=Date.now())throw new HttpError(503,'Voice connection failed. Please use the text guide.');
     return json({access_token:data.access_token,call_id:data.call_id,transport:data.transport,ice_servers:data.ice_servers,expires_at:data.expires_at});
   }
   if(path==='/api/estimate') {
     await rate(request,env,'estimate',12,60);
     const active=await env.DB.prepare('SELECT history FROM chat_sessions WHERE id=? AND expires>?').bind(id,Math.floor(Date.now()/1000)).first();
     if(!active)throw new HttpError(401,'Your conversation expired. Please start again.');
     try{return json(estimate(input));}catch(error){if(error instanceof RangeError)throw new HttpError(400,error.message);throw error;}
   }
   if(path==='/api/chat') {
     const message=clean(input.message,1,800);await rate(request,env,'chat',env.AI_ENABLED==='true'?6:24,60);
     const now=Math.floor(Date.now()/1000);
     const row=await env.DB.prepare('UPDATE chat_sessions SET busy_until=? WHERE id=? AND expires>? AND busy_until<? RETURNING history').bind(now+35,id,now,now).first();
     if(!row)throw new HttpError(409,'Please wait for the current response, or start a new conversation.');
     try {
       const history=JSON.parse(row.history);
       if(history.length>=20)throw new HttpError(429,'This conversation has reached its limit. You can send your request using the form.');
       const specialistRole=activeRole(history);
       const roleResponse=publicGuideResponse(specialistRole,message,guideAnswer,{intent:history.filter(t=>t.handoff_context).at(-1)?.handoff_context.intent||''});
       if(env.AI_ENABLED!=='true' || specialistRole!=='concierge' || roleResponse.handoffOffer) {
         const answer=roleResponse.answer,route=resolveRoute({role:specialistRole});
         const events=[];
         if(!history.length)events.push(sanitizeEvent('crew_specialist_started',route,{channel:'chat'}));
         if(roleResponse.handoffOffer)events.push(sanitizeEvent('crew_specialist_handoff_offered',route,{channel:'chat',target_role:roleResponse.handoffOffer.target_role}));
         // A request is an intent event, not a booking, delivery or qualification assertion.
         if(/request.*consultation/i.test(message))events.push(sanitizeEvent('crew_consultation_requested',route,{channel:'chat'}));
         if(/request.*demo/i.test(message))events.push(sanitizeEvent('crew_demo_requested',route,{channel:'chat'}));
         if(/human|person|owner/i.test(message))events.push(sanitizeEvent('crew_human_handoff_requested',route,{channel:'chat',target_role:'human'}));
         history.push({role:'user',content:message},{role:'assistant',content:answer,specialist_role:specialistRole,handoffOffer:roleResponse.handoffOffer||null});
         await env.DB.prepare('UPDATE chat_sessions SET history=? WHERE id=?').bind(JSON.stringify(history),id).run();return json({...roleResponse,answer,mode:'guide',voiceAvailable:specialistRole==='concierge'&&voiceAvailable(env),callAvailable:specialistRole==='concierge'&&(await callbackStatus(env)).available,events});
       }
       if(!env.OPENAI_API_KEY)throw new HttpError(503,'Autumn is unavailable right now. You can still send an inquiry using the form.');
       if(/\b(price|pricing|cost|quote|budget|discount|refund|payment|insured|insurance)\b|how much|book.*(consultation|appointment)|confirm.*(consultation|appointment)/i.test(message)) {
         const answer='AWC confirms pricing, scope and consultation availability personally. I can help you prepare a request, but I cannot issue a quote or confirm an appointment. Use “Request a consultation” or the contact form and tell us what you want to improve, your project needs and any timing preferences.';
         history.push({role:'user',content:message},{role:'assistant',content:answer});
         await env.DB.prepare('UPDATE chat_sessions SET history=? WHERE id=?').bind(JSON.stringify(history),id).run();return json({answer});
       }
       const messages=[{role:'system',content:SYSTEM},...history.slice(-8).map(({role,content})=>({role,content})),{role:'user',content:message}];
       if(encoder.encode(JSON.stringify(messages)).length>14000)throw new HttpError(413,'This conversation is too long. Please submit an inquiry.');
       // Reserve two cents BEFORE each model request. No refunds/retries, including failures.
       // At current pinned model prices, <=14k input UTF-8 bytes and 350 output tokens cost <0.02 USD.
       if(!await counter(env.DB,`budget:${monthKey()}`,500,now+40*DAY))throw new HttpError(429,'Autumn has reached her monthly usage limit. Please use the inquiry form.');
       const response=await fetch('https://api.openai.com/v1/chat/completions',{method:'POST',headers:{Authorization:`Bearer ${env.OPENAI_API_KEY}`,'Content-Type':'application/json'},body:JSON.stringify({model:MODEL,messages,max_tokens:350,temperature:0.2,store:false}),signal:AbortSignal.timeout(25000)});
       if(!response.ok)throw new HttpError(503,'Autumn is unavailable right now. Please use the inquiry form.');
       const data=await response.json();let answer=data.choices?.[0]?.message?.content;
       if(typeof answer!=='string'||!answer.trim())throw new HttpError(503,'Please use the inquiry form so AWC can help.');
       answer=answer.slice(0,2000);
       if(/(?:\$\s?\d|\d\s?(?:dollars|USD)|(?:booking|appointment|consultation)\s+(?:is\s+)?confirmed|I(?:'ve| have)\s+(?:sent|booked|emailed|scheduled|saved))/i.test(answer)) answer='Pricing, scheduling and commitments need AWC’s confirmation. Please use the inquiry form with your project details; consultation requests are not confirmed appointments.';
       history.push({role:'user',content:message},{role:'assistant',content:answer});
       await env.DB.prepare('UPDATE chat_sessions SET history=? WHERE id=?').bind(JSON.stringify(history),id).run();return json({answer});
     } finally {await env.DB.prepare('UPDATE chat_sessions SET busy_until=0 WHERE id=?').bind(id).run();}
   }
   await rate(request,env,'inquiry',3,3600);
   const name=clean(input.name,1,100),email=clean(input.email,3,254),interest=clean(input.interest,1,100);let message=clean(input.message,5,3000);
   if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||/[\r\n]/.test(email)||input.consent!==true||input.website)throw new HttpError(400,'Please check your email and consent to sending these details.');
   if(input.attachEstimate===true) {
     try {message+='\n\nVisitor-selected preliminary estimate:\n'+estimate(input.estimate).summary;}catch(error){if(error instanceof RangeError)throw new HttpError(400,error.message);throw error;}
   }
   if(!/^[a-f0-9-]{36}$/.test(input.requestId||''))throw new HttpError(400,'Invalid request reference.');
   const existing=await env.DB.prepare('SELECT id,mail_status,session FROM inquiries WHERE id=?').bind(input.requestId).first();
   if(existing) {if(existing.session!==id)throw new HttpError(409,'Please use a new request reference.');return json({reference:existing.id,emailStatus:existing.mail_status,saved:true});}
   const chat=await env.DB.prepare('SELECT history FROM chat_sessions WHERE id=? AND expires>?').bind(id,Math.floor(Date.now()/1000)).first();
   if(!chat)throw new HttpError(401,'Your conversation expired. Please start again.');
   const now=Math.floor(Date.now()/1000);
   const row={id:input.requestId,session:id,name,email,interest,message,transcript:input.attachConversation===true?JSON.stringify(JSON.parse(chat.history).map(({role,content})=>({role,content}))):'[]',created:now};
   const inserted=await env.DB.prepare('INSERT OR IGNORE INTO inquiries(id,session,name,email,interest,message,transcript,created,expires,mail_status,status) VALUES(?,?,?,?,?,?,?,?,?,\'pending\',\'new\') RETURNING id').bind(row.id,id,name,email,interest,message,row.transcript,now,now+90*DAY).first();
   if(!inserted)throw new HttpError(409,'Your request is already being processed. Please retry to retrieve its status.');
   const mail=await notify(row,env);
   await env.DB.prepare('UPDATE inquiries SET mail_status=?,provider_id=? WHERE id=?').bind(mail.status,mail.provider,row.id).run();
   return json({reference:row.id,saved:true,emailStatus:mail.status},201);
  }catch(error) {if(error instanceof HttpError)return json({error:error.message},error.status);console.error('AWC request failed',error?.name||'Error');return json({error:'The service is temporarily unavailable. Your form entries are still here; please try again.'},503);}
 }};
}
