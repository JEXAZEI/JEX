// ═══════════════════════════════════════════════
// CONFIG — paste your Supabase values here
// ═══════════════════════════════════════════════
const SUPABASE_URL = 'https://hahxemgfkorglaoywybq.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_-moLk6DXyj8L41Ope-RAXw_3YPkyv_8';
const SESSION_KEY = 'jex-session-v3';
const APP_VERSION = '1.0.0';
// jex_users/jex_pending grant anon/authenticated column-level SELECT on
// everything except password/sec_a (see the password-hash-fix migration),
// and — since the email-pii-exposure-fix migration — except email and
// notification_email too (jex_pending: email only). A bare select=* is a
// table-level operation and fails outright under a column-only grant, so
// every fetch of these two tables must explicitly list columns.
// Centralized here so every call site stays in sync. email/notification_email
// are deliberately NOT in this bulk list any more — every legitimate reader
// gets them through a scoped RPC instead (see rpc_resolve_login_identity,
// rpc_google_session_match, rpc_admin_get_all_emails,
// rpc_get_company_team_contacts).
const JEX_USERS_SAFE_SELECT = 'id,name,username,role,status,cash,holdings,shorts,watchlist,fund_units,description,app_status,sec_q,auth_provider,auth_uid,created_at,classroom_id,email_notifications,is_test_account,last_login_at,departed_at';
const JEX_PENDING_SAFE_SELECT = 'id,name,role,sec_q,description,ts,created_at,classroom_id,username,auth_provider,email_verified,auth_uid';

// Headers carry the CURRENT user's own Supabase Auth access token when one exists
// (real per-user identity, needed for RLS to ever enforce anything per-row), falling
// back to the shared anon key otherwise — e.g. logged out, or a legacy account that
// hasn't been migrated to real auth yet. supaAuth is declared further down; guarded
// here since sb is defined before it.
// supabase-js v2 serializes concurrent auth.getSession() calls behind an
// internal lock (to avoid racing a token refresh) -- loadAll() fires dozens
// of requests via Promise.all, and each one calling getSession() itself
// turned that "parallel" fetch into dozens of queued lock acquisitions
// before any request could even start, badly slowing down every page load.
// _authTokenCache is kept in sync by the onAuthStateChange listener below
// (which fires once immediately with the current session, then again on
// every sign-in/out/refresh), so most calls here just read the cache
// instead of touching the lock at all.
let _authTokenCache={ready:false,token:null};
// Before the cache is warm (the very first loadAll(), racing the async
// initial onAuthStateChange event), multiple concurrent callers would each
// still hit the lock independently -- sharing one in-flight getSession()
// call between them collapses that back down to a single lock acquisition.
let _authTokenInflight=null;
async function sbAuthToken(){
  if(typeof supaAuth==='undefined'||!supaAuth)return SUPABASE_ANON_KEY;
  if(_authTokenCache.ready)return _authTokenCache.token||SUPABASE_ANON_KEY;
  try{
    if(!_authTokenInflight){
      _authTokenInflight=supaAuth.auth.getSession().finally(()=>{_authTokenInflight=null;});
    }
    const{data}=await _authTokenInflight;
    if(data&&data.session&&data.session.access_token)return data.session.access_token;
  }catch(e){}
  return SUPABASE_ANON_KEY;
}
// A request that gets no response at all (a hung connection -- seen in the
// field as an OPTIONS preflight that sent fine but never got a reply back)
// leaves a bare fetch() awaiting forever, with nothing downstream able to
// recover: loadAll() runs before checkGoogleSession() even starts, so its
// own 15s timeout around checkGoogleSessionInner() never gets a chance to
// fire if the hang happens here instead. Every sb.* method funnels through
// this so any single stuck request anywhere in the app fails fast with a
// clear error instead of leaving the page stuck on a loading screen
// indefinitely.
async function fetchWithTimeout(url,options,timeoutMs=20000){
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),timeoutMs);
  try{
    return await fetch(url,{...options,signal:controller.signal});
  }catch(e){
    if(e.name==='AbortError')throw new Error('Request timed out — check your connection and try again');
    throw e;
  }finally{
    clearTimeout(timer);
  }
}
// A read is always safe to retry -- unlike a write, there's no risk of a
// retried GET double-applying anything if the first attempt actually
// succeeded server-side but the response got lost. Seen in the field as an
// intermittent 502 from Supabase's own edge on an otherwise-ordinary GET
// (a real backend hiccup, not a CORS/browser/extension issue). Covers two
// distinct failure shapes: a 502 with no CORS headers on the error page
// makes fetch() itself reject (network-level "Failed to fetch"), while a
// clean 5xx WITH proper headers resolves normally and only fails the
// `!r.ok` check afterward -- retrying the whole operation, not just the
// raw fetch, catches both. Deliberately NOT applied to post/patch/del/rpc:
// those can have side effects, and blindly retrying a write whose response
// was lost (rather than a write that never happened at all) risks
// applying it twice.
async function retryable(fn,attempts=3,baseDelayMs=400){
  let lastErr;
  for(let i=0;i<attempts;i++){
    try{return await fn();}
    catch(e){lastErr=e;if(i<attempts-1)await new Promise(r=>setTimeout(r,baseDelayMs*(i+1)));}
  }
  throw lastErr;
}
const sb = {
  url:(t,q='')=>SUPABASE_URL+'/rest/v1/'+t+(q?'?'+q:''),
  async headers(extra){
    const token=await sbAuthToken();
    return {'Content-Type':'application/json','apikey':SUPABASE_ANON_KEY,'Authorization':'Bearer '+token,...(extra||{})};
  },
  async get(t,q=''){const d=await retryable(async()=>{
      const h=await this.headers({'Accept':'application/json'});
      const r=await fetchWithTimeout(this.url(t,q),{headers:h});
      if(!r.ok)throw new Error(await r.text());
      return r.json();
    });
    // Defense in depth: the database itself now revokes SELECT on these columns
    // (see the password-hash-fix migration), so this is a no-op in practice —
    // kept in case that revoke is ever missing on a given project.
    if(t==='jex_users'&&Array.isArray(d))d.forEach(u=>{delete u.password;delete u.sec_a;});return d;},
  // There is no post/patch/del here any more, and there cannot be one.
  //
  // Every mutation in JEX goes through an RPC -- all ~110 of them, including
  // registration, bug reports and verification codes. Nothing in this file ever
  // called sb.post/patch/del; they sat unused.
  //
  // As of close_anon_writes_migration.sql that is no longer a convention, it is
  // enforced: INSERT, UPDATE and DELETE are revoked from anon and authenticated
  // on every jex_ table, and revoked from the schema's default privileges so a
  // table added later does not arrive open. A raw write from this client would
  // now fail with a permission error -- at runtime, in front of a student.
  //
  // Before that migration, anon -- the role a browser uses BEFORE anyone signs
  // in, whose key is in the page source by design -- held INSERT on
  // jex_limit_orders. A forged resting order naming another student would have
  // been executed by rpc_match_limit_order_book, which verifies the named owner
  // holds the shares but not that they placed the order.
  //
  // If something genuinely needs to write a table, it needs an RPC. Putting
  // these back would only move the failure later.
  async rpc(fn,params){
    // Deadlock retry, and ONLY deadlock. See retryable() above for why writes
    // are otherwise never retried: a write whose RESPONSE was lost may well
    // have landed, and repeating it would apply it twice.
    //
    // A deadlock abort is the one exception, because Postgres guarantees the
    // losing transaction rolled back completely -- nothing was applied, so
    // re-running it is safe.
    //
    // Which pairs can actually deadlock was measured, not guessed: every FOR
    // UPDATE in every RPC, in source order. jex_companies before jex_users is
    // unanimous across all ten functions that take both, so the trade-versus-
    // dividend collision this comment used to describe cannot happen. Two
    // other pairs disagree, and both are live:
    //
    //   jex_funds -> jex_companies   rpc_fund_buy/sell/short/cover_short
    //   jex_companies -> jex_funds   rpc_fill_limit_vs_pool,
    //                                rpc_match_limit_order_book
    //
    //   jex_users -> jex_funds       rpc_fund_deposit, rpc_fund_withdraw
    //   jex_funds -> jex_users       rpc_fill_limit_vs_pool,
    //                                rpc_match_limit_order_book
    //
    // The first one is the reachable one: a manager buying ACME for their fund
    // locks the fund and then waits for ACME, while any browser's 3-second
    // matching poll locks ACME and then waits for that same fund because it
    // owns a resting order. Every client runs that poll, so the collision needs
    // no coincidence beyond a fund trading a ticker it also has an order on.
    //
    // Postgres picks a victim and aborts it; without this, a student sees a raw
    // "deadlock detected" and their trade simply did not happen.
    //
    // The real fix is one consistent lock order server-side; this keeps a
    // classroom moving in the meantime, and stays worth having afterwards.
    // The randomised backoff is so the two colliding transactions do not line
    // up and collide again on the retry.
    const DEADLOCK=/40P01|40001|deadlock detected|could not serialize/i;
    for(let attempt=0;;attempt++){
      const h=await this.headers({'Accept':'application/json'});
      const r=await fetchWithTimeout(SUPABASE_URL+'/rest/v1/rpc/'+fn,{method:'POST',headers:h,body:JSON.stringify(params||{})});
      if(!r.ok){
        const body=await r.text();
        // A response we actually received and can read. A network-level
        // rejection never reaches here -- fetchWithTimeout throws, and that
        // propagates untouched, because an unanswered write must not repeat.
        if(attempt<2&&DEADLOCK.test(body)){
          await new Promise(res=>setTimeout(res,120+Math.random()*280));
          continue;
        }
        throw new Error(body);
      }
      // `returns void` RPCs (e.g. rpc_admin_clear_client_errors) come back as an
      // empty 204 body -- r.json() on an empty body throws "Unexpected end of
      // JSON input", so read as text first and only parse if there's anything there.
      const t=await r.text();return t?JSON.parse(t):null;
    }
  }
};
// Calls an RPC and swallows any failure (permission-denied for a role that
// legitimately shouldn't have access, network hiccup, etc.) into `null`
// instead of throwing — used for RPCs that are only meaningful for SOME
// callers (e.g. admin-only bulk data merged in opportunistically) where a
// non-admin's expected rejection should never break the wider load.
async function safeRpc(fn,params){try{return await sb.rpc(fn,params);}catch(e){return null;}}
const isConfigured=()=>SUPABASE_URL!=='YOUR_SUPABASE_URL'&&SUPABASE_ANON_KEY!=='YOUR_SUPABASE_ANON_KEY';
// ── Client-side error/failure logging ─────────────────────
// Reports genuinely uncaught errors to an admin-only log (see the
// client-error-logging migration) -- normal validation rejections are
// already caught by the code that triggers them and shown via toast(),
// so they never reach here; only real bugs do. Deliberately does not use
// safeRpc/sb.rpc's own error surface (a failed report must never itself
// throw a second uncaught error) and de-dupes identical errors within one
// page load so a loop that errors every frame doesn't flood the log.
const _reportedErrors=new Set();
function reportClientError(message,stack,source){
  try{
    if(!isConfigured())return;
    const key=String(message)+'|'+String(source||'');
    if(_reportedErrors.has(key))return;
    _reportedErrors.add(key);
    sb.rpc('rpc_report_client_error',{
      p_message:String(message||'').slice(0,500),
      p_stack:String(stack||'').slice(0,2000),
      p_source:String(source||'').slice(0,300),
      p_url:typeof location!=='undefined'?location.href:null
    }).catch(()=>{});
  }catch(e){}
}
if(typeof window!=='undefined'){
  window.addEventListener('error',e=>{
    reportClientError(e.message,e.error&&e.error.stack,(e.filename||'')+(e.lineno?':'+e.lineno:''));
  });
  window.addEventListener('unhandledrejection',e=>{
    const r=e.reason;
    reportClientError(r&&r.message?r.message:String(r),r&&r.stack,'unhandledrejection');
  });
}
// Used for Google Sign-In and (Phase 1) migrated local accounts — all other data
// access stays on the sb wrapper above, which itself borrows this client's session
// token when one exists (see sbAuthToken below).
let supaAuth=null;
// True for the whole page load a password-reset link was opened on. Guards checkGoogleSession()
// (see below) from racing the PASSWORD_RECOVERY event: that event fires asynchronously, and if
// checkGoogleSession()'s own getSession() call resolves first, it would otherwise treat the
// brand-new recovery session exactly like a returning Google login and silently sign the browser
// into the target account — skipping the "set new password" screen entirely. The URL itself is
// also checked synchronously as a second, ordering-independent signal, since Supabase's redirect
// link carries a recovery marker (type=recovery) before the SDK has even parsed it into an event.
let _passwordRecoveryActive=/type=recovery/.test(window.location.hash)||/type=recovery/.test(window.location.search);
// True for the whole page load a Google OAuth redirect landed back on --
// Supabase's return URL carries either #access_token=... (implicit flow) or
// ?code=... (PKCE) before the SDK has parsed/exchanged it into a session.
// Used only to keep the "Connecting..." splash up through checkGoogleSession()
// instead of flashing the login screen in between: without a saved
// localStorage session yet (this may be this browser's first-ever visit),
// loadAll()'s own renders show the login screen while checkGoogleSession()
// is still working out that this is actually a just-completed Google
// sign-in, which read as a jarring "back to login" flash right after
// approving on Google's consent screen. Cleared once checkGoogleSession()
// settles either way (see its finally block below).
let _oauthReturnActive=!_passwordRecoveryActive&&(/access_token=/.test(window.location.hash)||/[?&]code=/.test(window.location.search));
// A recovery session is otherwise indistinguishable from a normal signed-in session once
// persisted — if someone opens a reset link and then just closes the tab without setting a
// new password, that live session would still be sitting in localStorage on the next visit,
// and _passwordRecoveryActive (in-memory, reset every page load) can't catch that later visit.
// Remembering this specific session's access_token here (durable, survives a reload) lets
// checkGoogleSession() keep refusing to auto-login with THIS session while not affecting any
// later, genuine login by the same person (which mints a different token entirely).
const RECOVERY_TOKEN_KEY='jex-recovery-token';
try{
  if(isConfigured()&&typeof window.supabase!=='undefined'){
    supaAuth=window.supabase.createClient(SUPABASE_URL,SUPABASE_ANON_KEY);
    // A password-reset email link lands back here with a PASSWORD_RECOVERY event.
    // Force out of any existing app session and show the "set new password" form,
    // regardless of what the page happened to be showing before the link was clicked.
    supaAuth.auth.onAuthStateChange((event,session)=>{
      // Fires once immediately with the current session (whatever it is),
      // then again on every sign-in/out/refresh -- keeps sbAuthToken()'s
      // cache correct without it ever needing to call getSession() itself.
      _authTokenCache={ready:true,token:(session&&session.access_token)||null};
      // USER_UPDATED is this tab's own updateUser. A confirmation link opened
      // in another tab reaches this one as that tab's SIGNED_IN (supabase-js
      // relays auth events between tabs), so a pending change re-reads then
      // too, or the "waiting for you to confirm" note outlived the click.
      if(event==='USER_UPDATED'||(UI.pendingEmail&&(event==='SIGNED_IN'||event==='TOKEN_REFRESHED')))refreshOwnEmail();
      if(event==='PASSWORD_RECOVERY'){
        _passwordRecoveryActive=true;
        if(session&&session.access_token){try{localStorage.setItem(RECOVERY_TOKEN_KEY,session.access_token);}catch(e){}}
        UI.userId=null;
        try{localStorage.removeItem(SESSION_KEY);}catch(e){}
        UI.loginView='recover-pw';
        render();
      }
    });
  }
}catch(e){console.warn('Supabase Auth client init failed:',e);}
// ── Password hashing ─────────────────────────────────────
// Only used to hash a NEWLY chosen password before writing it — checking
// an EXISTING password/security-answer against what's on file happens
// server-side now (verify_legacy_password / verify_legacy_security_answer
// RPCs), since the database no longer lets the client read those columns
// back at all.
async function hashPw(pw){
  const buf=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(String(pw)));
  return Array.from(new Uint8Array(buf)).map(b=>b.toString(16).padStart(2,'0')).join('');
}

// ═══════════════════════════════════════════════
// STATE
// ═══════════════════════════════════════════════
let DB={startCash:{},capitalRaised:null,users:[],pending:[],companies:[],news:[],ipoApps:[],dilApps:[],delistApps:[],trades:[],dividends:[],buybacks:[],
  announcements:[],limitOrders:[],activity:[],shareClasses:[],classApps:[],votes:[],ballots:[],
  notifications:[],halts:[],priceAlerts:[],stopLossOrders:[],nwHistory:[],
  companyMembers:[],founderAllocations:[],classrooms:[],flags:[],minutes:[],divApprovals:[],bugReports:[],funds:[],indexHistory:[],snapshots:[],clientErrors:[],retentionCandidates:[],
  session:{id:1,status:'closed',label:'Session closed',ends_at:null,scheduled_open:null,scheduled_close:null,starting_cash:10000,sheets_url:null,circuit_breaker_pct:20,session_open_prices:{},circuit_cooldowns:{},session_started_at:null,jxi_open_value:null,budget_warning_threshold:500,dividend_approval_threshold:1000,price_band_pct:30,order_rate_limit:10,
    weekly_schedule:{sun:{enabled:false,open:{h:16,m:0},close:{h:18,m:30}},mon:{enabled:false,open:{h:16,m:0},close:{h:18,m:30}},tue:{enabled:false,open:{h:16,m:0},close:{h:18,m:30}},wed:{enabled:false,open:{h:16,m:0},close:{h:18,m:30}},thu:{enabled:false,open:{h:16,m:0},close:{h:18,m:30}},fri:{enabled:false,open:{h:16,m:0},close:{h:18,m:30}},sat:{enabled:false,open:{h:16,m:0},close:{h:18,m:30}}},
    weekly_active:false,weekly_override:false}};
let SHEETS_URL=null;
let _realtimeChannels=[];

// Leading-edge coalescer for realtime repaints.
//
// The old version was a pure 150ms trailing debounce: EVERY update waited
// 150ms even when nothing had preceded it, and a burst whose events landed
// more than 150ms apart -- which is normal, since one trade emits a
// jex_companies UPDATE and a jex_trades INSERT as separate messages -- got a
// full re-render each. That is why one trade produced two or three renders,
// and render() destroys and rebuilds every Chart.js instance on the page.
//
// Now the first event repaints immediately (0ms, not 150ms) and anything
// arriving inside the window collapses into a single trailing repaint. Both
// faster and cheaper than before.
const RT_MIN_GAP=200;
let _rtLastRender=0,_rtPendingRender=false;
function scheduleBackgroundRender(){
  const since=Date.now()-_rtLastRender;
  if(since>=RT_MIN_GAP){_rtLastRender=Date.now();renderBackground();return;}
  if(_rtPendingRender)return;
  _rtPendingRender=true;
  setTimeout(()=>{_rtPendingRender=false;_rtLastRender=Date.now();renderBackground();},RT_MIN_GAP-since);
}
let _rtBackoff=0;
// True only between a confirmed channel join and the socket closing. This
// is the health signal autoRefresh backs off against -- deliberately NOT
// "an event arrived recently", because a quiet market produces no events
// and that would look identical to a dead connection.
let _rtJoined=false;
// Bumped whenever newer state lands here between polls: a realtime event, a
// row an RPC just returned, a trade's result. A poll whose reads went out
// before a bump would put older data back over newer, so it leaves those
// tables alone this time and the next sweep reconciles.
let _stateEpoch=0;
function realtimeHealthy(){return _rtJoined&&_realtimeChannels.length>0;}
function subscribeRealtime(){
  if(!SUPABASE_URL||SUPABASE_URL==='YOUR_SUPABASE_URL')return;
  // Unsubscribe from any existing channels
  _realtimeChannels.forEach(ch=>{try{ch.unsubscribe();}catch(e){}});
  _realtimeChannels=[];
  const wsUrl=SUPABASE_URL.replace('https://','wss://').replace('http://','ws://');
  // Use Supabase Realtime REST API via SSE (works without SDK)
  // Subscribe to key tables via postgres_changes
  // jex_notifications deliberately excluded -- Supabase Realtime's
  // postgres_changes broadcasts the full row of every change to every
  // subscribed client, straight from WAL replication, completely bypassing
  // PostgREST's anon/authenticated grants (there's no RLS on this schema to
  // scope it with). Notifications are per-user by nature, so there is no
  // safe way to put this table on a shared realtime channel -- the
  // handleRealtimeUpdate() 'user_id===UI.userId' check below only filters
  // what the client CHOOSES to display, not what already arrived over the
  // wire. Notifications now rely on the ~15-20s autoRefresh() poll instead
  // (through rpc_get_my_notifications, safely scoped server-side). See the
  // notification-privacy-fix migration for the production-side caveat this
  // alone can't fully close (whether jex_notifications is actually in the
  // supabase_realtime publication needs checking directly).
  const tables=['jex_companies','jex_trades','jex_announcements',
    'jex_halts','jex_session','jex_limit_orders','jex_news','jex_votes',
    'jex_dividends','jex_buybacks','jex_founder_allocations','jex_share_classes'];
  // Build a single channel for all tables
  const channelName='jex-realtime-'+Math.random().toString(36).slice(2);
  const eventsUrl=SUPABASE_URL+'/realtime/v1/websocket?vsn=1.0.0&apikey='+SUPABASE_ANON_KEY;
  
  try{
    const ws=new WebSocket(eventsUrl);
    let heartbeatInterval;
    // Detach before closing. A socket closed here by a newer subscribe still
    // ran its own onclose, which scheduled another subscribe, which closed the
    // newer socket -- a reconnect loop about once a second after any re-login.
    _realtimeChannels.push({unsubscribe:()=>{ws.onclose=ws.onerror=ws.onmessage=ws.onopen=null;clearInterval(heartbeatInterval);ws.close();}});
    
    ws.onopen=()=>{
      // Join channel -- topic must be this client's own unique channel name
      // (channelName, generated above), not a literal 'realtime:*' wildcard.
      // Supabase's Realtime protocol is per-channel: the server matches
      // incoming WAL changes against each joined channel's own
      // config.postgres_changes list, keyed by the channel's topic, not by
      // any special wildcard string -- a topic the server doesn't recognize
      // as a real channel silently never receives events, even though the
      // connection itself stays open and looks healthy.
      ws.send(JSON.stringify({topic:'realtime:'+channelName,event:'phx_join',payload:{config:{broadcast:{self:false},presence:{key:''},postgres_changes:tables.map(t=>({event:'*',schema:'public',table:t}))}},ref:'1'}));
      // Heartbeat every 30s
      heartbeatInterval=setInterval(()=>{
        if(ws.readyState===1)ws.send(JSON.stringify({topic:'phoenix',event:'heartbeat',payload:{},ref:'hb'}));
      },30000);
      // Only means the raw WebSocket opened -- NOT that the phx_join above
      // was actually accepted. A rejected join (bad config, permission
      // issue, etc.) leaves the socket open and this log still fires, with
      // no events ever arriving and nothing else printed anywhere -- see
      // the ref:'1' reply handling in onmessage below, which is what
      // actually confirms the join succeeded or says why it didn't.
      console.log('JEX Realtime connected (socket open; waiting on join confirmation)');
    };

    ws.onmessage=e=>{
      try{
        const msg=JSON.parse(e.data);
        // Phoenix's reply to the phx_join sent in onopen (ref:'1') --
        // previously ignored entirely, so a rejected join (the socket
        // stays open either way) was indistinguishable from a working one
        // until events silently never arrived.
        if(msg.ref==='1'&&msg.event==='phx_reply'){
          if(msg.payload?.status==='ok'){_rtBackoff=0;_rtJoined=true;console.log('JEX Realtime: channel join confirmed, subscribed to',tables.join(', '));}
          else console.warn('JEX Realtime: channel join REJECTED:',JSON.stringify(msg.payload));
          return;
        }
        if(msg.event==='postgres_changes'||msg.event==='INSERT'||msg.event==='UPDATE'||msg.event==='DELETE'){
          // The raw socket gets Realtime's wire shape -- {table, type, record,
          // old_record}. new/old/eventType are what supabase-js renames them to,
          // and reading only those left every event applying nothing.
          const d=msg.payload?.data||msg.payload||{};
          handleRealtimeUpdate(d.table,d.type||d.eventType||msg.event,d.record||d.new,d.old_record||d.old);
        }
      }catch(err){console.warn('JEX Realtime: failed to parse message:',err.message,e.data);}
    };

    ws.onerror=(e)=>{ clearInterval(heartbeatInterval); _rtJoined=false; console.warn('JEX Realtime: WebSocket error',e); };
    ws.onclose=(e)=>{
      clearInterval(heartbeatInterval);
      _rtJoined=false;
      // CloseEvent carries a real code/reason (e.g. 1006 abnormal closure,
      // 1002 protocol error, or an application-specific 4xxx code) --
      // logged since this fires on every disconnect, including ones a
      // firewall/proxy caused before the connection ever really opened.
      console.warn('JEX Realtime: connection closed (code '+e.code+(e.reason?', reason: '+e.reason:'')+') -- reconnecting in 5s');
      // Reconnect fast, then back off. A flat 5s meant every drop cost a
      // guaranteed 5 seconds of missed trades and session changes, and drops
      // are routine (sleep/wake, wifi switch, proxy idle timeout). Start at
      // 1s so the common transient case is nearly invisible, doubling to 30s
      // so a genuinely dead endpoint is not hammered.
      if(UI.userId){
        _rtBackoff=Math.min(_rtBackoff?_rtBackoff*2:1000,30000);
        setTimeout(subscribeRealtime,_rtBackoff);
      }
    };
  }catch(e){
    console.warn('Realtime unavailable, falling back to polling:',e.message);
  }
}

// Add a row the server just returned, or merge it into the copy already here.
// Realtime now delivers the same INSERT, often while the caller is still
// awaiting something after its RPC, and a plain push then stored it twice --
// a dividend counted double on the leaderboard, a limit order whose second
// copy stayed "open" after the first was cancelled.
function upsertById(list,row,atFront,key){
  key=key||'id';
  _stateEpoch++;
  const cur=list.find(x=>x[key]===row[key]);
  if(cur)return Object.assign(cur,row);
  if(atFront)list.unshift(row);else list.push(row);
  return row;
}
function handleRealtimeUpdate(table,event,newRow,oldRow){
  // The one remaining gap in realtime's visibility: everything up through
  // the channel join being confirmed was already logged, but a
  // postgres_changes event actually arriving here (or not) was silent
  // either way -- needed to tell "events aren't arriving at all" apart
  // from "they arrive but something after this point doesn't apply them."
  console.log('JEX Realtime: received',event,'on',table,UI.userId?'':'(ignored -- not logged in)');
  if(!UI.userId)return;
  _stateEpoch++;
  const wasRendering=false;
  switch(table){
    case 'jex_companies':
      // By ticker too: createClassroomIndex stores a local row before the
      // server's id is known, and the two never merged.
      if(newRow){const idx=DB.companies.findIndex(c=>c.id===newRow.id||(newRow.ticker&&c.ticker===newRow.ticker));if(idx>=0)Object.assign(DB.companies[idx],newRow);else if(event==='INSERT')DB.companies.push(newRow);}
      break;
    case 'jex_trades':
      if(newRow&&!DB.trades.find(t=>t.id===newRow.id))DB.trades.unshift(newRow);
      break;
    case 'jex_announcements':
      if(newRow&&event==='INSERT'){if(!DB.announcements.find(a=>a.id===newRow.id))DB.announcements.unshift(newRow);}
      else if(event==='DELETE'&&oldRow)DB.announcements=DB.announcements.filter(a=>a.id!==oldRow.id);
      break;
    // jex_notifications is no longer subscribed via realtime at all (see
    // subscribeRealtime() -- notifications now arrive via the periodic
    // poll instead, since realtime has no way to scope a per-user table
    // without RLS). This case is unreachable; kept only so an unexpected
    // event for this table fails safe (does nothing) instead of erroring.
    case 'jex_notifications':
      break;
    case 'jex_halts':
      if(event==='INSERT'&&newRow&&!DB.halts.find(h=>h.ticker===newRow.ticker))DB.halts.push(newRow);
      else if(event==='DELETE'&&oldRow)DB.halts=DB.halts.filter(h=>h.ticker!==oldRow.ticker);
      break;
    case 'jex_session':
      if(newRow){
        const wasOpen=DB.session.status==='open';
        Object.assign(DB.session,newRow);
        const isNowOpen=DB.session.status==='open';
        const isNowClosed=DB.session.status==='closed';
        if(!wasOpen&&isNowOpen){
          // Session just opened for this user
          activateAfterHoursOrders();
          recordSessionOpenPrices();
          toast('🟢 Trading session is now open!');
        } else if(wasOpen&&isNowClosed){
          toast('🔴 Trading session has closed.');
          // Expire day orders locally
          DB.limitOrders.filter(o=>o.status==='open'&&o.order_type==='day').forEach(o=>o.status='expired');
        }
      }
      break;
    case 'jex_limit_orders':
      if(newRow){const idx=DB.limitOrders.findIndex(o=>o.id===newRow.id);if(idx>=0)Object.assign(DB.limitOrders[idx],newRow);else if(event==='INSERT')DB.limitOrders.push(newRow);}
      break;
    case 'jex_news':
      if(newRow&&event==='INSERT'&&!DB.news.find(n=>n.id===newRow.id))DB.news.unshift(newRow);
      else if(event==='DELETE'&&oldRow)DB.news=DB.news.filter(n=>n.id!==oldRow.id);
      break;
    case 'jex_votes':
      if(newRow){const idx=DB.votes.findIndex(v=>v.id===newRow.id);if(idx>=0)Object.assign(DB.votes[idx],newRow);else if(event==='INSERT')DB.votes.unshift(newRow);}
      break;
    // Dividends/buybacks are insert-only -- paying one or completing a
    // buyback creates the record and it's never edited afterward, so
    // there's no matching UPDATE case to handle (mirrors DB.dividends.push
    // /DB.buybacks.push at every existing call site -- nothing anywhere
    // else in the app patches an existing row in either table).
    case 'jex_dividends':
      if(newRow&&event==='INSERT'&&!DB.dividends.find(d=>d.id===newRow.id))DB.dividends.push(newRow);
      break;
    case 'jex_buybacks':
      if(newRow&&event==='INSERT'&&!DB.buybacks.find(b=>b.id===newRow.id))DB.buybacks.push(newRow);
      break;
    // A founder allocation is proposed (INSERT, status='pending') then
    // later reviewed (UPDATE, status flips to 'approved'/'rejected') --
    // see rpc_review_founder_allocation.
    case 'jex_founder_allocations':
      if(newRow){const idx=DB.founderAllocations.findIndex(a=>a.id===newRow.id);if(idx>=0)Object.assign(DB.founderAllocations[idx],newRow);else if(event==='INSERT')DB.founderAllocations.unshift(newRow);}
      break;
    // Share classes are keyed by their own ticker (e.g. ACME.B), not a
    // separate id column -- matches the existing local mutation pattern
    // (app.js's own DB.shareClasses.filter(c=>c.ticker!==ticker) delete).
    case 'jex_share_classes':
      if(event==='DELETE'&&oldRow){DB.shareClasses=DB.shareClasses.filter(c=>c.ticker!==oldRow.ticker);}
      else if(newRow){const idx=DB.shareClasses.findIndex(c=>c.ticker===newRow.ticker);if(idx>=0)Object.assign(DB.shareClasses[idx],newRow);else if(event==='INSERT')DB.shareClasses.push(newRow);}
      break;
  }
  // Debounced re-render
  const blockReason=userIsFillingForm();
  if(blockReason)console.warn('JEX Realtime: applied the update but skipped re-rendering because',blockReason);
  if(!blockReason)scheduleBackgroundRender();
}
let _lastActivity=Date.now();
const INACTIVITY_TIMEOUT=30*60*1000; // 30 minutes
function resetActivityTimer(){_lastActivity=Date.now();}
function checkInactivity(){
  if(!UI.userId)return;
  if(Date.now()-_lastActivity>INACTIVITY_TIMEOUT){
    toast('Logged out due to inactivity');
    logout();
  }
}
setInterval(checkInactivity,60000); // check every minute
document.addEventListener('mousemove',resetActivityTimer,{passive:true});
document.addEventListener('keydown',resetActivityTimer,{passive:true});
document.addEventListener('touchstart',resetActivityTimer,{passive:true});
let UI={userId:null,navTab:'market',adminTab:'registrations',appTab:'status',companyTab:'stock',portfolioTab:'holdings',loginView:'select',loginTab:'student',loginUsername:'',loginError:null,forgotUserId:null,forgotAnswer:null,panelTicker:null,panelMode:'buy',companyPage:null,companyPageTab:'overview',tradePage:0,activityFilter:{type:'',ticker:'',user:''},classroomFilter:null,lbClassroom:null,
  regVerify:{reg:{status:'idle',email:'',resendAt:0},'reg-co':{status:'idle',email:'',resendAt:0}},fundPage:null,googleAuth:null,showShortcuts:false};
let charts={},sessionTimer=null;
// Pages that have been split out into their own real HTML file (see the
// "split into real separate pages" plan) -- everything else still lives as
// an in-app UI.navTab switch rendered by getPageContent(). renderNav()
// links a routed page with a real <a href>; every other tab stays an
// onclick="setTab(...)" button. Grows one entry at a time as pages convert.
const PAGE_ROUTES=new Set(['settings','admin','exchange','leaderboard','trades','mystock','news','notifications','funds','orders','portfolio','market']);
// market has no market.html -- index.html IS the market page (old root
// bookmarks/links keep working), so its route target is the root file.
const pageHref=k=>k==='market'?'index.html':k+'.html';

// Runs an array of request-producing functions with limited concurrency
// instead of firing all of them at once via a single Promise.all -- a hard
// refresh otherwise sends 24+ simultaneous first-time requests (each
// needing its own CORS preflight) to Supabase's Cloudflare-fronted edge,
// a burst big enough to trip a connection/rate-limit threshold there and
// come back as a browser-side "Failed to fetch"/CORS error, even though a
// single request to the same endpoint succeeds every time. Batch N+1
// doesn't start until batch N settles, and results stay in the original
// order, so a destructuring assignment against the original argument list
// still works unchanged.
async function batchedAll(factories,batchSize){
  const results=[];
  const totalBatches=Math.ceil(factories.length/batchSize);
  for(let i=0;i<factories.length;i+=batchSize){
    const batchNum=i/batchSize+1;
    console.log('JEX boot: loadAll batch',batchNum,'of',totalBatches,'starting');
    results.push(...await Promise.all(factories.slice(i,i+batchSize).map(f=>f())));
    console.log('JEX boot: loadAll batch',batchNum,'of',totalBatches,'done');
  }
  return results;
}
async function loadAll(){
  console.log('JEX boot: loadAll phase 1 starting');
  // ── Phase 1: critical data needed to render login ──────
  const [users,session,companies,announcements,halts]=await Promise.all([
    sb.get('jex_users','order=created_at.asc&select='+JEX_USERS_SAFE_SELECT),
    sb.get('jex_session','id=eq.1'),
    sb.get('jex_companies','order=created_at.asc'),
    // Display-only and append-forever: nothing aggregates over the whole
    // table, so the full history was being downloaded on every page load
    // to render a list nobody scrolls to the bottom of.
    sb.get('jex_announcements','order=created_at.desc&limit=100'),
    sb.get('jex_halts','order=created_at.asc'),
  ]);
  // Apply phase 1 immediately so login renders fast
  DB.users=users;
  DB.session=session[0]||DB.session;
  DB.companies=companies;
  DB.announcements=announcements;
  DB.halts=halts;
  SHEETS_URL=DB.session.sheets_url||null;
  if(DB.session.ends_at&&DB.session.status==='open'&&!sessionTimer)sessionTimer=setInterval(tickTimer,500);
  render(); // render login screen immediately with phase 1 data
  console.log('JEX boot: loadAll phase 1 done, phase 2 starting');

  // ── Phase 2: everything else in parallel ───────────────
  const [pending,news,ipoApps,dilApps,delistApps,trades,dividends,buybacks,limitOrders,
    shareClasses,classApps,votes,ballots,
    priceAlerts,nwHistory,companyMembers,founderAllocations,
    priceAdjustments,classrooms,stopLossOrders,minutes,divApprovals,funds,indexHistory,snapshots,startCash]=await batchedAll([
    ()=>sb.get('jex_pending','order=created_at.asc&select='+JEX_PENDING_SAFE_SELECT),
    ()=>sb.get('jex_news','order=created_at.desc&limit=50'),
    ()=>sb.get('jex_ipo_applications','order=created_at.asc'),
    ()=>sb.get('jex_dilution_applications','order=created_at.asc'),
    ()=>sb.get('jex_delist_applications','order=created_at.asc'),
    // created_at is fetched because markPrice() needs to know which prints
    // belong to THIS session -- ts is a formatted Arizona string with no year
    // and cannot be compared to session_started_at.
    ()=>sb.get('jex_trades','order=created_at.desc&limit=200&select=id,ticker,qty,price,buyer_id,seller_id,type,ts,created_at'),  // only last 200 trades
    ()=>sb.get('jex_dividends','order=created_at.asc'),
    ()=>sb.get('jex_buybacks','order=created_at.asc'),
    // Split deliberately. Open/after-hours orders drive the order book,
    // the matching poller and the two batch transitions, so that set has to
    // be COMPLETE -- capping it would silently drop live orders out of the
    // book. Terminal orders (filled/cancelled/expired) are display-only
    // history, and they accumulate forever: without a cap, every order any
    // student has ever placed was re-downloaded on every page load. Same
    // tradeoff already taken for jex_trades, and the same caveat -- the
    // Orders history view now shows the most recent 200 exchange-wide.
    ()=>Promise.all([
      sb.get('jex_limit_orders','status=in.(open,after_hours)&order=created_at.asc'),
      sb.get('jex_limit_orders','status=not.in.(open,after_hours)&order=created_at.desc&limit=200'),
    ]).then(([active,recent])=>[...active,...recent]),
    ()=>sb.get('jex_share_classes','order=created_at.asc'),
    ()=>sb.get('jex_class_applications','order=created_at.asc'),
    ()=>sb.get('jex_votes','order=created_at.desc'),
    ()=>sb.get('jex_vote_ballots','order=created_at.asc'),
    // Same split. checkPriceAlerts() polls every untriggered alert every 3s
    // (any client may trigger one; the RPC re-validates), so that set must
    // be complete. Already-triggered alerts are per-user history only.
    ()=>Promise.all([
      // not.is.true, not is.false: the client treats a NULL `triggered` as
      // untriggered (!a.triggered), so is.false would drop such a row from
      // the poller entirely and its alert would never fire.
      sb.get('jex_price_alerts','triggered=not.is.true&order=created_at.asc'),
      sb.get('jex_price_alerts','triggered=is.true&order=created_at.desc&limit=100'),
    ]).then(([pending,fired])=>[...pending,...fired]),
    ()=>sb.get('jex_nw_history','order=created_at.desc&limit=200'),
    ()=>sb.get('jex_company_members','order=created_at.asc'),
    // Pending allocations gate the admin queue and the duplicate-request
    // check, so they stay complete; reviewed ones are history.
    ()=>Promise.all([
      sb.get('jex_founder_allocations','status=eq.pending&order=created_at.desc'),
      sb.get('jex_founder_allocations','status=neq.pending&order=created_at.desc&limit=100'),
    ]).then(([pending,reviewed])=>[...pending,...reviewed]),
    ()=>sb.get('jex_price_adjustments','order=created_at.desc&limit=50'),
    ()=>sb.get('jex_classrooms','order=created_at.asc'),
    ()=>sb.get('jex_stop_loss','status=eq.active&order=created_at.asc'),
    ()=>sb.get('jex_minutes','order=created_at.desc&limit=50'),
    ()=>sb.get('jex_dividend_approvals','order=created_at.desc&limit=100'),
    ()=>sb.get('jex_funds','order=created_at.asc'),
    ()=>sb.get('jex_index_history','order=created_at.asc&limit=500'),
    // Biggest single over-fetch in the app. Every jex_snapshots row carries
    // a full serialized dump of every user's cash/holdings/shorts and every
    // company's price, and 50 of them were downloaded on EVERY page load --
    // then never read. The client only ever touches label/created_by/ts to
    // render the list and id to restore; rpc_admin_restore_snapshot reads
    // the state blob itself, server-side. Verified against renderSnapshotTab
    // and doRestoreSnapshot -- those four fields are the only ones used.
    ()=>sb.get('jex_snapshots','order=created_at.desc&limit=50&select=id,label,created_by,ts,created_at'),
    // Fetched on its own, not added to JEX_USERS_SAFE_SELECT: before
    // sql/starting_cash_per_account.sql runs the column does not exist, and
    // asking for it there would fail the user list and the whole page with it.
    ()=>sb.get('jex_users','select=id,starting_cash').then(
      r=>Object.fromEntries((r||[]).filter(x=>x.starting_cash!=null).map(x=>[x.id,x.starting_cash])),
      ()=>({})),
  ],6);
  Object.assign(DB,{pending,news,ipoApps,dilApps,delistApps,
    trades,dividends,buybacks,limitOrders,
    shareClasses,classApps,votes,ballots,
    priceAlerts,nwHistory,companyMembers,founderAllocations,
    priceAdjustments,minutes,divApprovals,stopLossOrders,classrooms,funds,indexHistory,snapshots,startCash});
  console.log('JEX boot: loadAll phase 2 done, loadPrivateData starting');
  await loadPrivateData();
  console.log('JEX boot: loadPrivateData done');
}
// Everything here is either role-gated (only resolves to real data once
// auth.uid()/role is known -- a permission error before that just becomes
// [] via safeRpc) or scoped to the current user specifically. Split out of
// loadAll() so finishLogin() can refresh just this after signing in,
// instead of redoing the ~24 public fetches above that loadAll() already
// ran seconds earlier at page load and can't have changed in the
// meantime -- that redundant full refetch was the actual cause of the
// page taking a while to become usable right after logging in.
async function loadPrivateData(){
  // jex_activity/jex_notifications/jex_flags/jex_bug_reports/
  // jex_client_errors: table-wide SELECT is revoked entirely for all of
  // these (see the activity-log-privacy-fix, notification-privacy-fix,
  // email-pii-exposure-fix, and client-error-logging migrations) -- these
  // RPCs are the only way to read them, and only resolve to real data for
  // the specific role/user each one gates on. Any other caller gets a
  // permission error, which safeRpc quietly turns into an empty array --
  // exactly the "nothing to show" state those users should see anyway.
  const [activity,notifications,flags,bugReports,clientErrors,retentionCandidates]=await Promise.all([
    safeRpc('rpc_admin_list_activity',{p_limit:100}).then(r=>r||[]),
    safeRpc('rpc_get_my_notifications',{p_limit:50}).then(r=>r||[]),
    safeRpc('rpc_admin_list_flags').then(r=>r||[]),
    safeRpc('rpc_admin_list_bug_reports').then(r=>r||[]),
    safeRpc('rpc_admin_list_client_errors',{p_limit:100}).then(r=>r||[]),
    // Chairman/President only (see the data-retention migration).
    safeRpc('rpc_admin_list_retention_candidates').then(r=>r||[]),
  ]);
  Object.assign(DB,{activity,notifications,flags,bugReports,clientErrors,retentionCandidates});
  // Chairman/President/Treasurer/Compliance Officer only (see
  // rpc_admin_get_all_emails): merges real email addresses into the
  // already-loaded (email-less) DB.users/DB.pending rows. safeRpc resolves
  // to null for every other role, in which case nothing is merged and
  // those rows simply have no .email, matching what non-admin UI ever
  // reads from them.
  const emailMap=await safeRpc('rpc_admin_get_all_emails');
  if(emailMap){
    const uMap=new Map(emailMap.users.map(e=>[e.id,e.email]));
    const pMap=new Map(emailMap.pending.map(e=>[e.id,e.email]));
    DB.users.forEach(u=>{if(uMap.has(u.id))u.email=uMap.get(u.id);});
    DB.pending.forEach(p=>{if(pMap.has(p.id))p.email=pMap.get(p.id);});
  }
  if(UI.userId){
    const info=await safeRpc('rpc_get_own_contact_info');
    if(info){
      const self=DB.users.find(u=>u.id===UI.userId);
      if(self){self.email=info.email;self.notification_email=info.notification_email;}
    }
    // Fire-and-forget: records this as activity for the data-retention
    // inactivity check (see the data-retention migration). Runs on every
    // loadAll() -- a fresh login (via finishLogin) and a page reload that
    // restores an existing session both go through here, so "12 months
    // inactive" tracks real use, not just how often someone re-types a
    // password. No-ops harmlessly for accounts with no real auth_uid yet.
    safeRpc('rpc_touch_last_login');
    // Fire-and-forget: flips any vote whose 24-hour window has passed from
    // 'open' to 'closed' server-side (see the vote-deadline migration).
    // isVoteOpen() already makes the UI behave correctly the instant a
    // deadline passes regardless of this, but running the sweep here keeps
    // jex_votes.status itself from staying stale indefinitely. Safe for any
    // caller -- it only enforces an already-public, already-decided
    // deadline, nothing it does depends on who's asking.
    safeRpc('rpc_auto_close_expired_votes');
  }
  render();
}

// ═══════════════════════════════════════════════
// HELPERS
// ═══════════════════════════════════════════════
const get=id=>document.getElementById(id);
function togglePw(id){const el=get(id);if(!el)return;el.type=el.type==='password'?'text':'password';const btn=el.parentElement?.querySelector('.pw-eye');if(btn)btn.textContent=el.type==='password'?'👁':'🙈';}
const fmt=n=>'$'+Number(n).toFixed(2);
const fmtChg=n=>(n>=0?'+':'')+Number(n).toFixed(2)+'%';
function daysAgo(ts2){
  if(!ts2)return'';
  const d=Math.floor((Date.now()-new Date(ts2).getTime())/86400000);
  if(d<1)return'today';
  if(d===1)return'1 day ago';
  return d+' days ago';
}
const norm=s=>(s||'').trim().toLowerCase();
const validEmail=e=>e&&e.includes('@')&&e.includes('.');
const normalizeUsername=v=>{v=(v||'').trim();if(v.startsWith('@'))v=v.slice(1);return v;};
const validUsername=v=>/^[a-zA-Z0-9_.]{3,20}$/.test(v);
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const infoBubble=text=>'<span class="info-bubble" tabindex="0">?<span class="info-tip">'+esc(text)+'</span></span>';
// Info-tip tooltips are centered under their icon by default (see app.css),
// which clips off-screen when the icon sits close to the viewport's left or
// right edge -- exactly what happened with the NAV/unit bubble on the funds
// page. Nudges the tooltip back on-screen with an inline transform at the
// moment it's shown, rather than trying to guess a safe position per icon.
function clampInfoTip(bubble){
  const tip=bubble.querySelector('.info-tip');
  if(!tip)return;
  tip.style.transform='translateX(-50%)';
  const r=tip.getBoundingClientRect();
  const margin=8;
  let shift=0;
  if(r.left<margin)shift=margin-r.left;
  else if(r.right>window.innerWidth-margin)shift=(window.innerWidth-margin)-r.right;
  if(shift)tip.style.transform='translateX(calc(-50% + '+Math.round(shift)+'px))';
}
document.addEventListener('mouseover',e=>{const b=e.target.closest&&e.target.closest('.info-bubble');if(b)clampInfoTip(b);});
document.addEventListener('focusin',e=>{const b=e.target.closest&&e.target.closest('.info-bubble');if(b)clampInfoTip(b);});
const cu=()=>DB.users.find(u=>u.id===UI.userId)||null;
const getUser=id=>DB.users.find(u=>u.id===id);
const getCo=t=>DB.companies.find(c=>c.ticker===t);
// Test accounts/companies/funds (flagged is_test_account, see Dev Mode) stay
// usable for testing at any time, but are only VISIBLE in consumer-facing
// views (market, ticker bar, leaderboard, funds list) while Dev Mode is on --
// pass the relevant owning user's id (a student's own id, a company's
// owner_id, a fund's manager_id).
const isHiddenTestEntity=userId=>!DB.session.dev_mode&&!!getUser(userId)?.is_test_account;
// ── CSV Export ────────────────────────────────────────────
// A cell that starts with = + - @ (or a tab or carriage return) is a FORMULA
// to Excel and Google Sheets, and a formula can fetch a URL -- carrying the
// rest of the sheet with it -- the moment an officer opens the file. Activity
// descriptions and types are written by students' browsers, so an export or a
// Sheets sync was a way to put a live formula in front of an officer. A
// leading apostrophe makes the cell plain text and is not displayed. Plain
// numbers, negative ones included, are left alone so amounts stay numbers.
function neutralizeFormula(v){
  if(typeof v!=='string')return v;
  return /^[=+\-@\t\r]/.test(v)&&!/^[-+]?\d+(\.\d+)?$/.test(v)?"'"+v:v;
}
function exportCSV(filename,rows,headers){
  const escape=v=>{
    if(v==null)return'';
    const s=neutralizeFormula(String(v).replace(/[\r\n]+/g,' '));
    return s.includes(',')||s.includes('"')?'"'+s.replace(/"/g,'""')+'"':s;
  };
  const lines=[headers.map(escape).join(','),...rows.map(r=>headers.map(h=>escape(r[h]!==undefined?r[h]:r[headers.indexOf(h)])).join(','))];
  saveBlob(filename,new Blob([lines.join('\n')],{type:'text/csv'}));
}
// Hands the browser a file to save. The link is put in the page for the click
// (some browsers ignore a click on a detached one), and the blob URL is let go
// a moment later rather than at once: revoking it in the same tick as the
// click can cancel the download before it starts, and never revoking it kept
// every export's data in memory for the life of the tab.
function saveBlob(filename,blob){
  const url=URL.createObjectURL(blob);
  const a=document.createElement('a');a.href=url;a.download=filename;a.style.display='none';
  document.body.appendChild(a);a.click();a.remove();
  setTimeout(()=>URL.revokeObjectURL(url),60000);
}
function exportTableCSV(table){
  const now=azDateStamp();   // Arizona, not UTC: after 5pm AZ, UTC is tomorrow
  switch(table){
    case 'trades':
      exportCSV('jex-trades-'+now+'.csv',DB.trades,['ts','ticker','qty','price','buyer_id','seller_id','type']);
      break;
    case 'dividends':
      exportCSV('jex-dividends-'+now+'.csv',DB.dividends.map(d=>({ts:d.ts,company:d.company_name,ticker:d.ticker,per_share:d.per_share,total:d.total,recipients:(d.payouts||[]).length,note:d.note})),['ts','company','ticker','per_share','total','recipients','note']);
      break;
    case 'activity':
      // logged_by: the account whose browser wrote the entry, which the server
      // now records from the login (see sql/activity_log_guard.sql).
      exportCSV('jex-activity-'+now+'.csv',DB.activity.map(a=>({...a,about:a.user_name||'',written_by:activityWriterName(a)})),
        ['ts','type','description','amount','about','written_by']);
      break;
    case 'balances':{
      const rows=DB.users.filter(u=>u.role==='student'&&u.status==='approved').map(u=>({name:u.name,email:u.email,cash:Math.round(u.cash*100)/100,portfolio:Math.round(pvMark(u)*100)/100,net_worth:nwMark(u),dividends:Math.round(divRec(u)*100)/100}));
      exportCSV('jex-balances-'+now+'.csv',rows,['name','email','cash','portfolio','net_worth','dividends']);
      break;}
    case 'votes':
      exportCSV('jex-votes-'+now+'.csv',DB.votes.map(v=>({ts:v.ts,ticker:v.parent_ticker,question:v.question,option_a:v.option_a,option_b:v.option_b,status:v.status,ballots:DB.ballots.filter(b=>b.vote_id===v.id).length})),['ts','ticker','question','option_a','option_b','status','ballots']);
      break;
    case 'orders':
      exportCSV('jex-orders-'+now+'.csv',DB.limitOrders,['ts','ticker','side','qty','limit_price','status','order_type','filled_price','filled_at']);
      break;
    case 'holdings':{
      const rows2=[];
      DB.users.filter(u=>u.role==='student'&&u.status==='approved').forEach(u=>{
        Object.entries(u.holdings||{}).forEach(([ticker,qty])=>{
          const co=getCo(ticker);rows2.push({student:u.name,ticker,qty,price:co?co.price:0,value:co?Math.round(qty*co.price*100)/100:0});
        });
      });
      exportCSV('jex-holdings-'+now+'.csv',rows2,['student','ticker','qty','price','value']);
      break;}
    default:toast('Unknown table: '+table);
  }
  toast('Exported '+table+'.csv');
}
function copyTicker(ticker){
  navigator.clipboard?.writeText(ticker).then(()=>toast('Copied: '+ticker)).catch(()=>toast(ticker+' (copy manually)'));
}
const uid=()=>'id_'+Date.now()+'_'+Math.random().toString(36).slice(2,7);
// Matches what the server writes -- to_char(now() at time zone 'America/Phoenix',
// 'Mon FMDD, FMHH12:MI:SS AM') -- so an optimistically added row reads the same
// before and after a reload. It used to be toLocaleTimeString(), which gave the
// BROWSER's timezone and no date at all, so a dividend paid from a laptop set to
// another timezone showed the wrong time until the next refresh replaced it.
const ts=()=>{
  const p=new Intl.DateTimeFormat('en-US',{timeZone:AZ_TZ,month:'short',day:'numeric',
    hour:'numeric',minute:'2-digit',second:'2-digit',hour12:true}).formatToParts(new Date());
  const g=t=>(p.find(x=>x.type===t)||{}).value||'';
  return g('month')+' '+g('day')+', '+g('hour')+':'+g('minute')+':'+g('second')+' '+g('dayPeriod').toUpperCase();
};
const isoNow=()=>new Date().toISOString();

// Daily (since this session opened) is the default %-change everywhere --
// every ticker's headline number should mean "today," the same way a real
// stock's or index's does, not "since I first started covering it." Falls
// back to since-listing (the original behavior) until this ticker's first
// session-open capture happens (a brand new IPO mid-session, or before any
// session has ever opened on a fresh exchange).
const priceChg=c=>{
  // An index row is a special case, and getting it wrong showed two different
  // "today" figures for the same instrument on the same screen: the ticker bar
  // and the Listed Companies table said -5.52% while the index card said
  // +0.44%, next to a single constituent that was +0.44%.
  //
  // Everything about an index is DERIVED from its constituents (see
  // indexSeries/syncIndexRows), including the price this function compares.
  // But session_open_prices is a snapshot the server recorded at the open --
  // and for an index it recorded the stale cached column, not the derived
  // value. So this was measuring a derived price against a baseline that never
  // came from the same series.
  //
  // The whole series is derived, so the baseline has to come from that series
  // too. intervalChg over the '1d' window is exactly that -- the last point
  // before the session opened, against the latest -- and it is what the index
  // card already used, which is why the card was the one telling the truth.
  if(c.is_index_fund)return intervalChg(c.price_history||[],'1d');
  const openPrice=DB.session.session_open_prices&&DB.session.session_open_prices[c.ticker];
  if(openPrice>0)return(c.price-openPrice)/openPrice*100;
  if(!c.price_history||c.price_history.length<2)return 0;
  const f=c.price_history[0].p,l=c.price_history[c.price_history.length-1].p;
  return f?((l-f)/f*100):0;
};
function computeIndex(classroomId){
  // Generalized JXI math -- classroomId null means "whole exchange" (JXI
  // itself); a classroom id scopes the basket to that classroom's
  // companies only, via owner_id -> jex_users.classroom_id. jex_companies
  // DOES have its own classroom_id column (rpc_review_ipo stamps it at
  // listing), but nothing may read it: rpc_admin_reassign_classroom updates
  // only jex_users, so that column is frozen at whatever the owner's
  // classroom was on IPO day and goes stale the first time a student is
  // moved. The owner join is the single source of truth -- server-side
  // index_live_value() and index_constituent_tickers() both join the same
  // way, so client and server agree on basket membership. See
  // classroom_index_migration.sql's server-side index_live_value() for the
  // matching generalization.
  //
  // It must never appear in its own basket, or its price would track a
  // moving average that includes itself.
  // Test companies only weigh in while Dev Mode is on (so testing can
  // exercise index-related features against fake data) -- excluded
  // otherwise, same visibility rule as everywhere else test entities show
  // up.
  //
  // Every listed ticker counts as its own constituent -- base class and any
  // additional share classes (e.g. ACME.B) alike -- except a share class
  // marked restricted (whitelist-only access, same flag canAccessTicker()
  // gates trading on). A company with multiple listed classes does
  // therefore get proportionally more weight in this equal-weighted
  // average than a single-class company; that's the intended tradeoff of
  // counting every class rather than one entry per company.
  const isRestrictedClass=c=>{const meta=getClassMeta(c.ticker);return!!meta&&meta.restricted;};
  const listed=DB.companies.filter(c=>c.status==='listed'&&!isRestrictedClass(c)&&!c.is_index_fund&&!isHiddenTestEntity(c.owner_id)
    &&(classroomId==null||getUser(c.owner_id)?.classroom_id===classroomId));
  if(!listed.length)return{value:1000,change:0,constituents:[]};
  const constituents=listed.map(c=>{
    // Base is the IPO price scaled by index_base_adjust, the standard
    // corporate-action adjustment. A dilution changes the price without
    // changing what the company is worth, so without this the index fell
    // on a dilution that destroyed nothing -- a 2:1 dilution took a
    // 3-company classroom index down 16.67%, costing real money to anyone
    // holding tradeable index units. index_live_value() applies the same
    // scaling server-side; the two must stay in step or the price quoted
    // and the price charged come from different baskets.
    const rawBase=(c.price_history&&c.price_history[0]&&c.price_history[0].p)||c.price;
    const base=rawBase*(c.index_base_adjust??1);
    const ratio=base>0?c.price/base:1;
    return{ticker:c.ticker,name:c.name,price:c.price,ratio};
  });
  const avgRatio=constituents.reduce((s,x)=>s+x.ratio,0)/constituents.length;
  const value=Math.round(avgRatio*1000*100)/100;
  const change=Math.round(((avgRatio-1)*100)*100)/100;
  return{value,change,constituents};
}
function computeJXI(){return computeIndex(null);}
// An index row's price and price_history are a CACHE of a derived number, and
// only the paths that trade the index itself refresh them. But the index value
// moves whenever a CONSTITUENT moves -- which is most trades on the exchange --
// and whenever the constituent set changes at all: a new listing, a delisting,
// a share class becoming restricted, a test account being hidden again.
//
// Between those events the cache is stale, and the market page showed it: the
// index card read 1244.00 (computed live) while the Listed Companies table
// read $123.68 (the cached column) for the same instrument at the same moment,
// under a flat chart and "+0% today" sitting next to a constituent that was up
// 0.58%. Same instrument, three different answers.
//
// Chasing that with more cache-invalidation would mean finding every path that
// can move the value, and there is no complete list -- miss one and the
// numbers drift apart again. So the series is DERIVED instead, rebuilt from
// the constituents' own histories. Every existing consumer (intervalChg,
// buildChart, priceChg, every Change badge) keeps working untouched and simply
// gets a series that is correct by construction.
//
// It also has to stay cheap. This runs on every render -- every 3-second poll,
// every trade, every tab switch -- and every trade on the exchange adds another
// point to some constituent's history, so the series only grows over a term.
// The first version rescanned each constituent's whole history from the start
// for every timestamp in the merged set, which is quadratic. Measured here:
// 11ms for a first period's trading, 93ms after a busy hour, 1347ms once eight
// companies had 2000 trades each. That last one is a visible freeze, arriving
// mid-class, on whatever laptop a student happens to have.
//
// So the timestamps are walked in order with one cursor per constituent that
// only ever moves forward. Each cursor advances a total of once per point it
// passes over the whole sweep, which puts the cost back at points + stamps.
function indexSeries(co){
  const cons=computeIndex(co.index_classroom_id||null).constituents
    .map(c=>getCo(c.ticker)).filter(Boolean);
  if(!cons.length)return[];
  const bases=[],hists=[],cursor=[],stampSet=new Set();
  for(const c of cons){
    // Base is the constituent's first recorded price, adjusted for corporate
    // actions -- taken from the raw history so it matches computeIndex().
    const raw=(c.price_history&&c.price_history[0]&&c.price_history[0].p)||c.price;
    // Points with no timestamp cannot be placed on a shared time axis at all,
    // so they are dropped here rather than being allowed to halt the scan
    // partway through a history.
    //
    // A LABEL is no better than a missing one. Four server functions write a
    // caption into `t` where a date belongs -- 'Listing' when the reset
    // re-seeds JXI, 'Re-IPO' on a relist, 'Boost +10%' / 'Drop -5%' on an
    // admin price adjustment, and 'Class B IPO' when a share class is
    // approved. Every one of those sorts AFTER any ISO timestamp, so it
    // landed at the end of the shared axis as a phantom point, and because
    // the scan advances on `h[j+1].t <= t` every other constituent's cursor
    // jumped to its end to meet it -- producing flat duplicate points on the
    // tail of the index chart, ordered alphabetically rather than in time.
    //
    // Dropped from the TIME axis only. The company's own chart still shows
    // them, and the index base is read from price_history[0] on the raw array
    // above, so a company whose first point is a 'Listing' label keeps its
    // correct base.
    const h=(c.price_history||[]).filter(p=>p&&p.t&&!isNaN(Date.parse(p.t)));
    // The base in force AT EACH POINT, not today's. index_base_adjust is the
    // product of every dilution so far, and dividing a pre-dilution price by
    // the post-dilution base doubles it on a 2:1 -- so the history showed a
    // 50% crash at the dilution while the live level did not move at all.
    // Measured: JXI -50.00% today beside its only constituent at +0.00%.
    //
    // rpc_review_dilution marks the point it appends with `a`, the step it
    // applied. Walking back from the current adjust and undoing each step as
    // it is passed recovers the adjust every earlier point was priced under.
    // A history with no marks gets the current adjust throughout, which is
    // exactly what this did before.
    const b=new Array(h.length);
    let adj=c.index_base_adjust??1;
    for(let j=h.length-1;j>=0;j--){
      b[j]=raw*adj;
      if(h[j].a>0)adj/=h[j].a;
    }
    bases.push(b);
    hists.push(h);
    cursor.push(-1);                                 // -1 = not listed yet
    for(const p of h)stampSet.add(p.t);
  }
  const stamps=[...stampSet].sort();
  const out=[];
  for(const t of stamps){
    let sum=0,n=0;
    for(let i=0;i<hists.length;i++){
      const h=hists[i];
      let j=cursor[i];
      while(j+1<h.length&&h[j+1].t<=t)j++;
      cursor[i]=j;
      // A constituent contributes only from its own first point onward. Before
      // that it was not listed, and treating it as flat at its IPO price would
      // invent index history that never happened -- which is what a cursor
      // still at -1 means.
      if(j>=0&&bases[i][j]>0){sum+=h[j].p/bases[i][j];n++;}
    }
    if(!n)continue;
    // The index level is avg(ratio) * 1000. A unit is that divided by the
    // session's index_unit_divisor -- see indexUnitDivisor() above for why that
    // is a setting and not a 10.
    out.push({t,p:Math.round((sum/n)*(1000/indexUnitDivisor())*100)/100});
  }
  return out;
}
// Points every index row at its derived series. Called once per render, before
// anything reads a price, so the card, the table, the chart, the portfolio and
// net worth all quote the same number.
//
// Rebuilding the series costs time proportional to every price point on the
// exchange, and this runs on EVERY render -- every click, every 3-second poll
// -- while the answer only changes when a constituent actually moves. Measured
// at 13ms a render once thirteen companies had 3000 points each, which is a
// floor under every screen in the app whether it shows the index or not.
//
// So the constituents' shape is fingerprinted -- who is in the basket, how many
// points each has, their latest point, their split adjustment -- and the series
// is rebuilt only when that changes. The ASSIGNMENT below still happens every
// time: autoRefresh replaces DB.companies wholesale, so the index row can be a
// fresh object carrying the server's stale cached price even when no
// constituent has moved, and that stale price is the whole reason this
// function exists.
const _indexSeriesCache=new Map();
// ── What one index unit costs ─────────────────────────────
//
// The index LEVEL is avg(ratio) * 1000, the standard base-1000 convention. A
// tradeable unit is a fraction of that, and the fraction is the only thing that
// decides whether students can actually buy the index.
//
// It was hardcoded to a tenth, which put a JXI unit at $119.64. The richest
// participant in this classroom has about $600 -- one unit was a fifth of
// everything they owned, so the one instrument that teaches diversification was
// the one nobody could use. That is a denomination problem, not a pricing one:
// the unit price is arbitrary, and what matters is the fraction of the basket
// you own. SPY trades near a tenth of the S&P 500 for exactly this reason, and
// ETFs split their units when the price drifts out of retail reach.
//
// So it is a session setting now, read by the client AND by every RPC that
// prices a unit, because there are ten of those and a hardcoded copy in each is
// how a student ends up buying at one price and selling at another.
//
// Falls back to 10 -- the pre-migration value -- so this is correct before and
// after the column exists.
const indexUnitDivisor=()=>{
  const d=Number(DB.session&&DB.session.index_unit_divisor);
  return d>0?d:10;
};
function syncIndexRows(){
  for(const co of DB.companies||[]){
    if(!co.is_index_fund)continue;
    let key='';
    for(const c of computeIndex(co.index_classroom_id||null).constituents){
      const s=getCo(c.ticker);if(!s)continue;
      const h=s.price_history||[],last=h[h.length-1];
      key+=c.ticker+':'+h.length+':'+(last?last.t+'@'+last.p:'-')+':'+(s.index_base_adjust??1)+'|';
    }
    const hit=_indexSeriesCache.get(co.ticker);
    let series;
    if(hit&&hit.key===key)series=hit.series;
    else{series=indexSeries(co);_indexSeriesCache.set(co.ticker,{key,series});}
    if(!series.length)continue;                     // empty basket: leave the last known price alone
    co.price_history=series;
    co.price=series[series.length-1].p;
  }
}
// An index with no listed constituents has no defined price. An average over
// zero companies does not exist, so computeIndex() hands back a base-1000
// placeholder (its `!listed.length` early return above) and snapshotJXI()
// stops refreshing co.price altogether -- the number on screen is a seed or a
// stale quote, not a valuation.
//
// Opening a position against that turns real cash into units backed by
// nothing: the whole point of the basket-backed design is that a buy purchases
// the underlying constituents, and there are none to purchase. Worse, the
// first company to list reprices those units to wherever ITS ratio happens to
// sit, handing the holder a gain or loss that came from which company IPO'd
// next rather than from anything moving.
//
// Every constituents.length check that existed before this one was cosmetic --
// the market card, the chart, the snapshot. The trade panel stayed live.
//
// Closing stays allowed on purpose. A student holding units when the last
// constituent delisted has to be able to get out; trapping them until someone
// else IPOs is worse than letting them exit at the last computed value. Same
// asymmetry the price band already uses: buys reject, sells clamp.
function indexHasNoBasket(co){
  return !!(co&&co.is_index_fund)&&!computeIndex(co.index_classroom_id||null).constituents.length;
}
function emptyIndexMsg(co){
  return co.ticker+' has no listed companies right now, so there is nothing to price a unit against. '
    +'It reopens as soon as a company in its basket is listed.';
}
async function snapshotJXI(){
  const idx=computeJXI();
  if(!idx.constituents.length)return;
  // Runs server-side (rpc_snapshot_jxi), which recomputes the index value
  // itself from real company prices -- a raw POST here used to let
  // anyone insert an arbitrary fabricated value, distorting the market-
  // index chart shown on the market page to every user.
  try{
    const rec=await sb.rpc('rpc_snapshot_jxi',{});
    if(rec){
      DB.indexHistory.push(rec);
      // rpc_snapshot_jxi also updates JXI's own jex_companies row
      // server-side (price + price_history), but doesn't return it -- and
      // that row is what the headline badge/chart actually read (see
      // renderIndexCard()). Without this, the caller's own view of the
      // JXI card lags every trade/limit-fill in the system until the next
      // poll/reload, even though the underlying data was already updated.
      const jxiCo=getCo('JXI');
      if(jxiCo&&rec.value!=null){
        const etfPrice=Math.round(rec.value/indexUnitDivisor()*100)/100;
        jxiCo.price=etfPrice;
        jxiCo.price_history=[...(jxiCo.price_history||[]),{p:etfPrice,t:rec.ts||new Date().toISOString()}];
      }
    }
  }catch(e){console.warn('JXI snapshot failed:',e);}
}
const holdings=u=>u.holdings||{};const shorts=u=>u.shorts||{};const watchlist=u=>u.watchlist||[];
const pv=u=>Object.entries(holdings(u)).reduce((s,[t,q])=>{const c=getCo(t);return s+(c?c.price*q:0);},0);
const sPnl=u=>Object.entries(shorts(u)).reduce((s,[t,pos])=>{const c=getCo(t);if(!c)return s;return s+Math.round((pos.avgPrice-c.price)*pos.qty*100)/100;},0);
// Every short position's collateral (150% of its entry value, per
// rpc_trade_short) is deducted from cash the moment it opens -- it's not
// spent or lost, just temporarily illiquid, and comes back (adjusted for
// P&L) on cover. sPnl() alone only captures the paper gain/loss, not the
// collateral itself, so nw() without this term understated a shorting
// student's true net worth by the full locked amount for as long as the
// position stayed open -- unfairly tanking their leaderboard rank versus
// a student who never shorted anything. Kept separate from sPnl() itself
// (not folded into it) since sPnl() is also shown standalone as "Short
// P&L" (app.js's own portfolio/leaderboard pages) -- folding collateral in
// there would make that display wrong instead.
const shortCollateral=u=>Object.entries(shorts(u)).reduce((s,[,pos])=>s+(pos.collateral||0),0);
const divRec=u=>DB.dividends.reduce((s,d)=>{const p=(d.payouts||[]).find(x=>x.userId===u.id);return s+(p?p.payout:0);},0);
// Money deposited into a fund is still the depositor's money -- it is just
// held as units instead of cash. Leaving it out of net worth meant a deposit
// looked like a straight loss of the whole amount: put 400 into a fund and
// your net worth fell by 400 the moment you did it, you dropped down the
// leaderboard for using a headline feature, and snapshotNW() wrote that
// understated figure into jex_nw_history -- so the portfolio chart, Sharpe,
// VaR and beta were all computed from a number that moved for no economic
// reason (and spiked back up on withdrawal).
//
// Units are marked at the fund's current NAV, the same figure the funds page
// shows. The manager's performance fee is deliberately NOT deducted here: it
// is only charged on realized profit at withdrawal, may never be charged at
// all, and netting a hypothetical fee out of a live balance would make net
// worth depend on when someone happens to withdraw.
const fundValue=u=>Object.entries(u.fund_units||{}).reduce((s,[fid,pos])=>{
  if(!pos||!(pos.units>0))return s;
  const f=(DB.funds||[]).find(x=>x.id===fid);
  return f?s+currentFundNav(f)*pos.units:s;
},0);
const nw=u=>Math.round((u.cash+pv(u)+sPnl(u)+shortCollateral(u)+fundValue(u))*100)/100;

// ── Marking, for the number that is graded ───────────────
//
// nw() above marks every holding at co.price -- the last print. That is the
// right number for a student's own live portfolio and the wrong one for a
// grade, because in a market this thin the last print is trivially chosen.
//
// The arithmetic, on real numbers from this exchange: AZEI has 1,099 shares
// issued and its liquidity term is shares*0.05 = 54.95, so a 257-share buy
// moves the price 7%. A student can do that in one click, take the snapshot,
// and have their entire position revalued 7% higher. Real exchanges settle the
// official mark through a closing auction for exactly this reason, and
// "marking the close" is a prosecuted offence rather than a clever trick.
//
// So the graded mark is a VOLUME-WEIGHTED average of the session's trades. To
// move it you have to be most of the day's volume, not the last trade of it --
// which is the real property, and it costs you the price impact on every one
// of those trades.
//
// Falls back deliberately, never to nothing: session VWAP if the session has
// traded enough, else the last few prints, else co.price. A stock that has not
// traded is marked where it stands.
const MARK_MIN_TRADES=3;
const MARK_RECENT_PRINTS=5;
// No single trade may carry more than a quarter of the weight.
//
// A plain VWAP is not manipulation-resistant in a market this small, and I
// measured that rather than assuming it: against a quiet session of 150 shares,
// one 257-share buy is 63% of the day's volume, so it moved the average 4.45%
// -- most of the way to the 7% it moved the last print. Being most of the
// volume is exactly what a VWAP is supposed to follow, so the VWAP was not
// wrong; it was the wrong tool on its own.
//
// Capping each trade's weight is the standard fix, and it closes both doors at
// once: weighting by volume stops a flood of one-share prints from swamping the
// average by count, and the cap stops one large print from swamping it by size.
const MARK_MAX_TRADE_WEIGHT=0.25;
function vwap(trades){
  const rows=[];
  let total=0;
  for(const t of trades||[]){
    const qty=Number(t.qty)||0,p=Number(t.price)||0;
    if(qty>0&&p>0){rows.push([qty,p]);total+=qty;}
  }
  if(!total)return null;
  // The cap is measured against the raw volume of the window, so it does not
  // depend on itself. At least 1, or a window of one trade would weigh nothing.
  const cap=Math.max(1,Math.floor(total*MARK_MAX_TRADE_WEIGHT));
  let w=0,notional=0;
  for(const [qty,p] of rows){const use=Math.min(qty,cap);w+=use;notional+=use*p;}
  return w>0?Math.round((notional/w)*100)/100:null;
}
function sessionTrades(ticker){
  const raw=DB.session&&DB.session.session_started_at;
  const start=raw?new Date(raw).getTime():NaN;
  const out=[];
  for(const t of DB.trades||[]){
    if(t.ticker!==ticker)continue;
    if(!isNaN(start)){
      const ms=new Date(t.created_at||0).getTime();
      if(isNaN(ms)||ms<start)continue;
    }
    out.push(t);
  }
  return out;
}
function markPrice(co){
  if(!co)return 0;
  // An index unit's price is already derived from its constituents rather than
  // from its own prints, so its own trade tape is not the right input.
  if(co.is_index_fund)return co.price;
  const sess=sessionTrades(co.ticker);
  if(sess.length>=MARK_MIN_TRADES){const v=vwap(sess);if(v!=null)return v;}
  const recent=(DB.trades||[]).filter(t=>t.ticker===co.ticker).slice(0,MARK_RECENT_PRINTS);
  if(recent.length>=MARK_MIN_TRADES){const v=vwap(recent);if(v!=null)return v;}
  return co.price;
}
const pvMark=u=>Object.entries(holdings(u)).reduce((s,[t,q])=>{const c=getCo(t);return s+(c?markPrice(c)*q:0);},0);
const sPnlMark=u=>Object.entries(shorts(u)).reduce((s,[t,pos])=>{const c=getCo(t);if(!c)return s;return s+Math.round((pos.avgPrice-markPrice(c))*pos.qty*100)/100;},0);
const nwMark=u=>Math.round((u.cash+pvMark(u)+sPnlMark(u)+shortCollateral(u)+fundValue(u))*100)/100;
// What a student was given to start with. The Chairman sets this per session
// and it is passed to approve_registration, so it is NOT always 10000 -- but
// every "vs Start" figure in the app used to hardcode 10000 anyway. With the
// session set to, say, 600, every one of those columns was wrong by 9400,
// including the Balances CSV that gets exported for grading.
//
// Falls back to 10000 only when the setting is missing or unusable, which is
// what the rest of the app already assumed.
const startingCash=()=>{
  const v=Number(DB.session&&DB.session.starting_cash);
  return v>0?v:10000;
};
// Each account's own baseline: the cash it was approved with. The approval
// form lets an officer type a different amount per student, and "vs Start"
// measured all of them against the session setting regardless. Recorded by
// sql/starting_cash_per_account.sql and read into DB.startCash; an account
// with nothing recorded (or before that SQL runs) falls back to the setting.
const startFor=u=>{
  const raw=u&&DB.startCash?DB.startCash[u.id]:null;
  const v=raw==null?NaN:Number(raw);
  return Number.isFinite(v)&&v>=0?v:startingCash();
};
// Capital raised: every share the exchange pool has sold, for all time.
// DB.trades is only the latest 200 prints, so summing it undercounted any
// company with more history than that, by whatever had scrolled off.
// rpc_capital_raised (sql/capital_raised.sql) sums the whole table and says
// which trade id it counted up to; prints that arrived since are added from
// DB.trades. Without that function it falls back to the visible window.
// tickers: the ones to count, or null for every non-index company.
let _capRaisedAt=0;
function refreshCapitalRaised(){
  if(Date.now()-_capRaisedAt<60000)return;
  _capRaisedAt=Date.now();
  safeRpc('rpc_capital_raised').then(r=>{
    if(r&&r.by_ticker&&typeof r.by_ticker==='object'){DB.capitalRaised=r;render();}
  });
}
function capitalRaisedFor(tickers){
  refreshCapitalRaised();
  const counts=tk=>tickers?tickers.includes(tk):!getCo(tk)?.is_index_fund;
  const value=t=>Math.round(t.price*t.qty*100)/100;
  const cr=DB.capitalRaised;
  const sold=DB.trades.filter(t=>t.seller_id==='exchange'&&counts(t.ticker));
  if(!cr||!cr.by_ticker)return Math.round(sold.reduce((s,t)=>s+value(t),0)*100)/100;
  // max_id is null on an empty table (nothing counted yet, so every print
  // here is new). A non-numeric one cannot be compared, and adding prints
  // then would count them twice, so it takes the server's figure alone.
  const upTo=cr.max_id==null?0:Number(cr.max_id);
  let total=0;
  for(const [tk,v] of Object.entries(cr.by_ticker))if(counts(tk))total+=Number(v)||0;
  if(Number.isFinite(upTo))sold.forEach(t=>{if(Number(t.id)>upTo)total+=value(t);});
  return Math.round(total*100)/100;
}
// Competition ranking over a list already sorted best-first: equal values to
// the cent share a place (1, 2, 2, 4). Ties used to be ranked by array order,
// so two students level on net worth got different places -- and could swap
// between page loads.
function tieRanks(vals){
  const c=vals.map(v=>Math.round((Number(v)||0)*100));
  return c.map((v,i)=>{let j=i;while(j>0&&c[j-1]===v)j--;return j+1;});
}
// Ties broken by name, so every screen lists level students in one order.
const byNwThenName=(key)=>(a,b)=>(b[key]-a[key])||String(a.name||'').localeCompare(String(b.name||''));
const isAdmin=u=>(['chairman','president','secretary','treasurer','compliance_officer'].includes(u?.role));
const isChairman=u=>u?.role==='chairman'||u?.role==='president';
const isPresident=u=>u?.role==='president';
const isSecTre=u=>(u?.role==='secretary'||u?.role==='treasurer');
const isOpen=()=>DB.session.status==='open';
const isPractice=()=>!!DB.session.practice_mode;
// ── Client-side rate limiting ────────────────────────────
//
// This is pacing, not security. It lives in memory in one tab, so a refresh
// clears it and a direct RPC call never sees it -- the RPCs remain the only
// real enforcement of funds, ownership, session state and the price band.
// What it IS for is the classroom failure mode: a student holding down Buy
// and walking a price 12% per click, or a laggy connection turning one
// impatient double-click into two real orders.
//
// It covers every action that moves money, not just market buys and sells.
// Shorts, covers, limit orders and buybacks all apply the same price impact
// a market order does, so leaving them uncounted meant the cap could be
// walked straight around by alternating buy/short. Fund deposits and
// withdrawals don't move a price but do mint and burn units against a live
// NAV, which is worth pacing for the same reason.
const _orderTimestamps={};
const _lastOrderTime={};
const MIN_ORDER_GAP_MS=800; // min 0.8s between any two orders
// `label` only shapes the message -- every action shares ONE budget on
// purpose. Per-action budgets would just be a bigger total.
function checkRateLimit(userId,label){
  label=label||'orders';
  const limit=DB.session.order_rate_limit||10;
  const now=Date.now();
  // Layer 1: minimum gap between consecutive orders (stops button mashing)
  const last=_lastOrderTime[userId]||0;
  if(now-last<MIN_ORDER_GAP_MS){
    toast('⏳ Wait a moment between '+label);
    return false;
  }
  // Layer 2: burst check — max 3 in 5 seconds
  if(!_orderTimestamps[userId])_orderTimestamps[userId]=[];
  _orderTimestamps[userId]=_orderTimestamps[userId].filter(t=>now-t<60000);
  const burst=_orderTimestamps[userId].filter(t=>now-t<5000);
  if(burst.length>=3){
    toast('⚠️ Too many '+label+' too fast — wait a few seconds');
    return false;
  }
  // Layer 3: per-minute cap
  if(_orderTimestamps[userId].length>=limit){
    const waitSec=Math.ceil((60000-(now-_orderTimestamps[userId][0]))/1000);
    toast('🚫 Max '+limit+' '+label+'/min — wait '+waitSec+'s');
    return false;
  }
  _lastOrderTime[userId]=now;
  _orderTimestamps[userId].push(now);
  return true;
}
const requireOpen=(ticker=null)=>{
  if(!isOpen()){toast('Trading is '+DB.session.status+'. Wait for the session to open.');return false;}
  if(ticker&&isHalted(ticker)){toast(ticker+' trading is currently halted.');return false;}
  return true;
};
function getPreMarketPrice(ticker){
  // Estimate price from queued after-hours orders
  const ahOrders=DB.limitOrders.filter(o=>o.status==='after_hours'&&o.ticker===ticker);
  if(!ahOrders.length)return null;
  const buys=ahOrders.filter(o=>o.side==='buy').sort((a,b)=>b.limit_price-a.limit_price);
  const sells=ahOrders.filter(o=>o.side==='sell').sort((a,b)=>a.limit_price-b.limit_price);
  const bestBid=buys[0]?.limit_price||null;
  const bestAsk=sells[0]?.limit_price||null;
  if(bestBid&&bestAsk&&bestBid>=bestAsk)return Math.round((bestBid+bestAsk)/2*100)/100;
  if(bestBid&&bestAsk)return Math.round((bestBid+bestAsk)/2*100)/100;
  return bestBid||bestAsk||null;
}
const shareholders=ticker=>DB.users.filter(u=>['student','company'].includes(u.role)&&(holdings(u)[ticker]||0)>0&&!isHiddenTestEntity(u.id));
// The shareholders table, rendered twice: once from the local cache and again
// when the fresh fetch lands. It used to be written out twice, character for
// character, in two places forty lines apart -- so a fix to one silently did
// not apply to the other. One function now.
//
// The Total column is the reason this needed touching at all. Summing raw share
// counts across classes is a mixed unit the moment a conversion ratio is
// anything but 1: ten ACME plus ten ACME.B at ratio 5 is not "20 shares", it is
// sixty base shares' worth of claim, and the dividend pays it as sixty. So when
// any class here has a ratio, the column becomes base equivalents and says so.
// With no ratios in play it is arithmetically identical to what it printed
// before, and the header is unchanged.
function shareholderTableHTML(list,tickers){
  const weighted=tickers.some(t=>classRatio(t)!==1);
  return '<table><thead><tr><th>Holder</th>'
    +tickers.map(t=>'<th class="r">'+t+'</th>').join('')
    +'<th class="r">'+(weighted?'Total (base equiv.)':'Total')+'</th>'
    +'<th class="r">Voting power</th></tr></thead><tbody>'
    +list.map(sh=>{
      const total=tickers.reduce((s,t)=>s+(sh.shares[t]||0)*(weighted?classRatio(t):1),0);
      const vp=tickers.reduce((s,t)=>{const meta=getClassMeta(t);const vps=meta?meta.votes_per_share:1;return s+(sh.shares[t]||0)*vps;},0);
      return '<tr><td style="font-weight:500">'+esc(sh.name)+'</td>'
        +tickers.map(t=>'<td class="r" style="font-family:var(--mono)">'+(sh.shares[t]||0)+'</td>').join('')
        +'<td class="r" style="font-weight:500">'+total+'</td>'
        +'<td class="r" style="color:var(--amber)">'+vp+'</td></tr>';
    }).join('')
    +'</tbody></table>';
}
// Direct student/company holders + shares (see fundBuy/fundSell) a
// student-run fund holds directly for its depositors + whatever's left
// over once every known holder is accounted for, attributed to index
// funds (JXI and classroom indices "buy a basket of constituents" server-
// side -- see rpc_trade_buy's is_index_fund branch -- but nothing records
// per-ticker how many shares any specific index fund holds, so this is a
// best-effort aggregate: circulating minus every known holder). Shared by
// the company page's Shareholders tab and its async "fresh data" refetch
// so the two can't drift out of sync with each other again.
function buildShareholderMap(tickers,userSource){
  const map={};
  const users=userSource||DB.users;
  tickers.forEach(ticker=>{
    users.filter(u2=>['student','company'].includes(u2.role)&&(holdings(u2)[ticker]||0)>0&&!isHiddenTestEntity(u2.id)).forEach(u2=>{
      if(!map[u2.id])map[u2.id]={name:u2.name,shares:{}};
      map[u2.id].shares[ticker]=(holdings(u2)[ticker]||0);
    });
    (DB.funds||[]).forEach(f=>{
      if(isHiddenTestEntity(f.manager_id))return;
      const q=(f.holdings||{})[ticker]||0;
      if(q>0){
        const key='fund_'+f.id;
        if(!map[key])map[key]={name:f.name+' (fund)',shares:{}};
        map[key].shares[ticker]=q;
      }
    });
  });
  tickers.forEach(ticker=>{
    const co2=getCo(ticker);if(!co2)return;
    // Hidden test accounts and their funds hold shares too; leaving them out
    // here labelled their shares "Index funds".
    const hiddenHeld=users.filter(u2=>['student','company'].includes(u2.role)&&isHiddenTestEntity(u2.id)).reduce((s,u2)=>s+(holdings(u2)[ticker]||0),0)
      +(DB.funds||[]).filter(f=>isHiddenTestEntity(f.manager_id)).reduce((s,f)=>s+((f.holdings||{})[ticker]||0),0);
    const knownHeld=Object.values(map).reduce((s,sh)=>s+(sh.shares[ticker]||0),0)+hiddenHeld;
    const circulating=co2.shares-co2.shares_avail;
    const indexHeld=circulating-knownHeld;
    if(indexHeld>0){
      const key='index_'+ticker;
      if(!map[key])map[key]={name:'Index funds (JXI / classroom indices)',shares:{}};
      map[key].shares[ticker]=indexHeld;
    }
  });
  return map;
}
// ── the price band, client side ─────────────────────────────
// Mirrors jex_band_clamp() (price_band_migration.sql). This is preview only --
// the server applies the real rule and is the only thing that decides a fill.
// It exists so the number a student reads before clicking is the number they
// get, which stopped being true the moment the server started clamping.
//
// A null price_band_pct means the instructor pressed Disable and there is no
// band. The SQL used to write coalesce(v_band_pct,30), which silently turned
// a disabled band back into 30%; reproducing that here would hide it again.
function bandLimits(ticker){
  const pct=DB.session.price_band_pct;
  if(pct==null)return null;
  const open=(DB.session.session_open_prices||{})[ticker];
  if(open==null)return null;
  return {upper:Math.round(open*(1+pct/100)*100)/100,
          lower:Math.round(open*(1-pct/100)*100)/100, open, pct};
}
// Never moves a price back INTO the band -- a stock already outside it is held
// where it is, not snapped back. Same rule, same reason, as the SQL.
function bandClamp(ticker,price,current){
  const b=bandLimits(ticker);
  if(!b)return price;
  return Math.min(Math.max(price,Math.min(b.lower,current)),Math.max(b.upper,current));
}
// Sells, shorts and covers are CLAMPED server-side, so the preview clamps too.
// Buys are REJECTED, so their preview keeps showing the raw impact price --
// that really is what the order would attempt; impactPreview says separately
// that it would be refused.
// 'cover' moves the price up like a buy but is clamped like a sell
// (rpc_trade_cover_short runs jex_band_clamp on it).
// Rounded like Postgres numeric (exact decimal, half away from zero). In floats
// 10*1.0165 is 10.164999..., so the preview said $10.16 where the server
// charges $10.17 -- and Max then offered a quantity the server refused.
const impactPrice=(co,qty,dir)=>{const liq=co.shares*0.05,impact=Math.min((qty/liq)*0.015,0.12);const up=dir==='buy'||dir==='cover';const raw=Math.max(0.01,Math.round(Number(((up?co.price*(1+impact):co.price*(1-impact))*100).toPrecision(12)))/100);return dir==='buy'?raw:bandClamp(co.ticker,raw,co.price);};
// Largest quantity actually affordable at the IMPACTED fill price, not at
// the quoted price. A market buy never fills at co.price -- impactPrice()
// pushes it up by (qty/liq)*0.015 -- so floor(cash/co.price) always
// overshoots, and the server (which charges the impacted price) rejected
// the order for insufficient funds. That made the "Max" button fail for
// essentially every real float/price combination, not just edge cases.
// Total cost is monotonically non-decreasing in qty, so a binary search
// over [0, floor(cash/co.price)] finds the true maximum in ~log2 steps.
// Index funds mint at the live index price with no impact (see
// impactPreview and the is_index_fund branch of rpc_trade_buy), so the
// naive division is already exact for them.
const maxAffordableQty=(co,cash)=>{
  if(!co||!(co.price>0)||!(cash>0))return 0;
  const naive=Math.floor(cash/co.price);
  if(co.is_index_fund||naive<=0)return Math.max(0,naive);
  const costOf=q=>Math.round(impactPrice(co,q,'buy')*q*100)/100;
  if(costOf(naive)<=cash)return naive;
  let lo=0,hi=naive;
  while(lo<hi){
    const mid=Math.ceil((lo+hi)/2);
    if(costOf(mid)<=cash)lo=mid;else hi=mid-1;
  }
  return lo;
};
const isWatched=ticker=>{const u=cu();return u&&watchlist(u).includes(ticker);};
const sharesBar=co=>{
  // JXI mints/redeems on demand -- shares_avail always equals shares (see
  // rpc_trade_buy/sell's is_index_fund branch), so the usual "available out
  // of a fixed float" bar would always read a meaningless "100% available"
  // and imply a supply that can run out, which it can't.
  if(co.is_index_fund)return `<div class="sbar-wrap"><div style="font-size:12px;font-weight:500;font-family:var(--mono)">${co.shares.toLocaleString()}</div><div style="font-size:11px;color:var(--text3);margin-top:1px">units outstanding</div></div>`;
  const pct=co.shares>0?Math.round((co.shares_avail/co.shares)*100):0;return `<div class="sbar-wrap"><div style="font-size:12px;font-weight:500;font-family:var(--mono)">${co.shares_avail.toLocaleString()} <span style="font-weight:400;color:var(--text2)">/ ${co.shares.toLocaleString()}</span></div><div style="font-size:11px;color:var(--text3);margin-top:1px">${pct}% available</div><div class="sbar-bg"><div class="sbar-fill" style="width:${pct}%"></div></div></div>`;};
const roleBadge=role=>role==='chairman'?'<span class="badge b-chair">Chairman</span>':role==='president'?'<span class="badge b-pres">President</span>':role==='secretary'?'<span class="badge b-sec">Secretary</span>':role==='treasurer'?'<span class="badge b-tre">Treasurer</span>':role==='compliance_officer'?'<span class="badge b-co">Compliance</span>':role==='student'?'<span class="badge b-blue">Student</span>':role==='company'?'<span class="badge b-amber">Company</span>':'';
const avatarClass=role=>role==='chairman'?'av-ch':role==='president'?'av-pr':role==='secretary'?'av-sec':role==='treasurer'?'av-tre':role==='compliance_officer'?'av-co':role==='company'?'av-c':'av-s';

// Each message gets its full 3.2 seconds. The previous one's timer used to
// keep running, so a toast that replaced another a moment before it expired
// vanished almost as soon as it appeared -- often the one saying why.
let _toastTimer=null;
function toast(msg){const t=get('toast');t.textContent=msg;t.classList.add('show');clearTimeout(_toastTimer);_toastTimer=setTimeout(()=>t.classList.remove('show'),3200);}
function destroyCharts(){Object.keys(charts).forEach(k=>destroyChart(k));charts={};}

// ═══════════════════════════════════════════════
// SESSION
// ═══════════════════════════════════════════════
const pad=n=>n<10?'0'+n:String(n);
// ── Arizona time ────────────────────────────────────────
// JEX runs on Arizona time everywhere -- the schedule, the session clock and
// every server-written timestamp. Arizona does not observe DST, so it is
// UTC-7 all year and the offset never needs a lookup table; what it does
// need is care about WHICH of the two kinds of value is in hand:
//
//   * a real instant (Date.now(), created_at, ends_at) -- correct on its own,
//     format it with azParts()/fmtAZTime()
//   * a "wall clock" Date whose LOCAL getters read as Arizona -- what
//     getAZTime() returns, for asking what hour/day it is in Phoenix
//
// Feeding the second kind to something expecting the first converts twice.
// That is exactly what the admin session panel used to do, and it read seven
// hours off for anyone whose device was not itself set to Arizona.
const AZ_TZ='America/Phoenix';
// Built once, reused forever.
//
// Constructing an Intl.DateTimeFormat is one of the most expensive things in
// the language -- it resolves a locale and loads timezone data, tens of
// microseconds a time -- and these two were being constructed fresh on every
// single call. isTodayTs() calls azTsPrefix() once PER TRADE, so opening the
// Exchange tab built one formatter for every trade on the exchange. Measured
// in headless Chromium: 114ms after a class day of trading, 1258ms once there
// were 6000 trades. Every render, on every click.
//
// A DateTimeFormat is stateless and safe to share; only the argument to
// formatToParts changes.
const _azFmt={parts:null,prefix:null};
function azParts(d){
  const p=(_azFmt.parts||(_azFmt.parts=new Intl.DateTimeFormat('en-US',{timeZone:AZ_TZ,hour12:false,
    year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',
    weekday:'short'}))).formatToParts(d||new Date());
  const g=t=>(p.find(x=>x.type===t)||{}).value||'';
  return {year:+g('year'), month:+g('month'), day:+g('day'),
          // en-US hour12:false yields "24" for midnight in some ICU versions.
          hour:(+g('hour'))%24, minute:+g('minute'), second:+g('second'),
          weekday:['Sun','Mon','Tue','Wed','Thu','Fri','Sat'].indexOf(g('weekday'))};
}
// A Date whose LOCAL getters (getHours/getDay/getDate/toDateString) read as
// Arizona wall clock. Its absolute instant is deliberately not meaningful --
// never subtract it from Date.now() and never hand it to a formatter.
//
// Built from numeric fields rather than the old
// new Date(new Date().toLocaleString('en-US',{timeZone})) round trip, whose
// correctness rested on the engine re-parsing a localized string. That format
// is not in the spec, and recent ICU emits a narrow no-break space before
// AM/PM that some parsers reject outright -- on the code path that decides
// when the market opens.
function getAZTime(from){
  const a=azParts(from);
  return new Date(a.year, a.month-1, a.day, a.hour, a.minute, a.second);
}
// True once the calendar day (Arizona time, same timezone the scheduler
// already standardizes on) has rolled over since session_open_prices was
// last captured -- lets the daily %-change baseline reset every day like a
// real market's open, even when the exchange itself is left continuously
// "open" across multiple days instead of being closed and reopened each one.
function isNewTradingDay(){
  if(!DB.session.session_started_at)return false;
  const a=azParts(new Date(DB.session.session_started_at)), b=azParts(new Date());
  return a.year!==b.year||a.month!==b.month||a.day!==b.day;
}
// Takes a REAL instant (defaults to now), not a getAZTime() wall-clock Date.
// MST, not MDT: Phoenix stays on standard time all year.
function fmtAZTime(d){
  return (d||new Date()).toLocaleString('en-US',{timeZone:AZ_TZ,weekday:'short',month:'short',
    day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:true})+' MST';
}
// The Arizona calendar date, for filenames and titles. new Date().toISOString()
// is UTC, which after 5pm Arizona is already tomorrow.
function azDateStamp(d){const a=azParts(d);return a.year+'-'+pad(a.month)+'-'+pad(a.day);}
function azDateLabel(d){const a=azParts(d);return a.month+'/'+a.day+'/'+a.year;}
// The date half of the ts string every server RPC writes:
//   to_char(now() at time zone 'America/Phoenix', 'Mon FMDD, FMHH12:MI:SS AM')
// e.g. "Aug 20, 9:15:00 AM" -> "Aug 20,". Used to pick out today's rows.
//
// The three "today's trades" figures used to test ts.includes() against
// toLocaleDateString(), i.e. "8/20/2026" -- a format ts has never been in --
// so every one of them matched nothing. The admin dashboard read 0 trades
// today, the exchange stats showed no volume, no most-active stock and no
// biggest trade, and every session recap posted "Total trades: 0" no matter
// how busy the session had been.
function azTsPrefix(d){
  const p=(_azFmt.prefix||(_azFmt.prefix=new Intl.DateTimeFormat('en-US',
    {timeZone:AZ_TZ,month:'short',day:'numeric'}))).formatToParts(d||new Date());
  const g=t=>(p.find(x=>x.type===t)||{}).value||'';
  return g('month')+' '+g('day')+',';
}
// "Is this row from today?" -- asked once per trade, over every trade on the
// exchange, on three different screens. The answer to "what is today's prefix"
// is the same for every row in the same filter pass, so it is computed once a
// second rather than once a row. A calendar day always rolls over on a whole
// second, so a one-second cache can never straddle midnight and report the
// wrong day for more than that second's remainder -- and the caller is
// deciding whether to bold a number on a dashboard, not settling a trade.
const _todayCache={prefix:'',at:0};
const todayPrefix=()=>{
  const now=Date.now();
  if(now-_todayCache.at>=1000||!_todayCache.prefix){_todayCache.prefix=azTsPrefix();_todayCache.at=now;}
  return _todayCache.prefix;
};
const isTodayTs=t=>!!t&&String(t).startsWith(todayPrefix());
// Runs server-side (rpc_admin_save_session) -- saveSession() itself had no
// auth check at all, and neither did most of its callers (saveBudgetThreshold,
// saveDivThreshold, savePriceBand, saveCBPct, saveEmailJSConfig, startTimer,
// scheduleSession, clearSchedule, saveWeeklySchedule -- not even client-side).
// The RPC requires Chairman/President, matching setSession's existing check
// (the only caller that already had one) and the fact that the entire Session
// admin tab these all live in is only ever rendered for those two roles.
async function saveSession(data){
  let r;
  try{r=await sb.rpc('rpc_admin_save_session',{p_data:data});}
  catch(e){toast(rpcErrorMessage(e));throw e;}
  Object.assign(DB.session,r.session);
}
function adjStockForm(){
  return adjustStockPrice(
    document.getElementById('adj-ticker')?.value,
    document.getElementById('adj-pct')?.value,
    document.getElementById('adj-reason')?.value
  );
}
async function saveBudgetThreshold(){await saveBudgetThresholdFrom('bw-threshold');}
async function saveBudgetThresholdFrom(id='bw-threshold'){
  const val=parseFloat(document.getElementById(id)?.value);
  if(isNaN(val)||val<0)return toast('Enter a valid amount');
  await saveSession({budget_warning_threshold:val});
  toast('Warning threshold set to '+fmt(val));render();
}
async function saveDivThreshold(){await saveDivThresholdFrom('div-threshold');}
async function saveDivThresholdFrom(id='div-threshold'){
  const val=parseFloat(document.getElementById(id)?.value);
  if(isNaN(val)||val<0)return toast('Enter a valid amount');
  await saveSession({dividend_approval_threshold:val});
  toast('Dividend approval threshold set to '+fmt(val));render();
}
async function reviewDivApproval(id,approve){
  const da=DB.divApprovals.find(x=>x.id===id);if(!da)return;
  const u=cu();
  if(!approve){
    // Rejecting doesn't move money, but runs server-side now too
    // (rpc_reject_dividend_approval) -- this had NO check at all before.
    let r;
    try{r=await sb.rpc('rpc_reject_dividend_approval',{p_id:id});}
    catch(e){return toast(rpcErrorMessage(e));}
    if(!r.rejected)return toast('This request was already reviewed');
    da.status='rejected';da.approved_by=u.name;
    afterServerEvent();
    toast('Dividend rejected');render();return;
  }
  // Approving DOES move money -- rpc_pay_dividend does its own atomic claim
  // (SELECT ... FOR UPDATE, re-checks status='pending') and requires the
  // caller to actually be a Treasurer, closing the same "any authenticated
  // caller could call issueDividend(...,preApproved=true) directly" gap
  // this whole pass is about.
  let r;
  try{r=await sb.rpc('rpc_pay_dividend',{p_ticker:da.ticker,p_per_share:da.per_share,p_note:da.note||'Treasurer-approved dividend',p_approval_id:id});}
  catch(e){return toast(rpcErrorMessage(e));}
  da.status='approved';da.approved_by=u.name;
  if(r.owner_id){const o=getUser(r.owner_id);if(o)o.cash=r.owner_cash;}
  const jxiPayoutsA=(r.jxi_pass_through||[]).flatMap(f=>f.payouts);
  await refreshDividendPayoutBalances([...(r.payouts||[]),...jxiPayoutsA]);
  // The ex-dividend drop, on this path too. It was only ever applied on the
  // direct path, so a Treasurer-approved dividend moved the price server-side
  // and left every open browser showing the old one until the next poll. These
  // are the BIG dividends -- crossing the approval threshold is what sends them
  // through here -- so it was the largest drops that went unshown.
  const dropsA=applyExDividend(r)?r.new_prices:null;
  if(r.dividend_id)upsertById(DB.dividends,{id:r.dividend_id,ticker:da.ticker,company_name:da.company_name,per_share:da.per_share,total:r.total,note:da.note||'Treasurer-approved dividend',payouts:r.payouts,jxi_pass_through:r.jxi_pass_through||[],ts:ts()});
  afterServerEvent();
  pushBalances();
  toast(da.company_name+' paid '+fmt(da.per_share)+'/share (Treasurer-approved)'
    +(dropsA&&dropsA[da.ticker]!=null
      ? ' — '+da.ticker+' fell '+fmt(da.per_share)+' to '+fmt(dropsA[da.ticker])
        +', because the cash came out of the company. Shareholders are square.'
      : ''));
  render();
}
// The whole promise of practice mode is that it can be undone. Two ordering
// bugs used to break that promise silently, in front of a class:
//
//   Starting:  the session flag was flipped with whatever doSaveSnapshot()
//              returned, INCLUDING null when the save had failed. The banner
//              said practice mode was on, everyone traded believing it was
//              reversible, and at the end there was nothing to restore.
//
//   Ending:    practice_snapshot_id was set to null BEFORE the restore ran.
//              If the restore then failed -- RPC error, dropped connection,
//              the tab closed between the two awaits -- the id was already
//              gone, the automatic rollback with it, and every practice trade
//              was permanent. The snapshot row still existed, so it was
//              technically recoverable by hunting through the Snapshots tab
//              for "Auto-snapshot before practice mode", but nothing said so.
//
// Now: refuse to start without a snapshot, and only clear the id once the
// restore has actually succeeded.
async function togglePracticeMode(){
  if(!isAdmin(cu()))return toast('Admin access required');
  const now=!DB.session.practice_mode;
  if(now){
    if(!confirm('Start practice mode? An automatic snapshot will be saved so the exchange can be restored exactly to this state when practice mode ends.'))return;
    const snapId=await doSaveSnapshot('Auto-snapshot before practice mode');
    if(!snapId)return toast('Could not save the snapshot — practice mode NOT started, so nothing becomes unreversible. Try again.');
    await saveSession({practice_mode:now,practice_snapshot_id:snapId});
  } else {
    // Says what the RPC actually restores. It writes back user cash, holdings
    // and shorts, and company price, shares, shares_avail and price_history,
    // then clears open orders and active stop-losses. It does NOT delete the
    // jex_trades rows, so the tape still shows what happened -- and until
    // snapshot_coverage is extended it does not restore jex_funds either.
    if(!confirm('End practice mode?\n\nCash, holdings, shorts and every share price go back to exactly where they were before practice started, and open orders and stop-losses are cleared.\n\nThe practice trades stay visible in the trade history — the money is undone, the record is not.'))return;
    const snapId=DB.session.practice_snapshot_id;
    if(snapId){
      const restored=await doRestoreSnapshot(snapId);
      if(!restored)return toast('Restore failed — still in practice mode, and the snapshot is kept. Try ending practice mode again.');
    }
    await saveSession({practice_mode:now,practice_snapshot_id:null});
  }
  afterServerEvent();
  toast(now?'Practice mode ON':'Practice mode OFF');render();
}
// Locks the exchange to Chairman/President and explicitly-flagged test
// accounts only, so new features can be tried against the live production
// database without any real student able to see or touch it -- modeled
// directly on togglePracticeMode() above (same confirm -> snapshot ->
// flip-a-session-flag -> later-restore shape), just gating WHO can be in
// the exchange instead of whether trades count.
async function toggleDevMode(){
  if(!isAdmin(cu()))return toast('Admin access required');
  const now=!DB.session.dev_mode;
  if(now){
    if(!confirm('Start Dev Mode? Only Chairman/President and test accounts will be able to sign in — every other logged-in student will be signed out within seconds. An automatic snapshot will be saved so the exchange can be restored exactly to this state when Dev Mode ends.'))return;
    const snapId=await doSaveSnapshot('Auto-snapshot before dev mode');
    // Same ordering as togglePracticeMode -- see the note above it.
    if(!snapId)return toast('Could not save the snapshot — Dev Mode NOT started. Try again.');
    await saveSession({dev_mode:now,dev_snapshot_id:snapId});
  } else {
    if(!confirm('End Dev Mode? The exchange will be automatically restored to its state from just before Dev Mode started, undoing all testing.'))return;
    const snapId=DB.session.dev_snapshot_id;
    if(snapId){
      const restored=await doRestoreSnapshot(snapId);
      if(!restored)return toast('Restore failed — still in Dev Mode, and the snapshot is kept. Try ending Dev Mode again.');
    }
    await saveSession({dev_mode:now,dev_snapshot_id:null});
  }
  toast(now?'Dev Mode ON':'Dev Mode OFF');render();
}

async function savePriceBand(){
  const pct=parseInt(document.getElementById('band-pct')?.value);
  if(isNaN(pct)||pct<1||pct>100)return toast('Enter a value between 1 and 100');
  await saveSession({price_band_pct:pct});
  toast('Price band set to ±'+pct+'%');render();
}
async function saveEmailJSConfig(){
  const serviceId=(get('ejs-service')?.value||'').trim();
  const templateId=(get('ejs-template')?.value||'').trim();
  const pubKey=(get('ejs-pubkey')?.value||'').trim();
  const siteUrl=(get('ejs-siteurl')?.value||'').trim();
  await saveSession({emailjs_service_id:serviceId||null,emailjs_template_id:templateId||null,emailjs_public_key:pubKey||null,emailjs_site_url:siteUrl||null});
  toast(serviceId?'✓ Email config saved — students can now enable email notifications':'Email config cleared');
  render();
}
// The private key (EmailJS calls it "Access Token") never round-trips back
// to any client after this -- rpc_admin_save_email_secret only ever tells
// the caller back whether one is set (jex_session.emailjs_secret_configured),
// never the value itself. Needed because sending now happens server-side
// (jex_notify via pg_net), which EmailJS requires the private
// key for since there's no browser Origin header to satisfy its default
// same-origin check.
async function saveEmailJSSecret(){
  const token=(get('ejs-secret')?.value||'').trim();
  try{await sb.rpc('rpc_admin_save_email_secret',{p_access_token:token});}
  catch(e){return toast(rpcErrorMessage(e));}
  DB.session.emailjs_secret_configured=!!token;
  const el=get('ejs-secret');if(el)el.value='';
  toast(token?'✓ Private key saved':'Private key cleared');
  render();
}
async function saveCBPct(){
  const pct=parseInt(document.getElementById('cb-pct')?.value);
  if(isNaN(pct)||pct<1||pct>100)return toast('Enter a value between 1 and 100');
  await saveSession({circuit_breaker_pct:pct});
  toast('Circuit breaker set to '+pct+'%');render();
}
// ═══════════════════════════════════════════════
// SNAPSHOT / RESTORE
// ═══════════════════════════════════════════════
async function saveSnapshot(label){
  if(!isAdmin(cu()))return toast('Admin access required');
  if(!label||label.trim().length<2)return toast('Enter a snapshot name');
  // doSaveSnapshot has already said why when it returns null; the success
  // toast used to follow regardless and cover that up, so a failed save read
  // as a saved one -- the one thing a snapshot exists to be sure of.
  if(!(await doSaveSnapshot(label.trim())))return;
  toast('✓ Snapshot saved: '+label.trim());render();
}
async function doSaveSnapshot(label){
  // The snapshot's contents (users/companies/session state) are built
  // entirely server-side from the RPC's own reads -- the client only
  // supplies the label. This closes the forgery path where a client could
  // previously POST an arbitrary data payload (see jex_snapshots table).
  let row;
  try{row=await sb.rpc('rpc_admin_save_snapshot',{p_label:label});}
  catch(e){toast(rpcErrorMessage(e));return null;}
  DB.snapshots.unshift(row);
  return row.id;
}
async function restoreSnapshot(snapshotId){
  if(!isAdmin(cu()))return toast('Admin access required');
  // Name the snapshot and when it was taken. "Restore this snapshot?" gave no
  // way to notice the wrong row had been clicked, and a restore undoes
  // everything since -- on Sep 21 that included a dilution approved two
  // minutes earlier.
  const pick=DB.snapshots.find(s=>s.id===snapshotId);
  if(!confirm('Restore "'+(pick?pick.label:'this snapshot')+'"'+(pick?', saved '+snapshotWhen(pick):'')+'?'
    +'\n\nEverything since then is undone. All current holdings, prices, and cash will be overwritten.'
    +'\n\nAnyone who registered AFTER this snapshot was taken is rolled back too — back to the starting cash, holding nothing. '
    +'Their account and login are untouched, but anything they bought or earned since joining is gone. '
    +'You will be told exactly who.'
    +'\n\nA company listed after this snapshot is left alone — the rollback can\'t un-IPO it.'))return;
  await doRestoreSnapshot(snapshotId);
}
// Returns true only if the restore actually completed. Both the failure and
// success paths used to return undefined, so a caller wanting to know whether
// it was safe to discard the snapshot had no way to find out.
async function doRestoreSnapshot(snapshotId){
  if(!isAdmin(cu())){toast('Admin access required');return false;}
  const snap=DB.snapshots.find(s=>s.id===snapshotId);
  if(!snap){toast('Snapshot not found');return false;}
  toast('Restoring snapshot...');
  // Runs server-side (rpc_admin_restore_snapshot), reading the snapshot's data
  // from jex_snapshots (RPC-written only) rather than a client-writable row.
  //
  // What it actually does, read from the deployed function rather than assumed:
  //
  //   jex_users       cash, holdings, shorts, fund_units
  //   jex_companies   price, shares, shares_avail, price_history,
  //                   fund_holdings, index_base_adjust
  //   jex_funds       cash, holdings, shorts, units_outstanding
  //   resets          any user who did NOT exist in the snapshot, back to the
  //                   snapshot session's starting cash holding nothing --
  //                   without that, the rollback MINTS shares: the pool gets
  //                   its shares back while the late joiner keeps them too
  //                   (measured at 100 shares in two places and $3,045 the
  //                   CEO could be made to pay for them twice)
  //   deletes         limit orders in open/after_hours, active stop-losses
  //
  // This comment previously claimed it also rolled back every trade made after
  // the snapshot -- "a true roll back to this point in time". It does not, and
  // never has: rpc_admin_restore_snapshot does not mention jex_trades at all,
  // and returns restored_users/restored_companies/label with no removed_trades.
  // The tradesMsg below has therefore always been empty. Left in place because
  // it is harmless and correct the day the RPC does return it.
  //
  // Still NOT rolled back: a company LISTED after the snapshot. Its shares and
  // its owner are real and un-IPOing one on a rollback would be a bigger
  // surprise than leaving it, so it is reported instead -- see the notice
  // below. See audit_snapshot_coverage.sql.
  let r;
  try{r=await sb.rpc('rpc_admin_restore_snapshot',{p_activity_id:snapshotId});}
  catch(e){toast(rpcErrorMessage(e));return false;}
  DB.limitOrders=DB.limitOrders.filter(o=>o.status!=='open'&&o.status!=='after_hours');
  DB.stopLossOrders=[];
  afterServerEvent();
  await loadAll();
  const tradesMsg=r&&r.removed_trades?' ('+r.removed_trades+' trade'+(r.removed_trades!==1?'s':'')+' rolled back)':'';
  toast('✓ Snapshot restored: '+snap.label+tradesMsg);
  // Who the rollback reached past the snapshot, and what it could not reach.
  // These two lists are the difference between a restore that put the world
  // back and one that quietly left shares in two places, so they are shown
  // rather than logged.
  const reset=(r&&r.reset_users)||[],unknown=(r&&r.unknown_companies)||[];
  if(reset.length||unknown.length){
    let msg='Snapshot restored — but this snapshot is older than some of the exchange.\n';
    if(reset.length)msg+='\nReset to a fresh account (they joined after it was taken):\n'
      +reset.map(u=>'  • '+u.name+' — had '+fmt(u.cash_before)
        +(u.holdings_before&&Object.keys(u.holdings_before).length
          ?' and '+Object.entries(u.holdings_before).map(([t,q])=>q+' '+t).join(', '):'')).join('\n')+'\n';
    if(unknown.length)msg+='\nLeft alone (listed after it was taken — a rollback can\'t un-IPO a company):\n'
      +unknown.map(c=>'  • '+c.name+' ('+c.ticker+') — '+c.shares+' shares at '+fmt(c.price)).join('\n')+'\n';
    alert(msg);
  }
  return true;
}
// When a snapshot was saved, as a date AND a time in Arizona. The list showed
// the text ts column, which is a time with no date -- nine rows all named
// "Auto-snapshot before dev mode" were told apart by clock time alone -- and
// rows saved before timestamps_arizona.sql hold UTC, seven hours out. created_at
// is a real instant, so every row reads right, old ones included.
function snapshotWhen(s){
  return azWhen(s&&s.created_at,(s&&s.ts)||'');
}
// A stored instant as a date and time in Arizona -- "Mon, Sep 21, 2:03 PM".
// The text ts columns hold a clock time with no date, and rows written before
// the Arizona fix hold UTC; created_at is a real instant, so every row reads
// right. Falls back to whatever text the caller has when there is no instant.
function azWhen(iso,fallback){
  const d=iso?new Date(iso):null;
  if(!d||isNaN(d.getTime()))return fallback||'';
  return d.toLocaleString('en-US',{timeZone:AZ_TZ,weekday:'short',month:'short',day:'numeric',
    hour:'numeric',minute:'2-digit',hour12:true});
}
function renderSnapshotTab(){
  const snaps=DB.snapshots;
  return`<div class="card"><div class="section-title">Save snapshot</div>
    <div class="ibox ibox-blue">Saves current prices, holdings, and cash for all users. Restore any snapshot to roll back the exchange state — useful for practice rounds.</div>
    <div class="row" style="align-items:flex-end">
      <div class="frow" style="flex:1"><label class="flabel">Snapshot name</label><input type="text" id="snap-label" placeholder="e.g. Practice round 1 — end of day"></div>
      <div style="padding-bottom:12px"><button class="btn btn-primary" onclick="busy(this,&quot;Saving…&quot;,()=>saveSnapshot(get('snap-label')?.value))">💾 Save snapshot</button></div>
    </div>
  </div>
  ${snaps.length?`<div class="card"><div class="section-title">Saved snapshots (${snaps.length})</div>
    <table><thead><tr><th>Name</th><th>Created by</th><th>Saved (Arizona time)</th><th></th></tr></thead>
    <tbody>${snaps.map((s,i)=>`<tr>
      <td style="font-weight:500">${esc(s.label)}${i===0?' <span class="badge b-green" style="font-size:10px">newest</span>':''}</td>
      <td style="color:var(--text2)">${esc(s.created_by)}</td>
      <td style="color:var(--text2)">${esc(snapshotWhen(s))}</td>
      <td><button class="btn btn-sm btn-warning" onclick="restoreSnapshot('${s.id}')">⏪ Restore</button></td>
    </tr>`).join('')}</tbody></table>
  </div>`:''}`;
}
async function generateSessionRecap(u){
  // Hidden test accounts and their companies out, as on the leaderboard and
  // Exchange stats: the recap is posted to the whole class, and it could name
  // a test account as the leader, or a test company as the biggest mover, that
  // nobody in the room can see anywhere else.
  const students=DB.users.filter(s=>s.role==='student'&&s.status==='approved'&&!isHiddenTestEntity(s.id));
  const listed=DB.companies.filter(c=>c.status==='listed'&&!isHiddenTestEntity(c.owner_id));
  const shown=new Set(listed.map(c=>c.ticker));
  // Find biggest mover
  const movers=listed.map(c=>({ticker:c.ticker,name:c.name,chg:priceChg(c)})).sort((a,b)=>Math.abs(b.chg)-Math.abs(a.chg));
  const bigMover=movers[0];
  // Today's trades
  const todayTrades=DB.trades.filter(t=>isTodayTs(t.ts)&&shown.has(t.ticker));
  const totalVol=todayTrades.reduce((s,t)=>s+t.price*t.qty,0);
  const bigTrade=todayTrades.length?todayTrades.reduce((a,b)=>b.price*b.qty>a.price*a.qty?b:a):null;
  // Leaderboard snapshot
  const ranked=students.map(s=>({name:s.name,nw:nwMark(s)})).sort(byNwThenName('nw'));
  // Build recap announcement
  const recapBody=[
    '📊 Session recap — '+azDateLabel(),
    '',
    '🏆 Leaderboard leader: '+( ranked[0]?.name||'—')+' ('+fmt(ranked[0]?.nw||0)+')',
    '📈 Biggest mover: '+(bigMover?bigMover.ticker+' '+(bigMover.chg>=0?'+':'')+bigMover.chg.toFixed(1)+'%':'—'),
    '📋 Total trades: '+todayTrades.length+' ('+fmt(totalVol)+' volume)',
    bigTrade?'💰 Biggest trade: '+bigTrade.qty+'×'+bigTrade.ticker+' @ '+fmt(bigTrade.price)+' ('+fmt(bigTrade.price*bigTrade.qty)+')':'',
    '',
    'Next session: TBD',
  ].filter(Boolean).join('\n');
  const title='Session recap — '+azDateLabel();
  // Runs server-side (rpc_post_session_recap) -- a raw POST to jex_minutes
  // is no longer possible for anyone (see minutes_announcements_forgery_fix_migration.sql).
  let rec;
  try{rec=await sb.rpc('rpc_post_session_recap',{p_title:title,p_body:recapBody});}
  catch(e){console.warn('Session recap post failed:',e);return;}
  DB.minutes=DB.minutes||[];
  // Only store a real row. sb.rpc() returns null for an empty response body,
  // and a null in DB.minutes crashes renderMarket() -- which filters the
  // noticeboard with m.type -- for every page load until a reload clears it.
  // The market page is the first thing every student sees, so it must not be
  // one void RPC away from a TypeError.
  if(rec)DB.minutes.unshift(rec);
}
// ── Classroom management ──────────────────────────────
async function createClassroom(){
  if(!isAdmin(cu()))return toast('Admin access required');
  const name=(document.getElementById('cls-name')?.value||'').trim();
  if(!name)return toast('Enter a classroom name');
  // Runs server-side (rpc_admin_create_classroom) -- a raw client POST here
  // used to let any authenticated (or even anonymous) caller insert
  // arbitrary classroom rows, with only the isAdmin() check enforced
  // client-side (trivially bypassed via a direct API call).
  let rec;
  try{rec=await sb.rpc('rpc_admin_create_classroom',{p_name:name});}
  catch(e){return toast(rpcErrorMessage(e));}
  DB.classrooms.push(rec);
  toast('Classroom "'+name+'" created');render();
}
async function createClassroomIndex(){
  if(!isAdmin(cu()))return toast('Admin access required');
  const classroomId=get('cls-idx-classroom')?.value;
  const ticker=(get('cls-idx-ticker')?.value||'').trim().toUpperCase();
  const name=(get('cls-idx-name')?.value||'').trim();
  if(!classroomId)return toast('Select a classroom');
  if(!ticker)return toast('Enter a ticker');
  if(!name)return toast('Enter a name');
  let rec;
  try{rec=await sb.rpc('rpc_admin_create_classroom_index',{p_classroom_id:classroomId,p_ticker:ticker,p_name:name});}
  catch(e){return toast(rpcErrorMessage(e));}
  if(!getCo(rec.ticker))DB.companies.push({id:uid(),name,ticker:rec.ticker,price:rec.price,shares:0,shares_avail:0,status:'listed',owner_id:null,
    description:'Tracks the equal-weighted average of every listed company in '+(rec.classroom_name||'this classroom')+'. Price updates automatically to match the live index value and can\'t be manually adjusted. Buying mints new units at the live price; selling redeems them, so there\'s no fixed share supply.',
    // 't' must be a real timestamp, not a label. The chart code parses it
    // as a date, and new Date('Listing') is Invalid Date -- both
    // `NaN < cutoff` and `NaN >= cutoff` are false, so anchorToSessionOpen()
    // and filterByInterval() silently drop the point. A brand-new index's
    // only price point would be invisible on its own 1D/5D/1M charts. Same
    // bug as the 'IPO'/'Dilution' labels fixed server-side; prefers the
    // server's own history when the RPC returns one.
    price_history:rec.price_history||[{p:rec.price,t:new Date().toISOString()}],
    financials:[],is_index_fund:true,index_classroom_id:classroomId,fund_holdings:{}});
  toast('Index '+rec.ticker+' created for '+(rec.classroom_name||'classroom'));
  render();
}
async function deleteClassroom(id){
  if(!isAdmin(cu()))return toast('Admin access required');
  const affected=DB.users.filter(u=>u.classroom_id===id);
  if(!confirm('Delete this classroom?'+(affected.length?' '+affected.length+' assigned user(s) will become unassigned.':'')))return;
  // Runs server-side (rpc_admin_delete_classroom) -- deletes the classroom
  // and unassigns every affected user in one atomic transaction instead of
  // two separate direct client writes.
  let r;
  try{r=await sb.rpc('rpc_admin_delete_classroom',{p_id:id});}
  catch(e){return toast(rpcErrorMessage(e));}
  affected.forEach(u=>u.classroom_id=null);
  DB.classrooms=DB.classrooms.filter(c=>c.id!==id);
  toast('Classroom deleted'+(r.affected_users?' — '+r.affected_users+' user(s) unassigned':''));render();
}
function getClassroomName(id){
  if(!id)return null;
  const c=DB.classrooms.find(x=>x.id===id);
  return c?c.name:null;
}
async function reassignClassroom(){
  if(!isAdmin(cu()))return toast('Admin access required');
  const rawId=get('reassign-uid')?.value;
  const cid=get('reassign-cid-select')?.value||null;
  if(!rawId)return toast('Select a user or company');
  try{await sb.rpc('rpc_admin_reassign_classroom',{p_user_id:rawId,p_classroom_id:cid});}
  catch(e){return toast(rpcErrorMessage(e));}
  const u=getUser(rawId);if(u)u.classroom_id=cid;
  toast(cid?'Reassigned to classroom: '+(getClassroomName(cid)||cid):'Removed from their classroom');
  render();
}
async function setTestAccount(uid,isTest){
  if(!isAdmin(cu()))return toast('Admin access required');
  try{await sb.rpc('rpc_admin_set_test_account',{p_user_id:uid,p_is_test_account:isTest});}
  catch(e){return toast(rpcErrorMessage(e));}
  const u=getUser(uid);if(u)u.is_test_account=isTest;
  toast(isTest?'Marked as test account':'No longer a test account');
  render();
}
async function saveSheetsUrl(url){
  url=(url||'').trim();
  // Runs server-side (rpc_admin_save_sheets_url) -- this had NO check at
  // all before, and the URL controls where real student balance/activity
  // data gets synced to.
  try{await sb.rpc('rpc_admin_save_sheets_url',{p_url:url});}
  catch(e){return toast(rpcErrorMessage(e));}
  SHEETS_URL=url||null;
  DB.session.sheets_url=url||null;
  toast(url?'Google Sheets sync URL saved ✓':'Sheets sync URL cleared');
  render();
}
async function pushToSheets(type,payload){
  if(!SHEETS_URL)return;
  try{
    // text/plain, not application/json -- Apps Script web apps don't answer
    // the CORS preflight (OPTIONS) that a "non-simple" content-type like
    // application/json forces the browser to send first, so that request
    // fails outright ("Failed to fetch") before Google's server even sees
    // it. text/plain is a CORS-simple content type, skipping the preflight
    // entirely -- doPost(e) still reads the same raw JSON string either way
    // via e.postData.contents.
    // Every string neutralized on the way out -- the sheet turns a leading =
    // into a live formula just as Excel does (see neutralizeFormula).
    const body=JSON.stringify({type,...payload},(k,v)=>neutralizeFormula(v));
    await fetch(SHEETS_URL,{method:'POST',headers:{'Content-Type':'text/plain;charset=utf-8'},body});
  }catch(e){console.warn('Sheets sync failed:',e);}
}
async function pushBalances(){
  if(!SHEETS_URL)return;
  const students=DB.users.filter(u=>u.role==='student'&&u.status==='approved'&&!isHiddenTestEntity(u.id));
  // email dropped from this payload -- it's pushed to an unauthenticated
  // third-party Google Apps Script webhook (SHEETS_URL) from whichever
  // student's browser happens to trigger a sync, and bulk DB.users no
  // longer carries email at all for non-admins anyway (see the
  // email-pii-exposure-fix migration). Re-architecting the Sheets
  // integration to fetch email server-side wasn't worth it for a "rank
  // sheet" feature that never needed it in the first place.
  const rows=students.map((u,i)=>({
    rank:i+1,name:u.name,
    cash:Math.round(u.cash*100)/100,
    portfolio:Math.round(pvMark(u)*100)/100,
    divs:Math.round(divRec(u)*100)/100,
    nw:nwMark(u),vsStart:Math.round((nwMark(u)-startFor(u))*100)/100
  })).sort(byNwThenName('nw'));
  const sheetRanks=tieRanks(rows.map(r=>r.nw));
  rows.forEach((r,i)=>{r.rank=sheetRanks[i];});
  await pushToSheets('balances',{rows});
  // Listed companies -- was never actually pushed, so a "Companies" tab a
  // classroom set up in their own Apps Script only ever showed whatever
  // was there from before, never JEX's current listings.
  const companyRows=DB.companies.filter(c=>c.status==='listed'&&!isHiddenTestEntity(c.owner_id)).map(c=>({
    name:c.name,ticker:c.ticker,price:c.price,changePct:priceChg(c),
    shares:c.shares,available:c.shares_avail,marketCap:Math.round(c.price*c.shares*100)/100
  }));
  await pushToSheets('companies',{rows:companyRows});
}
async function setSession(status){
  if(!isChairman(cu()))return toast('Only the Chairman or President can control the trading session');
  const label=status==='open'?'Session open':status==='paused'?'Session paused':'Session closed';
  clearInterval(sessionTimer);sessionTimer=null;
  // If the weekly scheduler currently has trading open and the admin manually pauses/closes it,
  // mark an override so the scheduler doesn't immediately reopen it during the same window.
  const overriding=DB.session.weekly_active&&status!=='open';
  await saveSession({status,label,ends_at:null,scheduled_open:null,scheduled_close:null,weekly_active:false,weekly_override:overriding?true:DB.session.weekly_override});
  const u=cu();
  // The server logs the change -- with how long the session ran -- and tells
  // everyone, when the status really changes (rpc_admin_save_session).
  afterServerEvent();
  if(status==='open'){
    activateAfterHoursOrders();recordSessionOpenPrices();
  }
  if(status==='closed'){
    // Expire day orders. Runs server-side (rpc_expire_day_orders), which
    // re-checks that the session really is closed and does the whole batch
    // in one statement -- the raw status patch here ran against an open
    // UPDATE grant, so any authenticated caller could expire (or reopen)
    // any student's order at any time.
    let expired=[];
    try{expired=(await sb.rpc('rpc_expire_day_orders',{}))?.expired||[];}catch(e){console.warn('Expire day orders failed:',e);}
    for(const o of expired){
      const local=DB.limitOrders.find(x=>x.id===o.id);if(local)local.status='expired';
    }
    if(expired.length)afterServerEvent();
    if(expired.length)toast(expired.length+' day order'+(expired.length!==1?'s':'')+' expired at session close');
    // Freeze leaderboard (it was saved twice, identically)
    const lbStudents=DB.users.filter(s=>s.role==='student'&&s.status==='approved');
    // The graded mark, same as the live leaderboard: this is the table students
    // see after the close, and nw() marks at the last print.
    // taken_at says which close this is. Only this click takes the snapshot --
    // a timed or weekly close (rpc_session_tick, pg_cron) does not -- so the
    // leaderboard has to be able to tell a snapshot of THIS close from one left
    // over from an earlier one (see lbSnapshotIsCurrent).
    const takenAt=Date.now();
    const lbSnap2=lbStudents.map(s=>({name:s.name,nw:nwMark(s),id:s.id,classroom_id:s.classroom_id,sharpe:calcSharpe(s.id),taken_at:takenAt})).sort(byNwThenName('nw'));
    await saveSession({leaderboard_snapshot:lbSnap2});
    // Auto session recap
    await generateSessionRecap(u);
  }
  render();
}
async function startTimer(mins){clearInterval(sessionTimer);sessionTimer=null;const endsAt=Date.now()+mins*60000;await saveSession({status:'open',label:'Session — '+mins+'min',ends_at:endsAt,scheduled_open:null,scheduled_close:null,weekly_active:false});sessionTimer=setInterval(tickTimer,500);render();}
// Countdown display only -- purely local, no write. The actual "has it
// expired, should it close" decision now belongs entirely to
// rpc_session_tick() (see sessionAutoTick below), so a display that's
// briefly stale for up to one 15s poll is the accepted trade-off for not
// trusting this 500ms client timer to decide anything real anymore.
// Restarting the countdown always CLEARS the old interval first. Three call
// sites used to assign sessionTimer straight over the top of a live one --
// and in sessionAutoTick two of them ran two lines apart, so a scheduled open
// reliably orphaned an interval that nothing then held a handle to. Orphans
// survive clearInterval(sessionTimer) forever (it only ever knows the newest)
// and accumulate one per open/close cycle. tickTimer is cheap and idempotent,
// so this was wasted cycles rather than wrong behaviour -- but on a room full
// of Chromebooks, wasted cycles are the whole battery budget.
function startSessionTimer(){
  clearInterval(sessionTimer);
  sessionTimer=setInterval(tickTimer,500);
}
function tickTimer(){if(!DB.session.ends_at)return;const rem=DB.session.ends_at-Date.now();if(rem<=0)return;const el=get('timer-el');if(el){const m=Math.floor(rem/60000),s=Math.floor((rem%60000)/1000);el.textContent=m+':'+(s<10?'0':'')+s;}const al=get('admin-timer-txt');if(al)al.textContent=Math.max(0,Math.round(rem/1000))+'s';}
// weekly_active means "the session currently open belongs to the weekly
// schedule", and rpc_session_tick closes any open session carrying that flag
// the moment the clock leaves the weekly window. Every other way of opening
// the market clears it -- setSession and startTimer both pass
// weekly_active:false -- but this one did not, so a one-off window scheduled
// outside the weekly hours inherited a stale flag and the next 15s tick shut
// it down. Both branches clear it now, including the "opens later today" one:
// the tick that eventually opens that window does not touch the flag either.
async function scheduleSession(){const sh=parseInt(get('sched-start-h')?.value||'8'),sm2=parseInt(get('sched-start-m')?.value||'0'),eh=parseInt(get('sched-end-h')?.value||'15'),em=parseInt(get('sched-end-m')?.value||'0');if([sh,sm2,eh,em].some(isNaN))return toast('Enter valid times');const startMin=sh*60+sm2,endMin=eh*60+em;if(endMin<=startMin)return toast('End time must be after start time');const az=getAZTime(),nowMin=az.getHours()*60+az.getMinutes();if(nowMin>=endMin)return toast('End time has already passed in Arizona time');if(nowMin<startMin){if(!(await closeOpenSessionFirst('This schedule opens at '+pad(sh)+':'+pad(sm2)+', so trading has to close until then.')))return;await saveSession({status:'closed',label:'Scheduled: opens '+pad(sh)+':'+pad(sm2)+' – '+pad(eh)+':'+pad(em)+' MST',ends_at:null,scheduled_open:{h:sh,m:sm2},scheduled_close:{h:eh,m:em},weekly_active:false});toast('Session scheduled for '+pad(sh)+':'+pad(sm2)+' – '+pad(eh)+':'+pad(em)+' AZ time');}else{const msUntilEnd=(endMin-nowMin)*60*1000-az.getSeconds()*1000;await saveSession({status:'open',label:'Open until '+pad(eh)+':'+pad(em)+' MST',ends_at:Date.now()+msUntilEnd,scheduled_open:null,scheduled_close:{h:eh,m:em},weekly_active:false});startSessionTimer();toast('Session open until '+pad(eh)+':'+pad(em)+' AZ time');}render();}
// Clearing a schedule, or setting one that opens later today, used to write
// status 'closed' straight over a session that was open -- including one the
// Chairman had opened by hand, for someone who only meant to cancel
// tomorrow's times. It closed the class's market with the toast "Schedule
// cleared", and skipped everything a close does: day orders stayed live into
// the next session and the leaderboard was not frozen. An open session now
// goes through setSession('closed'), after asking.
async function closeOpenSessionFirst(why){
  if(DB.session.status!=='open')return true;
  if(!confirm('Trading is open right now. '+why+'\n\nClose trading now?'))return false;
  await setSession('closed');
  return DB.session.status==='closed';
}
async function clearSchedule(){
  if(DB.session.status==='open'){
    // Open: clear the times and leave it open, or close it properly.
    if(confirm('Trading is open right now.\n\nOK: close trading now and clear the schedule.\nCancel: clear the schedule and leave trading open.')){
      await setSession('closed');toast('Schedule cleared');return;
    }
    await saveSession({scheduled_open:null,scheduled_close:null,ends_at:null,label:'Session open'});
    clearInterval(sessionTimer);sessionTimer=null;
    toast('Schedule cleared — trading stays open until you close it');render();return;
  }
  await saveSession({scheduled_open:null,scheduled_close:null,status:'closed',label:'Session closed',ends_at:null});toast('Schedule cleared');render();
}
// ── Weekly recurring schedule (different hours per day of week, repeats every week) ──
const WEEKDAY_KEYS=['sun','mon','tue','wed','thu','fri','sat'];
const WEEKDAY_LABELS={sun:'Sunday',mon:'Monday',tue:'Tuesday',wed:'Wednesday',thu:'Thursday',fri:'Friday',sat:'Saturday'};
function saveWeeklySchedule(){
  const ws={};
  for(const day of WEEKDAY_KEYS){
    const enabled=!!get('wk-'+day+'-on')?.checked;
    const[oh,om]=(get('wk-'+day+'-open')?.value||'').split(':').map(Number);
    const[ch,cm]=(get('wk-'+day+'-close')?.value||'').split(':').map(Number);
    if(enabled){
      if([oh,om,ch,cm].some(isNaN))return toast(WEEKDAY_LABELS[day]+': enter valid times');
      if(ch*60+cm<=oh*60+om)return toast(WEEKDAY_LABELS[day]+': close time must be after open time');
    }
    ws[day]={enabled,open:{h:isNaN(oh)?16:oh,m:isNaN(om)?0:om},close:{h:isNaN(ch)?18:ch,m:isNaN(cm)?30:cm}};
  }
  saveSession({weekly_schedule:ws}).then(()=>{toast('Weekly schedule saved');render();});
}
// Replaces checkSchedule()/checkWeeklySchedule() -- every connected
// client still polls every 15s, but the actual decision (is a timer
// expired, has a one-time or weekly window opened/closed) is now made
// entirely server-side by rpc_session_tick(), which re-derives it from
// jex_session's own stored fields and the real server clock rather than
// trusting each client's local Date.now()/timezone math. This function
// just applies whatever the server decided. pg_cron runs the same decision
// every 15 seconds (sql/server_timer.sql), so the schedule keeps time with
// no browser open; a tick here then usually finds nothing to change, and the
// fresh read below is what notices the server's open or close.
// Boots the currently logged-in user the moment Dev Mode locks them out --
// same "reach every client within one 15s tick" guarantee every other
// admin action on this poll already has (see the header comment below).
// Only ever kicks a REAL session out; Chairman/President and flagged test
// accounts are exactly who Dev Mode is meant to keep signed in.
function checkDevModeLockout(){
  if(!DB.session.dev_mode||!UI.userId)return false;
  const u=cu();
  if(!u||isAdmin(u)||u.is_test_account)return false;
  UI.loginError='🛠️ Developer mode — exchange is currently closed for testing.';
  logout();
  return true;
}
async function sessionAutoTick(){
  if(!UI.userId)return;
  let r;
  try{r=await sb.rpc('rpc_session_tick',{});}catch(e){r=null;}
  // The catch used to cover only the CALL, so a null result threw on the
  // r.changed below -- outside the try, and inside a function nothing awaits.
  // The whole second half of this tick then never ran: no fresh companies, no
  // fresh halts, no detection of a manual open or close, and every connected
  // screen quietly stopped updating with nothing on screen to say why. This
  // codebase has already been bitten once by an RPC returning null where a row
  // was expected, so the shape is not hypothetical. A missing result just means
  // "the scheduler changed nothing", which is the ordinary case anyway.
  if(r&&r.changed){
    // Read at apply time, not before the await: realtime may already have
    // applied this same open, and announcing it again also recorded the open
    // prices twice.
    const wasOpen=DB.session.status==='open';
    Object.assign(DB.session,r.session);
    if(checkDevModeLockout())return;
    const nowOpen=DB.session.status==='open';
    if(nowOpen&&!wasOpen){
      startSessionTimer();
      toast(DB.session.label&&DB.session.label.includes('weekly')?'🟢 Trading session opened (weekly schedule)':'Trading session is now open!');
      // The scheduler opening the market is just as much "today's open" as a
      // manual Chairman/President click -- without this, a classroom that
      // only ever uses the weekly auto-schedule (never a manual open/close)
      // would never capture a daily %-change baseline through this path at
      // all, leaving every stock's "today" % stuck showing since-listing.
      recordSessionOpenPrices();
    } else if(!nowOpen&&wasOpen){
      clearInterval(sessionTimer);sessionTimer=null;
      toast(DB.session.label&&DB.session.label.includes('weekly')?'🔴 Trading session closed (weekly schedule)':'Session ended.');
    }
    render();
    return;
  }
  // Real market %-change resets every trading day -- do the same here even
  // when the exchange is left continuously open across midnight instead of
  // being closed and reopened each day.
  if(DB.session.status==='open'&&isNewTradingDay())await recordSessionOpenPrices();
  // Catch manual Chairman/President actions -- opening/closing/pausing the
  // market, adjusting a stock's price, halting/resuming trading -- that
  // rpc_session_tick() above doesn't cover (it only decides SCHEDULER-driven
  // transitions). Piggybacks on this same 15s timer rather than a new one;
  // only 3 small tables, so it stays cheap at this cadence, and gets every
  // other connected client's screen "automatically" refreshed within 15s
  // regardless of whether Realtime's WebSocket push is also working.
  try{
    const epochBefore=_stateEpoch;
    const [freshSession,freshCompanies,freshHalts]=await Promise.all([
      sb.get('jex_session','id=eq.1'),
      sb.get('jex_companies','order=created_at.asc'),
      sb.get('jex_halts','order=created_at.asc'),
    ]);
    // No session row means the read told us nothing, NOT that the market
    // closed. Treating those the same made an empty response announce
    // "Trading session has closed" to every student and kill the countdown,
    // for a session that was still open -- a false close is far more
    // disruptive mid-class than a tick that quietly does nothing.
    // Newer state arrived while these reads were out (a realtime open, a
    // trade's prices): putting this older read back over it closed a session
    // that had just opened, until the next tick.
    if(_stateEpoch!==epochBefore)return;
    const wasOpen=DB.session.status==='open';
    const gotSession=!!freshSession[0];
    const nowOpen=gotSession&&freshSession[0].status==='open';
    if(gotSession)Object.assign(DB.session,freshSession[0]);
    if(checkDevModeLockout())return;
    DB.companies=freshCompanies;
    DB.halts=freshHalts;
    if(DB.session.ends_at&&DB.session.status==='open'&&!sessionTimer)startSessionTimer();
    if(gotSession&&nowOpen&&!wasOpen){
      startSessionTimer();
      toast('🟢 Trading session is now open!');
      recordSessionOpenPrices();
    } else if(gotSession&&!nowOpen&&wasOpen){
      clearInterval(sessionTimer);sessionTimer=null;
      toast('🔴 Trading session has closed.');
    }
    if(!userIsFillingForm())render();
  }catch(e){}
}
setInterval(()=>{sessionAutoTick();if(DB.session.ends_at&&DB.session.status==='open'&&!sessionTimer)sessionTimer=setInterval(tickTimer,500);},15000);

// ── Auto-refresh: pull latest data every 20 seconds ──────
let _lastRefresh=0,_refreshInFlight=false;
// Set while a manually-requested refresh (the M key) is in flight. autoRefresh
// rate-limits itself with _lastRefresh, but a manual refresh deliberately
// bypasses that -- and key repeat means a held-down M fires continuously, which
// without this would stack 15-query sweeps on top of each other.
let _manualRefreshing=false;
// Returns a short reason string when a realtime/auto-refresh re-render
// should be skipped, or '' (falsy, so existing `if(!userIsFillingForm())`
// call sites keep working unchanged) when it's safe to render. Returning
// the reason -- not just true/false -- is what let a report of "realtime
// receives the event but the screen still never updates" actually get
// diagnosed instead of guessed at a third time: whichever of these four
// conditions is silently true for as long as someone's, say, sitting on
// their own "My Stock" page is otherwise indistinguishable from render()
// itself being broken.
// ── Async feedback ──────────────────────────────────────
// Wraps a submit action so its own button shows progress and cannot be
// fired twice. Only two handlers in the whole app disabled their button,
// so every other slow submit looked like nothing had happened and invited
// a second click. Deliberately NOT done by de-duplicating at the sb.rpc
// layer: sharing one in-flight promise between two callers would run each
// caller's success path twice, and applyTradeResult would then push the
// same trade into DB.trades and to Google Sheets twice over.
// Restores the button on the failure path too, via finally -- otherwise a
// rejected submit leaves the form permanently dead.
async function busy(el,label,fn){
  const btn=typeof el==='string'?get(el):el;
  if(btn&&btn.dataset.jexBusy==='1')return;
  const orig=btn?btn.textContent:null;
  if(btn){btn.dataset.jexBusy='1';btn.disabled=true;btn.textContent=label||'Working…';}
  try{return await fn();}
  finally{if(btn){delete btn.dataset.jexBusy;btn.disabled=false;if(orig!==null)btn.textContent=orig;}}
}

// ── Draft persistence ───────────────────────────────────
// Every textarea in JEX is free-form prose someone typed (IPO pitch,
// dilution reason, bug report, meeting minutes) -- the kind of thing that
// hurts to lose to a reload, a crashed tab, or a closed laptop. Inputs are
// deliberately excluded: those are tickers, prices and quantities, cheap
// to retype and often pre-filled with defaults a stale draft would fight.
const DRAFT_PREFIX='jex-draft-';
const DRAFT_MAX_AGE=24*60*60*1000;
function saveDraft(id,value){
  try{
    if(!value||!value.trim())localStorage.removeItem(DRAFT_PREFIX+id);
    else localStorage.setItem(DRAFT_PREFIX+id,JSON.stringify({v:value,at:Date.now()}));
  }catch(e){}
}
function clearDraft(id){try{localStorage.removeItem(DRAFT_PREFIX+id);}catch(e){}}
// Called after every render, and it restores EVERY time the field comes back
// empty -- not once per session.
//
// It used to keep a _draftsRestored Set and treat "this id is in the Set and
// the field is empty" as proof the submit went through, dropping the draft.
// The Set was also filled by the input listener below, so the very first
// ordinary render after someone started typing -- a tab click, autoRefresh,
// any other student's trade arriving over realtime -- rebuilt the textarea
// empty, hit that branch, and deleted the draft it was there to protect.
// Since a foreground render happens every few seconds in a live session, the
// draft essentially never survived to the reload it was written for.
//
// Deliberate clearing needs no special case: emptying the box fires `input`,
// and saveDraft() removes the entry for an empty value. Successful submits
// call clearDraft() themselves.
function restoreDrafts(){
  document.querySelectorAll('textarea[id]').forEach(t=>{
    if(t.value)return; // rendered with real content -- never overwrite it
    let d;try{d=JSON.parse(localStorage.getItem(DRAFT_PREFIX+t.id)||'null');}catch(e){return;}
    if(!d||!d.v)return;
    if(Date.now()-(d.at||0)>DRAFT_MAX_AGE){clearDraft(t.id);return;}
    t.value=d.v;
  });
}
// One delegated listener rather than per-field wiring, so it keeps working
// across the innerHTML rebuilds render() does.
document.addEventListener('input',e=>{
  const t=e.target;
  if(t&&t.tagName==='TEXTAREA'&&t.id)saveDraft(t.id,t.value);
});

// ── Background repaints ─────────────────────────────────
// A repaint the USER did not trigger: a realtime event, or autoRefresh.
// These must never disturb what someone is in the middle of typing, which
// is why they used to be blocked outright by userIsFillingForm(). Blocking
// was the wrong lever -- it meant the entire app stopped updating for as
// long as any field anywhere held text, which is exactly when a trader most
// wants to see live prices. Now the typed state is carried ACROSS the
// repaint instead, so the repaint can always happen.
let _bgRender=false;
let _formSnapshot=null,_lastFormSnapshot=null;
function renderBackground(){
  _bgRender=true;
  try{render();}finally{_bgRender=false;}
}
// Only fields the user actually typed into (value differs from the rendered
// value="..." default) are carried over, so a re-rendered field that simply
// has a default is left alone.
function snapshotFormState(){
  const snap={};
  document.querySelectorAll('input[id],textarea[id],select[id]').forEach(el=>{
    if(el.tagName==='SELECT'){if(el.selectedIndex>0)snap[el.id]={v:el.value,sel:false};return;}
    if(el.value&&el.value!==el.defaultValue)snap[el.id]={v:el.value,
      start:el.selectionStart,end:el.selectionEnd,sel:document.activeElement===el};
  });
  return Object.keys(snap).length?snap:null;
}
function restoreFormState(snap){
  if(!snap)return;
  for(const id of Object.keys(snap)){
    const el=document.getElementById(id);if(!el)continue;
    const s=snap[id];
    // Never clobber a value the new render deliberately put there.
    if(el.value&&el.value!==el.defaultValue)continue;
    el.value=s.v;
    if(s.sel){
      try{el.focus();if(s.start!=null&&el.setSelectionRange)el.setSelectionRange(s.start,s.end);}catch(e){}
    }
  }
}

function userIsFillingForm(){
  const active=document.activeElement;
  if(active&&['INPUT','TEXTAREA','SELECT'].includes(active.tagName))return 'an input is currently focused ('+active.id+')';
  // A blanket block on 'mystock'/'settings' used to sit here too, on top of
  // the two checks below -- but both of those already cover real
  // unsaved-input protection across the ENTIRE page (a focused field, or
  // any field anywhere with genuinely-typed content), so the tab-level
  // block added no real protection while actively costing something real:
  // a company account sitting on its own My Stock page (exactly where
  // someone waits for the market to open) never saw a live session
  // open/close update, or anything else, for as long as they stayed on
  // that tab with nothing even being filled in.
  // Only relevant pre-login -- UI.loginView is leftover state from the
  // login/register screen with no guaranteed reset on every login path
  // (e.g. checkGoogleSessionInner's "existing session" branch never
  // touches it), so once a tab ever sets it to 'register' it can stay
  // stuck there for the rest of that tab's life, well past actually
  // logging in -- permanently blocking every realtime re-render even on
  // Market with nothing actually being filled in.
  if(!UI.userId&&UI.loginView==='register')return 'on the registration view';
  // Check for any filled-in inputs the user actually typed into -- compared
  // against defaultValue (the rendered value="..." attribute, which JS
  // setting .value later never changes), not just "is it non-empty".
  // Trade-quantity fields (t-qty/cp-qty and friends) always render
  // pre-filled with a sensible default like value="1" -- checking for any
  // non-empty value at all meant this returned true the entire time any
  // trade panel was simply open on screen, silently blocking every
  // realtime/auto-refresh re-render for as long as it stayed open, with
  // nothing the user had actually typed being at risk of being lost.
  // The "any field anywhere holds text" clause that used to live here is
  // gone. It stopped the ENTIRE app from updating -- realtime re-renders and
  // the 20s autoRefresh alike -- for as long as a single field held content,
  // anywhere on the page, focused or not. A trader with a quantity typed in
  // saw no price moves, no trades, and no session open/close until they
  // cleared it. Draft persistence made it permanent: restoreDrafts() re-fills
  // textareas from localStorage after every render, so anyone who once typed
  // a bug report or IPO description and never submitted it had this returning
  // true forever, on every page.
  // Typed state now survives a background repaint instead (see
  // snapshotFormState/restoreFormState), so there is nothing left to protect
  // by refusing to render. A focused field is still respected above.
  return '';
}
async function autoRefresh(){
  if(!UI.userId)return; // not logged in
  // Fetching never disturbs anyone -- only the repaint can, and that is now
  // safe. This used to bail out entirely, so a single filled-in field also
  // stopped the fallback from even asking the server for fresh data.
  const now=Date.now();
  // Adaptive. autoRefresh is a 15-query sweep (every company, every user,
  // every limit order, 100 trades) and it exists as the safety net for when
  // realtime is not delivering. While the channel IS established, realtime
  // already covers companies, trades, session, halts, limit orders, news,
  // votes, dividends, buybacks and share classes within ~200ms, so sweeping
  // every 20s is almost entirely redundant work -- back off to 60s. If the
  // socket drops, this drops straight back to 20s and becomes the only
  // thing keeping the page current.
  const minGap=realtimeHealthy()?60000:18000;
  if(now-_lastRefresh<minGap)return;
  // One sweep at a time: a tab regaining focus forced a second sweep while
  // the first was still out, and whichever landed last won, older or not.
  if(_refreshInFlight)return;
  _refreshInFlight=true;
  _lastRefresh=now;
  const epochBefore=_stateEpoch;
  // The signed-in user's balance as it stood when these reads went out. If it
  // is unchanged when they come back, nothing was applied locally in between,
  // so the server's row is at least as new and replaces ours.
  const ownBefore=(u=>u?JSON.stringify([u.cash,u.holdings,u.shorts,u.fund_units]):null)(cu());
  // Lists that were read once at page load and never again (see queueReads).
  const queuesBefore=queueSignature();
  const queuesP=queueReads(cu());
  try{
    // Only reload lightweight tables that change frequently
    const [newNotifs,newSession,newCompanies,newTrades,newLimitOrders,newMembers,newAllocs,newFlags,newClassrooms,newStopLoss,newMinutes,newDivApprovals,newBugReports,newFunds,newUsers]=await Promise.all([
      // Was a client-supplied user_id=eq. filter -- not a real security
      // boundary since SELECT was table-wide open (see the
      // notification-privacy-fix migration). rpc_get_my_notifications
      // scopes it server-side via auth.uid() instead.
      sb.rpc('rpc_get_my_notifications',{p_limit:50}),
      sb.get('jex_session','id=eq.1'),
      sb.get('jex_companies','order=created_at.asc'),
      sb.get('jex_trades','order=id.desc&limit=100'),
      sb.get('jex_limit_orders','order=created_at.asc'),
      sb.get('jex_company_members','order=created_at.asc'),
      sb.get('jex_founder_allocations','order=created_at.desc'),
      // Officer-only: the server refuses everyone else, so a student's tab
      // asking every refresh was a wasted request each time.
      isAdmin(cu())?safeRpc('rpc_admin_list_flags').then(r=>r||[]):Promise.resolve(DB.flags||[]),
    sb.get('jex_classrooms','order=created_at.asc'),
    sb.get('jex_stop_loss','status=eq.active&order=created_at.asc'),
      sb.get('jex_minutes','order=created_at.desc&limit=50'),
      sb.get('jex_dividend_approvals','order=created_at.desc&limit=100'),
      isAdmin(cu())?safeRpc('rpc_admin_list_bug_reports').then(r=>r||[]):Promise.resolve(DB.bugReports||[]),
      sb.get('jex_funds','order=created_at.asc'),
      // Other people's cash/holdings/shorts were fetched once at boot and then
      // never again: jex_users is deliberately NOT in the realtime publication
      // (logical replication ships the WHOLE row, which would broadcast every
      // password hash and email to every connected browser -- the exact thing
      // JEX_USERS_SAFE_SELECT exists to prevent). Without a refresh here, the
      // live leaderboard, shareholder lists and every other net-worth figure
      // for anyone but yourself stayed frozen at page-load values until a
      // reload.
      sb.get('jex_users','order=created_at.asc&select='+JEX_USERS_SAFE_SELECT),
    ]);
    const prevUnread=DB.notifications.filter(n=>n.user_id===UI.userId&&!n.read).length;
    DB.notifications=newNotifs;
    // Tables realtime also keeps current: only replaced when nothing newer
    // arrived while these reads were out (see _stateEpoch).
    const quiet=_stateEpoch===epochBefore;
    if(quiet){
      DB.session=newSession[0]||DB.session;
      DB.companies=newCompanies;
      DB.founderAllocations=newAllocs;
    }
    DB.companyMembers=newMembers;
    DB.flags=newFlags;
    DB.classrooms=newClassrooms;
    DB.stopLossOrders=newStopLoss;
    DB.minutes=newMinutes;
    DB.divApprovals=newDivApprovals;
    DB.bugReports=newBugReports;
    DB.funds=newFunds;
    // Before the email merge just below, which fills in DB.pending's emails.
    applyQueueReads(await queuesP,queuesBefore);
    // Chairman/President only (see loadAll) -- keeps newly-arrived pending
    // registrations' emails visible without a full reload; a no-op safeRpc
    // resolves to null for everyone else.
    const emailMap=isAdmin(cu())?await safeRpc('rpc_admin_get_all_emails'):null;
    if(emailMap){
      const uMap=new Map(emailMap.users.map(e=>[e.id,e.email]));
      const pMap=new Map(emailMap.pending.map(e=>[e.id,e.email]));
      DB.users.forEach(u=>{if(uMap.has(u.id))u.email=uMap.get(u.id);});
      DB.pending.forEach(p=>{if(pMap.has(p.id))p.email=pMap.get(p.id);});
    }
    // Merge new trades (avoid duplicates)
    const existingIds=new Set(DB.trades.map(t=>t.id));
    // newTrades is newest-first; unshifting one at a time reversed each batch.
    DB.trades.unshift(...newTrades.filter(t=>!existingIds.has(t.id)));
    if(quiet)DB.limitOrders=newLimitOrders;
    // Merge rather than replace: the signed-in user's own row carries local
    // state applied optimistically by applyTradeResult, and a read that went
    // out before that trade would rewind it. So their own row is taken only
    // when nothing changed it locally while the read was in flight. Skipping
    // it always meant a dividend, a fill or a margin call made from another
    // browser never reached their balance until a reload.
    if(Array.isArray(newUsers)&&newUsers.length){
      const byId=new Map(DB.users.map(u=>[u.id,u]));
      const me=cu();
      const ownQuiet=!!me&&ownBefore===JSON.stringify([me.cash,me.holdings,me.shorts,me.fund_units]);
      newUsers.forEach(nu=>{const cur=byId.get(nu.id);if(cur){if(nu.id!==UI.userId||ownQuiet)Object.assign(cur,nu);}else DB.users.push(nu);});
      DB.users=DB.users.filter(u=>newUsers.some(nu=>nu.id===u.id)||u.id===UI.userId);
    }
    // Update session timer if needed
    if(DB.session.ends_at&&DB.session.status==='open'&&!sessionTimer)sessionTimer=setInterval(tickTimer,500);
    // Re-render if notifications changed or always update market data silently
    const newUnread=DB.notifications.filter(n=>n.user_id===UI.userId&&!n.read).length;
    // Always re-render to show fresh prices, but don't interrupt forms
    if(!userIsFillingForm()){
      renderBackground();
    } else if(newUnread!==prevUnread) {
      // At minimum update the bell badge
      const tb=document.querySelector('.user-pill');if(tb)tb.outerHTML=renderTopbar();
    }
  }catch(e){/* silent fail */}
  finally{_refreshInFlight=false;}
}
setInterval(autoRefresh,20000);
// The officer queues and the vote ballots were loaded once, at page load, and
// nothing ever read them again: none of these tables is in the realtime
// subscription, and the sweep above did not ask for them. An officer who kept
// Admin open while the class registered saw no new registrations, IPO,
// dilution, delisting or share-class applications until they reloaded -- even
// as the bell told them one had arrived. A company owner watching their vote
// saw the tally frozen at whatever it was when they opened the page.
//
// The queues are asked for only by someone who can act on or follow them: an
// officer, or someone with a company. Ballots are for everyone.
function queueReads(me){
  const none=Promise.resolve(null);
  const officer=isAdmin(me);
  const hasCompany=officer||me?.role==='company'||!!(me&&getMyCompany(me.id));
  const read=(table,q)=>sb.get(table,q).catch(()=>null);
  return Promise.all([
    officer?read('jex_pending','order=created_at.asc&select='+JEX_PENDING_SAFE_SELECT):none,
    hasCompany?read('jex_ipo_applications','order=created_at.asc'):none,
    hasCompany?read('jex_dilution_applications','order=created_at.asc'):none,
    hasCompany?read('jex_delist_applications','order=created_at.asc'):none,
    hasCompany?read('jex_class_applications','order=created_at.asc'):none,
    read('jex_vote_ballots','order=created_at.asc'),
  ]);
}
const QUEUE_KEYS=['pending','ipoApps','dilApps','delistApps','classApps','ballots'];
// What each list looked like when the reads went out. A list this page changed
// while they were in flight (an approval, a ballot just cast) keeps the local
// copy this time -- the read predates the change and would put it back.
function queueSignature(){
  return QUEUE_KEYS.map(k=>JSON.stringify((DB[k]||[]).map(x=>[x.id,x.status])));
}
function applyQueueReads(results,before){
  if(!Array.isArray(results))return;
  const now=queueSignature();
  QUEUE_KEYS.forEach((k,i)=>{
    if(Array.isArray(results[i])&&now[i]===before[i])DB[k]=results[i];
  });
}
// Browsers throttle setInterval in background tabs (often down to once a
// minute or less) -- if a trade happened while this tab was in the
// background, its next scheduled autoRefresh() could be a long way off by
// the time someone actually looks at it again. Force an immediate refresh
// the moment the tab regains focus instead of waiting for that timer,
// independent of whether Realtime's WebSocket push is also working.
if(typeof document!=='undefined'){
  document.addEventListener('visibilitychange',()=>{
    if(document.visibilityState==='visible'){_lastRefresh=0;autoRefresh();if(UI.pendingEmail)refreshOwnEmail();}
  });
}

// ── Navigating with a shortcut also pulls fresh data ──────
//
// Every navigation key goes through here. The reason applies to all of them,
// not just the Market: the background sweep backs off to 60s while realtime is
// healthy, so on a quiet room any tab can sit on minute-old numbers while
// everything is working perfectly -- and "nothing is happening" is
// indistinguishable from "nothing has happened".
//
// _lastRefresh=0 is the same idiom the visibilitychange handler uses to force a
// sweep past autoRefresh's own rate limit. Calling autoRefresh() plainly would
// return immediately almost every time, so the keys would appear dead in
// exactly the situation that makes someone press them.
//
// Two things this must NOT do, both learned the hard way from M:
//
//   Repaint twice. setTab does destroyCharts() then render(), and charts
//   rebuild with an animation. Calling it while you are ALREADY on the tab
//   tears the chart down and re-animates it with the data already on screen,
//   then does it again when the fetch lands -- the graph visibly moves twice
//   for one keypress, and the first move shows nothing new. So navigate only
//   when actually navigating.
//
//   Stack sweeps. autoRefresh is a 15-query fan-out and key repeat fires
//   continuously. _manualRefreshing keeps one in flight at a time, and it is
//   deliberately shared across every key: pressing M then P in quick
//   succession is one sweep, not two.
//
// This only ever reads. tests/test_shortcuts.js holds the whole handler to
// "a keypress never moves money", and a refresh is a fetch and a repaint.
const TAB_LABELS={market:'Market',exchange:'Exchange',portfolio:'Portfolio',
  funds:'Funds',leaderboard:'Leaderboard',trades:'Trades',orders:'Orders',
  notifications:'Notifications'};
function navRefresh(tab){
  if(UI.navTab!==tab||UI.companyPage){
    // Notifications has never gone through setTab, which also destroys charts
    // and clears the panel ticker. Switching it over here would be an
    // unrelated behaviour change smuggled in behind a refresh feature.
    if(tab==='notifications'){UI.navTab=tab;render();}
    else setTab(tab);
  }
  if(_manualRefreshing)return;
  _manualRefreshing=true;
  _lastRefresh=0;
  // The toast fires when the data is actually back, not when the key goes
  // down, so it reports what happened rather than what was asked for.
  Promise.resolve(autoRefresh()).then(()=>{
    toast((TAB_LABELS[tab]||'Data')+' refreshed');
  },()=>{
    // autoRefresh swallows its own errors, so this is belt-and-braces -- but a
    // refresh that silently did nothing is worse than one that says it could not.
    toast('Could not refresh — check your connection');
  }).then(()=>{_manualRefreshing=false;});
}

// ── Keyboard shortcuts ────────────────────────────────────
document.addEventListener('keydown',function(e){
  // Not every keydown carries a key.
  //
  // This threw "Cannot read properties of undefined (reading 'toLowerCase')"
  // on real students' browsers -- most of it on the sign-in page, which is
  // where password managers and autofill are busiest. A synthetic keydown
  // dispatched as a plain Event (document.dispatchEvent(new Event('keydown')))
  // has no .key at all, and some mobile keyboards and extensions send exactly
  // that. Every one of them landed an uncaught error in the Errors tab.
  //
  // Nothing downstream can do anything sensible without a key, so leave.
  if(!e||typeof e.key!=='string')return;
  // An IME composing a character sends a keydown per keystroke (keyCode 229).
  // Those are text entry, not shortcuts, and the composed letters would
  // otherwise be read as commands.
  if(e.isComposing||e.keyCode===229)return;
  // Skip if typing in a form field. isContentEditable covers the rich-text
  // areas that are not one of those three tags.
  const active=document.activeElement;
  if(active&&(['INPUT','TEXTAREA','SELECT'].includes(active.tagName)||active.isContentEditable))return;
  if(e.metaKey||e.ctrlKey||e.altKey)return;
  const key=e.key.toLowerCase();
  if(key==='escape'){
    // The help card is on top, so it closes first.
    if(UI.showShortcuts){UI.showShortcuts=false;render();return;}
    if(UI.companyPage){closeCompanyPage();return;}
  }
  if(!UI.userId)return;
  // '?' is available to everyone, including admins -- knowing which keys do
  // nothing for you is as useful as knowing which ones do something.
  if(key==='?'||(key==='/'&&e.shiftKey)){UI.showShortcuts=!UI.showShortcuts;render();return;}
  // Digits pick the Nth tab of whatever tabbed page you are on -- the company
  // page, your own company, Portfolio, Admin. One rule instead of a different
  // letter per page, and it works for every role without this handler needing
  // to know which tabs that role is allowed: it clicks the button that is
  // actually on screen, so the admin tab set (which differs for Chairman,
  // Treasurer, Secretary and Compliance) needs no special case at all.
  if(key>='1'&&key<='9'){
    const row=document.querySelector('.tab-row');
    if(row){
      const tab=row.querySelectorAll('.tab')[Number(key)-1];
      if(tab){e.preventDefault();tab.click();}
    }
    return;
  }
  const u=cu();
  if(u?.role==='student'||u?.role==='company'){
    if(key==='m'){navRefresh('market');return;}
    if(key==='e'){navRefresh('exchange');return;}
    if(key==='p'){navRefresh('portfolio');return;}
    if(key==='f'){navRefresh('funds');return;}
    if(key==='l'){navRefresh('leaderboard');return;}
    if(key==='t'){navRefresh('trades');return;}
    if(key==='n'){navRefresh('notifications');return;}
    // Focus the market search. Switches to the Market tab first if needed,
    // since the box only exists there. The focus is deferred because the tab
    // switch re-renders and destroys the element this would otherwise grab.
    if(key==='/'){
      e.preventDefault();
      if(UI.navTab!=='market'||UI.companyPage){UI.companyPage=null;setTab('market');}
      setTimeout(()=>{const el=document.getElementById('market-search');if(el){el.focus();el.select&&el.select();}},0);
      return;
    }
    if(UI.companyPage){
      // On a company page these act on the company. 'o' means Overview here
      // and Orders everywhere else -- the same key, the nearer meaning.
      if(key==='b'){UI.companyPageTab='trade';UI.panelMode='buy';render();return;}
      if(key==='s'){
        // s for Sell, Shift+S for Short: the same finger for the two sides of
        // the same idea, with the riskier one behind a deliberate chord.
        //
        // This was a double-tap first, and that was worse. A timing window is
        // invisible state -- press s twice slowly and you get Sell twice and no
        // explanation, press it twice quickly while navigating and you land on
        // Short without asking. Shift has neither failure: it is one gesture,
        // it reads as "the bigger S", and '?' already uses shift here.
        UI.companyPageTab='trade';UI.panelMode=e.shiftKey?'short':'sell';render();return;
      }
      if(key==='c'){
        // Cover, but only when there is something to cover. The panel itself
        // only renders a Cover button under exactly this condition, so a
        // shortcut that opened an empty cover form would be showing a control
        // the page has decided not to offer.
        const pos=(shorts(u)||{})[UI.companyPage];
        if(pos&&pos.qty>0){UI.companyPageTab='trade';UI.panelMode='cover';render();}
        return;
      }
      if(key==='o'){UI.companyPageTab='overview';render();return;}
    } else {
      if(key==='o'){navRefresh('orders');return;}
    }
  }
});

// ═══════════════════════════════════════════════
// AUTH & REGISTRATION
// ═══════════════════════════════════════════════
const SECURITY_QUESTIONS=['What is the name of your first pet?','What city were you born in?','What is your mother\'s maiden name?','What was the name of your first school?','What is your favourite book?','What was the make of your first car?','What is your oldest sibling\'s middle name?','What street did you grow up on?'];
function secQSelect(prefix){return `<select id="${prefix}-secq"><option value="">— Select a question —</option>${SECURITY_QUESTIONS.map(q=>`<option value="${q}">${q}</option>`).join('')}</select>`;}

// ── Email verification (registration) ────────────────────
const emailjsReady=()=>!!(DB.session.emailjs_service_id&&DB.session.emailjs_template_id&&DB.session.emailjs_public_key&&typeof emailjs!=='undefined');
function openRegisterView(){UI.regVerify={reg:{status:'idle',email:'',resendAt:0},'reg-co':{status:'idle',email:'',resendAt:0}};UI.googleAuth=null;UI.loginView='register';render();}

// ── Google Sign-In (real Supabase Auth) ───────────────────
const GOOGLE_G_SVG='<svg width="18" height="18" viewBox="0 0 18 18"><path fill="#4285F4" d="M17.64 9.2c0-.637-.057-1.251-.164-1.84H9v3.481h4.844c-.209 1.125-.843 2.078-1.796 2.717v2.258h2.908c1.702-1.567 2.684-3.874 2.684-6.615z"/><path fill="#34A853" d="M9 18c2.43 0 4.467-.806 5.956-2.18l-2.908-2.259c-.806.54-1.837.86-3.048.86-2.344 0-4.328-1.584-5.036-3.711H.957v2.332C2.438 15.983 5.482 18 9 18z"/><path fill="#FBBC05" d="M3.964 10.71c-.18-.54-.282-1.117-.282-1.71s.102-1.17.282-1.71V4.958H.957C.347 6.173 0 7.548 0 9s.348 2.827.957 4.042l3.007-2.332z"/><path fill="#EA4335" d="M9 3.58c1.321 0 2.508.454 3.44 1.345l2.582-2.58C13.463.891 11.426 0 9 0 5.482 0 2.438 2.017.957 4.958L3.964 7.29C4.672 5.163 6.656 3.58 9 3.58z"/></svg>';
function genUsernameFromEmail(email){
  const base=(String(email).split('@')[0]||'user').replace(/[^a-zA-Z0-9_.]/g,'').slice(0,16)||'user';
  let candidate=base,n=1;
  while(DB.users.some(u=>norm(u.username)===norm(candidate))||DB.pending.some(r=>norm(r.username)===norm(candidate))){
    candidate=base+(n++);
  }
  return candidate;
}
async function signInWithGoogle(){
  if(!supaAuth)return toast('Google Sign-In is not available right now');
  try{
    await supaAuth.auth.signInWithOAuth({provider:'google',options:{redirectTo:window.location.origin+window.location.pathname}});
  }catch(e){toast('Could not start Google Sign-In: '+(e.message||e));}
}
async function checkGoogleSession(){
  // Captured before anything below can clear it -- this is the only signal
  // for "did this page load actually land here as a redirect back from
  // Google's consent screen," which is what decides whether a dead end
  // below deserves an explanation or should just stay silent (an ordinary
  // page load with no Google session at all is not an error).
  const wasOauthReturn=_oauthReturnActive;
  // Never auto-login off a password-recovery session — see _passwordRecoveryActive above.
  // (_oauthReturnActive is already false for a genuine recovery link -- see its
  // own initializer above -- so there's nothing to resolve here either way.)
  if(_passwordRecoveryActive)return;
  if(!supaAuth){_oauthReturnActive=false;if(wasOauthReturn)googleSignInFailed();return;}
  // Every path below returns through here -- see _oauthReturnActive above for
  // why this needs to clear no matter how this call resolves (matched,
  // pending, brand new signup, or no session at all), not just on success.
  // checkGoogleSessionInner() reports back whether it actually landed on some
  // explained state (signed in, pending approval, new-signup form, or a
  // Dev Mode notice) -- if this really was a return from Google and NONE of
  // those happened, the "Connecting..." splash (still up this whole time,
  // see render()) would otherwise just sit there forever with no
  // explanation and no way out, which is exactly the "stuck loading" bug.
  // checkGoogleSessionInner() itself can hang indefinitely rather than
  // ever resolving or throwing -- e.g. supabase-js's session-refresh
  // locking getting stuck (a known cross-browser issue, Firefox
  // especially). A hang there means this whole function never reaches the
  // finally block below, so the "stuck loading, no explanation" case this
  // function exists to prevent was still reachable. Racing against a
  // timeout guarantees SOME outcome even if the inner call never settles
  // on its own.
  console.log('JEX boot: checkGoogleSession starting (wasOauthReturn='+wasOauthReturn+')');
  let resolved=false;
  try{
    resolved=await Promise.race([
      checkGoogleSessionInner(),
      new Promise(r=>setTimeout(()=>{console.log('JEX boot: checkGoogleSessionInner hit its 15s timeout');r(false);},15000)),
    ]);
  }
  finally{
    console.log('JEX boot: checkGoogleSession done (resolved='+resolved+')');
    _oauthReturnActive=false;
    if(wasOauthReturn&&!resolved)googleSignInFailed();
    // Repaint with the flag cleared. checkGoogleSessionInner() renders its
    // own outcome (signed in, pending approval, new-signup form) -- but it
    // does that while _oauthReturnActive is STILL true, because this finally
    // is what clears it. render() therefore took its `if(_oauthReturnActive)`
    // branch and drew the "Connecting to exchange..." splash over whatever
    // the inner call had just decided. Nothing rendered afterwards, so the
    // splash sat there forever on a completed, successful sign-in -- the
    // console showing "checkGoogleSession done (resolved=true)" and then
    // silence. One render here settles every path.
    try{render();}catch(e){console.error('JEX boot: post-auth render failed',e);}
  }
}
// Drops the user onto the normal login screen (never a Google-only oauth
// return, since renderLogin() always includes the full login form) with a
// plain-language explanation instead of the "Connecting..." splash — and
// strips the auth code/token out of the URL bar so refreshing the page
// can't re-trigger the exact same stuck state.
function googleSignInFailed(){
  UI.loginError="Google sign-in didn't finish. This can happen if it was interrupted or timed out — please try again.";
  try{
    const url=new URL(window.location.href);
    url.hash='';
    url.searchParams.delete('code');
    history.replaceState(null,'',url.pathname+(url.search?url.search:''));
  }catch(e){}
  render();
}
// Returns true once the sign-in attempt has landed on SOME explained state
// (an existing account, a pending-approval notice, the new-signup form, or
// a Dev Mode block) -- false means nothing conclusive happened, which is
// only actually a problem when this page load was itself a Google redirect
// return (see checkGoogleSession() above).
async function checkGoogleSessionInner(){
  let session=null;
  console.log('JEX boot: checkGoogleSessionInner calling supaAuth.auth.getSession()');
  try{
    const res=await supaAuth.auth.getSession();
    console.log('JEX boot: supaAuth.auth.getSession() returned, session present =',!!(res&&res.data&&res.data.session));
    session=res&&res.data&&res.data.session;
    // Right after landing back from Google's consent screen, supabase-js can
    // still be finishing the exchange of the URL's auth code into a real
    // session -- give it a few short retries before concluding the sign-in
    // genuinely failed, instead of giving up on the very first empty check.
    if(!session&&_oauthReturnActive){
      for(let i=0;i<3&&!session;i++){
        await new Promise(r=>setTimeout(r,700));
        const retry=await supaAuth.auth.getSession();
        session=retry&&retry.data&&retry.data.session;
      }
    }
  }catch(e){console.warn('Google session check failed:',e);return false;}
  if(!session||!session.user||!session.user.email)return false;
  // Also refuse a session left over from an abandoned recovery link on a LATER page load
  // (see RECOVERY_TOKEN_KEY above) — the in-memory flag alone only covers the same load.
  // Not a Google-sign-in failure either way, so this counts as resolved.
  try{if(session.access_token&&session.access_token===localStorage.getItem(RECOVERY_TOKEN_KEY))return true;}catch(e){}
  const email=norm(session.user.email);
  const meta=session.user.user_metadata||{};
  const name=String(meta.full_name||meta.name||email.split('@')[0]||'Google User');
  const authUid=session.user.id||null;
  // Matching against DB.users/DB.pending by email client-side is gone --
  // bulk fetches no longer carry email at all (see the
  // email-pii-exposure-fix migration). rpc_google_session_match() does the
  // match (and the auth_uid backfill, in the same call) server-side,
  // reading the email from the caller's own verified JWT rather than
  // trusting anything client-supplied.
  let match;
  try{match=await sb.rpc('rpc_google_session_match',{});}
  catch(e){
    const msg=rpcErrorMessage(e);
    if(msg&&msg.includes('Developer mode')){UI.loginError=msg;render();return true;}
    console.warn('Google session match failed:',e);return false;
  }
  if(match.status==='existing'){
    const existing=match.user;
    // Real page navigation (every nav click, now that pages are routed)
    // reruns boot() -> checkGoogleSession() on an already-established
    // session -- if localStorage already restored this exact user, there's
    // nothing new to announce. Let boot()'s own session-validation path
    // (right after this call) handle it silently instead of re-toasting
    // "Signed in with Google" and re-resetting navTab on every click.
    if(UI.userId===existing.id)return true;
    const idx=DB.users.findIndex(u=>u.id===existing.id);
    if(idx>=0)DB.users[idx]=existing;else DB.users.push(existing);
    UI.userId=existing.id;
    UI.navTab=isAdmin(existing)?'admin':existing.role==='company'?'mystock':'market';
    try{localStorage.setItem(SESSION_KEY,existing.id);}catch(e){}
    subscribeRealtime();
    toast('Signed in with Google as '+existing.name);
    render();
    return true;
  }
  if(match.status==='pending'){
    toast('Your registration is still awaiting Chairman/President approval');
    render();
    return true;
  }
  UI.googleAuth={email,name,authUid};
  UI.loginView='register';
  render();
  return true;
}
function onRegEmailChanged(prefix){
  const state=UI.regVerify[prefix];
  const email=norm((get(prefix+'-email')?.value||'').trim());
  if(state&&state.status!=='idle'&&state.email!==email){
    UI.regVerify[prefix]={status:'idle',email:'',resendAt:0};
    renderRegEmailVerify(prefix);
  }
}
async function sendRegVerificationCode(prefix){
  const email=norm((get(prefix+'-email')?.value||'').trim());
  if(!validEmail(email))return toast('Enter a valid email first');
  if(!emailjsReady())return toast('Email verification is not available right now');
  const name=(get(prefix==='reg'?'reg-name':'reg-co-name')?.value||'').trim()||'there';
  // Runs server-side (rpc_request_verification_code), which generates and
  // stores the code itself -- a raw POST here used to let anyone insert
  // their own self-chosen code for an email they don't own, "verifying"
  // it without any real email round-trip.
  //
  // The server now EMAILS the code too, and returns {sent:true} with no code
  // (see sql/email_verification_guard.sql). Returning the code to this caller
  // is what let anyone verify an address they did not own: ask for a code,
  // read it out of the reply, confirm it. The branch below only runs against a
  // server that has not been updated yet, which still hands back a code for
  // this page to send -- so this works on either side of that migration.
  try{
    const r=await sb.rpc('rpc_request_verification_code',{p_email:email});
    if(r&&r.code){
      emailjs.init({publicKey:DB.session.emailjs_public_key});
      await emailjs.send(DB.session.emailjs_service_id,DB.session.emailjs_template_id,{
        to_email:email,to_name:name,
        subject:'Your JEX verification code',
        message:'Your JEX email verification code is '+r.code+'. It expires in 15 minutes.',
        ticker:'',app_url:window.location.origin+window.location.pathname
      });
    }
  }catch(e){return toast('Could not send a verification code: '+rpcErrorMessage(e));}
  UI.regVerify[prefix]={status:'sent',email,resendAt:Date.now()+30000};
  renderRegEmailVerify(prefix);
  toast('Verification code sent to '+email);
}
async function confirmRegVerificationCode(prefix){
  const state=UI.regVerify[prefix];
  if(!state||state.status!=='sent')return;
  const code=(get(prefix+'-verify-code')?.value||'').trim();
  if(!/^\d{6}$/.test(code))return toast('Enter the 6-digit code from your email');
  // Runs server-side (rpc_confirm_verification_code), which checks the
  // match itself and never returns the stored code -- a raw GET here used
  // to let anyone read out any email's real verification code directly,
  // completely defeating the point of email verification.
  let ok;
  try{ok=await sb.rpc('rpc_confirm_verification_code',{p_email:state.email,p_code:code});}
  catch(e){return toast('Verification failed, please try again');}
  if(!ok)return toast('Incorrect or expired code. After 5 wrong tries a code stops working, so send a new one.');
  UI.regVerify[prefix]={status:'verified',email:state.email,resendAt:0};
  renderRegEmailVerify(prefix);
  toast('Email verified');
}
function renderRegEmailVerify(prefix){
  const box=get(prefix+'-email-verify');if(!box)return;
  box.innerHTML=renderRegEmailVerifyHTML(prefix);
}
function renderRegEmailVerifyHTML(prefix){
  if(!emailjsReady())return '';
  const state=UI.regVerify[prefix]||{status:'idle'};
  if(state.status==='verified')return '<div class="ibox ibox-green" style="margin:-6px 0 12px;font-size:12px">✓ Email verified</div>';
  if(state.status==='sent'){
    const canResend=Date.now()>=state.resendAt;
    return '<div class="frow" style="margin-top:-6px"><label class="flabel">Enter the 6-digit code we emailed you</label>'
      +'<div style="display:flex;gap:8px"><input type="text" id="'+prefix+'-verify-code" placeholder="123456" maxlength="6" inputmode="numeric" style="flex:1"><button type="button" class="btn btn-sm" onclick="confirmRegVerificationCode(&#39;'+prefix+'&#39;)">Verify</button></div>'
      +'<div style="font-size:11px;margin-top:6px">'+(canResend?'<a class="legal-link" onclick="sendRegVerificationCode(&#39;'+prefix+'&#39;)">Resend code</a>':'<span style="color:var(--text2)">You can resend in a moment</span>')+'</div>'
      +'</div>';
  }
  return '<div style="margin:-6px 0 12px"><button type="button" class="btn btn-sm" onclick="sendRegVerificationCode(&#39;'+prefix+'&#39;)">Send verification code</button></div>';
}

// Tries to create a real Supabase Auth account for a new local (non-Google) signup.
// Fails safe: if this doesn't succeed for any reason (misconfigured project, a stale
// duplicate signup, no network), the caller falls back to today's custom password
// system for that account rather than blocking registration outright.
async function tryCreateAuthAccount(email,pw){
  if(!supaAuth)return null;
  try{
    const{data,error}=await supaAuth.auth.signUp({email:norm(email),password:pw,options:{emailRedirectTo:window.location.origin+window.location.pathname}});
    if(error){console.warn('Supabase Auth signup failed, using legacy auth for this account:',error.message);return null;}
    return data?.user?.id||null;
  }catch(e){console.warn('Supabase Auth signup failed, using legacy auth for this account:',e);return null;}
}
async function registerStudent(name,username,email,pw,secQ,secA,emailVerified,authProvider,authUid){
  if(!name||name.trim().length<2)return toast('Enter a valid name');
  const un=normalizeUsername(username);
  if(!validUsername(un))return toast('Username must be 3-20 characters: letters, numbers, underscore, or period');
  if(!validEmail(email))return toast('Enter a valid email');
  const isGoogle=authProvider==='google';
  if(!isGoogle){
    // Registration immediately tries to create a real Supabase Auth account
    // alongside the legacy one (tryCreateAuthAccount, below) -- Supabase
    // Auth itself requires 6+ characters, so anything shorter fails that
    // silently and leaves the account permanently stuck on the legacy,
    // non-auth.uid() path: it can still log in, but any server action that
    // checks a real authenticated identity (trading foremost among them)
    // rejects it with "Not authenticated," with nothing connecting that
    // error back to the password that caused it.
    if(!pw||pw.length<6)return toast('Password must be at least 6 characters');
    if(!secQ)return toast('Select a security question');
    if(!secA||secA.trim().length<2)return toast('Enter a security answer');
  }
  const n=name.trim();
  if(DB.users.find(u=>norm(u.name)===norm(n))||DB.pending.find(r=>norm(r.name)===norm(n)))return toast('Name already taken');
  if(DB.users.find(u=>norm(u.username)===norm(un))||DB.pending.find(r=>norm(r.username)===norm(un)))return toast('Username already taken');
  // Checked across every role, not just students: emails are the real Supabase Auth
  // identity now, and checkGoogleSession()/loginByForm both key off email, so two
  // approved-or-pending accounts sharing one email leads to genuinely broken, hard-to-
  // diagnose login lockouts. Runs server-side (rpc_check_email_taken) -- bulk
  // DB.users/DB.pending no longer carry email at all to check against client-side.
  let emailTaken=false;
  try{emailTaken=await sb.rpc('rpc_check_email_taken',{p_email:email});}catch(e){return toast('Could not verify email — please try again');}
  if(emailTaken)return toast('An account with that email already exists');
  const newAuthUid=isGoogle?(authUid||null):await tryCreateAuthAccount(email,pw);
  const isMigrated=isGoogle||!!newAuthUid;
  const pwHash=isMigrated?null:await hashPw(pw);
  // Runs server-side (rpc_register_pending). The raw POST this replaces let
  // the CLIENT choose `role` -- posting role:'chairman' created a pending
  // row that approve_registration then copied verbatim into jex_users,
  // handing out a real Chairman account through an approval screen that
  // showed nothing unusual. It also let a registration claim someone
  // else's auth_uid. The RPC pins role to student/company, re-checks
  // name/username/email uniqueness, and only accepts a sign-in the caller
  // actually holds.
  let rec;
  try{
    rec=await sb.rpc('rpc_register_pending',{p_name:n,p_username:un,p_email:norm(email),
      p_password:pwHash,p_role:'student',p_description:null,
      p_sec_q:isGoogle?null:secQ,p_sec_a:isGoogle?null:await hashPw(norm(secA)),
      p_email_verified:isGoogle?true:!!emailVerified,
      p_auth_provider:isGoogle?'google':null,p_auth_uid:newAuthUid||null});
  }catch(e){return toast(rpcErrorMessage(e));}
  DB.pending.push(rec);
  toast('Registration submitted! Wait for admin approval.');UI.loginView='select';UI.googleAuth=null;render();
}
async function registerCompany(name,username,email,pw,desc,secQ,secA,emailVerified,authProvider,authUid){
  if(!name||name.trim().length<2)return toast('Enter a valid company name');
  const un=normalizeUsername(username);
  if(!validUsername(un))return toast('Username must be 3-20 characters: letters, numbers, underscore, or period');
  if(!validEmail(email))return toast('Enter a valid email');
  if(!desc||desc.trim().length<5)return toast('Please add a description');
  const isGoogle=authProvider==='google';
  if(!isGoogle){
    // Registration immediately tries to create a real Supabase Auth account
    // alongside the legacy one (tryCreateAuthAccount, below) -- Supabase
    // Auth itself requires 6+ characters, so anything shorter fails that
    // silently and leaves the account permanently stuck on the legacy,
    // non-auth.uid() path: it can still log in, but any server action that
    // checks a real authenticated identity (trading foremost among them)
    // rejects it with "Not authenticated," with nothing connecting that
    // error back to the password that caused it.
    if(!pw||pw.length<6)return toast('Password must be at least 6 characters');
    if(!secQ)return toast('Select a security question');
    if(!secA||secA.trim().length<2)return toast('Enter a security answer');
  }
  const n=name.trim();
  if(DB.users.find(u=>norm(u.name)===norm(n))||DB.pending.find(r=>norm(r.name)===norm(n)))return toast('Name already taken');
  if(DB.users.find(u=>norm(u.username)===norm(un))||DB.pending.find(r=>norm(r.username)===norm(un)))return toast('Username already taken');
  // See the matching check in registerStudent for why this spans every role.
  let emailTakenCo=false;
  try{emailTakenCo=await sb.rpc('rpc_check_email_taken',{p_email:email});}catch(e){return toast('Could not verify email — please try again');}
  if(emailTakenCo)return toast('An account with that email already exists');
  const newAuthUidCo=isGoogle?(authUid||null):await tryCreateAuthAccount(email,pw);
  const isMigratedCo=isGoogle||!!newAuthUidCo;
  const pwHashCo=isMigratedCo?null:await hashPw(pw);
  // Same server-side path as registerStudent -- see the note there for what
  // the raw POST allowed.
  let rec;
  try{
    rec=await sb.rpc('rpc_register_pending',{p_name:n,p_username:un,p_email:norm(email),
      p_password:pwHashCo,p_role:'company',p_description:desc.trim(),
      p_sec_q:isGoogle?null:secQ,p_sec_a:isGoogle?null:await hashPw(norm(secA)),
      p_email_verified:isGoogle?true:!!emailVerified,
      p_auth_provider:isGoogle?'google':null,p_auth_uid:newAuthUidCo||null});
  }catch(e){return toast(rpcErrorMessage(e));}
  DB.pending.push(rec);
  toast('Company registration submitted!');UI.loginView='select';UI.googleAuth=null;render();
}
async function approveReg(id,startCash){
  const r=DB.pending.find(x=>x.id===id);if(!r)return;
  const classroomId=document.getElementById('classroom-'+id)?.value||null;
  // A typed 0 is a real amount; only a blank or unreadable box falls back.
  startCash=(v=>Number.isFinite(v)&&v>=0?v:(DB.session.starting_cash??10000))(parseFloat(startCash));
  // The copy from jex_pending into jex_users (including the legacy password
  // hash, for accounts that still have one) happens entirely inside this
  // function now, since the client itself can no longer read that value.
  // u.id reuses the pending record's id, so a double-click or two admins
  // approving the same registration at once collide on the primary key —
  // the RPC throws instead of silently creating a duplicate account. Catch
  // that so the losing click gets a clear toast instead of an uncaught error.
  let u;
  try{u=await sb.rpc('approve_registration',{p_pending_id:id,p_starting_cash:startCash,p_classroom_id:classroomId||null});}
  catch(e){
    // ONLY a primary-key collision means "somebody already approved this".
    // Every other failure -- the wifi dropped, an RLS denial, a fault inside
    // the RPC -- means the student was NOT approved, and this used to report
    // all of them as success while deleting the row from the pending list.
    //
    // On day one that is how a student silently never gets an account: the
    // admin is told it is done, the name disappears from the queue, and only
    // a reload would reveal that jex_pending still has them. Thirty
    // registrations on classroom wifi is exactly where one request fails.
    let raw='';
    try{const p=JSON.parse(e.message);raw=(p&&p.message)||e.message;}catch(_){raw=(e&&e.message)||String(e);}
    if(/duplicate key|already exists|unique constraint/i.test(raw)){
      DB.pending=DB.pending.filter(x=>x.id!==id);render();
      return toast('This registration was already approved');
    }
    // Row deliberately left in DB.pending so the admin can simply try again.
    return toast('Could not approve '+r.name+' — '+rpcErrorMessage(e,'approveReg')
      +' They are still waiting, so try again.');
  }
  DB.users.push(u);DB.pending=DB.pending.filter(x=>x.id!==id);
  (DB.startCash||(DB.startCash={}))[u.id]=startCash;
  afterServerEvent();

  toast(r.name+' approved with '+fmt(startCash));render();
}
async function rejectReg(id){
  const r=DB.pending.find(x=>x.id===id);
  // Runs server-side (rpc_admin_reject_registration) -- this function had
  // NO check at all before, client-side or otherwise, only being reachable
  // from an admin-only UI.
  try{await sb.rpc('rpc_admin_reject_registration',{p_pending_id:id});}
  catch(e){return toast(rpcErrorMessage(e));}
  DB.pending=DB.pending.filter(x=>x.id!==id);toast((r?.name||'Registration')+' rejected');render();
}
function switchLoginTab(role){UI.loginTab=role;UI.loginError=null;render();}
function finishLogin(u){
  UI.userId=u.id;const r=u.role;UI.navTab=isAdmin(u)?'admin':r==='company'?'mystock':'market';UI.loginView='select';UI.loginError=null;UI.loginUsername='';
  try{localStorage.setItem(SESSION_KEY,u.id);}catch(e){}
  subscribeRealtime();if(typeof Notification!=='undefined'&&Notification.permission==='default')requestPushPermission();render();return loadPrivateData();
}
async function loginByForm(){
  const username=(get('login-username')?.value||'').trim();
  const pw=get('login-password')?.value||'';
  UI.loginUsername=username;
  if(!username||!pw){UI.loginError='Enter your username and password';return render();}
  const idInput=norm(normalizeUsername(username));
  // Matching by email or username against the pool used to be a client-side
  // DB.users.find() -- bulk DB.users no longer carries email at all (see the
  // email-pii-exposure-fix migration), so the match itself now happens
  // server-side (rpc_resolve_login_identity), scoped to the same pool
  // (UI.loginTab: 'student'|'company'|'admin') the client-side filter used.
  let u;
  try{u=await sb.rpc('rpc_resolve_login_identity',{p_identifier:username,p_pool:UI.loginTab});}
  catch(e){
    // Dev Mode blocks this identity server-side (raises instead of just
    // returning null) so the login screen can say why, instead of the
    // generic "invalid username or password" every other rejection gets --
    // this isn't a real credential, so there's nothing to leak by being
    // specific about it.
    const msg=rpcErrorMessage(e);
    UI.loginError=(msg&&msg.includes('Developer mode'))?msg:'Invalid username or password';
    return render();
  }
  if(!u){UI.loginError='Invalid username or password';return render();}
  // MERGED onto the cached row, not substituted for it. The bulk row already
  // loaded here carries cash/holdings/shorts/fund_units; this response is an
  // identity lookup and is free to carry fewer fields than that. Replacing
  // wholesale means a narrower response silently blanks the balances until
  // loadPrivateData() finishes, so one render goes out with an undefined cash.
  // Merging also stops an identity lookup from being able to OVERWRITE a
  // balance, which is not its job.
  const idx=DB.users.findIndex(x=>x.id===u.id);
  if(idx>=0)DB.users[idx]=Object.assign({},DB.users[idx],u);else DB.users.push(u);
  // Secretary/Treasurer/Compliance Officer sign in with a username only — their
  // email exists purely as the backing Supabase Auth credential, not something
  // they're meant to use or see day-to-day, unlike Chairman/President. Only
  // enforced when the account actually HAS a username — refusing email with no
  // usable alternative would permanently lock the account out instead.
  if(['secretary','treasurer','compliance_officer'].includes(u.role)&&u.username&&u.email&&idInput===norm(u.email)){
    UI.loginError='This account can only sign in with a username, not an email';return render();
  }
  if((u.auth_uid||u.auth_provider==='google')&&supaAuth){
    // Covers migrated accounts and Google-linked accounts alike — Google accounts can
    // now optionally set a password too (see changePwSupa), so this just attempts a
    // real Supabase Auth sign-in either way rather than hard-blocking Google accounts
    // from ever trying a password. One that never set one simply gets "invalid" below,
    // same as any other wrong/missing credential.
    let error;
    try{({error}=await supaAuth.auth.signInWithPassword({email:u.email,password:pw}));}
    catch(e){error=e;}
    if(error){UI.loginError='Invalid username or password';return render();}
    return finishLogin(u);
  }
  let ok=false,lockedOut=false;
  // Being locked out has to read differently from a wrong password, or a
  // student typing the right one gets "Invalid username or password" for
  // fifteen minutes with nothing to act on. See RECOVERY_THROTTLED.
  try{ok=await sb.rpc('verify_legacy_password',{p_user_id:u.id,p_password:pw});}
  catch(e){lockedOut=RECOVERY_THROTTLED(e);ok=false;}
  if(lockedOut){UI.loginError='Too many sign-in attempts — wait 15 minutes, or ask your instructor to reset your password.';return render();}
  if(!ok){UI.loginError='Invalid username or password';return render();}
  // Quietly migrate this account to a real Supabase Auth identity on a successful
  // legacy-password login — same "one less account stuck on the old system" idea
  // as the Google backfill above, just triggered by password login instead of
  // Google. This is what makes trading (which now requires a server-verifiable
  // auth.uid(), see rpc_trade_*) keep working for existing accounts without
  // anyone having to do anything extra. Best-effort and silent either way —
  // login must still succeed on the already-verified legacy path even if this
  // fails (e.g. the account's legacy password is shorter than Supabase Auth's
  // minimum length, so signUp itself gets rejected — an account like that stays
  // on the legacy path and just can't trade until an admin migrates it by hand).
  if(supaAuth&&!u.auth_uid&&u.email){
    try{
      let authUid=null,freshSession=null;
      const{data,error}=await supaAuth.auth.signUp({email:u.email,password:pw});
      if(!error&&data&&data.user){authUid=data.user.id;freshSession=data.session;}
      else{
        // supabase-js resolves with {error} here instead of throwing, so the
        // signUp rejection reason was previously discarded silently the
        // moment this else-branch ran -- logged now so a failure here is at
        // least visible in the console instead of indistinguishable from
        // success.
        if(error)console.warn('legacy account auth migration: signUp failed:',error.message||error);
        // An Auth account may already exist from a prior migration attempt that
        // didn't finish backfilling auth_uid (e.g. the PATCH below raced or
        // failed) — try signing into it before giving up.
        const signInRes=await supaAuth.auth.signInWithPassword({email:u.email,password:pw});
        if(!signInRes.error&&signInRes.data&&signInRes.data.session){authUid=signInRes.data.session.user.id;freshSession=signInRes.data.session;}
        else if(signInRes.error)console.warn('legacy account auth migration: signInWithPassword fallback also failed:',signInRes.error.message||signInRes.error);
      }
      // _authTokenCache only updates via the onAuthStateChange listener
      // (see its definition above), which fires asynchronously in response
      // to the session signUp/signInWithPassword just established -- not
      // guaranteed to have already run by the time execution gets here, one
      // line after the await that created it. rpc_link_own_auth_uid below
      // was consistently losing that race: it ran with the still-stale
      // (pre-login, anonymous) cached token, so its own auth.uid() check
      // saw no session and rejected with "Not authenticated" -- even though
      // sign-up/sign-in had just genuinely succeeded. Pre-warming the cache
      // directly from the response's own session data, instead of waiting
      // for the listener to catch up, is what actually closes that race.
      if(freshSession&&freshSession.access_token)_authTokenCache={ready:true,token:freshSession.access_token};
      // Runs server-side (rpc_link_own_auth_uid) -- same JWT-email check as
      // the Google backfill above, now backed by the fresh Supabase Auth
      // session signUp/signInWithPassword just established for this email.
      if(authUid){await sb.rpc('rpc_link_own_auth_uid',{p_user_id:u.id});u.auth_uid=authUid;}
      else console.warn('legacy account auth migration: no authUid obtained from either signUp or signInWithPassword -- see warnings above for why');
    }catch(e){console.warn('legacy account auth migration failed:',e);}
  }
  return finishLogin(u);
}
function logout(){
  // Close the live feed, and drop what only this account was allowed to see
  // (other people's emails, pending registrations): the next sign-in on this
  // tab may be a student, and DB is readable from the console.
  _realtimeChannels.forEach(ch=>{try{ch.unsubscribe();}catch(e){}});_realtimeChannels=[];_rtJoined=false;
  (DB.users||[]).forEach(u=>{delete u.email;delete u.notification_email;});(DB.pending||[]).forEach(p=>{delete p.email;});
  Object.assign(DB,{activity:[],notifications:[],flags:[],bugReports:[],clientErrors:[],retentionCandidates:[]});
  UI.userId=null;UI.pendingEmail=null;UI.navTab='market';UI.loginView='select';UI.panelTicker=null;UI.companyPage=null;UI.fundPage=null;UI.tradePage=0;UI.googleAuth=null;destroyCharts();try{localStorage.removeItem(SESSION_KEY);}catch(e){}if(supaAuth)supaAuth.auth.signOut().catch(()=>{});render();}
async function changeEmail(uid2,newEmail,pw){
  const u=getUser(uid2);if(!u)return;
  if(!newEmail||!newEmail.includes('@'))return toast('Enter a valid email address');
  if(!pw)return toast('Enter your current password');
  const norm_email=newEmail.trim().toLowerCase();
  // Runs server-side (rpc_change_email), re-verifying the password itself
  // (same verify_legacy_password check, now authoritative instead of just
  // gating a separate client-trusted write) and the email-uniqueness check.
  try{await sb.rpc('rpc_change_email',{p_user_id:uid2,p_cur_pw:pw,p_new_email:norm_email});}
  catch(e){return toast(rpcErrorMessage(e));}
  u.email=norm_email;
  toast('✓ Email updated to '+norm_email);render();
}
// For migrated (real Supabase Auth) accounts — identity is proven by the live signed-in
// session, so no current-password confirmation is needed.
//
// Sign-in uses jex_users.email (rpc_resolve_login_identity, then
// signInWithPassword with that address). Writing it before Supabase has
// switched the sign-in email -- which waits for a confirmation click when
// "Confirm email" is on -- locked the student out until they clicked, and for
// good if they had mistyped. With email_sync_on_confirm.sql, a trigger on
// auth.users copies the address into jex_users only once Supabase has
// actually switched, so this no longer writes it at all. A server without
// that file (no rpc_email_available) keeps the old write-at-once path.
async function changeEmailSupa(uid2,newEmail){
  if(!supaAuth)return toast('Not available right now');
  if(!cu()||uid2!==cu().id)return toast('You can only change your own email');
  if(!newEmail||!newEmail.includes('@'))return toast('Enter a valid email address');
  const norm_email=newEmail.trim().toLowerCase();
  if(norm_email===norm(cu().email))return toast('That is already your email');
  let syncedByServer=true;
  try{
    const free=await sb.rpc('rpc_email_available',{p_email:norm_email});
    if(free===false)return toast('That email is already in use');
  }catch(e){
    const msg=(e&&e.message)||String(e);
    if(!/PGRST202|Could not find the function|does not exist/i.test(msg))return toast(rpcErrorMessage(e));
    syncedByServer=false;
  }
  let authUser=null;
  try{
    const{data,error}=await supaAuth.auth.updateUser({email:norm_email},{emailRedirectTo:window.location.origin+window.location.pathname});
    if(error)return toast('Failed to update email: '+error.message);
    authUser=data&&data.user;
  }catch(e){return toast('Failed to update email: '+(e.message||e));}
  if(!syncedByServer){
    // Old server: rpc_change_email_supa operates only on auth.uid()'s own
    // row (no target id accepted at all).
    try{await sb.rpc('rpc_change_email_supa',{p_new_email:norm_email});}
    catch(e){return toast(rpcErrorMessage(e));}
    cu().email=norm_email;
    toast('✓ Email updated to '+norm_email);return render();
  }
  if(authUser&&norm(authUser.email)===norm_email){
    // Supabase switched at once (Confirm email off): the trigger has already
    // copied it into jex_users in the same transaction.
    cu().email=norm_email;UI.pendingEmail=null;
    toast('✓ Email updated to '+norm_email);return render();
  }
  UI.pendingEmail=norm_email;
  toast('Check '+norm_email+' for a confirmation link (and your current inbox too, if asked). Until you click it, keep signing in with '+(cu().email||'your current address')+'.');
  render();
}
// The confirmation link lands back here signed in; Supabase reports the
// switch as USER_UPDATED. Re-read the student's own address so settings shows
// what the trigger wrote, without a reload.
async function refreshOwnEmail(){
  if(!UI.userId)return;
  const info=await safeRpc('rpc_get_own_contact_info');
  const self=DB.users.find(u=>u.id===UI.userId);
  if(info&&self){
    self.email=info.email;self.notification_email=info.notification_email;
    if(UI.pendingEmail&&norm(info.email)===norm(UI.pendingEmail))UI.pendingEmail=null;
    render();
  }
}
async function changePw(uid2,cur,nw2,conf){const u=getUser(uid2);if(!u)return;
  if(!nw2||nw2.length<6)return toast('Minimum 6 characters required');if(nw2!==conf)return toast('Passwords do not match');
  // Runs server-side (rpc_change_password), re-verifying the current
  // password itself instead of trusting this client-side check alone --
  // jex_users.password was never column-revoked before this, so a raw
  // PATCH could overwrite ANY row's actual credential.
  try{await sb.rpc('rpc_change_password',{p_user_id:uid2,p_cur_pw:cur,p_new_pw:nw2});}
  catch(e){return toast(rpcErrorMessage(e));}
  toast('Password changed');render();}
// For migrated (real Supabase Auth) accounts — no stored local password to check
// against, so identity is proven by the live signed-in session instead.
async function changePwSupa(nw2,conf){
  if(!supaAuth)return toast('Not available right now');
  if(!nw2||nw2.length<6)return toast('Minimum 6 characters required');
  if(nw2!==conf)return toast('Passwords do not match');
  try{
    const{error}=await supaAuth.auth.updateUser({password:nw2});
    if(error)return toast('Failed to update password: '+error.message);
  }catch(e){return toast('Failed to update password: '+(e.message||e));}
  toast('Password changed');render();
}
async function adminResetPw(uid2,pw){
  if(!isAdmin(cu()))return toast('Admin access required');
  const u=getUser(uid2);if(!u)return;
  if(u.role==='chairman'||u.role==='president')return toast('Chairman and President passwords cannot be reset here');
  // Migrated/Google accounts authenticate via real Supabase Auth, which this legacy
  // password-hash column has no effect on — setting it here would silently do nothing
  // while telling the officer it worked. Route those through a real reset email instead.
  if(u.auth_provider==='google'||u.auth_uid)return toast('This account uses real sign-in — use "Send password reset email" instead');
  // Anything under 6 characters can still be set here (this only writes the
  // legacy password column) but dooms the account: the next login's silent
  // migration attempt (see loginByForm) requires Supabase Auth's own 6-char
  // minimum and would just fail again, leaving it stuck unable to trade
  // with no obvious link back to this reset.
  if(!pw||pw.length<6)return toast('Min 6 characters (shorter passwords can\'t migrate to real sign-in, which trading requires)');
  // Runs server-side (rpc_admin_reset_password), re-checking every rule
  // above -- they were client-side only.
  try{await sb.rpc('rpc_admin_reset_password',{p_user_id:uid2,p_new_pw:pw});}
  catch(e){return toast(rpcErrorMessage(e));}
  toast(u.name+"'s password reset");render();
}
// The Chairman setting the President's password. Nobody could before: the
// reset above refuses officer accounts, and a reset email only helps someone
// who can still read that inbox. The server (rpc_admin_set_president_password,
// sql/president_password.sql) re-checks all of it -- Chairman only, President
// only, 6 to 72 characters -- sets the real sign-in password, signs the
// President out everywhere, logs it and tells them.
async function adminSetPresidentPw(uid2,pw,conf){
  if(cu()?.role!=='chairman')return toast('Only the Chairman can change the President\'s password');
  const u=getUser(uid2);if(!u||u.role!=='president')return toast('Select the President');
  if(!pw||pw.length<6)return toast('Minimum 6 characters required');
  if(new TextEncoder().encode(pw).length>72)return toast('Maximum 72 characters');
  if(pw!==conf)return toast('Passwords do not match');
  if(!confirm('Change '+u.name+'\'s password?\n\nThey will be signed out on every device and will need the new password to sign back in. They will be told the Chairman changed it.'))return;
  let r;
  try{r=await sb.rpc('rpc_admin_set_president_password',{p_user_id:uid2,p_new_pw:pw});}
  catch(e){return toast(rpcErrorMessage(e));}
  ['admin-pres-pw1','admin-pres-pw2'].forEach(id=>{const el=get(id);if(el)el.value='';});
  afterServerEvent();
  toast(u.name+'\'s password changed'+(r&&r.devices_signed_out?' — signed out on '+r.devices_signed_out+' device'+(r.devices_signed_out===1?'':'s'):''));
  render();
}
async function adminSendResetEmail(uid2){
  if(!isAdmin(cu()))return toast('Admin access required');
  const u=getUser(uid2);if(!u)return;
  if(u.role==='chairman'||u.role==='president')return toast('Chairman and President passwords cannot be reset here');
  if(!supaAuth)return toast('Not available right now');
  try{
    const{error}=await supaAuth.auth.resetPasswordForEmail(u.email,{redirectTo:window.location.origin+window.location.pathname});
    if(error)return toast('Could not send reset email: '+error.message);
  }catch(e){return toast('Could not send reset email: '+(e.message||e));}
  toast('Password reset email sent to '+u.email);render();
}
async function toggleEmailNotifications(enabled){
  const u=cu();if(!u)return;
  if(['secretary','treasurer','compliance_officer'].includes(u.role))return toast('Email notifications are not available for this account');
  try{await sb.rpc('rpc_toggle_email_notifications',{p_enabled:!!enabled});}
  catch(e){render();return toast(rpcErrorMessage(e));}   // render: put the checkbox back
  u.email_notifications=!!enabled;
  toast(enabled?'Email notifications enabled':'Email notifications disabled');
  render();
}
async function saveNotifEmail(){
  const u=cu();if(!u)return;
  if(['secretary','treasurer','compliance_officer'].includes(u.role))return toast('Email notifications are not available for this account');
  const email=(get('notif-email')?.value||'').trim().toLowerCase();
  if(!email||!email.includes('@'))return toast('Enter a valid email address');
  try{await sb.rpc('rpc_save_notification_email',{p_email:email});}
  catch(e){return toast(rpcErrorMessage(e));}
  u.notification_email=email;
  toast('✓ Notification email saved: '+email);render();
}
async function updateSecQ(uid2,curPw,newQ,newA){const u=getUser(uid2);if(!u)return;
  let okSq=false;
  if(u.auth_uid){
    // Migrated accounts have no legacy password hash to check against — the real
    // credential lives in Supabase Auth, so verifying it means asking Supabase
    // directly rather than the verify_legacy_password RPC (which would always
    // fail here since jex_users.password is null for these accounts).
    if(!supaAuth)return toast('Not available right now');
    try{const{error}=await supaAuth.auth.signInWithPassword({email:u.email,password:curPw});okSq=!error;}catch(e){okSq=false;}
  }else{
    // verify_legacy_password is throttled now, so being locked out arrives
    // here as a thrown JEX01 and would otherwise read as "Current password
    // incorrect" to somebody typing it correctly.
    try{okSq=await sb.rpc('verify_legacy_password',{p_user_id:uid2,p_password:curPw});}
    catch(e){if(RECOVERY_THROTTLED(e))return toast(THROTTLE_MSG);okSq=false;}
  }
  if(!okSq)return toast('Current password incorrect');if(!newQ)return toast('Select a question');if(!newA||newA.trim().length<2)return toast('Enter an answer');
  // The actual write runs server-side (rpc_update_security_question), which
  // re-verifies identity itself (current password for legacy accounts, an
  // actual live Supabase Auth session for migrated ones) instead of
  // trusting the client-side check above alone. Closes a real
  // account-takeover path: sec_a (the answer "Forgot password" checks) was
  // directly PATCH-able on ANY row with no verification at all before this.
  try{await sb.rpc('rpc_update_security_question',{p_user_id:uid2,p_cur_pw:curPw,p_new_q:newQ,p_new_a:newA});}
  catch(e){return toast(rpcErrorMessage(e));}
  u.sec_q=newQ;toast('Security question updated');render();}
async function forgotStep1(email){
  // Was DB.users.find(u=>norm(u.email)===...) -- bulk DB.users no longer
  // carries email (see the email-pii-exposure-fix migration), so this
  // resolves server-side now, same RPC loginByForm uses (pool='any' matches
  // the original's no-role-filter, approved-only, email-only semantics).
  let u;
  try{u=await sb.rpc('rpc_resolve_login_identity',{p_identifier:email,p_pool:'any'});}catch(e){u=null;}
  if(!u)return toast('No account found with that email');
  // Merged, not substituted -- same reasoning as loginByForm above.
  const idx=DB.users.findIndex(x=>x.id===u.id);
  if(idx>=0)DB.users[idx]=Object.assign({},DB.users[idx],u);else DB.users.push(u);
  if(u.auth_provider==='google'&&supaAuth){
    // Google-linked accounts have a real, Google-verified email, so the built-in
    // email reset is meaningful for them. Migrated-local accounts (auth_uid set,
    // not Google) go through the security question below instead of email —
    // recovery for those should never depend on an email actually being
    // reachable (see reset_migrated_password).
    try{
      const{error}=await supaAuth.auth.resetPasswordForEmail(u.email,{redirectTo:window.location.origin+window.location.pathname});
      if(error)return toast('Could not send reset email: '+error.message);
    }catch(e){return toast('Could not send reset email: '+(e.message||e));}
    toast('Check your email for a password reset link');
    UI.loginView='select';render();
    return;
  }
  UI.forgotUserId=u.id;UI.loginView='forgot-secq';render();
}
// The security-answer path is throttled server-side: 8 attempts per account
// per 15 minutes (jex_recovery_throttle, see recovery_throttle_migration.sql).
// Without that, anyone -- signed out, from the console -- could guess a
// classmate's answer without limit and then reset their password, and the
// questions are eight canned ones with the chosen one published in the user
// list, so the answers are guessable rather than secret.
//
// The throttle raises with SQLSTATE JEX01, which has to be told apart from a
// wrong answer HERE, because the catch below otherwise turns being locked out
// into "Incorrect answer -- try again" forever, for a student who is in fact
// answering correctly.
// Sign-in is throttled the same way now, and raises the same JEX01, so this
// covers both. Without a limit on verify_legacy_password a legacy password was
// guessable without end: rpc_resolve_login_identity turns a name off the
// leaderboard into a user id, and verify_legacy_password turned a user id plus
// a guess into true or false as many times as anybody cared to ask. Ten wrong
// ones in fifteen minutes now stops it, and a correct one clears the count so
// ordinary signing in never locks anybody out.
const RECOVERY_THROTTLED=e=>/JEX01|Too many password recovery attempts|Too many sign-in attempts/i.test(String((e&&e.message)||e||''));
const THROTTLE_MSG='⏳ Too many attempts — wait 15 minutes, or ask your instructor to reset your password.';
async function forgotStep2(answer){const u=getUser(UI.forgotUserId);if(!u)return;
  let okAns=false,throttled=false;
  try{okAns=await sb.rpc('verify_legacy_security_answer',{p_user_id:u.id,p_answer:answer});}
  catch(e){throttled=RECOVERY_THROTTLED(e);okAns=false;}
  if(throttled)return toast(THROTTLE_MSG);
  if(!okAns)return toast('Incorrect answer — try again');
  UI.forgotAnswer=answer;
  UI.loginView='forgot-newpw';render();}
async function forgotStep3(pw,conf){
  const u=getUser(UI.forgotUserId);if(!u)return;
  // Same 6-char floor as registration/adminResetPw, and for the same
  // reason: an unmigrated account's next login silently tries to create a
  // real Supabase Auth identity using this password (see loginByForm),
  // which requires 6+ characters -- anything shorter here would "succeed"
  // at resetting the password while quietly leaving the account unable to
  // trade, with nothing connecting the two.
  if(!pw||pw.length<6)return toast('Min 6 characters (shorter passwords can\'t migrate to real sign-in, which trading requires)');
  if(pw!==conf)return toast('Passwords do not match');
  if(u.auth_uid){
    // Migrated account: the real credential lives in Supabase Auth, not
    // jex_users.password — reset_migrated_password re-verifies the security
    // answer itself (never trusts that forgotStep2's check alone is enough,
    // since this RPC is reachable directly) and writes the new password to
    // auth.users on success.
    let ok=false,throttled=false;
    try{ok=await sb.rpc('reset_migrated_password',{p_user_id:u.id,p_answer:UI.forgotAnswer,p_new_password:pw});}
    catch(e){throttled=RECOVERY_THROTTLED(e);ok=false;}
    if(throttled)return toast(THROTTLE_MSG);
    if(!ok)return toast('Could not reset password — start over from Forgot Password');
    toast('Password reset');UI.loginView='select';UI.forgotUserId=null;UI.forgotAnswer=null;render();
    return;
  }
  // Runs server-side (rpc_reset_legacy_password), re-verifying the
  // security answer itself -- same reasoning as reset_migrated_password
  // above: this function is directly reachable, so it can't trust that
  // forgotStep2's check already happened. The previous raw PATCH here had
  // NO server-side check of any kind, making it callable with any
  // UI.forgotUserId to reset ANY account's password outright.
  let ok=false,throttled=false;
  // Counted through its own internal verify_legacy_security_answer call, which
  // carries the guard -- so this path is throttled once, not twice.
  try{ok=await sb.rpc('rpc_reset_legacy_password',{p_user_id:u.id,p_answer:UI.forgotAnswer,p_new_pw:pw});}
  catch(e){throttled=RECOVERY_THROTTLED(e);ok=false;}
  if(throttled)return toast(THROTTLE_MSG);
  if(!ok)return toast('Could not reset password — start over from Forgot Password');
  toast('Password reset');UI.loginView='select';UI.forgotUserId=null;UI.forgotAnswer=null;render();
}
async function finishPasswordRecovery(pw,conf){
  if(!supaAuth)return toast('Not available right now');
  if(!pw||pw.length<6)return toast('Minimum 6 characters required');
  if(pw!==conf)return toast('Passwords do not match');
  try{
    const{error}=await supaAuth.auth.updateUser({password:pw});
    if(error)return toast('Failed to set password: '+error.message);
  }catch(e){return toast('Failed to set password: '+(e.message||e));}
  try{await supaAuth.auth.signOut();}catch(e){}
  try{localStorage.removeItem(RECOVERY_TOKEN_KEY);}catch(e){}
  toast('Password set — you can now log in');
  UI.loginView='select';render();
}

// ═══════════════════════════════════════════════
// NEWS
// ═══════════════════════════════════════════════
async function postNews(ticker,headline,body){
  if(!headline||headline.trim().length<3)return toast('Enter a headline');
  const co=getCo(ticker);if(!co)return;
  if(!canManageCompany(co))return toast('Only this company\'s owner or founders can post news for it');
  // Runs server-side (rpc_post_news), re-checking the same owner-or-
  // founder rule above -- it was client-side only, so a raw POST could
  // fabricate market-moving "news" for any company, indistinguishable
  // from a real company-posted headline.
  let rec;
  try{rec=await sb.rpc('rpc_post_news',{p_ticker:ticker,p_headline:headline.trim(),p_body:(body||'').trim()});}
  catch(e){return toast(rpcErrorMessage(e));}
  upsertById(DB.news,rec,true);
  // The final toast replaces any earlier one, so a failed notification has to
  // BE the final message -- "News posted" used to overwrite it at once.
  let msg='News posted';
  if(document.getElementById('news-notify')?.checked){
    // The server tells holders, from the stored article: the author only,
    // within 10 minutes of posting, once (rpc_notify_news_holders).
    try{const n=await sb.rpc('rpc_notify_news_holders',{p_news_id:rec.id});if(n&&n.sent)afterServerEvent();}
    catch(e){msg='News posted, but shareholders could not be notified — '+rpcErrorMessage(e);}
  }
  clearDraft('news-body');toast(msg);UI.companyTab='news';render();
}
async function deleteNews(id){
  const n0=DB.news.find(x=>x.id===id);if(!n0)return;
  const targetCo=getCo(n0.ticker);
  if(!targetCo||!canModerateCompany(targetCo))return toast('Only this company\'s owner or founders, or an officer, can delete its news');
  if(!confirm('Delete this news post?'))return;
  // Runs server-side (rpc_delete_news), re-checking the same owner-or-
  // founder rule above -- canManageCompany() was client-side only, so a
  // raw DELETE on jex_news could remove any company's news post.
  try{await sb.rpc(moderationRpc(targetCo,'rpc_delete_news','rpc_admin_delete_news'),{p_news_id:id});}
  catch(e){return toast(rpcErrorMessage(e));}
  DB.news=DB.news.filter(n=>n.id!==id);
  toast('News deleted');render();
}

// ── Events the server records itself ────────────────────
// Every activity entry and notification is written by the database function
// that did the thing, in the same transaction, from what it actually did
// (sql/server_events_batch1-4.sql). The browser cannot write either any more.
// What the server just wrote is not in this page's copy, so it is fetched
// once, shortly after (a matching sweep can settle many orders in a row): the
// activity list for officers, and this user's notifications -- with the
// browser push for anything new addressed to them.
let _serverEventTimer=null;
function afterServerEvent(){
  if(_serverEventTimer)return;
  _serverEventTimer=setTimeout(async()=>{
    _serverEventTimer=null;
    const known=new Set((DB.notifications||[]).map(n=>n.id));
    const [act,notes]=await Promise.all([
      isAdmin(cu())?safeRpc('rpc_admin_list_activity',{p_limit:100}):null,
      UI.userId?safeRpc('rpc_get_my_notifications',{p_limit:50}):null,
    ]);
    if(Array.isArray(act)){
      DB.activity=act;
      // The Sheets activity tab used to be fed by each browser's own entries.
      pushToSheets('activity',{items:act.slice(0,10)});
    }
    if(Array.isArray(notes)){
      DB.notifications=notes;
      for(const n of notes)
        if(!known.has(n.id)&&n.user_id===UI.userId&&!n.read)showBrowserPush(PUSH_TITLES[n.type]||'Notification',n.message);
    }
    if(Array.isArray(act)||Array.isArray(notes)){
      if(!userIsFillingForm())renderBackground();
      else{const tb=document.querySelector('.user-pill');if(tb)tb.outerHTML=renderTopbar();}
    }
  },400);
}

// ── Announcements ───────────────────────────────────────
async function postAnnouncement(title,body,level){
  if(!title||title.trim().length<3)return toast('Enter a title');
  const u=cu();
  // Runs server-side (rpc_post_announcement) -- this function had NO role
  // check at all before, not even client-side, so anyone who found it in
  // devtools could plant a fake "urgent" banner announcement, the
  // highest-visibility surface in the app (pinned at the top for every user).
  let rec;
  try{rec=await sb.rpc('rpc_post_announcement',{p_title:title.trim(),p_body:(body||'').trim(),p_level:level||'info'});}
  catch(e){return toast(rpcErrorMessage(e));}
  if(rec)upsertById(DB.announcements,rec,true);   // see postSessionRecap: never store a null
  afterServerEvent();
  clearDraft('ann-body');toast('Announcement posted');render();
}
async function deleteAnnouncement(id){
  if(!confirm('Delete this announcement?'))return;
  // Runs server-side (rpc_admin_delete_announcement) -- this function had
  // NO check at all before, client-side or otherwise.
  try{await sb.rpc('rpc_admin_delete_announcement',{p_id:id});}
  catch(e){return toast(rpcErrorMessage(e));}
  DB.announcements=DB.announcements.filter(a=>a.id!==id);
  toast('Announcement deleted');render();
}

// ── Limit orders ────────────────────────────────────────
// ═══════════════════════════════════════════════
// COMPANY MEMBERSHIP (CO-FOUNDERS)
// ═══════════════════════════════════════════════
function getMyCompany(userId){
  // Find company where user is lead owner or accepted co-founder
  const asLead=DB.companies.find(c=>c.owner_id===userId);
  if(asLead)return asLead;
  const asMember=DB.companyMembers.find(m=>m.student_id===userId&&m.status==='accepted');
  if(asMember)return DB.companies.find(c=>c.owner_id===asMember.company_user_id);
  return null;
}

function doInviteFounder(companyTicker){
  const studentId=document.getElementById('invite-student')?.value;
  if(!studentId)return toast('Select a student first');
  const student=getUser(studentId);
  const co=DB.companies.find(c=>c.owner_id===companyTicker)||getCo(companyTicker);
  const coName=co?co.name:'this company';
  if(!confirm('Send a founder invitation to '+( student?.name||studentId)+' for '+coName+'?'))return;
  return sendFounderInvite(companyTicker,studentId); // returned for busy()
}
function doRequestFounderAlloc(){
  const ticker=document.getElementById('alloc-ticker')?.value;
  const studentId=document.getElementById('alloc-student')?.value;
  const shares=document.getElementById('alloc-shares')?.value;
  const reason=document.getElementById('alloc-reason')?.value;
  if(!ticker)return toast('Select a share class');
  if(!studentId)return toast('Select a founder');
  return requestFounderAllocation(ticker,studentId,shares,reason); // returned for busy()
}
// (merged into sendFounderInvite)
async function respondToInvite(memberId,accept){
  const m=DB.companyMembers.find(x=>x.id===memberId);if(!m)return;
  if(m.student_id!==cu()?.id)return toast('This invitation is not addressed to you');
  if(!confirm(accept?'Accept this founder invitation?':'Decline this founder invitation?'))return;

  // Update jex_company_members status. Runs server-side
  // (rpc_respond_to_invite), re-checking the same "addressed to you" rule
  // above -- it was client-side only, so a raw PATCH could accept/decline
  // any invitation on someone else's behalf.
  try{await sb.rpc('rpc_respond_to_invite',{p_member_id:memberId,p_accept:!!accept});}
  catch(e){return toast(rpcErrorMessage(e));}
  m.status=accept?'accepted':'declined';

  const co=DB.companies.find(c=>c.owner_id===m.company_user_id);
  if(accept&&co)_teamContactsLoaded.delete(co.ticker);

  afterServerEvent();
  // Said whether or not the company is listed yet. An invite can come from a
  // company that has not had its IPO, which has no jex_companies row, and both
  // answers used to be silent for it -- the buttons just vanished.
  const coName=co?co.name:(getUser(m.company_user_id)?.name||'the company');
  toast(accept?'You joined '+coName+' as a founder!':'Invitation declined');
  render();
}

// ── Founder share allocations ─────────────────────────────
async function requestFounderAllocation(ticker,studentId,shares,reason){
  if(!ticker)return toast('Select a share class');
  if(!studentId)return toast('Select a founder');
  const stock=getCo(ticker);if(!stock)return toast('Share class "'+ticker+'" not found — is the company listed?');
  if(!canManageCompany(stock))return toast('Only this company\'s owner or founders can request an allocation for it');
  const student=getUser(studentId);if(!student)return toast('Student not found');
  shares=parseInt(shares);
  if(isNaN(shares)||shares<=0)return toast('Enter a valid share count');
  if(shares>stock.shares_avail)return toast('Only '+stock.shares_avail+' shares available in '+ticker);
  // Check for duplicate pending
  if(DB.founderAllocations.find(a=>a.ticker===ticker&&a.student_id===studentId&&a.status==='pending'))
    return toast('Already a pending allocation for '+student.name+' in '+ticker);
  const meta=getClassMeta(ticker);
  const classLabel=meta?'Class '+meta.class:'base';
  // Use parent company name not share class name
  const parentTicker=meta?meta.parent_ticker:ticker;
  const parentCo=getCo(parentTicker);
  const companyName=parentCo?parentCo.name:stock.name;
  // Runs server-side (rpc_request_founder_allocation) -- a raw client POST
  // here used to let ANY authenticated (or even anonymous) caller insert a
  // fabricated "pending" allocation for any ticker/share count, with only
  // canManageCompany/shares_avail/duplicate-pending checks enforced
  // client-side. rpc_review_founder_allocation (the approval step) already
  // re-validates share availability and reviewer authorization, but that
  // doesn't stop a forged request from deceiving a legitimate reviewer in
  // the first place.
  let rec;
  try{
    rec=await sb.rpc('rpc_request_founder_allocation',{p_ticker:ticker,p_student_id:studentId,p_shares:shares,p_reason:reason||''});
    upsertById(DB.founderAllocations,rec,true);   // newest first, as loaded
    afterServerEvent();
    toast('✓ Allocation request submitted: '+shares+'×'+ticker+' for '+student.name);
    render();
  }catch(err){
    console.error('Founder alloc error:',err);
    toast('Error submitting request: '+rpcErrorMessage(err));
  }
}
async function reviewFounderAllocation(id,approve){
  const a=DB.founderAllocations.find(x=>x.id===id);if(!a)return;
  // Approving is the company owner's call, or an exchange officer's, and never
  // the beneficiary's own. Founders used to be able to do both halves, so one
  // student could request the whole float for themselves and approve it in the
  // same breath -- 1,400 shares and $8,595 out of the CEO's cash on the first
  // sale, measured. The server refuses it now; this is here so the button says
  // why instead of throwing a raw RPC error at them.
  if(approve&&a.student_id===cu()?.id)
    return toast('You can\'t approve your own founder share request — the company owner, or an exchange officer, has to review it.');
  if(approve){
    const fa=getCo(a.ticker);
    const worth=fa&&fa.price>0?fa.price*a.shares:0;
    if(!confirm('Grant '+a.shares.toLocaleString()+' '+a.ticker+' shares to '+a.student_name+'?'
      +(worth?'\n\nThat is '+fmt(worth)+' of stock at today\'s price'
        +(fa.shares>0?', '+(Math.round(a.shares/fa.shares*1000)/10)+'% of every share issued':'')+'.':'')
      +'\n\nThe shares come out of the float for free, and '+a.student_name+' can sell them straight back into the pool — which pays out of the company owner\'s cash.'))return;
  }
  // Reviewing (especially approving, which grants free shares) runs
  // server-side (rpc_review_founder_allocation) -- previously ANY
  // authenticated client could approve ANY pending allocation, including
  // their own, since only requesting one was gated to the company's owner
  // or founders; approving it was never checked at all.
  let r;
  try{r=await sb.rpc('rpc_review_founder_allocation',{p_id:id,p_approve:approve});}
  catch(e){return toast(rpcErrorMessage(e));}
  a.status=approve?'approved':'rejected';
  if(approve){
    const localStudent=getUser(a.student_id);
    if(localStudent)localStudent.holdings=r.holdings;
    const co=getCo(a.ticker);if(co)co.shares_avail=r.shares_avail;
    afterServerEvent();
    toast('✓ '+a.student_name+' granted '+a.shares+'×'+a.ticker+' — portfolio updated');
  } else {
    afterServerEvent();
    toast('Allocation rejected');
  }
  render();
}

// ═══════════════════════════════════════════════
// STOCK PRICE ADJUSTMENT (Chairman)
// ═══════════════════════════════════════════════
// Price adjustment runs server-side (rpc_adjust_stock_price), re-checking
// the Chairman/President role itself rather than trusting the client-side
// isChairman() gate.
async function adjustStockPrice(ticker,pct,reason){
  if(!isChairman(cu()))return toast('Only the Chairman or President can adjust stock prices');
  if(!ticker)return toast('Select a ticker');
  pct=parseFloat(pct);
  if(isNaN(pct)||pct===0)return toast('Enter a non-zero percentage');
  if(Math.abs(pct)>100)return toast('Max adjustment is ±100%');
  const co=getCo(ticker);if(!co)return;
  const u=cu();
  const oldPrice=co.price;
  let r;
  try{r=await sb.rpc('rpc_adjust_stock_price',{p_ticker:ticker,p_pct:pct,p_reason:(reason||'').trim()});}
  catch(e){return toast(rpcErrorMessage(e));}
  co.price=r.price;co.price_history=r.price_history;
  // The price band, the daily % badge and the circuit breaker are all measured
  // from session_open_prices. The server now scales that baseline by the same
  // factor the price moved -- without it, a boost or cut big enough to clear
  // the band left the stock outside its own band, and the band only lets a
  // trade through if it moves the price BACK, so the market went one-way
  // (measured: after a +50% boost every buy was refused and every sell went
  // through). Taking the new baseline here keeps this client's band preview
  // and % badges from disagreeing with the server until the next reload.
  if(r.session_open_prices)DB.session.session_open_prices=r.session_open_prices;
  const rec={id:uid(),ticker,company_name:co.name,pct,old_price:r.old_price,new_price:r.price,reason:(reason||'').trim(),applied_by:u.name,ts:ts()};
  if(!DB.priceAdjustments)DB.priceAdjustments=[];DB.priceAdjustments.unshift(rec);
  afterServerEvent();
  toast(ticker+' '+(pct>=0?'boosted':'cut')+' by '+Math.abs(pct)+'% → '+fmt(r.price));render();
}

// ═══════════════════════════════════════════════
// FOUNDERS & CO-FOUNDERS
// ═══════════════════════════════════════════════
function isFounder(ticker,userId){
  const co=getCo(ticker);if(!co)return false;
  return DB.companyMembers.some(m=>m.company_user_id===co.owner_id&&m.student_id===userId&&m.status==='accepted');
}
function canManageCompany(co){
  const u=cu();if(!u)return false;
  if(co.owner_id===u.id)return true; // original owner (company account)
  return isFounder(co.ticker,u.id);  // or a founder student
}
// Removing a company's news post or closing/deleting its vote: the company's
// own people, or an officer moderating. Officers go through the rpc_admin_*
// versions (sql/officer_moderation.sql); the company's own calls are unchanged.
function canModerateCompany(co){
  return !!co&&(canManageCompany(co)||isAdmin(cu()));
}
const moderationRpc=(co,own,admin)=>canManageCompany(co)?own:admin;

// addFounderAtRegistration removed — founders use jex_company_members

// removeFounder v1 removed

// ═══════════════════════════════════════════════
// PRICE ADJUSTMENTS (Chairman tool)
// ═══════════════════════════════════════════════
// applyPriceAdjustment removed (use adjustStockPrice)

// ═══════════════════════════════════════════════
// CO-FOUNDER SYSTEM
// ═══════════════════════════════════════════════

// The founder's NAME is deliberately not a parameter. It used to be passed
// through the onclick attribute, and esc() -- which escapes for HTML text --
// turned a quote in the name into &quot;, which the HTML parser then decoded
// back to a bare " INSIDE the JS string literal. A student called
// Quinn "Q" O'Brien produced removeFounder("cm-1","Quinn "Q" O'Brien"),
// a syntax error, so the Remove button silently did nothing forever and the
// company owner had no way to remove that founder. The name is already
// reachable from the member row, so nothing needs to travel through the
// attribute but the id.
async function removeFounder(memberId){
  const m=DB.companyMembers.find(x=>x.id===memberId);if(!m)return;
  const name=(getUser(m.student_id)||{}).name||'This founder';
  const targetCo=DB.companies.find(c=>c.owner_id===m.company_user_id);
  if(!targetCo||!canManageCompany(targetCo))return toast('Only this company\'s owner or founders can remove a founder');
  if(!confirm('Remove '+name+' as a founder? They will lose access to manage this company.'))return;
  // Runs server-side (rpc_remove_founder), re-checking the same
  // owner-or-founder rule above -- it was client-side only.
  try{await sb.rpc('rpc_remove_founder',{p_member_id:memberId});}
  catch(e){return toast(rpcErrorMessage(e));}
  m.status='removed';
  afterServerEvent();
  toast(name+' removed as founder');render();
}
async function sendFounderInvite(ownerId,studentId){
  // ownerId = co.owner_id (the company user's id)
  const co=DB.companies.find(c=>c.owner_id===ownerId);
  if(!co)return toast('Company not found');
  if(!canManageCompany(co))return toast('Only this company\'s owner or founders can invite a founder');
  const student=getUser(studentId);if(!student)return toast('Student not found');
  // Pending and accepted only: a removed founder no longer holds a seat, and
  // the Founders tab already shows that seat as free.
  const existing=DB.companyMembers.filter(m=>m.company_user_id===ownerId&&(m.status==='pending'||m.status==='accepted'));
  if(existing.length>=3)return toast('Maximum 3 founders reached');
  if(existing.find(m=>m.student_id===studentId))return toast(student.name+' is already invited or a member');
  // Runs server-side (rpc_send_founder_invite), re-checking the same
  // owner-or-founder rule above -- it was client-side only, so a raw
  // POST could create a "pending" invite naming yourself as the student
  // for ANY company, then self-accept it via rpc_respond_to_invite
  // (which only ever checks the invite is addressed to you) to gain
  // founder-level rights over a company you have no relationship to.
  const u=cu();
  let rec;
  try{rec=await sb.rpc('rpc_send_founder_invite',{p_owner_id:ownerId,p_student_id:studentId});}
  catch(e){return toast(rpcErrorMessage(e));}
  DB.companyMembers.push(rec);
  afterServerEvent();
  toast('Invitation sent to '+student.name);render();
}

// (respondToInvite uses jex_company_members)

// ═══════════════════════════════════════════════
// PRICE ADJUSTMENT (Chairman)
// ═══════════════════════════════════════════════
// applyPriceAdjustment removed (use adjustStockPrice)

// ═══════════════════════════════════════════════
// COMPLIANCE FLAGS
// ═══════════════════════════════════════════════
async function flagAccount(targetId,targetName,targetType,reason){
  if(!reason||reason.trim().length<5)return toast('Enter a reason (at least 5 characters)');
  const u=cu();
  // Runs server-side (rpc_flag_account), which derives flagged_by from the
  // caller and looks the target's name up rather than accepting it -- the
  // raw POST let a flag be filed under someone else's name, against a
  // target label matching no real account.
  let rec;
  try{rec=await sb.rpc('rpc_flag_account',{p_target_id:targetId,p_target_type:targetType,p_reason:reason});}
  catch(e){return toast(rpcErrorMessage(e));}
  DB.flags.push(rec);
  afterServerEvent();
  clearDraft('flag-reason');toast('🚩 '+targetName+' flagged and Chairman notified');render();
}
async function resolveFlag(flagId,action,note){
  const f=DB.flags.find(x=>x.id===flagId);if(!f)return;
  const u=cu();
  // Runs server-side (rpc_admin_resolve_flag) -- this had NO check at all
  // before (compliance flags could be resolved/dismissed by anyone).
  let r;
  try{r=await sb.rpc('rpc_admin_resolve_flag',{p_flag_id:flagId,p_action:action,p_note:note||''});}
  catch(e){return toast(rpcErrorMessage(e));}
  if(!r.resolved)return toast('This flag was already resolved');
  f.status=action;f.resolution_note=(note||'').trim();f.resolved_by=u.name;
  afterServerEvent();
  toast('Flag '+(action==='resolved'?'resolved':'dismissed'));render();
}
function flagForm(targetId,targetType){
  const targetName=targetType==='company'?(DB.companies.find(c=>c.owner_id===targetId)?.name||'Unknown'):(getUser(targetId)?.name||'Unknown');
  const reason=prompt('Reason for flagging '+targetName+':');
  if(reason===null)return;
  if(!reason||reason.trim().length<5)return toast('Enter a reason (at least 5 characters)');
  return flagAccount(targetId,targetName,targetType,reason); // returned for busy()
}

// ═══════════════════════════════════════════════
// ANALYTICS
// ═══════════════════════════════════════════════

// jex_nw_history is loaded 'order=created_at.desc' (newest first) and
// snapshotNW appends live rows to the END of that array, so DB.nwHistory
// is in no consistent order at all. Every consumer below wants it
// oldest-first. Sorting by `ts` (as this used to) does not work: ts is a
// display string like "Aug 9, 3:00:00 PM", so a lexicographic compare puts
// "Aug 19" before "Aug 9", "Jan" after "Feb", and 9:00 AM after 11:00 AM --
// and ignores AM/PM entirely. created_at is a real ISO timestamp.
// Non-parseable dates compare equal so JS's stable sort leaves them put.
const nwSnapshots=userId=>DB.nwHistory.filter(n=>n.user_id===userId).slice()
  .sort((a,b)=>{const x=Date.parse(a.created_at||''),y=Date.parse(b.created_at||'');
    return Number.isFinite(x)&&Number.isFinite(y)?x-y:0;});

// Sharpe ratio: (avg session return - risk free) / stddev of returns
// Uses NW history snapshots for the student
function calcSharpe(userId){
  const snaps=nwSnapshots(userId);
  if(snaps.length<3)return null;
  const returns=[];
  for(let i=1;i<snaps.length;i++){
    const prev=snaps[i-1].nw,curr=snaps[i].nw;
    if(prev>0)returns.push((curr-prev)/prev);
  }
  if(returns.length<2)return null;
  const avg=returns.reduce((s,r)=>s+r,0)/returns.length;
  const variance=returns.reduce((s,r)=>s+Math.pow(r-avg,2),0)/returns.length;
  const stddev=Math.sqrt(variance);
  // Epsilon, not === 0: a portfolio growing by a near-constant percentage
  // leaves floating-point crumbs in the returns (0.1 vs 0.09999999999999999),
  // so the variance lands around 1e-34 instead of exactly zero and the
  // ratio blew up to ~3e14 -- a nonsense Sharpe shown to a student whose
  // returns were simply steady. Anything below this is flat, not skill.
  if(!(stddev>1e-9))return null;
  // Annualised-ish: risk-free=0 for classroom context
  return Math.round((avg/stddev)*100)/100;
}

// Portfolio beta vs the JXI exchange index: how much the student's net
// worth moves for a given move in the market.
//
// This used to divide the student's average return over their last 20
// snapshots by the market's average ALL-TIME return (first vs last point
// of every company's price history) -- two different quantities measured
// over two different time windows, which is not beta by any definition,
// and it returned a flat 1.0 whenever the market's average move rounded
// near zero, hiding the problem behind a plausible-looking number.
//
// Beta is cov(portfolio returns, market returns) / var(market returns),
// which requires both series sampled over the SAME periods. jex_index_
// history gives a real market level with a real created_at, so each net
// worth snapshot is paired with the index reading in effect at that
// moment and the two return series are built from those pairs.
function calcBeta(userId){
  const u=getUser(userId);if(!u)return null;
  const snaps=nwSnapshots(userId).slice(-30);
  if(snaps.length<4)return null;
  // jex_index_history loads created_at.asc and live rows append to the
  // end, so it is already chronological; sorted defensively anyway.
  const idx=DB.indexHistory.filter(h=>h&&h.value>0&&Number.isFinite(Date.parse(h.created_at||'')))
    .slice().sort((a,b)=>Date.parse(a.created_at)-Date.parse(b.created_at));
  if(idx.length<2)return null;
  // Pair each snapshot with the most recent index reading at or before it.
  // Both series come off the same 3s poll but never land on the exact same
  // instant, so requiring equal timestamps would pair almost nothing.
  // snaps is oldest-first, so j only ever moves forward.
  const paired=[];let j=0;
  for(const s of snaps){
    const t=Date.parse(s.created_at||'');
    if(!Number.isFinite(t)||!(s.nw>0))continue;
    while(j+1<idx.length&&Date.parse(idx[j+1].created_at)<=t)j++;
    if(Date.parse(idx[j].created_at)>t)continue; // no index reading existed yet
    paired.push({nw:s.nw,mkt:idx[j].value});
  }
  if(paired.length<4)return null;
  const pr=[],mr=[];
  for(let i=1;i<paired.length;i++){
    const a=paired[i-1],b=paired[i];
    if(!(a.nw>0)||!(a.mkt>0))continue;
    pr.push((b.nw-a.nw)/a.nw);
    mr.push((b.mkt-a.mkt)/a.mkt);
  }
  if(pr.length<3)return null;
  const mean=arr=>arr.reduce((s,x)=>s+x,0)/arr.length;
  const mp=mean(pr),mm=mean(mr);
  let cov=0,varM=0;
  for(let i=0;i<pr.length;i++){cov+=(pr[i]-mp)*(mr[i]-mm);varM+=(mr[i]-mm)*(mr[i]-mm);}
  cov/=pr.length;varM/=pr.length;
  // A market that didn't move leaves beta undefined -- report that as "no
  // reading" rather than the old silent 1.0.
  if(!(varM>1e-12))return null;
  return Math.round((cov/varM)*100)/100;
}

// Value at Risk (95% confidence, 1-session horizon)
// Based on historical portfolio price moves
function calcVaR(userId){
  const u=getUser(userId);if(!u)return null;
  const mySnaps=nwSnapshots(userId).slice(-30);
  if(mySnaps.length<5)return null;
  // Historical simulation over EVERY period change, not just the losing
  // ones. Filtering to losses first made the percentile meaningless: a
  // student with 19 gains and 1 loss had a one-element loss list, so
  // floor(1 * 0.05) = 0 returned that single worst loss as their "95%
  // VaR" when the honest answer is that they almost never lose. It also
  // degenerated the same way at realistic sample sizes generally --
  // floor(n * 0.05) is 0 for any n below 20, so the figure was really
  // "worst loss ever seen", not a 5th percentile.
  const changes=[];
  for(let i=1;i<mySnaps.length;i++)changes.push(mySnaps[i].nw-mySnaps[i-1].nw);
  if(changes.length<4)return null;
  changes.sort((a,b)=>a-b); // worst (most negative) first
  const q=changes[Math.floor(changes.length*0.05)];
  // With few observations the 5th percentile genuinely is the worst
  // observed change -- inherent to historical VaR, not a defect. A
  // non-negative quantile means no loss at that confidence level.
  return q<0?Math.round(Math.abs(q)):0;
}

// P&L Attribution: break down gains by source
//
// Two bugs lived here, both reproduced with concrete numbers before this
// rewrite:
//
// 1) DB.trades is loaded 'order=created_at.desc' (newest first), but the
//    old code walked it in array order while building a running cost
//    basis. A sell was therefore processed BEFORE the buys that preceded
//    it, so boughtVal was still empty and avgCost fell back to the sell's
//    own price -- making realised P&L exactly zero. That's the ordinary
//    buy-then-sell case, so realised trade P&L read $0 for essentially
//    every student, short-seller or not.
//
// 2) Short opens and covers were treated as ordinary long sells and buys.
//    A short open (seller_id === the user) booked a fake realised gain
//    against the long cost basis, and a cover (buyer_id === the user)
//    was folded into the long lot, dragging its average cost and
//    corrupting the unrealised figure for shares the cover never touched.
//    Realised short P&L also landed in the 'trade' bucket, and vanished
//    entirely once the position closed and dropped out of the shorts map.
//
// Now: trades are walked oldest-first, short/cover legs are separated from
// the long book, and short round-trips are realised into the short bucket.
function calcPnLAttribution(userId){
  const u=getUser(userId);if(!u)return null;
  // jex_trades ids are sequential, so ascending id is chronological. If a
  // row ever carries a non-numeric id the comparator returns 0 and JS's
  // stable sort leaves relative order alone -- no worse than before.
  const myTrades=DB.trades.filter(t=>t.buyer_id===userId||t.seller_id===userId)
    .slice().sort((a,b)=>{const x=Number(a.id),y=Number(b.id);return Number.isFinite(x)&&Number.isFinite(y)?x-y:0;});
  let tradePnL=0,divPnL=0,shortPnL=0,unrealised=0;
  // Dividends
  DB.dividends.forEach(d=>{
    const p=(d.payouts||[]).find(x=>x.userId===userId);
    if(p)divPnL+=p.payout;
  });
  // A short leg is identified by type, falling back to the pool-id shape
  // (see pushTradeToSheets) for rows written before type was populated.
  const isShortOpen=t=>t.type==='short'||t.buyer_id==='short';
  const isCover=t=>t.type==='cover'||t.seller_id==='cover';
  // Average-cost lots, tracked separately for the long book and the short
  // book so neither can contaminate the other's basis.
  const longLots={},shortLots={};
  const lotAvg=(lots,ticker)=>lots[ticker]&&lots[ticker].qty>0?lots[ticker].val/lots[ticker].qty:null;
  const addLot=(lots,ticker,qty,price)=>{
    const l=lots[ticker]||(lots[ticker]={qty:0,val:0});
    l.qty+=qty;l.val+=qty*price;
  };
  const closeLot=(lots,ticker,qty,avg)=>{
    const l=lots[ticker];if(!l)return;
    const used=Math.min(qty,l.qty);
    l.qty-=used;l.val-=used*avg;
    if(l.qty<=0){l.qty=0;l.val=0;}
  };
  myTrades.forEach(t=>{
    if(isShortOpen(t)&&t.seller_id===userId){
      addLot(shortLots,t.ticker,t.qty,t.price);
    } else if(isCover(t)&&t.buyer_id===userId){
      const avg=lotAvg(shortLots,t.ticker);
      // No visible opening leg (it fell outside the 200-trade window) --
      // booking against the cover's own price yields 0 rather than a
      // fabricated gain.
      if(avg!=null){shortPnL+=t.qty*(avg-t.price);closeLot(shortLots,t.ticker,t.qty,avg);}
    } else if(t.buyer_id===userId){
      addLot(longLots,t.ticker,t.qty,t.price);
    } else if(t.seller_id===userId){
      const avg=lotAvg(longLots,t.ticker);
      if(avg!=null){tradePnL+=t.qty*(t.price-avg);closeLot(longLots,t.ticker,t.qty,avg);}
    }
  });
  // Unrealised on the long book still held
  Object.entries(holdings(u)).forEach(([ticker,qty])=>{
    const co=getCo(ticker);if(!co||!qty)return;
    const avgCost=lotAvg(longLots,ticker);
    if(avgCost==null)return; // no cost basis in the visible trade window
    unrealised+=qty*(co.price-avgCost);
  });
  // Open (unrealised) short positions, on top of any realised above
  const sh=shorts(u)||{};
  Object.entries(sh).forEach(([ticker,pos])=>{
    const co=getCo(ticker);if(!co||!pos)return;
    shortPnL+=(pos.avgPrice-co.price)*pos.qty;
  });
  return{
    trade:Math.round(tradePnL*100)/100,
    dividend:Math.round(divPnL*100)/100,
    short:Math.round(shortPnL*100)/100,
    unrealised:Math.round(unrealised*100)/100,
    total:Math.round((tradePnL+divPnL+shortPnL+unrealised)*100)/100
  };
}

// Company health score (0-100)
function calcHealthScore(co){
  if(!co||co.status!=='listed')return null;
  // A cash-cushion/short-interest/dividend-history score doesn't mean
  // anything for an index fund with no owner, no financials, and no
  // dividends -- the table already renders "—" for a null score.
  if(co.is_index_fund)return null;
  let score=50;
  // Price stability (less volatile = better, up to +20)
  const h=co.price_history||[];
  if(h.length>=2){
    const prices=h.slice(-10).map(p=>p.p);
    const avg=prices.reduce((s,p)=>s+p,0)/prices.length;
    const vola=prices.reduce((s,p)=>s+Math.abs(p-avg)/avg,0)/prices.length;
    score+=Math.max(-20,Math.min(20,Math.round((0.1-vola)*200)));
  }
  // Cash position (more cash = healthier, up to +15)
  const owner=getUser(co.owner_id);
  if(owner){
    const cashRatio=owner.cash/(co.price*co.shares||1);
    score+=Math.min(15,Math.round(cashRatio*30));
  }
  // Short interest penalty (high short = risky, up to -15)
  const totalShorted=DB.users.filter(u=>u.role==='student').reduce((s,u)=>{
    const sh=u.shorts||{};return s+(sh[co.ticker]?.qty||0);
  },0);
  const shortPct=co.shares>0?totalShorted/co.shares:0;
  score-=Math.min(15,Math.round(shortPct*100));
  // Dividend consistency (+10 if paid dividends)
  const divs=DB.dividends.filter(d=>d.ticker===co.ticker);
  if(divs.length>=2)score+=10;
  else if(divs.length===1)score+=5;

  return Math.max(0,Math.min(100,Math.round(score)));
}

// Short squeeze detection
//
// The browser only spots a likely candidate; the server decides.
// rpc_check_short_squeeze re-checks the move and the short interest (students'
// and funds' shorts) on its own data and claims the alert for that company
// for the day, so every student gets one copy however many tabs are open --
// as its own 'squeeze' type, which is not emailed.
const _squeezeAsking=new Set();
function checkShortSqueezes(){
  if(!isOpen())return;
  DB.companies.filter(c=>c.status==='listed'&&!c.is_index_fund).forEach(co=>{
    const shortOf=h=>(h&&h.shorts&&h.shorts[co.ticker]?Number(h.shorts[co.ticker].qty)||0:0);
    const totalShorted=DB.users.filter(u=>u.role==='student').reduce((s,u)=>s+shortOf(u),0)
      +(DB.funds||[]).reduce((s,f)=>s+shortOf(f),0);
    const shortPct=co.shares>0?totalShorted/co.shares:0;
    if(shortPct<0.15)return; // not enough short interest
    const priceChgPct=priceChg(co)/100;
    if(!(priceChgPct>0.1))return; // price up 10%+ with high short interest
    const key='squeeze_'+co.ticker+'_'+new Date().toDateString();
    let seen=null;try{seen=localStorage.getItem(key);}catch(e){}
    if(seen)return; // already settled for today in this browser
    if(_squeezeAsking.has(co.ticker))return;
    _squeezeAsking.add(co.ticker);
    sb.rpc('rpc_check_short_squeeze',{p_ticker:co.ticker}).then(r=>{
      // Sent, or someone else's browser already did: either way, settled.
      if(r&&(r.sent||r.reason==='already_sent')){try{localStorage.setItem(key,'1');}catch(e){}}
      if(r&&r.sent)afterServerEvent();
    }).catch(()=>{}).finally(()=>_squeezeAsking.delete(co.ticker));
  });
}

// ═══════════════════════════════════════════════
// STOP-LOSS ORDERS
// ═══════════════════════════════════════════════
async function placeStopLoss(ticker,triggerPrice){
  const u=cu(),co=getCo(ticker);if(!u||!co)return;
  if(co.is_index_fund)return toast('Stop-loss orders aren\'t available for JXI yet');
  triggerPrice=parseFloat(triggerPrice);
  if(isNaN(triggerPrice)||triggerPrice<=0)return toast('Enter a valid trigger price');
  if(triggerPrice>=co.price)return toast('Stop-loss must be below current price ('+fmt(co.price)+')');
  const held=(holdings(u)[ticker])||0;
  if(held<=0)return toast('You don\'t hold any '+ticker+' shares');
  // Runs server-side (rpc_place_stop_loss), which derives the caller and
  // their real held shares itself instead of trusting this client-built
  // { user_id, shares } -- a raw POST here used to let anyone create a
  // stop-loss order on ANY other user's account with a trigger price at
  // or above the current price, force-selling their real shares the
  // instant any client's poll loop checked it, with zero consent.
  let rec;
  try{rec=await sb.rpc('rpc_place_stop_loss',{p_ticker:ticker,p_trigger_price:triggerPrice});}
  catch(e){return toast(rpcErrorMessage(e));}
  DB.stopLossOrders=DB.stopLossOrders.filter(s=>!(s.user_id===u.id&&s.ticker===ticker&&s.status==='active'));
  DB.stopLossOrders.push(rec);
  toast('Stop-loss set: sell '+held+'×'+ticker+' if price drops to '+fmt(triggerPrice));render();
}
function doPlaceStopLoss(ticker){
  placeStopLoss(ticker,document.getElementById('sl-price-'+ticker)?.value);
}
async function cancelStopLoss(id){
  const s0=DB.stopLossOrders.find(x=>x.id===id);
  if(!s0||s0.user_id!==cu()?.id)return toast('You can only cancel your own stop-loss orders');
  // Runs server-side (rpc_cancel_stop_loss), re-checking the same
  // ownership rule above -- it was client-side only.
  try{await sb.rpc('rpc_cancel_stop_loss',{p_id:id});}
  catch(e){return toast(rpcErrorMessage(e));}
  const s=DB.stopLossOrders.find(x=>x.id===id);if(s)s.status='cancelled';
  toast('Stop-loss cancelled');render();
}
// Stop-loss auto-sells are executed server-side (rpc_trigger_stop_loss --
// see stop_loss_engine_migration.sql): every logged-in client polls and
// independently notices a crossed trigger, but the RPC itself re-verifies
// the trigger condition and the atomic active->triggered claim, rather than
// trusting whatever the client PATCHed. The local price check below is
// just a cheap filter so an obviously-not-due order doesn't round-trip to
// the server on every 15s tick -- not the actual security boundary.
async function checkStopLossOrders(){
  if(!isOpen())return;
  const active=DB.stopLossOrders.filter(s=>s.status==='active');
  for(const sl of active){
    const co=getCo(sl.ticker);if(!co)continue;
    if(co.price>sl.trigger_price)continue; // not (locally) triggered yet
    let r;
    try{r=await sb.rpc('rpc_trigger_stop_loss',{p_stop_loss_id:sl.id});}catch(e){continue;}
    if(!r||!r.triggered){
      if(r&&r.reason==='no_shares_held')sl.status='cancelled';
      else if(r&&r.reason==='not_active')sl.status='triggered'; // another client already claimed it
      continue;
    }
    sl.status='triggered';
    const u=getUser(r.user_id);
    if(u){u.cash=r.cash;u.holdings=r.holdings;}
    co.price=r.price;co.shares_avail=r.shares_avail;co.price_history=r.price_history;
    if(r.trade)recordLocalTrade(r.trade);
    pushTradeToSheets(r.trade);
    afterServerEvent();
    // Whose screen this appears on matters. Every logged-in client polls and
    // triggers ANY due stop-loss -- that is the whole point of the design,
    // since there is no server-side cron -- so without this gate the toast
    // lands on whichever student's browser happened to notice first, naming
    // the student who was sold out and the price it happened at. That is
    // another student's position, broadcast to a classmate for doing nothing
    // but leaving a tab open.
    //
    // The owner still gets the notification (written by the server with the
    // sale), which is the durable, private channel. Admins keep the live toast because
    // watching the market react is part of running the session.
    const me=cu();
    if(me&&(me.id===r.user_id||isAdmin(me))){
      toast('Stop-loss triggered'+(u&&u.id!==me.id?' for '+u.name:'')+': sold '+r.sell_qty+'×'+sl.ticker+' @ '+fmt(r.price));
    }
  }
}
// ═══════════════════════════════════════════════
// NET WORTH HISTORY
// ═══════════════════════════════════════════════
// Runs server-side (rpc_snapshot_nw), which recomputes net worth from the
// caller's own real cash, holdings and shorts against live company prices.
// A raw POST here built the entire row client-side -- user_id and the nw
// figure included -- against a table whose INSERT grant is open to anon,
// so anyone could write fabricated net-worth history under ANY student's
// id, poisoning their portfolio chart and every statistic derived from it
// (Sharpe, beta, VaR, the Starting/Peak figures).
async function snapshotNW(userId){
  const u=getUser(userId);if(!u||u.role!=='student')return;
  // The RPC takes no id -- it can only ever snapshot the caller. Recording
  // someone else's id here would silently file the CALLER's net worth under
  // that argument, so bail rather than write a misleading row. (The only
  // call site passes the current user, so this never fires today.)
  if(userId!==cu()?.id)return;
  try{
    const rec=await sb.rpc('rpc_snapshot_nw',{});
    // Row comes back with the server's own created_at, which nwSnapshots()
    // needs to order it against the rows loaded from the API.
    if(rec)DB.nwHistory.push(rec);
  }catch(e){}
}
// ═══════════════════════════════════════════════
// PRICE ALERTS
// ═══════════════════════════════════════════════
async function addPriceAlert(ticker,targetPrice,direction){
  const u=cu();if(!u)return;
  targetPrice=parseFloat(targetPrice);
  if(isNaN(targetPrice)||targetPrice<=0)return toast('Enter a valid price');
  if(!direction)return toast('Select above or below');
  // Runs server-side (rpc_add_price_alert), which derives the caller from
  // their own session instead of trusting this client-supplied user_id --
  // a raw POST here used to let anyone plant a spoofed price-alert
  // notification in ANY other real account (confirmed live: the foreign
  // key on user_id only checks the id is real, not that it's yours).
  let rec;
  try{rec=await sb.rpc('rpc_add_price_alert',{p_ticker:ticker,p_target_price:targetPrice,p_direction:direction});}
  catch(e){return toast(rpcErrorMessage(e));}
  DB.priceAlerts.push(rec);
  toast('Alert set: '+ticker+' '+direction+' '+fmt(targetPrice));render();
}
async function deletePriceAlert(id){
  const a0=DB.priceAlerts.find(x=>x.id===id);
  if(!a0||a0.user_id!==cu()?.id)return toast('You can only remove your own price alerts');
  // Runs server-side (rpc_delete_price_alert), re-checking the same
  // ownership rule above -- it was client-side only, so a raw DELETE on
  // jex_price_alerts could remove any user's alert.
  try{await sb.rpc('rpc_delete_price_alert',{p_alert_id:id});}
  catch(e){return toast(rpcErrorMessage(e));}
  DB.priceAlerts=DB.priceAlerts.filter(a=>a.id!==id);
  toast('Alert removed');render();
}
// A short is closed automatically once its losses have eaten most of the
// collateral behind it.
//
// Without this the collateral is not a floor, it is just the first money you
// lose. It is locked at the ENTRY price and never marked to market, so on a
// $2,000 short with $3,000 posted, net worth keeps falling past $3,000 of
// losses, past zero, with nothing to stop it -- and a 2.5x move is very
// reachable when a single trade can move a price 12%.
//
// The far end is worse than a big loss: covering releases the collateral and
// applies the loss, so past a point the student cannot get out at all, and the
// position keeps growing against them for the rest of the term.
//
// The line is 80% of the collateral, not 100%, because the forced buy-back is
// itself a market buy -- it pushes the price up and pays the higher price, so
// the closing trade has to fit inside what is left. With the standard 150%
// collateral that lands at 2.2x the entry price.
//
// Same design as the stop-loss poller above: no server cron, so every client
// looks and any client may call it for anyone. rpc_margin_call_short re-derives
// the line under a row lock and claims the position atomically, so two browsers
// noticing at once is fine -- the second is told 'not_crossed'.
const MARGIN_CALL_AT=0.8;
// True when a short has lost at least MARGIN_CALL_AT of what was posted
// against it. Shared with the trade panel, which warns before it happens.
// The most shares cash can collateralise, by the same cents the trade charges
// (round(price*qty*1.5, 2)). floor(cash/(price*1.5)) undershot by one when the
// cash was exactly enough: $3.03 at $1.01 is two shares, and it said one.
function maxShortQty(price,cash){
  const per=Number(price)*1.5;if(!(per>0)||!(cash>0))return 0;
  const cost=q=>Math.round(Number((price*q*1.5*100).toPrecision(12)))/100;
  let q=Math.floor(cash/per);
  while(cost(q+1)<=cash)q++;
  while(q>0&&cost(q)>cash)q--;
  return q;
}
function shortMarginLine(pos){
  const qty=Number(pos&&pos.qty)||0, coll=Number(pos&&pos.collateral)||0;
  if(qty<=0||coll<=0)return null;
  // Up to the cent, not to the nearest: the server calls it when the loss
  // reaches the trigger, so a line rounded down showed a price that does not
  // cross, and every browser re-sent the margin call on every poll.
  return Math.ceil(Number(((Number(pos.avgPrice)+MARGIN_CALL_AT*coll/qty)*100).toPrecision(12)))/100;
}
async function checkMarginCalls(){
  if(!isOpen())return;
  // Everyone's shorts, not just this browser's user -- same reason the
  // stop-loss poller scans everyone: there is nothing else to run it.
  for(const u of DB.users||[]){
    for(const [ticker,pos] of Object.entries(u.shorts||{})){
      if(!pos||!(pos.qty>0))continue;
      const co=getCo(ticker);if(!co)continue;
      const line=shortMarginLine(pos);
      if(line==null||co.price<line)continue;      // not (locally) crossed yet
      if(isHalted(ticker))continue;
      let r;
      try{r=await sb.rpc('rpc_margin_call_short',{p_user_id:u.id,p_ticker:ticker});}
      catch(e){
        // Two very different failures, and they must not be treated alike.
        //
        // Before margin_call_migration.sql is run the function simply is not
        // there, and that is expected -- a deploy reaches students before the
        // SQL does. That one stays quiet, or it would file an error three
        // times a second forever.
        //
        // Anything else means the safety net is DOWN: a short that should be
        // getting closed is not, and it is drifting further from recoverable
        // every tick. This is precisely the case where swallowing the error
        // and carrying on looks identical to working. reportClientError
        // de-dupes by message, so it lands in the Errors tab once, not once a
        // tick.
        const msg=(e&&e.message)||String(e);
        if(!/PGRST202|Could not find the function|does not exist/i.test(msg))
          reportClientError('margin call failed for '+ticker+': '+msg,e&&e.stack,'checkMarginCalls');
        continue;
      }
      if(!r||!r.called)continue;
      applyMarginCallResult(r);
      const who=getUser(r.user_id);
      afterServerEvent();
      // Same rule as the stop-loss toast: the person it happened to, and
      // admins running the session. Not whichever classmate's tab noticed.
      const me=cu();
      if(me&&(me.id===r.user_id||isAdmin(me)))
        toast('Margin call'+(who&&who.id!==me.id?' for '+who.name:'')+': short of '
              +r.qty+'\u00d7'+ticker+' closed @ '+fmt(r.price));
    }
  }
  // Funds too. A student-run fund can short exactly like a student can, and
  // this loop used to walk DB.users only -- so the identical position was
  // watched when a student held it and unwatched when their fund did. A fund
  // short that runs away takes every investor in it to zero, not just the
  // manager, and the manager is the only one who can see it coming.
  for(const f of DB.funds||[]){
    for(const [ticker,pos] of Object.entries(f.shorts||{})){
      if(!pos||!(pos.qty>0))continue;
      const co=getCo(ticker);if(!co)continue;
      const line=shortMarginLine(pos);
      if(line==null||co.price<line)continue;
      if(isHalted(ticker))continue;
      let r;
      try{r=await sb.rpc('rpc_margin_call_fund_short',{p_fund_id:f.id,p_ticker:ticker});}
      catch(e){
        // Same two cases as above: a missing function is a deploy that has
        // outrun its SQL and stays quiet; anything else means the net is down.
        const msg=(e&&e.message)||String(e);
        if(!/PGRST202|Could not find the function|does not exist/i.test(msg))
          reportClientError('fund margin call failed for '+ticker+': '+msg,e&&e.stack,'checkMarginCalls');
        continue;
      }
      if(!r||!r.called)continue;
      applyFundMarginCallResult(r);
      // The manager is told, because they are the one who can act. Investors
      // see it in the fund's activity feed rather than as a personal alert --
      // it is not their position, it is the fund's.
      afterServerEvent();
      const me2=cu();
      if(me2&&(me2.id===r.manager_id||isAdmin(me2)))
        toast('Margin call: '+r.fund_name+"'s short of "+r.qty+'\u00d7'+ticker+' closed @ '+fmt(r.price));
    }
  }
}
function applyFundMarginCallResult(r){
  const f=getFund(r.fund_id);
  if(f){f.cash=r.fund_cash;f.shorts=r.shorts;f.units_outstanding=r.units_outstanding;}
  const co=getCo(r.ticker);
  if(co){co.price=r.price;co.price_history=r.price_history;
    if('shares_avail'in r)co.shares_avail=r.shares_avail;}
  if(r.trade)recordLocalTrade(r.trade);
  checkPriceAlerts();
  checkCircuitBreakers();
  pushBalances();
  snapshotJXI();
  pushTradeToSheets(r.trade);
}
function applyMarginCallResult(r){
  const u=getUser(r.user_id);
  if(u){u.cash=r.cash;u.shorts=r.shorts;}
  const co=getCo(r.ticker);
  if(co){co.price=r.price;co.price_history=r.price_history;
    if('shares_avail'in r)co.shares_avail=r.shares_avail;}
  if(r.trade)recordLocalTrade(r.trade);
  checkPriceAlerts();
  checkCircuitBreakers();
  pushBalances();
  snapshotJXI();
  pushTradeToSheets(r.trade);
}
async function checkPriceAlerts(){
  // Triggering needs a signed-in account (price_alerts_signed_in.sql).
  if(!UI.userId)return;
  const active=DB.priceAlerts.filter(a=>!a.triggered);
  for(const a of active){
    const co=getCo(a.ticker);if(!co)continue;
    const triggered=(a.direction==='above'&&co.price>=a.target_price)||(a.direction==='below'&&co.price<=a.target_price);
    if(!triggered)continue;
    // The actual claim + condition re-check both run server-side now
    // (rpc_trigger_price_alert) -- the local check above is just a cheap
    // filter so an obviously-not-due alert doesn't round-trip on every
    // poll, same as the stop-loss/circuit-breaker polling loops. The RPC
    // re-validates price vs target itself rather than trusting this
    // client-side match.
    let r;
    try{r=await sb.rpc('rpc_trigger_price_alert',{p_id:a.id});}catch(e){continue;}
    if(!r.triggered){if(r.reason==='already_triggered_or_missing')a.triggered=true;continue;}
    a.triggered=true;
    afterServerEvent();
    // Same rule as fills and stop-losses: every client polls every alert, so
    // without this the toast lands wherever the poll ran. Holdings and cash
    // are public in JEX by design, but a target price is not -- it is a
    // private intention, sitting on jex_price_alerts rather than in the
    // shared user projection -- and an alert someone else set is noise to
    // everybody but them.
    const meA=cu();
    if(meA&&(meA.id===r.user_id||isAdmin(meA)))
      toast('Price alert triggered: '+r.ticker+' '+r.direction+' '+fmt(r.target_price));
  }
}

// ═══════════════════════════════════════════════
// CIRCUIT BREAKERS
// ═══════════════════════════════════════════════
async function checkCircuitBreakers(){
  if(!isOpen())return;
  // A null threshold means the instructor pressed "Disable" in the admin
  // panel. This used to read `circuit_breaker_pct||20`, which turned that
  // null straight back into 20 -- so the panel said "Circuit breakers
  // disabled" while the breaker went right on halting every ticker that moved
  // 20% from open. A control that reports itself off while still firing is
  // worse than no control, because it gets trusted.
  const threshold=DB.session.circuit_breaker_pct;
  if(!threshold)return;
  const openPrices=DB.session.session_open_prices||{};
  // Once a circuit-breaker halt on a ticker is resumed, that ticker gets a
  // real cooldown window (set by rpc_admin_resume_stock) before the breaker
  // can trip on it again -- without this, the underlying price never
  // actually moves back toward session-open just because trading resumed,
  // so the very next check (run right after any trade completes) saw the
  // exact same >=threshold move and re-halted it immediately, over and
  // over. Checked client-side first so a cooling-down ticker doesn't even
  // attempt the halt RPC (which also re-validates this server-side).
  const cooldowns=DB.session.circuit_cooldowns||{};
  const now=Date.now();
  for(const co of DB.companies){
    // Not an index. Its price here is derived from its constituents
    // (syncIndexRows), while session_open_prices holds the cached column the
    // server recorded at the open -- two different series, which is why
    // priceChg() stopped comparing them. Measured against each other they show
    // a move that never happened, and every browser in the room asked the
    // server to halt the index on it every three seconds. The constituents
    // have breakers of their own, and an index moves only when they do.
    if(co.is_index_fund)continue;
    if(isHalted(co.ticker))continue;
    if(cooldowns[co.ticker]&&now<cooldowns[co.ticker])continue;
    const openPrice=openPrices[co.ticker];
    if(!openPrice)continue;
    const pctMove=Math.abs((co.price-openPrice)/openPrice*100);
    if(pctMove>=threshold){
      // Every logged-in client runs this same check independently; a stale local
      // isHalted() alone isn't enough to stop two clients from both halting the
      // same ticker at once (harmless functionally — resumeStock deletes by
      // ticker, not id — but it does double the halt notification/activity log).
      // Refetch fresh right before acting to close most of that window.
      const freshHalts=await sb.get('jex_halts','ticker=eq.'+co.ticker);
      if(freshHalts.length){DB.halts.push(...freshHalts.filter(h=>!DB.halts.some(x=>x.ticker===h.ticker)));continue;}
      const reason='Circuit breaker: '+co.ticker+' moved '+Math.round(pctMove)+'% from session open (threshold: '+threshold+'%)';
      // Only when the halt went through: a refused halt (cooldown, another
      // client first) has already said why, and "halted" would cover that up.
      if(await haltStock(co.ticker,reason,true))toast('⚡ Circuit breaker triggered on '+co.ticker+' — trading halted');
    }
  }
}
// Auto-resumes a circuit-breaker halt once 5 real minutes have elapsed.
// Runs from the shared 3s poll (every connected client checks) instead of a
// setTimeout scheduled only in whichever browser tab happened to trigger
// the halt -- that timer was lost for good if that tab closed or reloaded
// before the 5 minutes were up, leaving the stock halted indefinitely with
// no other automatic path back. rpc_admin_resume_stock still re-validates
// the real elapsed time itself, so a client with a stale/slow clock can't
// force an early resume. pg_cron now lifts these on the server too, every 15
// seconds (sql/server_timer.sql); whichever gets there first lifts it, once.
async function checkCircuitBreakerAutoResume(){
  if(!UI.userId)return;
  const now=Date.now();
  for(const h of DB.halts.slice()){
    if(h.halted_by!=='System (Circuit Breaker)')continue;
    const haltedAt=new Date(h.created_at||h.ts).getTime();
    if(isNaN(haltedAt)||now-haltedAt<5*60*1000)continue;
    await resumeStock(h.ticker,true);
  }
}
// jxi_open_value/session_started_at anchor the JXI headline %-change and the
// 1D chart view to THIS trading day's open, the same way a real index's
// "today" numbers reset every morning instead of showing change since
// inception. Every connected client (any role, not just Chairman/President)
// can independently be the one to first observe a session-open transition or
// a day rollover -- via Realtime, the scheduler poll, or the daily-reset
// check -- and needs to be able to record this, so this goes through its own
// narrowly-scoped RPC (server-recomputes the snapshot from the authoritative
// jex_companies prices itself, never trusting client-submitted values)
// instead of the Chairman/President-gated rpc_admin_save_session used for
// actual session control. The RPC is itself idempotent within the same
// Arizona calendar day, so redundant/racing calls from multiple clients
// detecting the same transition are harmless no-ops after the first one.
async function recordSessionOpenPrices(){
  let r;
  try{r=await sb.rpc('rpc_record_session_open_prices',{});}catch(e){return;}
  if(r&&r.session)Object.assign(DB.session,r.session);
}

// ═══════════════════════════════════════════════
// EARNINGS SURPRISE
// ═══════════════════════════════════════════════




// ═══════════════════════════════════════════════
// NOTIFICATIONS
// ═══════════════════════════════════════════════
// ── Browser push notifications ───────────────────────────
let _pushEnabled=false;
async function requestPushPermission(){
  if(!('Notification' in window))return false;
  if(Notification.permission==='granted'){_pushEnabled=true;return true;}
  if(Notification.permission==='denied')return false;
  const p=await Notification.requestPermission();
  _pushEnabled=p==='granted';return _pushEnabled;
}
function showBrowserPush(title,body){
  if(typeof Notification==='undefined')return;
  if(Notification.permission!=='granted'){_pushEnabled=false;return;}
  // Chrome works best with minimal options
  try{
    const opts={body:body.replace(/\p{Extended_Pictographic}\uFE0F?/gu,'').trim()||body,tag:'jex-notif',renotify:true};
    const n=new Notification('JEX — '+title,opts);
    n.onclick=()=>{window.focus();n.close();};
    setTimeout(()=>{try{n.close();}catch(e){}},7000);
  }catch(e){
    // Fallback: ServiceWorker registration for Chrome
    if(navigator.serviceWorker&&navigator.serviceWorker.controller){
      navigator.serviceWorker.controller.postMessage({type:'PUSH',title:'JEX — '+title,body});
    }
  }
}
// Restore permission on page load
if(typeof Notification!=='undefined'&&Notification.permission==='granted')_pushEnabled=true;

// ── Email via EmailJS ────────────────────────────────────
// sendEmailNotification()/emailjs.send() is gone -- the EmailJS private key
// lives server-only (jex_email_secrets) and mail goes out from the server's
// own notification helper (jex_notify) via pg_net, under the same rules.

const PUSH_TITLES={
  dividend:'💰 Dividend received',halt:'⚠️ Trading halted',
  stop_loss:'🛑 Stop-loss triggered',limit_fill:'⚡ Order filled',
  after_hours:'⏰ After-hours order',invite:'🤝 Founder invite',
  ipo:'🏢 IPO update',session:'🕐 Session update',
  price_alert:'🔔 Price alert',resume:'✅ Trading resumed',
  founder_alloc:'🎁 Founder shares',flag:'🚩 Flag raised',bug_report:'🐛 Bug report',contact_admin:'✉️ New message',
  margin_call:'⚠️ Margin call',squeeze:'🔥 Short squeeze',security:'🔑 Your password was changed'
};
async function markAllRead(){
  const unread=DB.notifications.filter(n=>n.user_id===UI.userId&&!n.read);
  // Runs server-side (rpc_mark_notifications_read), scoped to the
  // caller's own rows via auth.uid() rather than a client-supplied id.
  try{await sb.rpc('rpc_mark_notifications_read',{});}catch(e){return;}
  for(const n of unread)n.read=true;
  render();
}
function myUnreadCount(){
  return DB.notifications.filter(n=>n.user_id===UI.userId&&!n.read).length;
}
function myNotifications(){
  return DB.notifications.filter(n=>n.user_id===UI.userId).slice(0,50);
}

// ═══════════════════════════════════════════════
// MARKET HALTS
// ═══════════════════════════════════════════════
function isHalted(ticker){return !!DB.halts.find(h=>h.ticker===ticker);}
async function resetExchange(){
  if(!isAdmin(cu()))return toast('Admin access required');
  const keepAdmins=await new Promise(resolve=>{
    if(confirm('⚠️ FULL RESET\n\nEverything will be deleted:\n• All students and company accounts\n• All classrooms\n• All listed companies and price history\n• All trades, orders, dividends\n• All votes, news, announcements\n• All notifications, flags, minutes\n• All activity logs, price adjustments\n• All limit orders, stop-loss orders\n• All founder allocations, share classes\n• All snapshots and NW history\n\nChairman, President, Secretary, Treasurer and Compliance Officer accounts will be KEPT.\n\nAccounts and companies marked 🛠️ Test account (see Admin → Users) will also be KEPT, exactly as they are — nothing about them is touched or reset.\n\nThis CANNOT be undone.'))resolve(true);
    else resolve(false);
  });
  if(!keepAdmins)return;
  if(!confirm('Last chance — type OK in the next box to confirm total reset.'))return;
  const code=prompt('Type RESET to confirm:');
  if(code!=='RESET')return toast('Reset cancelled — you must type RESET');

  toast('Resetting... please wait');
  try{
    // The entire wipe (officer cash reset and session reset included) runs
    // server-side in one transaction (rpc_admin_full_reset) instead of ~28
    // separate direct client DELETEs -- those relied on table-level DELETE
    // grants that were just as wide open as the UPDATE grants
    // final_revoke_migration.sql closed.
    //
    // The list of tables it clears is NOT duplicated here any more. It used to
    // be, and it drifted: this comment named 28 tables while the function
    // actually named 35, and a reader checking whether a new table was covered
    // would have got the wrong answer from it. rpc_admin_full_reset's own
    // source is the only truth.
    //
    // ADDING A TABLE? It has to be taught to the reset too, and nothing
    // enforces that -- jex_delist_applications survived a reset for two days
    // because of exactly this. tools/reset_coverage.sql lists every table that
    // currently survives one, derived from the function source rather than from
    // any comment. Run it after adding a table.
    await sb.rpc('rpc_admin_full_reset',{});
    // Clear local DB state entirely -- test-flagged accounts, their listed
    // companies, share classes, and funds survive a reset server-side now
    // (see rpc_admin_full_reset), so mirror that here too instead of
    // flashing them away for the moment before loadAll() below re-fetches
    // the real post-reset state anyway.
    DB.users=DB.users.filter(u=>isAdmin(u)||u.is_test_account);
    DB.users.filter(isAdmin).forEach(u=>{u.cash=0;u.holdings={};u.shorts={};u.watchlist=[];});
    DB.companies=DB.companies.filter(c=>getUser(c.owner_id)?.is_test_account);
    DB.trades=[];DB.dividends=[];DB.buybacks=[];
    DB.limitOrders=[];DB.stopLossOrders=[];DB.notifications=[];
    DB.halts=[];DB.activity=[];DB.news=[];DB.announcements=[];
    DB.minutes=[];DB.flags=[];DB.pending=[];DB.ipoApps=[];DB.bugReports=[];
    DB.funds=DB.funds.filter(f=>getUser(f.manager_id)?.is_test_account);
    DB.indexHistory=[];
    DB.dilApps=[];DB.delistApps=[];DB.shareClasses=DB.shareClasses.filter(sc=>DB.companies.some(c=>c.ticker===sc.parent_ticker));DB.classApps=[];
    DB.founderAllocations=[];DB.companyMembers=[];
    DB.priceAdjustments=[];DB.priceAlerts=[];
    DB.nwHistory=[];DB.votes=[];DB.ballots=[];
    DB.divApprovals=[];DB.classrooms=[];
    UI.classroomFilter=null;UI.lbClassroom=null;
    SHEETS_URL=null;
    // Step 9: Reload fresh from DB
    await loadAll();
    UI.navTab='admin';UI.adminTab='dashboard';UI.companyPage=null;UI.tradePage=0;
    toast('✓ JEX fully reset — clean slate');
    render();
  }catch(err){
    toast('Reset failed: '+err.message);
    console.error('Reset error:',err);
    await loadAll();render();
  }
}
async function haltStock(ticker,reason,systemTriggered=false){
  if(!systemTriggered&&!isAdmin(cu()))return toast('Admin access required');
  if(!ticker)return toast('Select a ticker');
  if(!systemTriggered&&(!reason||reason.trim().length<3))return toast('Enter a reason');
  if(isHalted(ticker))return toast(ticker+' is already halted');
  const u=cu();
  // Runs server-side (rpc_admin_halt_stock) -- the systemTriggered path
  // used to just skip the admin check client-side, so any account could
  // call haltStock(ticker,'fake reason',true) directly and halt anything.
  // The RPC re-validates the circuit-breaker condition itself instead of
  // trusting this boolean.
  let r;
  try{r=await sb.rpc('rpc_admin_halt_stock',{p_ticker:ticker,p_reason:reason||null,p_system_triggered:!!systemTriggered});}
  catch(e){return toast(rpcErrorMessage(e));}
  const rec=r.halt;
  DB.halts.push(rec);
  afterServerEvent();
  toast(ticker+' halted');render();
  return true;
}
async function resumeStock(ticker,systemTriggered=false){
  const u=cu();
  if(!systemTriggered){
    if(!isAdmin(u))return toast('Admin access required');
    if(u.role==='compliance_officer')return toast('Only Chairman or President can resume a halted stock');
    if(!confirm('Resume trading on '+ticker+'?'))return;
  }
  // Runs server-side (rpc_admin_resume_stock) -- same systemTriggered gap
  // as haltStock above: the RPC requires the halt to actually be a
  // circuit-breaker halt with at least 5 real minutes elapsed before
  // honoring a systemTriggered auto-resume, instead of trusting the flag.
  // Also sets a 20-minute circuit-breaker cooldown on this ticker (returned
  // in r.session) -- without it, the very next price check after resuming
  // saw the exact same still-over-threshold move and re-halted it
  // immediately, which is what "keeps triggering" actually was.
  let r;
  try{r=await sb.rpc('rpc_admin_resume_stock',{p_ticker:ticker,p_system_triggered:!!systemTriggered});}
  catch(e){
    // Multiple clients independently run this same auto-resume check (see
    // checkCircuitBreakerAutoResume) -- one of them wins the race and the
    // rest get a benign "already resumed"/"cooldown" error from the RPC.
    // Only surface that as a toast for a deliberate MANUAL resume click.
    if(!systemTriggered)return toast(rpcErrorMessage(e));
    return;
  }
  if(r&&r.session)Object.assign(DB.session,r.session);
  DB.halts=DB.halts.filter(h=>h.ticker!==ticker);
  afterServerEvent();
  toast(ticker+' trading resumed');render();
}

// ═══════════════════════════════════════════════
// ORDER BOOK HELPERS
// ═══════════════════════════════════════════════
function getOrderBook(ticker){
  const open=DB.limitOrders.filter(o=>o.status==='open'&&o.ticker===ticker);
  const bids=open.filter(o=>o.side==='buy').sort((a,b)=>b.limit_price-a.limit_price||new Date(a.created_at)-new Date(b.created_at));
  const asks=open.filter(o=>o.side==='sell').sort((a,b)=>a.limit_price-b.limit_price||new Date(a.created_at)-new Date(b.created_at));
  const bestBid=bids[0]?.limit_price||null;
  const bestAsk=asks[0]?.limit_price||null;
  const spread=bestBid&&bestAsk?Math.round((bestAsk-bestBid)*100)/100:null;
  return{bids,asks,bestBid,bestAsk,spread};
}

// Book-to-book matching and pool fills for resting orders are executed
// server-side (rpc_match_limit_order_book / rpc_fill_limit_vs_pool -- see
// limit_order_engine_migration.sql), closing the gap where matchAgainstBook
// and checkLimitOrders computed both sides of a trade client-side and
// PATCHed jex_users/jex_funds/jex_companies directly for accounts that
// weren't even the caller's own. Placement is now server-side too
// (rpc_place_limit_order): the client can no longer POST an order row
// claiming a user_id/fund_id it doesn't own.
function applyLimitFillToOwner(type,id,cash,holdings){
  if(type==='fund'){const f=getFund(id);if(f){f.cash=cash;f.holdings=holdings;}}
  else{const u=getUser(id);if(u){u.cash=cash;u.holdings=holdings;}}
}
function applyLimitMatchResult(r){
  const co=getCo(r.ticker);if(co){co.price=r.price;co.price_history=r.price_history;}
  if(r.trade)recordLocalTrade(r.trade);
  applyLimitFillToOwner(r.buyer_type,r.buyer_id,r.buyer_cash,r.buyer_holdings);
  applyLimitFillToOwner(r.seller_type,r.seller_id,r.seller_cash,r.seller_holdings);
  const bidLocal=DB.limitOrders.find(o=>o.id===r.bid_order_id);
  if(bidLocal){bidLocal.status=r.bid_status;bidLocal.qty=r.bid_qty;if(r.bid_status==='filled')bidLocal.filled_price=r.fill_price;}
  const askLocal=DB.limitOrders.find(o=>o.id===r.ask_order_id);
  if(askLocal){askLocal.status=r.ask_status;askLocal.qty=r.ask_qty;if(r.ask_status==='filled')askLocal.filled_price=r.fill_price;}
  checkPriceAlerts();checkCircuitBreakers();pushBalances();snapshotJXI();
  pushTradeToSheets(r.trade);
}
function applyLimitPoolFillResult(orderId,r){
  const co=getCo(r.ticker);if(co){co.price=r.price;co.price_history=r.price_history;if('shares_avail'in r)co.shares_avail=r.shares_avail;}
  if(r.trade)recordLocalTrade(r.trade);
  applyLimitFillToOwner(r.owner_type,r.owner_id,r.cash,r.holdings);
  if(r.company_owner_id&&r.company_owner_cash!=null){const owner=getUser(r.company_owner_id);if(owner)owner.cash=r.company_owner_cash;}
  const o=DB.limitOrders.find(x=>x.id===orderId);
  if(o){o.status='filled';o.filled_price=r.fill_price;}
  checkPriceAlerts();checkCircuitBreakers();pushBalances();snapshotJXI();
  pushTradeToSheets(r.trade);
}
// Repeatedly asks the server to match the book (which may resolve OTHER
// pairs too, exactly like the old periodic scan did) until either nothing
// crosses anymore or this specific order stops being open, then tries a
// pool fill for whatever's left. Returns the quantity of THIS order filled.
async function settleLimitOrder(order,cancelIfUnfilled){
  const originalQty=order.qty;
  let filled=0;
  for(let i=0;i<200;i++){
    let r;
    try{r=await sb.rpc('rpc_match_limit_order_book',{p_ticker:order.ticker});}
    catch(e){break;}
    // An order the server could not settle is now cancelled off the book
    // rather than left to fail again (see unwedge_order_book_migration.sql):
    // the settlement checks live outside the matching loops, so a resting
    // order that crosses on price but cannot settle would otherwise be picked
    // first on every single poll and block every pair behind it.
    //
    // Reflected locally so the order does not just silently vanish from the
    // Orders page on the next refresh, and the loop continues -- the whole
    // point is that the book can now get past it.
    if(r&&r.cancelled_order_id){
      const dead=DB.limitOrders.find(o=>o.id===r.cancelled_order_id);
      if(dead)dead.status='cancelled';
      if(r.cancelled_order_id===order.id){
        toast(r.reason==='seller_insufficient_shares'
          ?'Limit order cancelled — you no longer hold enough '+order.ticker+' to cover it.'
          :'Limit order cancelled — not enough cash to cover the fill.');
        render();
        break;
      }
      continue;
    }
    if(!r||!r.matched)break;
    applyLimitMatchResult(r);
    if(r.bid_order_id===order.id||r.ask_order_id===order.id)filled+=r.fill_qty;
    const mine=DB.limitOrders.find(o=>o.id===order.id);
    if(!mine||mine.status!=='open')break;
  }
  let mine=DB.limitOrders.find(o=>o.id===order.id);
  if(mine&&mine.status==='open'){
    const co=getCo(order.ticker);
    const crosses=co&&((order.side==='buy'&&co.price<=order.limit_price)||(order.side==='sell'&&co.price>=order.limit_price));
    if(crosses){
      let pr;
      try{pr=await sb.rpc('rpc_fill_limit_vs_pool',{p_order_id:order.id});}catch(e){pr=null;}
      if(pr&&pr.filled){applyLimitPoolFillResult(order.id,pr);filled+=(originalQty-filled);}
      // The server refuses a fill that would breach the limit after price
      // impact -- buying the whole quantity at once moves the price past what
      // the student said they would pay. Leaving the order resting is correct,
      // but silence is not: a limit set AT the market price never fills, for a
      // reason that is invisible unless it is said out loud.
      else if(pr&&pr.reason==='limit_would_be_breached'){
        order._explained=true;
        toast('Order resting — filling all '+order.qty+' × '+order.ticker+' at once would push the price past your limit of '+fmt(order.limit_price)
          +'. It fills if the market comes to you, or try a smaller quantity.');
      }
      // Same reasoning for the other refusal that leaves an order resting. A
      // sale into the unsold pool is paid for by the company, so a company
      // short of cash cannot absorb it. Resting is correct -- another investor
      // can take the shares -- but a student watching an order sit there needs
      // to know it is the company's balance, not their price, that is stopping
      // it. Only said here, on the order they just placed: checkLimitOrders()
      // retries this every tick and would otherwise repeat itself forever.
      else if(pr&&pr.reason==='company_cannot_pay'){
        order._explained=true;
        toast('Order resting — '+order.ticker+' does not have the cash to buy back '+order.qty+' shares right now'
          +(pr.needed!=null?' (that costs '+fmt(pr.needed)+', the company holds '+fmt(pr.company_has)+')':'')
          +'. It fills when the company can pay, or when another investor buys them from you.');
      }
    }
  }
  mine=DB.limitOrders.find(o=>o.id===order.id);
  if(mine&&mine.status==='open'&&cancelIfUnfilled){
    // Fill-or-kill: it did not fill, so it must not be left resting. A failure
    // here was swallowed whole -- the status stayed 'open', the order stayed
    // live on the book, and nothing was said. The student asked for "all of it
    // right now or none of it" and silently got a standing order instead,
    // which is the opposite instruction and leaves them exposed to a fill they
    // believed they had declined.
    try{
      await sb.rpc('rpc_cancel_limit_order',{p_order_id:order.id});
      mine.status='cancelled';
    }catch(e){
      toast('Careful: this fill-or-kill order could not fill AND could not be cancelled, so it is still live on the book. Cancel it yourself from the Orders page.');
      reportClientError('FOK cancel failed: '+((e&&e.message)||String(e)),'','settleLimitOrder');
    }
  }
  return filled;
}
// ── Place a limit order (fundId optional: places on behalf of a fund) ──
async function placeLimitOrder(ticker,side,qty,limitPrice,fundId){
  const co=getCo(ticker);if(!co)return;
  if(co.is_index_fund)return toast('Limit orders aren\'t available for JXI yet — use a market order instead');
  qty=wholeQty(qty);limitPrice=parseFloat(limitPrice);
  if(!qty)return toast('Enter a whole number of shares');
  if(isNaN(limitPrice)||limitPrice<=0)return toast('Enter a valid limit price');
  // The buy and sell panels are mutually exclusive and render DIFFERENT
  // selects: 'limit-order-type' in the buy panel, 'limit-order-type-sell' in
  // the sell one. Reading only the first meant that on the Sell tab the
  // element did not exist at all, so every sell limit order went out as GTC no
  // matter what the student picked -- a FOK sell silently became a resting
  // order. cpLimit() tried to paper over this by copying one select's value
  // into the other, which could not work: the target is not in the DOM when
  // the sell panel is showing.
  //
  // The market quick-panel renders no select at all, so it falls through to
  // gtc, which is what it has always sent and what its UI implies.
  const orderTypeEl=document.getElementById(side==='sell'?'limit-order-type-sell':'limit-order-type')
    ||document.getElementById('limit-order-type');
  const orderType=(orderTypeEl?.value||'gtc').toLowerCase();
  const icebergQtyEl=document.getElementById('limit-iceberg-qty');
  const icebergQty=orderType==='iceberg'&&icebergQtyEl?Math.max(1,parseInt(icebergQtyEl.value)||Math.ceil(qty/4)):null;
  // Fast local feedback that the order is backed by something. A randomised
  // run placed a sell limit from an account holding none of the stock, it
  // matched against a resting bid, and the seller's holding went to -4.
  //
  // This is NOT the fix -- it cannot be. A student can own 10, place a sell
  // limit for all 10, market-sell the 10, and the limit still fills later
  // against shares that no longer exist. Only the FILL can settle that, which
  // is why rpc_match_limit_order_book has to re-check at match time and this
  // is just the message that saves an obviously doomed order from ever
  // resting on the book.
  if(!fundId){
    const actorU=cu();
    if(actorU){
      if(side==='sell'){
        const held=(holdings(actorU)[ticker])||0;
        if(held<qty)return toast('You only hold '+held+' '+ticker+' — a sell limit order still has to be backed by shares.');
      }else{
        const need=Math.round(qty*limitPrice*100)/100;
        if(actorU.cash<need)return toast('That would cost '+fmt(need)+' if it fills, and you have '+fmt(actorU.cash)+'.');
      }
    }
  }
  // Counted against the ACTING user, not the fund -- a manager placing fund
  // orders is still one person clicking, and a marketable limit order fills
  // against the book and moves the price exactly like a market order does.
  const actor=cu();
  if(actor&&!checkRateLimit(actor.id))return;
  let r;
  try{r=await sb.rpc('rpc_place_limit_order',{p_ticker:ticker,p_side:side,p_qty:qty,p_limit_price:limitPrice,p_order_type:orderType,p_iceberg_visible:icebergQty,p_fund_id:fundId||null});}
  catch(e){return toast(rpcErrorMessage(e));}
  // Fill-or-kill is settled by the server in one transaction once
  // fok_all_or_nothing.sql has run: it answers 'killed' (nothing was saved and
  // nothing traded) or 'filled' (every fill already made, listed in the
  // answer). The browser only reflects it. A server without that file answers
  // as before, with no such status, and falls through to the old loop below.
  if(r&&r.status==='killed'){
    toast('Fill-or-kill: only '+(r.available||0)+' of '+qty+'×'+ticker+' could be filled at '+fmt(limitPrice)
      +' right now, so nothing was traded.');
    return render();
  }
  if(r&&r.status==='filled'&&r.order){
    (r.matches||[]).forEach(m=>applyLimitMatchResult(m));
    upsertById(DB.limitOrders,r.order);
    if(r.pool&&r.pool.filled)applyLimitPoolFillResult(r.order.id,r.pool);
    afterServerEvent();
    toast('Limit order fully filled!');
    return render();
  }
  r.order=upsertById(DB.limitOrders,r.order);
  if(r.status==='after_hours'){
    toast('After-hours order queued: '+qty+'×'+ticker+' @ '+fmt(limitPrice)+' — activates when session opens');
    render();return;
  }
  afterServerEvent();
  const filledQty=await settleLimitOrder(r.order,orderType==='fok');
  // Fills here were never logged by the page; the server logs them now.
  if(filledQty>0)afterServerEvent();
  // settleLimitOrder may already have said why the order is resting or was
  // cancelled; a generic "waiting for match" toast here replaced that at once.
  const placed=DB.limitOrders.find(x=>x.id===r.order?.id);
  const stillOpen=!!placed&&placed.status==='open';
  if(filledQty>=qty)toast('Limit order fully filled!');
  else if(filledQty>0)toast('Partial fill: '+filledQty+' matched, '+(qty-filledQty)
    +(stillOpen?' queued @ '+fmt(limitPrice):' cancelled'+(orderType==='fok'?' (fill-or-kill)':'')));
  // A fill-or-kill that did not fill used to say nothing whatsoever, so the
  // student could not tell whether it had worked, failed, or was still
  // pending. Reads the real local status rather than assuming the cancel
  // succeeded -- if it did not, settleLimitOrder has already warned that the
  // order is still live, and repeating "it was cancelled" here would
  // contradict it.
  else if(orderType==='fok'){
    const o=DB.limitOrders.find(x=>x.id===r.order?.id);
    if(!o||o.status==='cancelled')
      toast('Fill-or-kill: all '+qty+'×'+ticker+' could not be filled at '+fmt(limitPrice)+' right now, so nothing was traded and the order was cancelled.');
  }
  else if(stillOpen&&!r.order._explained)toast('Limit '+side+': '+qty+'×'+ticker+' @ '+fmt(limitPrice)+' — waiting for match');
  render();
}

async function activateAfterHoursOrders(){
  if(!DB.limitOrders.some(o=>o.status==='after_hours'))return;
  // Runs server-side (rpc_activate_after_hours_orders), which re-checks the
  // session is actually open and flips the whole batch in one statement.
  // Every connected client fires this on the open transition, so the RPC is
  // idempotent -- whichever call lands first claims the rows and the rest
  // get an empty list. The raw patch it replaces ran against an open UPDATE
  // grant on jex_limit_orders.
  let activated=[];
  try{activated=(await sb.rpc('rpc_activate_after_hours_orders',{}))?.activated||[];}catch(e){console.warn('Activate after-hours failed:',e);return;}
  if(!activated.length)return;
  afterServerEvent();
  for(const o of activated){
    const local=DB.limitOrders.find(x=>x.id===o.id);if(local)local.status='open';
  }
  toast(activated.length+' after-hours order'+(activated.length!==1?'s':'')+' activated');
  render();
}
async function cancelLimitOrder(id){
  const o=DB.limitOrders.find(x=>x.id===id);if(!o)return;
  try{await sb.rpc('rpc_cancel_limit_order',{p_order_id:id});}
  catch(e){return toast(rpcErrorMessage(e));}
  o.status='cancelled';
  toast('Order cancelled');render();
}

// ── Periodic check: match crossed orders & fill vs pool ───
// Was this side of a fill mine? A fill identifies each side as either a user
// id or a fund id, and a fund is "mine" when I manage it.
//
// This exists because every logged-in client runs the matching loop -- there is
// no server cron -- so without it the announcement lands on whichever browser
// happened to notice, naming both parties to the whole room: "5xACME matched:
// Jane bought from Bob @ $11.01". A real tape is public in price and size and
// anonymous in identity; this was the opposite.
//
// The trade still appears on the Market and Trades pages, where it belongs.
// Participants and admins keep the toast, because for them it is news.
function myFillSide(type,id){
  const me=cu();
  if(!me||id==null)return false;
  if(type==='fund')return getFund(id)?.manager_id===me.id;
  return id===me.id;
}
// Whether rpc_match_limit_order_book could find a pair for this ticker: some
// open buy at or above some open sell, from different owners -- the server's
// own rule, where a fund's order belongs to its manager. Every tab polls every
// 3 seconds, and asking regardless was 20 requests a minute per idle tab, each
// taking the company row's lock that trades wait on. This only ever skips a
// ticker the server would answer "no_cross" for: an order whose owner this tab
// cannot tell (an unknown fund) counts as a different owner, so it is asked.
function bookOwner(o){
  if(!o.fund_id)return o.user_id;
  const f=getFund(o.fund_id);
  return f?(f.manager_id||o.user_id):'fund:'+o.fund_id;
}
function bookCrosses(orders){
  const buys=orders.filter(o=>o.side==='buy'), sells=orders.filter(o=>o.side==='sell');
  for(const b of buys)for(const a of sells)
    if(Number(a.limit_price)<=Number(b.limit_price)&&bookOwner(a)!==bookOwner(b))return true;
  return false;
}
async function checkLimitOrders(){
  if(!isOpen())return;
  const openOrders=DB.limitOrders.filter(o=>o.status==='open');
  if(!openOrders.length)return;
  const tickers=[...new Set(openOrders.map(o=>o.ticker))];
  for(const ticker of tickers){
    // The book is asked only when it can match -- refused server-side while
    // halted, and pointless while nothing crosses. The pool check below runs
    // either way: a resting order fills against the pool on its own.
    const askBook=!isHalted(ticker)&&bookCrosses(openOrders.filter(o=>o.ticker===ticker));
    for(let i=0;askBook&&i<50;i++){
      let r;
      try{r=await sb.rpc('rpc_match_limit_order_book',{p_ticker:ticker});}
      catch(e){break;}
      if(!r||!r.matched)break;
      applyLimitMatchResult(r);
      const buyerName=r.buyer_type==='fund'?(getFund(r.buyer_id)?.name||'a fund'):(getUser(r.buyer_id)?.name||'someone');
      const sellerName=r.seller_type==='fund'?(getFund(r.seller_id)?.name||'a fund'):(getUser(r.seller_id)?.name||'someone');
      afterServerEvent();
      if(myFillSide(r.buyer_type,r.buyer_id)||myFillSide(r.seller_type,r.seller_id)||isAdmin(cu()))
        toast(r.fill_qty+'×'+ticker+' matched: '+buyerName+' bought from '+sellerName+' @ '+fmt(r.fill_price));
    }
    for(const o of DB.limitOrders.filter(ord=>ord.ticker===ticker&&ord.status==='open')){
      const co=getCo(ticker);if(!co)continue;
      const shouldFill=(o.side==='buy'&&co.price<=o.limit_price)||(o.side==='sell'&&co.price>=o.limit_price);
      if(!shouldFill)continue;
      let r;
      try{r=await sb.rpc('rpc_fill_limit_vs_pool',{p_order_id:o.id});}
      catch(e){continue;}
      if(!r||!r.filled)continue;
      const qty=o.qty;
      applyLimitPoolFillResult(o.id,r);
      const ownerName=r.owner_type==='fund'?(getFund(r.owner_id)?.name||'a fund'):(getUser(r.owner_id)?.name||'someone');
      afterServerEvent();
      if(myFillSide(r.owner_type,r.owner_id)||isAdmin(cu()))
        toast(ownerName+"'s limit order filled: "+qty+"×"+ticker+" @ "+fmt(r.fill_price));
    }
  }
}
// One pass at a time. Every browser in the room drives this loop, and a pass
// is not a fixed amount of work: checkLimitOrders() awaits up to 50 match RPCs
// per ticker with an open order, then a pool-fill RPC for each order still
// resting, then an activity write per fill. With thirty clients on the same
// book that can easily run past three seconds -- and setInterval does not care,
// so the next pass used to start on top of the one still running.
//
// That compounds in exactly the wrong direction: slower responses mean more
// overlapping passes, which mean more concurrent RPCs, which make the responses
// slower again. Nothing was ever double-executed (each RPC re-checks and claims
// atomically server-side), but the pile-up is real load, and it arrives during
// the busiest moment of a session, which is the only time it can happen.
let _pollBusy=false;
setInterval(async()=>{
  if(_pollBusy)return;
  _pollBusy=true;
  try{
    await checkLimitOrders();await checkStopLossOrders();await checkMarginCalls();
    await checkPriceAlerts();
    checkShortSqueezes();checkCircuitBreakerAutoResume();
  }catch(e){
    // A pass that throws must still release the flag, or the loop stops for
    // the rest of the session -- limit orders and stop-losses would silently
    // never fill again in this tab.
    reportClientError(e&&e.message?e.message:String(e),e&&e.stack,'poll loop');
  }finally{_pollBusy=false;}
},3000);

// ═══════════════════════════════════════════════
// TRADING
// ═══════════════════════════════════════════════
// Market buy/sell/short/cover are executed server-side (rpc_trade_* —
// see trade_engine_migration.sql) so cash/holdings/shares/price can't be
// fabricated by a raw REST call — the client can no longer PATCH those
// columns directly for these four actions. The checks still done here
// (requireOpen, canAccessTicker, funds/qty sanity, etc.) are just fast
// local feedback; the RPC re-derives and re-checks everything itself and
// is the only thing that actually writes the trade.
// Server errors come in two kinds and they must not be treated alike.
//
// A deliberate `raise exception` is written FOR the student -- "You only hold
// 3 shares", "Order rejected -- outside price band" -- and should be shown
// exactly as the server phrased it.
//
// A plpgsql fault is not. `record "v_fund" is not assigned yet` is a real
// message a student saw on the trade panel while trying to place a limit sell:
// it names an internal variable, tells them nothing about what to do, and
// leaks how the server is built. Those get a plain message and are filed to
// the admin Errors tab through the channel that already exists for uncaught
// client errors, so the raw text is not lost -- it moves to where it is
// useful.
//
// The list below is Postgres' own vocabulary for "the function is wrong",
// not for "your order is invalid". Anything not matching falls through and is
// shown verbatim, so a new deliberate message never needs registering here.
// `is of type .* but expression is of type` was added after a student was
// shown, verbatim, on the Share classes tab:
//
//     column "whitelist" is of type jsonb but expression is of type text[]
//
// which is a column-versus-parameter type mismatch inside an RPC -- a fault in
// the function, and unreadable to anyone who is not looking at its source.
// `cannot cast type` and `does not exist` variants are the same family.
const INTERNAL_DB_ERROR=/is not assigned yet|division by zero|violates (not-null|check|foreign key|unique) constraint|invalid input syntax|cannot be matched|is of type .* but expression is of type|cannot cast type|column .* does not exist|function .* does not exist|relation .* does not exist|query returned no rows|query string argument of EXECUTE|stack depth limit|out of range|malformed array literal|operator does not exist/i;
function rpcErrorMessage(e,context){
  let msg=null;
  try{const parsed=JSON.parse(e.message);if(parsed&&parsed.message)msg=parsed.message;}catch(err){}
  if(msg==null)msg=(e&&e.message)||String(e);
  if(INTERNAL_DB_ERROR.test(msg)){
    reportClientError(msg,(e&&e.stack)||'',context||'rpc');
    return 'Something went wrong on the exchange and your order was not placed. Nothing was charged. This has been reported to your instructor.';
  }
  return msg;
}
// Shared by every path that can produce a jex_trades row -- plain student
// trades, fund trades, limit-order book matches, pool fills, and stop-loss
// triggers all call this so a classroom's Sheets export actually sees
// every trade, not just plain market buy/sell (the only path that used to
// call pushToSheets at all). buyer_id/seller_id show up in one of four
// shapes depending on which RPC produced the row: 'exchange'/'short'/
// 'cover' (the JEX pool absorbing the other side), 'fund:<id>' (a fund
// traded on its own behalf), or a real user id.
function pushTradeToSheets(trade){
  if(!trade)return;
  const resolve=(id,poolLabels)=>{
    if(poolLabels.includes(id))return 'JEX';
    if(typeof id==='string'&&id.startsWith('fund:'))return getFund(id.slice(5))?.name||id;
    return getUser(id)?.name||id;
  };
  pushToSheets('trades',{trades:[{ticker:trade.ticker,qty:trade.qty,price:trade.price,type:trade.type,ts:trade.ts,
    buyer:resolve(trade.buyer_id,['exchange','short']),
    seller:resolve(trade.seller_id,['exchange','cover'])}]});
}
// DB.trades is newest-first: the boot load is order=created_at.desc, the 20s
// poll is order=id.desc, and the realtime handler unshifts. Every path that
// added a trade the CURRENT user had just made pushed it onto the END instead,
// which filed your own trade at the oldest position in the list -- the one
// place it certainly did not belong.
//
// The visible damage was on the company page, where "Recent trades" takes the
// first 30 after a reverse and so was showing that company's OLDEST 30: a
// student who had just traded could not find their trade there at all. The
// paginated Trade history had the mirror-image problem, with your own trades
// sorted apart from everyone else's rather than interleaved by time.
//
// Realised P&L was never affected -- calcPnLAttribution() sorts by id before
// walking, precisely because array order cannot be relied on.
function recordLocalTrade(trade){
  if(!trade)return;
  if(DB.trades.some(t=>t.id===trade.id))return;   // realtime may have arrived first
  DB.trades.unshift(trade);
}
function applyTradeResult(ticker,r){
  _stateEpoch++;
  const u=cu(),co=getCo(ticker);
  if(u){u.cash=r.cash;if('holdings'in r)u.holdings=r.holdings;if('shorts'in r)u.shorts=r.shorts;}
  if(co){
    const availBefore=co.shares_avail;
    co.price=r.price;if('shares_avail'in r)co.shares_avail=r.shares_avail;co.price_history=r.price_history;
    // An index row mints on a buy and burns on a sell, so the server moves
    // BOTH counts by the same amount:
    //
    //   shares = v_co.shares + p_qty, shares_avail = v_co.shares_avail + p_qty
    //
    // and reports only shares_avail back. Left alone, co.shares keeps its
    // pre-trade value: sharesBar() then prints a stale "units outstanding" for
    // the instrument just traded, and locally shares_avail creeps above
    // shares, which is the one relationship the schema's own check constraint
    // forbids.
    //
    // The delta comes from shares_avail rather than the quantity because that
    // is exactly what the server applied, and this function is never told the
    // quantity. Short and cover change neither count and return no
    // shares_avail, so they fall through untouched.
    if(co.is_index_fund&&'shares_avail'in r&&availBefore!=null)
      co.shares=Math.max(0,(co.shares||0)+(co.shares_avail-availBefore));
  }
  if(r.owner_id&&r.owner_cash!=null){const owner=getUser(r.owner_id);if(owner)owner.cash=r.owner_cash;}
  // Real backing: minting/redeeming JXI actually buys/sells a basket of its
  // constituents server-side (see rpc_trade_buy/sell's is_index_fund branch)
  // -- apply those price moves immediately instead of waiting for the next
  // poll, so the trader sees the market they just moved right away.
  if(r.constituents)r.constituents.forEach(cu2=>{const c2=getCo(cu2.ticker);if(c2){c2.price=cu2.price;c2.shares_avail=cu2.shares_avail;c2.price_history=cu2.price_history;}});
  if(r.trade)recordLocalTrade(r.trade);
  if(u)snapshotNW(u.id);
  checkPriceAlerts();
  checkCircuitBreakers();
  pushBalances();
  snapshotJXI();
  pushTradeToSheets(r.trade);
}
async function placeBuy(ticker,qty){
  if(!requireOpen(ticker))return;const u=cu(),co=getCo(ticker);if(!u||!co)return;
  if(!canAccessTicker(ticker,u.id))return toast('This share class is restricted — you are not on the whitelist.');
  if(u.role==='company'&&co.owner_id===u.id)return toast("You can't buy your own company's stock — use Buyback instead.");
  if(indexHasNoBasket(co))return toast(emptyIndexMsg(co));
  qty=wholeQty(qty);if(!qty)return toast('Enter a whole number of shares');
  // JXI mints on demand -- shares_avail tracks units outstanding for it (see
  // the is_index_fund branch server-side), not a real liquidity cap, so this
  // fast local check doesn't apply. The server enforces the real limits
  // (funds, session status, halts) either way.
  if(!co.is_index_fund&&co.shares_avail<qty)return toast('Only '+co.shares_avail+' shares available');
  // Before the rate limiter, so a refused order does not also burn a cooldown
  // -- same reasoning as the comment just below.
  const headroom=positionHeadroom(co,u);
  if(headroom!=null&&qty>headroom)return toast(positionCapMsg(co,u));
  // Counted LAST, after every local check has passed. It used to run first,
  // which meant a rejected order -- a typo'd quantity, a restricted ticker --
  // still burned a slot and its 0.8s cooldown, so correcting the typo was met
  // with "wait a moment between orders" for something that never happened.
  if(!checkRateLimit(u.id))return;
  let r;
  try{r=await sb.rpc('rpc_trade_buy',{p_ticker:ticker,p_qty:qty});}
  catch(e){return toast(rpcErrorMessage(e));}
  const oldPrice=r.old_price;
  applyTradeResult(ticker,r);
  const slippage=Math.round((r.price-oldPrice)*100)/100;
  const slipMsg=Math.abs(slippage)>0.01?' (slippage: '+(slippage>0?'+':'')+fmt(slippage)+')':'';
  toast('Bought '+qty+' × '+ticker+' @ '+fmt(r.price)+slipMsg);if(UI.companyPage)render();else openPanel(ticker);
}
async function placeSell(ticker,qty){
  if(!requireOpen(ticker))return;const u=cu(),co=getCo(ticker);if(!u||!co)return;
  qty=wholeQty(qty);if(!qty)return toast('Enter a whole number of shares');
  const held=(holdings(u)[ticker])||0;if(held<qty)return toast('You only hold '+held+' shares');
  if(!checkRateLimit(u.id))return;
  let r;
  try{r=await sb.rpc('rpc_trade_sell',{p_ticker:ticker,p_qty:qty});}
  catch(e){return toast(rpcErrorMessage(e));}
  const oldPrice=r.old_price;
  applyTradeResult(ticker,r);
  const slippageSell=Math.round((oldPrice-r.price)*100)/100;
  const slipMsgSell=Math.abs(slippageSell)>0.01?' (slippage: '+(slippageSell>0?'+':'')+fmt(slippageSell)+')':'';
  toast('Sold '+qty+' × '+ticker+' @ '+fmt(r.price)+slipMsgSell);if(UI.companyPage)render();else openPanel(ticker);
}
async function placeShort(ticker,qty){
  if(!requireOpen(ticker))return;const u=cu(),co=getCo(ticker);if(!u||!co)return;
  if(!canAccessTicker(ticker,u.id))return toast('This share class is restricted — you are not on the whitelist.');
  if(indexHasNoBasket(co))return toast(emptyIndexMsg(co));
  qty=wholeQty(qty);if(!qty)return toast('Enter a whole number of shares');
  const canBorrow=borrowable(co);
  if(canBorrow!=null&&qty>canBorrow)return toast(borrowMsg(co));
  const coll=Math.round(co.price*qty*1.5*100)/100;
  if(u.cash<coll)return toast('Need '+fmt(coll)+' collateral');
  if(!checkRateLimit(u.id))return;
  let r;
  try{r=await sb.rpc('rpc_trade_short',{p_ticker:ticker,p_qty:qty});}
  catch(e){return toast(rpcErrorMessage(e));}
  applyTradeResult(ticker,r);
  toast('Shorted '+qty+' × '+ticker+' @ '+fmt(r.trade.price));if(UI.companyPage)render();else openPanel(ticker);
}
async function coverShort(ticker,qty){
  if(!requireOpen(ticker))return;const u=cu(),co=getCo(ticker);if(!u||!co)return;
  qty=wholeQty(qty);if(!qty)return toast('Enter a whole number of shares');
  const short=(shorts(u))[ticker];if(!short||short.qty<qty)return toast('You only have '+(short?.qty||0)+' shorted');
  if(!checkRateLimit(u.id))return;
  let r;
  try{r=await sb.rpc('rpc_trade_cover_short',{p_ticker:ticker,p_qty:qty});}
  catch(e){return toast(rpcErrorMessage(e));}
  applyTradeResult(ticker,r);
  toast('Covered '+qty+' × '+ticker+' | P&L: '+(r.pnl>=0?'+':'')+fmt(r.pnl));if(UI.companyPage)render();else openPanel(ticker);
}
async function toggleWatch(ticker){
  const u=cu();if(!u)return;
  const wasWatched=watchlist(u).includes(ticker);
  // Said after the server answers, from what it answered. It used to announce
  // "added" before the call and return silently if the call failed, so the
  // star stayed empty under a toast saying it had worked.
  let r;
  try{r=await sb.rpc('rpc_toggle_watchlist',{p_ticker:ticker});}
  catch(e){return toast('Could not update your watchlist — '+rpcErrorMessage(e));}
  if(r&&Array.isArray(r.watchlist))u.watchlist=r.watchlist;
  const nowWatched=watchlist(u).includes(ticker);
  toast(nowWatched===wasWatched?ticker+(nowWatched?' is on':' is not on')+' your watchlist'
    :nowWatched?ticker+' added to watchlist':ticker+' removed from watchlist');
  render();
}

// ═══════════════════════════════════════════════
// FUNDS
// ═══════════════════════════════════════════════
const fundUnits=u=>u.fund_units||{};
const MAX_FUND_FEE_PCT=25;
// The most a company may offer above the market to tempt shareholders into a
// buyback. Mirrors the cap rpc_buyback enforces; the server also refuses any
// premium that would put the bid above the session price band's ceiling, which
// is usually the tighter of the two.
const MAX_TENDER_PREMIUM_PCT=50;
const getFund=id=>DB.funds.find(f=>f.id===id);
const canManageFund=f=>{const u=cu();return !!u&&(u.id===f.manager_id||isChairman(u));};
const fundShortPnl=f=>Object.entries(fundShorts(f)).reduce((s,[t,pos])=>{const c=getCo(t);if(!c)return s;return s+Math.round((pos.avgPrice-c.price)*pos.qty*100)/100;},0);
// Same gap as the student-side sPnl()/nw() split (see shortCollateral()
// above) -- a fund's locked short collateral is deducted from f.cash the
// moment a position opens, but fundShortPnl() alone only captures P&L,
// not the collateral itself. Kept separate from fundShortPnl() for the
// same reason: it's shown standalone as the fund's own "Short P&L" stat
// elsewhere (app.js's fund detail page).
const fundShortCollateral=f=>Object.entries(fundShorts(f)).reduce((s,[,pos])=>s+(pos.collateral||0),0);
// NAV per unit is just the fund's total assets split across its units --
// see fundAUM(), which is where that total is computed, once.
// Floored at zero, exactly as jex_fund_nav() now is.
//
// A short contributes qty * (2.5*entry - price) to the AUM above, so it turns
// negative once the stock passes 2.5x the entry, and past that the whole NAV
// can go negative. A unit is a share of a fund, not a liability: the most a
// depositor can lose is what they put in.
//
// Without this the two halves disagree about what a unit is worth, which is
// the one thing that must never happen -- fundValue() feeds nw() and the
// leaderboard, rpc_snapshot_nw feeds the graded history, and rpc_fund_withdraw
// decides what the depositor is actually paid. A negative NAV here also made
// the funds page quote a unit at less than nothing.
function currentFundNav(f){
  const totalValue=fundAUM(f);
  return f.units_outstanding>0?Math.max(0,Math.round((totalValue/f.units_outstanding)*10000)/10000):10;
}

async function createFund(name,feePct){
  const u=cu();if(!u||u.role!=='company')return toast('Only company accounts can create a fund');
  if(!name||name.trim().length<3)return toast('Enter a fund name (at least 3 characters)');
  feePct=parseFloat(feePct);
  if(isNaN(feePct)||feePct<0||feePct>MAX_FUND_FEE_PCT)return toast('Performance fee must be between 0 and '+MAX_FUND_FEE_PCT+'%');
  // Runs server-side (rpc_create_fund), which always initializes
  // cash/units_outstanding/holdings/shorts to zero/empty itself -- a raw
  // POST here used to let anyone create a fund with an arbitrary
  // fabricated starting cash balance, then spend it on real shares via
  // the legitimate rpc_fund_buy, crediting real money to a real company
  // owner out of nothing.
  let rec;
  try{rec=await sb.rpc('rpc_create_fund',{p_name:name.trim(),p_fee_pct:feePct});}
  catch(e){return toast(rpcErrorMessage(e));}
  DB.funds.push(rec);
  afterServerEvent();
  toast('Fund launched');UI.fundPage=rec.id;render();
}
async function closeFund(fundId){
  const f=getFund(fundId);if(!f)return;
  if(!canManageFund(f))return toast('Only this fund\'s manager or the Chairman can close it');
  if(f.status!=='active')return;
  // Runs server-side (rpc_close_fund), re-checking the same
  // manager-or-Chairman rule above -- it was client-side only.
  try{await sb.rpc('rpc_close_fund',{p_fund_id:fundId});}
  catch(e){return toast(rpcErrorMessage(e));}
  f.status='closed';
  toast('Fund closed to new deposits — existing depositors can still withdraw');render();
}
// Fund deposit/withdraw run server-side (rpc_fund_deposit/rpc_fund_withdraw)
// -- same client-trusted-write gap as everything else in this pass, just on
// the depositor's own cash/fund_units and the fund's cash/units_outstanding.
async function depositToFund(fundId,amount){
  const u=cu();if(!u)return;
  const f=getFund(fundId);if(!f)return toast('Fund not found');
  if(f.status!=='active')return toast('This fund is closed to new deposits');
  amount=parseFloat(amount);
  if(isNaN(amount)||amount<=0)return toast('Enter a valid amount');
  if(u.cash<amount)return toast('Insufficient funds');
  // Refused server-side too. Said here as well so the depositor finds out
  // before the round trip, and in the same words. A fund whose shorts have
  // lost more than it holds has units worth nothing, and there is no honest
  // price to mint new ones at -- rpc_fund_deposit used to divide by a negative
  // NAV and hand out NEGATIVE units.
  if(currentFundNav(f)<=0)return toast(f.name+' has lost more than it holds, so a unit is worth nothing right now and there is no price to buy in at. The manager has to cover its shorts or sell holdings first.');
  if(!checkRateLimit(u.id,'fund transactions'))return;
  let r;
  try{r=await sb.rpc('rpc_fund_deposit',{p_fund_id:fundId,p_amount:amount});}
  catch(e){return toast(rpcErrorMessage(e));}
  u.cash=r.cash;u.fund_units=r.fund_units;
  f.cash=r.fund_cash;f.units_outstanding=r.units_outstanding;
  afterServerEvent();
  toast('Deposited '+fmt(amount)+' into '+f.name);render();
}
async function withdrawFromFund(fundId,unitsStr){
  const u=cu();if(!u)return;
  const f=getFund(fundId);if(!f)return toast('Fund not found');
  const position=fundUnits(u)[fundId];
  const held=position?position.units:0;
  const units=parseFloat(unitsStr);
  if(isNaN(units)||units<=0)return toast('Enter a valid number of units');
  if(units>held+0.0001)return toast('You only hold '+held+' units');
  // A fund that has lost more than it holds pays nothing on the way out. The
  // withdrawal still works -- being able to leave is the point, and it used to
  // CHARGE the depositor to go, or fail on the cash constraint and trap them
  // -- but burning units for $0.00 without being told would look like a bug.
  if(currentFundNav(f)<=0&&!confirm(f.name+' has lost more than it holds, so its units are currently worth nothing.\n\nWithdrawing '+units+' unit'+(units===1?'':'s')+' will pay you $0.00 and close that part of your position. You will not be charged anything.\n\nWithdraw anyway?'))return;
  if(!checkRateLimit(u.id,'fund transactions'))return;
  let r;
  try{r=await sb.rpc('rpc_fund_withdraw',{p_fund_id:fundId,p_units:units});}
  catch(e){return toast(rpcErrorMessage(e));}
  u.cash=r.cash;u.fund_units=r.fund_units;
  f.cash=r.fund_cash;f.units_outstanding=r.units_outstanding;
  if(r.fee>0&&r.manager_id){const manager=getUser(r.manager_id);if(manager)manager.cash=r.manager_cash;}
  afterServerEvent();
  toast('Withdrew '+fmt(r.net)+' from '+f.name+(r.fee?' (after '+fmt(r.fee)+' performance fee)':''));render();
}
// Fund manager trades are executed server-side (rpc_fund_buy/sell -- see
// fund_trade_engine_migration.sql), the same hardening already applied to
// direct student trades (rpc_trade_*): the client can no longer PATCH
// jex_funds/jex_companies directly to fabricate a fund's cash or holdings.
// The checks below are fast local feedback only; the RPC re-derives and
// re-checks everything and is the only thing that actually writes.
function applyFundTradeResult(fundId,ticker,r){
  const f=getFund(fundId),co=getCo(ticker);
  if(f){f.cash=r.cash;f.holdings=r.holdings;}
  if(co){
    const availBefore=co.shares_avail;
    co.price=r.price;if('shares_avail'in r)co.shares_avail=r.shares_avail;co.price_history=r.price_history;
    // An index row mints on a buy and burns on a sell, so the server moves
    // BOTH counts by the same amount:
    //
    //   shares = v_co.shares + p_qty, shares_avail = v_co.shares_avail + p_qty
    //
    // and reports only shares_avail back. Left alone, co.shares keeps its
    // pre-trade value: sharesBar() then prints a stale "units outstanding" for
    // the instrument just traded, and locally shares_avail creeps above
    // shares, which is the one relationship the schema's own check constraint
    // forbids.
    //
    // The delta comes from shares_avail rather than the quantity because that
    // is exactly what the server applied, and this function is never told the
    // quantity. Short and cover change neither count and return no
    // shares_avail, so they fall through untouched.
    if(co.is_index_fund&&'shares_avail'in r&&availBefore!=null)
      co.shares=Math.max(0,(co.shares||0)+(co.shares_avail-availBefore));
  }
  if(r.owner_id&&r.owner_cash!=null){const owner=getUser(r.owner_id);if(owner)owner.cash=r.owner_cash;}
  // Real backing: a fund minting/redeeming JXI actually buys/sells a
  // basket of its constituents server-side too (see rpc_fund_buy/sell's
  // is_index_fund branch) -- apply those price moves immediately, same as
  // applyTradeResult() already does for a direct student trade.
  if(r.constituents)r.constituents.forEach(cu2=>{const c2=getCo(cu2.ticker);if(c2){c2.price=cu2.price;c2.shares_avail=cu2.shares_avail;c2.price_history=cu2.price_history;}});
  if(r.trade)recordLocalTrade(r.trade);
  checkPriceAlerts();
  checkCircuitBreakers();
  pushBalances();
  snapshotJXI();
  pushTradeToSheets(r.trade);
}
async function fundBuy(fundId,ticker,qty){
  const f=getFund(fundId);const co=getCo(ticker);if(!f||!co)return;
  if(!requireOpen(ticker))return;
  const u=cu();if(!u||u.id!==f.manager_id)return toast('Only this fund\'s manager can trade on its behalf');
  if(f.status!=='active')return toast('This fund is closed');
  if(co.owner_id===f.manager_id)return toast('A fund cannot trade its own manager\'s company stock — conflict of interest');
  if(!canAccessTicker(ticker,f.manager_id))return toast('This share class is restricted — the fund manager is not on the whitelist.');
  if(indexHasNoBasket(co))return toast(emptyIndexMsg(co));
  qty=wholeQty(qty);if(!qty)return toast('Enter a whole number of shares');
  // JXI/classroom indexes mint units on demand rather than trading against
  // a fixed float, so shares_avail isn't a real liquidity cap for them --
  // same bypass placeBuy() already applies for a direct student purchase
  // (app.js:3301).
  if(!co.is_index_fund&&co.shares_avail<qty)return toast('Only '+co.shares_avail+' shares available');
  let r;
  try{r=await sb.rpc('rpc_fund_buy',{p_fund_id:fundId,p_ticker:ticker,p_qty:qty});}
  catch(e){return toast(rpcErrorMessage(e));}
  applyFundTradeResult(fundId,ticker,r);
  toast('Fund bought '+qty+' × '+ticker+' @ '+fmt(r.price));render();
}
async function fundSell(fundId,ticker,qty){
  const f=getFund(fundId);const co=getCo(ticker);if(!f||!co)return;
  if(!requireOpen(ticker))return;
  const u=cu();if(!u||u.id!==f.manager_id)return toast('Only this fund\'s manager can trade on its behalf');
  // A closed fund may still sell and cover: that is how it winds down
  // (fund_close_trap.sql). Refusing here trapped its investors' money.
  if(f.status!=='active'&&f.status!=='closed')return toast('This fund is closed');
  qty=wholeQty(qty);if(!qty)return toast('Enter a whole number of shares');
  const held=(f.holdings||{})[ticker]||0;if(held<qty)return toast('Fund only holds '+held+' shares');
  let r;
  try{r=await sb.rpc('rpc_fund_sell',{p_fund_id:fundId,p_ticker:ticker,p_qty:qty});}
  catch(e){return toast(rpcErrorMessage(e));}
  applyFundTradeResult(fundId,ticker,r);
  toast('Fund sold '+qty+' × '+ticker+' @ '+fmt(r.price));render();
}
const fundShorts=f=>f.shorts||{};
function applyFundShortResult(fundId,ticker,r){
  const f=getFund(fundId),co=getCo(ticker);
  if(f){f.cash=r.cash;f.shorts=r.shorts;}
  if(co){co.price=r.price;co.price_history=r.price_history;}
  if(r.trade)recordLocalTrade(r.trade);
  checkPriceAlerts();
  checkCircuitBreakers();
  pushBalances();
  snapshotJXI();
  pushTradeToSheets(r.trade);
}
async function fundShort(fundId,ticker,qty){
  const f=getFund(fundId);const co=getCo(ticker);if(!f||!co)return;
  if(!requireOpen(ticker))return;
  const u=cu();if(!u||u.id!==f.manager_id)return toast('Only this fund\'s manager can trade on its behalf');
  if(f.status!=='active')return toast('This fund is closed');
  if(co.owner_id===f.manager_id)return toast('A fund cannot trade its own manager\'s company stock — conflict of interest');
  if(!canAccessTicker(ticker,f.manager_id))return toast('This share class is restricted — the fund manager is not on the whitelist.');
  if(indexHasNoBasket(co))return toast(emptyIndexMsg(co));
  qty=wholeQty(qty);if(!qty)return toast('Enter a whole number of shares');
  const canBorrow=borrowable(co);
  if(canBorrow!=null&&qty>canBorrow)return toast(borrowMsg(co));
  const coll=Math.round(co.price*qty*1.5*100)/100;
  if(f.cash<coll)return toast('Fund needs '+fmt(coll)+' collateral');
  let r;
  try{r=await sb.rpc('rpc_fund_short',{p_fund_id:fundId,p_ticker:ticker,p_qty:qty});}
  catch(e){return toast(rpcErrorMessage(e));}
  applyFundShortResult(fundId,ticker,r);
  toast('Fund shorted '+qty+' × '+ticker+' @ '+fmt(r.trade.price));render();
}
async function fundCoverShort(fundId,ticker,qty){
  const f=getFund(fundId);const co=getCo(ticker);if(!f||!co)return;
  if(!requireOpen(ticker))return;
  const u=cu();if(!u||u.id!==f.manager_id)return toast('Only this fund\'s manager can trade on its behalf');
  // A closed fund may still sell and cover: that is how it winds down
  // (fund_close_trap.sql). Refusing here trapped its investors' money.
  if(f.status!=='active'&&f.status!=='closed')return toast('This fund is closed');
  qty=wholeQty(qty);if(!qty)return toast('Enter a whole number of shares');
  const short=fundShorts(f)[ticker];if(!short||short.qty<qty)return toast('Fund only has '+(short?.qty||0)+' shorted');
  let r;
  try{r=await sb.rpc('rpc_fund_cover_short',{p_fund_id:fundId,p_ticker:ticker,p_qty:qty});}
  catch(e){return toast(rpcErrorMessage(e));}
  applyFundShortResult(fundId,ticker,r);
  toast('Fund covered '+qty+' × '+ticker+' | P&L: '+(r.pnl>=0?'+':'')+fmt(r.pnl));render();
}
async function postFinancials(ticker,period,revenue,profit,summary){
  const co=getCo(ticker);if(!co)return;
  const u=cu();if(!u||u.id!==co.owner_id)return toast('Only the company owner can post financials');
  if(!period||!period.trim())return toast('Enter a period, e.g. Q1 2026');
  revenue=parseFloat(revenue);profit=parseFloat(profit);
  if(isNaN(revenue)||revenue<0)return toast('Enter a valid revenue amount');
  if(isNaN(profit))return toast('Enter a valid profit amount (can be negative for a loss)');
  if(!summary||summary.trim().length<10)return toast('Add a short summary (at least 10 characters)');
  // Runs server-side (rpc_post_financials), re-checking the same
  // owner-only rule above -- it was client-side only.
  let r;
  try{r=await sb.rpc('rpc_post_financials',{p_ticker:ticker,p_period:period.trim(),p_revenue:revenue,p_profit:profit,p_summary:summary.trim()});}
  catch(e){return toast(rpcErrorMessage(e));}
  co.financials=r.financials;
  afterServerEvent();
  clearDraft('fin-summary');toast('Financial report posted');render();
}
async function updateFundingGoal(ticker,goal,useOfFunds){
  const co=getCo(ticker);if(!co)return;
  if(!canManageCompany(co))return toast('Only this company\'s owner or founders can update the funding goal');
  let g=null;
  if(goal!==''&&goal!=null){
    g=parseFloat(goal);
    if(isNaN(g)||g<0)return toast('Funding goal must be a positive number');
    g=Math.round(g*100)/100;
  }
  const uof=(useOfFunds||'').trim().slice(0,1000)||null;
  // Runs server-side (rpc_update_funding_goal), re-checking the same
  // owner-or-founder rule above -- it was client-side only.
  try{await sb.rpc('rpc_update_funding_goal',{p_ticker:ticker,p_goal:g,p_use_of_funds:uof});}
  catch(e){return toast(rpcErrorMessage(e));}
  co.funding_goal=g;co.use_of_funds=uof;
  clearDraft('fund-use');toast('Funding goal updated');render();
}
// Buybacks are executed server-side (rpc_buyback) -- besides closing the
// same client-trusted-write gap as every other rpc_* here, the RPC also
// adds the ownership/founder check this function never actually had: any
// authenticated caller could previously invoke doBuyback() for ANY ticker
// and spend their own cash to shrink a company they have no relationship
// to's share count.
async function doBuyback(ticker,qty,premiumPct){
  if(!requireOpen(ticker))return;const u=cu(),co=getCo(ticker);if(!u||!co)return;
  qty=wholeQty(qty);if(!qty)return toast('Enter a whole number of shares');
  // Capped at the whole issued count, not at what is in circulation. The
  // cascade starts with the company's own UNSOLD float -- shares it never
  // sold and already owns -- so a company holding most of its float can
  // legitimately retire more than is circulating. The old cap made the
  // cheapest rung of the cascade unreachable.
  if(qty>co.shares)return toast('Only '+co.shares.toLocaleString()+' shares have been issued');
  const prem=premiumPct===''||premiumPct==null?0:parseFloat(premiumPct);
  if(isNaN(prem)||prem<0||prem>MAX_TENDER_PREMIUM_PCT)
    return toast('Tender premium must be between 0 and '+MAX_TENDER_PREMIUM_PCT+'%');
  if(!checkRateLimit(u.id,'buybacks'))return;
  let r;
  try{r=await sb.rpc('rpc_buyback',{p_ticker:ticker,p_qty:qty,p_premium_pct:prem});}
  catch(e){return toast(rpcErrorMessage(e));}
  // The COMPANY funds a buyback, not whoever clicked -- this used to write
  // the returned balance onto cu(), which is only the same account when the
  // owner does it. A founder (the RPC admits accepted company members) saw
  // their own balance overwritten with the company's. Applied by the id the
  // RPC reports paying, same as rpc_pay_dividend/rpc_fund_buy.
  const payer=getUser(r.owner_id||co.owner_id);
  if(payer)payer.cash=r.owner_cash!=null?r.owner_cash:r.cash;
  co.price=r.price;co.shares=r.shares;co.price_history=r.price_history;
  if(r.shares_avail!=null)co.shares_avail=r.shares_avail;
  if(r.buyback)upsertById(DB.buybacks,r.buyback);
  // Sellers were paid out of the company's cash and lost the shares, so their
  // rows are stale in this session until the next poll. Refreshed the same way
  // a dividend refreshes the people it paid.
  if(r.fills&&r.fills.length)
    await refreshDividendPayoutBalances(r.fills.filter(f=>f.user_id).map(f=>({userId:f.user_id})));
  if(r.tender)upsertById(DB.limitOrders,r.tender);
  // Three rungs, so the message has to say which one actually happened --
  // "bought back 100 shares" would be a lie when 100 of the company's own
  // unsold shares were simply cancelled and nobody was paid a cent.
  const bits=[];
  if(r.cancelled_from_float>0)
    bits.push('cancelled '+r.cancelled_from_float+' unsold share'+(r.cancelled_from_float===1?'':'s')+' (no cost)');
  if(r.bought_from_sellers>0)
    bits.push('bought '+r.bought_from_sellers+' from sellers for '+fmt(r.spent));
  if(r.tender)
    bits.push('offering '+r.tender.qty+' at '+fmt(r.tender.limit_price)+' — the offer is on the book until someone takes it or you cancel it');
  else if(r.still_wanted>0)
    bits.push(r.still_wanted+' left over — nobody is selling, so set a premium to make an offer');
  toast(co.ticker+': '+(bits.length?bits.join('; '):'nothing to do'));
  render();
}
// Dividend payout itself runs server-side (rpc_pay_dividend) -- the RPC
// re-derives the shareholder list and total, and now enforces the
// Treasurer-approval-above-threshold rule itself too (previously that was
// only a client-side confirm() gate; a company owner could call
// issueDividend(...,preApproved=true) directly and skip Treasurer review
// for any payout size). Everything below the RPC call is just fast local
// preview/confirm UX, not the security boundary.
// The index-fund half of a dividend, mirroring rpc_pay_dividend.
//
// A dividend does not stop at the people holding the stock directly. JXI and
// every classroom index hold real shares of their constituents (fund_holdings
// is the basket pool), and the RPC pays that slice through to whoever holds
// units of the fund:
//
//   fund_payout = fund_shares * per_share * (eligible_units / total_units)
//
// where eligible_units counts only approved students, exactly like the direct
// loop -- so units held by anyone else are simply not paid, and the company is
// not charged for them.
//
// The client preview left this out entirely. Three things read that preview
// before the RPC is ever called: "No shareholders yet", "Insufficient funds",
// and whether the total crosses the Treasurer approval threshold. All three
// were working from a number smaller than the one the server would compute, so
// a dividend could look payable here and be refused there.
// What the student-run funds are owed, mirroring rpc_pay_dividend's jex_funds
// loop exactly: base-equivalent shares (so a class counts at its ratio), one
// rounding per fund, paid into the fund's cash where its NAV picks it up.
function fundDividendCut(tickers,perShare){
  let total=0;
  for(const f of DB.funds||[]){
    const h=f.holdings||{};
    const shares=tickers.reduce((n,t)=>n+(Number(h[t])||0)*classRatio(t),0);
    if(shares>0)total+=Math.round(shares*perShare*100)/100;
  }
  return Math.round(total*100)/100;
}
function dividendPassThrough(ticker,perShare){
  // Every ticker of the company, weighted by claim -- not just the parent.
  //
  // computeIndex() counts each listed ticker as its own constituent, base class
  // and share classes alike (only a RESTRICTED class is excluded), so an index
  // fund can and does hold ACME.B. This looked at p_ticker alone, and so did
  // the server: the fund's class shares were passed over entirely, so its
  // unit-holders were under-paid and the company under-charged by the same
  // amount. A ratio makes it bigger -- a ratio-5 class was five times the claim
  // being skipped.
  const tickers=getCompanyTickers(ticker);
  let total=0;const cuts=[];
  for(const f of DB.companies||[]){
    if(!f.is_index_fund)continue;
    const fh=f.fund_holdings||{};
    const fundShares=tickers.reduce((n,t)=>n+(Number(fh[t])||0)*classRatio(t),0);
    if(!(fundShares>0))continue;
    const totalUnits=Number(f.shares||0);
    let eligible=0;
    for(const u of DB.users||[]){
      if(u.role!=='student'||u.status!=='approved')continue;
      eligible+=Number((u.holdings&&u.holdings[f.ticker])||0);
    }
    if(!(totalUnits>0)||!(eligible>0))continue;
    const payout=Math.round(fundShares*perShare*(eligible/totalUnits)*100)/100;
    if(payout>0){total+=payout;cuts.push({ticker:f.ticker,shares:fundShares,payout});}
  }
  return{total:Math.round(total*100)/100,cuts};
}
// What the dividend costs the company, the way rpc_pay_dividend charges it:
// approved students by base-equivalent shares (conversion ratio applied),
// rounded once per holder, plus the index pass-through and the student-run
// funds' cut. The live preview used divTotal(), which counted company accounts
// (never paid), ignored the ratio and missed funds -- $120 shown, $160 charged.
function dividendDirectTotal(students,allT,perShare){
  return students.reduce((s,u)=>{
    if(!allT.some(t=>(u.holdings&&u.holdings[t]||0)>0))return s;
    return s+Math.round(baseEquivalent(u,allT)*perShare*100)/100;
  },0);
}
function dividendCost(ticker,perShare,students){
  const allT=getCompanyTickers(ticker);
  const direct=dividendDirectTotal(students,allT,perShare);
  const pass=dividendPassThrough(ticker,perShare);
  const fundCut=fundDividendCut(allT,perShare);
  return Math.round((direct+pass.total+fundCut)*100)/100;
}
async function issueDividend(ticker,perShare,note){
  // The company account pays, not whoever clicked: a co-founder's own cash
  // is not the company's.
  const co=getCo(ticker),owner=co&&(getUser(co.owner_id)||cu());if(!co||!owner)return;
  perShare=Math.round(parseFloat(perShare)*100)/100;
  if(isNaN(perShare)||perShare<=0)return toast('Enter a valid per-share amount');
  if(!note||note.trim().length<5)return toast('Please add a note');
  // Fetch all students fresh from Supabase so founder-allocated holdings are current
  const freshStudents=await sb.get('jex_users','role=eq.student&status=eq.approved&select='+JEX_USERS_SAFE_SELECT);
  freshStudents.forEach(fs=>{const local=getUser(fs.id);if(local)Object.assign(local,fs);else DB.users.push(fs);});
  const allT=getCompanyTickers(ticker);
  const sh=freshStudents.filter(s=>allT.some(t=>(s.holdings&&s.holdings[t]||0)>0));
  // Rounded ONCE per holder, on their total across every class -- the same way
  // rpc_pay_dividend does it. Rounding per ticker and then summing gave a
  // different answer by a few cents for a multi-class company, and the number
  // this produces is compared against the Treasurer threshold.
  //
  // And weighted by each class's conversion ratio, which the server does too --
  // rpc_pay_dividend multiplies by coalesce(sc.conversion_ratio, 1) in both its
  // shareholder loop and its index-fund loop. (This comment used to say the
  // server did NOT; that stopped being true when the ratio went in, and a
  // comment claiming the two halves disagree is worse than no comment, because
  // the next person reconciles them in the wrong direction.)
  //
  // A dividend is paid per unit of economic claim, and one ACME.B at ratio 5 IS
  // five ACME -- that is the whole meaning of the ratio. Paying it flat per
  // share is the exploit: list a class at a fifth of the parent and collect five
  // times the yield for the same claim. classRatio() answers 1 for the base
  // class and for every class without a ratio.
  const directTotal=dividendDirectTotal(sh,allT,perShare);
  // Shares the company's own stock held INSIDE an index fund pay out too --
  // rpc_pay_dividend passes them through to the fund's unit-holders. Leaving
  // them out of this preview understated the cost of every dividend paid by a
  // company the index holds, which is every listed company.
  const pass=dividendPassThrough(ticker,perShare);
  // Student-run funds hold real shares of this company, in DB.funds rather than
  // on a user row, and rpc_pay_dividend now pays them and charges the company
  // for them. Leaving them out here is not a cosmetic gap: the three decisions
  // immediately below -- "No shareholders yet", "Insufficient funds", and
  // whether the total crosses the Treasurer threshold -- are all made from this
  // number, so a preview that is short by the funds' share lets a dividend look
  // payable here and get refused there, which is the exact complaint the
  // comment above dividendPassThrough was written about.
  const fundCut=fundDividendCut(allT,perShare);
  const total=Math.round((directTotal+pass.total+fundCut)*100)/100;
  // The server refuses on its own total, after both loops. A company whose
  // shares are held only through the index has no direct shareholders and used
  // to be refused right here, even though the server would have paid it.
  if(total<=0)return toast('No shareholders yet');
  if(owner.cash<total)return toast('Insufficient funds (need '+fmt(total)+')');
  const divApprovalThreshold=DB.session.dividend_approval_threshold||1000;
  if(total>=divApprovalThreshold){
    const treasurer=DB.users.find(u=>u.role==='treasurer');
    if(treasurer){
      if(!confirm('This dividend total ('+fmt(total)+') requires Treasurer approval. Submit for approval?'))return;
      // Runs server-side (rpc_request_dividend_approval), which derives the
      // requester and RECOMPUTES the total. That total is what the
      // Treasurer reads when deciding, and it used to be whatever the
      // requester posted -- a request could understate its own cost.
      //
      // It then understated it a second way, on its own: the recount counted
      // direct student holders only, at face value, while rpc_pay_dividend
      // pays three groups and applies each share class's conversion ratio.
      // Measured on a copy of production -- a $1.00 dividend with one 5:1
      // Class B holder and one student-run fund was presented to the
      // Treasurer as $90.00 and cost the company $210.00. The server now
      // totals it the same way it pays it, so this client's own figure (the
      // toast and the notification below, directTotal + pass.total + fundCut)
      // and the stored one finally agree.
      let req;
      try{req=await sb.rpc('rpc_request_dividend_approval',{p_ticker:ticker,p_per_share:perShare,
        p_note:note.trim()});}
      catch(e){return toast(rpcErrorMessage(e));}
      DB.divApprovals.push(req);
      afterServerEvent();
      toast('Dividend submitted for Treasurer approval ('+fmt(total)+' exceeds '+fmt(divApprovalThreshold)+' threshold)');
      UI.companyTab='dividends';render();return;
    }
    // No Treasurer appointed. Execution used to fall straight through to the
    // payment, which then failed at the server with a message about needing
    // approval -- the control was real, but the reason it could not be
    // satisfied was not explained anywhere.
    //
    // rpc_pay_dividend enforces this itself:
    //
    //     if p_approval_id is null and v_total >= v_threshold then raise ...
    //
    // so there is no version of this that pays. Saying so here, with the way
    // out, beats sending the student to a server error that does not mention
    // the missing role.
    return toast('This dividend ('+fmt(total)+') is over the '+fmt(divApprovalThreshold)
      +' approval threshold and needs a Treasurer to approve it — but no Treasurer has been appointed yet. '
      +'Ask an admin to appoint one, or pay a smaller amount per share.');
  }
  if(!confirm('Pay '+fmt(perShare)+'/share to '+sh.length+' shareholder'+(sh.length!==1?'s':'')+' ('+sh.map(s=>s.name+': '+fmt(baseEquivalent(s,allT)*perShare)).join(', ')+')? Total: '+fmt(total)))return;
  // After the confirm(), so cancelling costs nothing. rpc_pay_dividend is the
  // single heaviest call in the app -- it locks the company and then every
  // shareholder row -- so a double-click here is the most expensive one a
  // student can produce.
  if(!checkRateLimit(owner.id,'payouts'))return;
  let r;
  try{r=await sb.rpc('rpc_pay_dividend',{p_ticker:ticker,p_per_share:perShare,p_note:note.trim()});}
  catch(e){return toast(rpcErrorMessage(e));}
  if(r.owner_id){const o=getUser(r.owner_id);if(o)o.cash=r.owner_cash;}
  // Real backing: if JXI holds shares of this ticker, its cut was passed
  // through to every JXI unit-holder server-side too (see
  // rpc_pay_dividend's jxi_pass_through) -- refresh their balances the same
  // way as the direct shareholders' so this session sees it immediately.
  const jxiPayouts=(r.jxi_pass_through||[]).flatMap(f=>f.payouts);
  await refreshDividendPayoutBalances([...(r.payouts||[]),...jxiPayouts]);
  if(r.dividend_id)upsertById(DB.dividends,{id:r.dividend_id,ticker,company_name:co.name,per_share:perShare,total:r.total,note:note.trim(),payouts:r.payouts,jxi_pass_through:r.jxi_pass_through||[],ts:ts()});
  // The ex-dividend drop. rpc_pay_dividend lowers each price by the dividend,
  // because that is what happens on the ex-date in a real market and it is the
  // reason a dividend is not free money -- you trade a dollar of share price
  // for a dollar of cash.
  //
  // Which means a student is about to watch their portfolio fall by exactly
  // what they were just paid, and will reasonably conclude the app is broken.
  // So the holders' notice says both numbers -- the server writes it with the
  // payout (jex_ev_dividend). This is the one second in the whole course when
  // everyone is looking, and the sentence IS the lesson.
  applyExDividend(r);
  afterServerEvent();
  pushBalances();
  toast(co.name+' paid '+fmt(perShare)+'/share');UI.companyTab='dividends';render();
}
// Each holder's cash was already updated server-side (rpc_pay_dividend); this
// just re-syncs the client's local cache from the authoritative DB rather
// than re-deriving cash += payout locally (which could drift if the local
// copy was ever stale).
// The parent and every class drop on the ex-date, each by the dividend its own
// shares are entitled to -- so a class with a conversion ratio of 5 drops five
// times as far, because one of its shares was paid as five base shares. The
// server sends the new prices rather than the client re-deriving them, so the
// two can never disagree about a number this visible.
// Takes the whole rpc_pay_dividend result, because the price is only half of
// what moves. Returns true if anything was applied, so callers can tell whether
// the server is running the ex-dividend migration yet.
function applyExDividend(r){
  const newPrices=(r&&r.new_prices)||null;
  if(!newPrices)return false;
  const stamp=new Date().toISOString();
  for(const [t,p] of Object.entries(newPrices)){
    const c=getCo(t);
    if(!c||!(Number(p)>0))continue;
    c.price=Number(p);
    // Keep the chart honest: an unexplained step down invites "the app lost my
    // money" far more than a labelled one does.
    //
    // Stamped with a real timestamp, not the word "ex-dividend". computeIndex
    // builds one shared time axis out of every constituent's stamps, sorts it
    // as strings and walks each history with `h[j+1].t <= t`. Any non-date
    // sorts after every ISO date ('e' > '2'), so the label landed at the end of
    // the axis as a phantom final point and dragged every other constituent's
    // cursor to its end to meet it. The server writes an ISO stamp here; now
    // the local point matches it and the chart does not jump when the next
    // poll replaces one with the other.
    if(Array.isArray(c.price_history))c.price_history.push({p:Number(p),t:stamp});
  }
  // The price band and the day's percent change are both measured from
  // session_open_prices, and the server moved it by the same amount so a big
  // dividend cannot push a stock below its own band. Applying the price here
  // and leaving the reference stale would show every shareholder an invented
  // loss for the day, and wrong band limits on the trade ticket, until the
  // next poll -- the precise misreading this whole feature exists to prevent.
  if(r.session_open_prices)DB.session.session_open_prices=r.session_open_prices;
  return true;
}
async function refreshDividendPayoutBalances(payouts){
  if(!payouts||!payouts.length)return;
  try{
    const ids=payouts.map(p=>p.userId).join(',');
    const fresh=await sb.get('jex_users','id=in.('+ids+')&select='+JEX_USERS_SAFE_SELECT);
    fresh.forEach(fu=>{const local=getUser(fu.id);if(local)local.cash=fu.cash;});
  }catch(e){}
}
function submitIPOForm(){
  // Returned, not fired-and-forgotten: busy() awaits this to know when to
  // re-enable the button, and without the return it re-enables instantly.
  return submitIPO(get('ipo-name')?.value,get('ipo-ticker')?.value,get('ipo-price')?.value,get('ipo-shares')?.value,get('ipo-desc')?.value);
}
async function submitIPO(name,ticker,price,shares,desc){
  if(!name||!ticker||!price||!shares)return toast('Fill in all fields');
  if(!name.trim()||name.trim().length<2)return toast('Enter a valid company name');
  ticker=ticker.toUpperCase().replace(/[^A-Z]/g,'');
  if(!ticker||ticker.length<2)return toast('Ticker must be 2-4 letters');
  if(DB.companies.find(c=>c.ticker===ticker)||DB.ipoApps.find(a=>a.ticker===ticker&&a.status!=='rejected'&&a.status!=='withdrawn'))return toast('Ticker already exists or is pending');
  const p=parseFloat(price),s=parseInt(shares);
  if(isNaN(p)||p<=0)return toast('Enter a valid IPO price');
  if(isNaN(s)||s<=0)return toast('Enter a valid share count');
  // Runs server-side (rpc_submit_ipo), which derives user_id from the
  // caller -- the raw POST took it from the client, so anyone could file an
  // IPO application in another student's name.
  let app;
  try{app=await sb.rpc('rpc_submit_ipo',{p_name:name,p_ticker:ticker,p_price:p,p_shares:s,p_description:desc||''});}
  catch(e){return toast(rpcErrorMessage(e));}
  DB.ipoApps.push(app);
  try{await sb.rpc('rpc_set_own_app_status',{p_status:'pending'});}catch(e){}
  const self=cu();if(self)self.app_status='pending';
  clearDraft('ipo-desc');toast('✓ IPO application submitted! Awaiting Chairman approval.');
  UI.appTab='status';
  render();
}
async function reviewIPO(id,approve){
  const app=DB.ipoApps.find(a=>a.id===id);if(!app)return;
  // Runs server-side (rpc_review_ipo) -- this had NO auth check at all
  // before, not even client-side: any authenticated caller could create a
  // fully fabricated listed company (or silently reject someone else's
  // real application). The RPC requires Chairman/President and does the
  // same atomic pending-claim + ticker-uniqueness check the client used to
  // do unsafely, entirely inside the database.
  let r;
  try{r=await sb.rpc('rpc_review_ipo',{p_id:id,p_approve:!!approve});}
  catch(e){return toast(rpcErrorMessage(e));}
  app.status=approve?'approved':'rejected';
  if(r.approved){
    upsertById(DB.companies,r.company);
    const owner=getUser(r.user_id);if(owner)owner.app_status='approved';
    afterServerEvent();
    toast('✓ '+r.name+' ('+r.ticker+') is now listed on JEX!');
  } else {
    const owner=getUser(r.user_id);if(owner)owner.app_status='rejected';
    afterServerEvent();
    toast('IPO application rejected');
  }
  render();
}
async function submitDilution(ticker,newShares,reason){
  if(!newShares||parseInt(newShares)<=0)return toast('Enter valid share count');
  if(!reason||reason.trim().length<10)return toast('Reason too short');
  const co=getCo(ticker);if(!co)return;
  if(!canManageCompany(co))return toast('Only this company\'s owner or founders can request dilution for it');
  if(DB.dilApps.find(d=>d.ticker===ticker&&d.status==='pending'))return toast('Already pending');
  // The whole record is built server-side (rpc_request_dilution) -- it
  // re-derives the caller, the canManageCompany() authorization, the real
  // current_shares, and pct_increase. Posting a client-built row let anyone
  // insert fabricated applications and history into any company's dilution
  // log, with arbitrary share counts and percentages.
  let app;
  try{app=await sb.rpc('rpc_request_dilution',{p_ticker:ticker,p_new_shares:parseInt(newShares),p_reason:reason});}
  catch(e){return toast(rpcErrorMessage(e));}
  DB.dilApps.push(app);
  clearDraft('dil-reason-'+ticker);toast('Dilution application submitted');UI.companyTab='dilution';render();
}
// Dilution approval runs server-side (rpc_review_dilution): does its own
// atomic claim (SELECT ... FOR UPDATE, re-checks status='pending') and now
// requires the caller to actually be Chairman/President -- previously
// reviewDilution had no server-side authorization check at all, only the
// admin UI deciding who saw the approve/reject buttons.
async function reviewDilution(id,approve){
  const app=DB.dilApps.find(d=>d.id===id);if(!app)return;
  let r;
  try{r=await sb.rpc('rpc_review_dilution',{p_app_id:id,p_approve:!!approve});}
  catch(e){return toast(rpcErrorMessage(e));}
  app.status=approve?'approved':'rejected';
  if(r.approved){
    const co=getCo(app.ticker);
    if(co){
      co.shares=r.shares;co.shares_avail=r.shares_avail;co.price=r.price;co.price_history=r.price_history;
      // index_base_adjust matters as much as the price here, and only the
      // server writes it -- the client has no code that ever sets it.
      //
      // A dilution changes the price without changing what the company is
      // worth, and index_base_adjust is what tells the index that. Applying
      // the new price locally while leaving the old divisor in place makes
      // computeIndex() divide a halved price by an unhalved base, so the
      // index appears to crater by the dilution factor -- on the screen of
      // the admin who just approved it, and in everyone's net worth, until
      // the next 20s refresh happens to correct it.
      //
      // That is the exact failure the comment above computeIndex() records
      // as having cost real money once already, and syncIndexRows() now
      // spreads it further: the index row's price, its whole rebuilt
      // history, portfolio value and the leaderboard all read from it.
      if(r.index_base_adjust!=null)co.index_base_adjust=r.index_base_adjust;
      // session_open_prices is rescaled by the same factor server-side, and
      // drives bandLimits(), every daily % badge and the circuit-breaker
      // check. Left stale, the band quoted to students is measured against a
      // pre-dilution open, and the badges read the dilution step itself as a
      // crash -- which is precisely what the rescaling exists to prevent.
      if(r.session_open_prices)DB.session.session_open_prices=r.session_open_prices;
      else{
        // The RPC did not hand it back, so ask for it rather than carry a
        // stale divisor. One row, and a dilution is rare and admin-driven.
        try{
          const fresh=await sb.get('jex_companies','ticker=eq.'+encodeURIComponent(app.ticker));
          if(fresh&&fresh[0])Object.assign(co,fresh[0]);
        }catch(e){ reportClientError('dilution refresh failed: '+((e&&e.message)||String(e)),'','reviewDilution'); }
      }
    }
    toast(app.company_name+': +'+app.new_shares+' shares');
  } else {
    toast('Dilution rejected');
  }
  render();
}

async function removeUser(uid2){
  if(!isAdmin(cu()))return toast('Admin access required');
  const u=getUser(uid2);if(!u)return;
  if(u.role==='chairman'||u.role==='president'){
    if(cu().role!=='chairman')return toast('Only the Chairman can remove Chairman/President accounts');
    if(uid2===cu().id)return toast('You cannot remove your own account');
  }
  if(['secretary','treasurer','compliance_officer'].includes(u.role))return toast('Officer accounts cannot be removed');
  if(!confirm('Remove '+u.name+'? This cannot be undone.'))return;
  // Runs server-side (rpc_admin_remove_user), re-checking the same
  // officer-protection and Chairman-only rules above -- those were
  // client-side only before, so a raw DELETE on jex_users could remove ANY
  // account, including a Chairman's.
  try{await sb.rpc('rpc_admin_remove_user',{p_user_id:uid2});}
  catch(e){return toast(rpcErrorMessage(e));}
  DB.users=DB.users.filter(x=>x.id!==uid2);
  DB.dividends.forEach(d=>{d.payouts=(d.payouts||[]).filter(p=>p.userId!==uid2);});
  DB.retentionCandidates=(DB.retentionCandidates||[]).filter(x=>x.id!==uid2);
  toast(u.name+' removed');render();
}
async function removeCompany(uid2){
  if(!isAdmin(cu()))return toast('Admin access required');
  const u=getUser(uid2);if(!u)return;
  const listedCo=DB.companies.find(c=>c.owner_id===uid2);
  if(!confirm('Remove '+u.name+'?'+(listedCo?'\n\nListed stock '+listedCo.ticker+' will also be delisted.':'')+'\n\nThis cannot be undone.'))return;
  if(listedCo)await delistCompany(listedCo.ticker,true);
  // Same rpc_admin_remove_user as removeUser() above -- a company account's
  // role falls through its officer/chairman branches unaffected, matching
  // this function's original plain-admin-only check exactly.
  try{await sb.rpc('rpc_admin_remove_user',{p_user_id:uid2});}
  catch(e){return toast(rpcErrorMessage(e));}
  DB.users=DB.users.filter(x=>x.id!==uid2);
  DB.ipoApps=DB.ipoApps.filter(a=>a.user_id!==uid2);
  DB.dilApps=DB.dilApps.filter(d=>d.user_id!==uid2);
  DB.retentionCandidates=(DB.retentionCandidates||[]).filter(x=>x.id!==uid2);
  toast(u.name+' removed');render();
}
async function removeShareClass(ticker){
  if(!isAdmin(cu()))return toast('Admin access required');
  const meta=DB.shareClasses.find(c=>c.ticker===ticker);
  const co=DB.companies.find(c=>c.ticker===ticker);
  const isConversion=meta&&meta.ticker===meta.parent_ticker;
  const msg=isConversion
    ?'Remove Class '+meta.class+' classification from '+ticker+'? This strips the class metadata but keeps the stock listed and trading. This cannot be undone.'
    :'Remove share class '+ticker+' (Class '+(meta?.class||'?')+')? This will delist the stock and remove all class metadata. This cannot be undone.';
  if(!confirm(msg))return;
  // Runs server-side (rpc_admin_remove_share_class) -- deletes the class
  // metadata, and (if it's a new class rather than a conversion) the
  // trading entry, dilution applications, and news, plus any pending class
  // applications, all in one atomic transaction instead of up to 4
  // separate direct client DELETEs.
  try{await sb.rpc('rpc_admin_remove_share_class',{p_ticker:ticker});}
  catch(e){return toast(rpcErrorMessage(e));}
  DB.shareClasses=DB.shareClasses.filter(c=>c.ticker!==ticker);
  if(!isConversion&&co){
    DB.companies=DB.companies.filter(c=>c.ticker!==ticker);
    DB.dilApps=DB.dilApps.filter(d=>d.ticker!==ticker);
    DB.news=DB.news.filter(n=>n.ticker!==ticker);
  }
  DB.classApps=DB.classApps.filter(a=>a.proposed_ticker!==ticker);
  afterServerEvent();
  toast(isConversion?ticker+' class stripped — stock remains listed':ticker+' class removed and delisted');
  render();
}
async function delistCompany(ticker,silent=false){
  if(!isAdmin(cu()))return toast('Admin access required');
  const co=DB.companies.find(c=>c.ticker===ticker);if(!co)return;
  if(!silent&&!confirm('Delist '+co.name+' ('+ticker+')? The company can reapply for IPO later.'))return;
  // Soft delist + cancelling open orders now all run server-side in one
  // transaction (rpc_admin_delist_company) instead of 3 separate direct
  // client writes.
  let r;
  try{r=await sb.rpc('rpc_admin_delist_company',{p_ticker:ticker});}
  catch(e){return toast(rpcErrorMessage(e));}
  co.status='delisted';
  for(const {id} of r.cancelled_orders){
    const o=DB.limitOrders.find(x=>x.id===id);if(o)o.status='cancelled';
  }
  for(const id of r.cancelled_stop_loss){
    const s=(DB.stopLossOrders||[]).find(x=>x.id===id);if(s)s.status='cancelled';
  }
  afterServerEvent();
  if(!silent){toast(co.name+' delisted — company can reapply for IPO');render();}
}
async function relistCompany(ticker){
  if(!isAdmin(cu()))return toast('Admin access required');
  const co=DB.companies.find(c=>c.ticker===ticker);if(!co)return;
  if(!confirm('Allow '+co.name+' to reapply for IPO? This resets their application status.'))return;
  // Resetting shares_avail runs server-side (rpc_admin_relist_company) --
  // same admin-role check as the client-side isAdmin() gate above, now
  // actually enforced.
  let r;
  try{r=await sb.rpc('rpc_admin_relist_company',{p_ticker:ticker});}
  catch(e){return toast(rpcErrorMessage(e));}
  co.status='unlisted';co.shares_avail=r.shares_avail;co.price_history=r.price_history;
  const owner=getUser(r.owner_id);if(owner)owner.app_status='none';
  afterServerEvent();
  toast(co.name+' reset — owner can now submit a new IPO application');
  render();
}

// ═══════════════════════════════════════════════
// CHART
// ═══════════════════════════════════════════════
// Chart interval state
const chartIntervals={};
function setChartInterval(canvasId,interval,co){
  if(interval)chartIntervals[canvasId]=interval;
  // Destroy just this chart
  if(charts[canvasId])try{charts[canvasId].destroy();delete charts[canvasId];}catch(e){}
  // Update interval bar buttons in-place without full re-render
  const barId='ibar-'+canvasId;
  const bar=document.getElementById(barId);
  if(bar)bar.innerHTML=buildIntervalButtons(canvasId,co);
  // Keep any "Change" badge (Share classes table rows, the trade panel) and
  // "N pts | Open" line paired with this specific chart in sync with
  // whichever interval is now selected -- same pattern as JXI's
  // setJxiChartInterval(), generalized to every per-company chart.
  const badge=document.getElementById('chg-badge-'+canvasId);
  if(badge){
    badge.className=tickerChgClass(canvasId,co);
    badge.innerHTML=tickerChgBadgeHtml(canvasId,co);
  }
  const meta=document.getElementById('chg-meta-'+canvasId);
  if(meta)meta.innerHTML=tickerChartMetaHtml(canvasId,co);
  setTimeout(()=>{
    buildChart(canvasId,co);
  },20);
}
function buildIntervalButtons(canvasId,co){
  const intervals=[['1d','1D'],['5d','5D'],['1m','1M'],['max','Max']];
  const current=chartIntervals[canvasId]||'1d';
  return intervals.map(([val,label])=>`<button style="font-size:11px;padding:2px 8px;border-radius:4px;cursor:pointer;border:1px solid ${current===val?'var(--blue)':'var(--border2)'};background:${current===val?'var(--blue)':'transparent'};color:${current===val?'white':'var(--text2)'};font-family:var(--font)" onclick="setChartInterval('${canvasId}','${val}',getCo('${co.ticker}'))">${label}</button>`).join('');
}
// Shared by buildChart (per-company) and buildJxiChart (the index) -- the
// 1D view resets fresh every time a session opens, like a real ticker's
// "today" numbers, anchored on the last point before this session started
// (its "open" reference) plus everything since, rather than a rolling
// 24-hour window that would still show yesterday's session bleeding into
// today's. Falls back to the plain rolling-window filterByInterval() when
// no session has opened yet (e.g. a brand new exchange).
// A price point's timestamp in milliseconds, parsed once.
//
// Parsing a date string costs about a microsecond, and these windowing helpers
// were parsing every point of every company several times per render: the
// sparkline on each market row, the %-change badge next to each chart, the
// chart itself, the trade panel's "N pts | Open" line. With a term of history
// behind an exchange that is tens of thousands of parses per click.
//
// A WeakMap rather than a field on the point, so nothing new appears on an
// object that gets handed to Chart.js, written back from an RPC response, or
// compared with JSON.stringify in the tests. Points are stable objects that
// outlive a render, and the entries die with them.
const _ptMs=new WeakMap();
function ptMs(p){
  if(!p||!p.t)return NaN;
  let v=_ptMs.get(p);
  if(v===undefined){v=new Date(p.t).getTime();_ptMs.set(p,v);}
  return v;
}
function anchorToSessionOpen(allPts,interval){
  if(interval==='1d'&&DB.session.session_started_at){
    const cutoff=DB.session.session_started_at;
    // One pass. This was two filters over the whole history, each parsing
    // every timestamp again -- and only the LAST point before the cutoff is
    // ever used, so the first pass was building an array to throw away.
    let lastBefore=null;const after=[];
    for(const p of allPts){
      if(!p||!p.t)continue;
      if(ptMs(p)<cutoff)lastBefore=p;else after.push(p);
    }
    return{pts:lastBefore?[lastBefore,...after]:after,anchoredAtOpen:!!lastBefore};
  }
  return{pts:filterByInterval(allPts,interval),anchoredAtOpen:false};
}
// %-change across whatever range the currently-selected chart interval
// button covers -- first vs. last point of the exact same series buildChart/
// buildJxiChart render, so the headline badge next to a chart always agrees
// with what the chart itself is showing (1D = since session open, 5D/1M =
// that trailing window, Max = since inception) instead of being stuck on a
// fixed "today" number regardless of which button is selected.
function intervalChg(allPts,interval){
  const{pts}=anchorToSessionOpen(allPts,interval);
  if(!pts||pts.length<2||!pts[0].p)return 0;
  return Math.round(((pts[pts.length-1].p-pts[0].p)/pts[0].p*100)*100)/100;
}
function intervalChgLabel(interval){
  return{'1d':'today','5d':'5D','1m':'1M','max':'since listing'}[interval]||'today';
}
// Shared by every "Change" badge that sits next to one specific ticker's own
// interval-selectable chart (Share classes table rows, the trade panel) --
// same reasoning as jxiChgBadgeHtml(), generalized to any canvasId/co pair.
// Keyed off chartIntervals[canvasId], the same state buildChart() itself
// reads, so the badge and its chart always agree on the timeframe.
function tickerChgBadgeHtml(canvasId,co){
  const interval=chartIntervals[canvasId]||'1d';
  const chg=intervalChg(co.price_history||[],interval);
  return fmtChg(chg)+' <span style="font-size:10px;color:var(--text2);font-weight:400">'+intervalChgLabel(interval)+'</span>';
}
function tickerChgClass(canvasId,co){
  const interval=chartIntervals[canvasId]||'1d';
  return intervalChg(co.price_history||[],interval)>=0?'price-up':'price-down';
}
// The trade panel's "N pts | Open: $X" line -- like the badge above, this
// used to always show the since-listing first point/count regardless of
// which interval was selected, disagreeing with both the chart and the
// %-change badge sitting right next to it.
function tickerChartMetaHtml(canvasId,co){
  const interval=chartIntervals[canvasId]||'1d';
  const{pts}=anchorToSessionOpen(co.price_history||[],interval);
  return pts.length+' pts | Open: '+fmt(pts.length?pts[0].p:co.price);
}
function filterByInterval(pts,interval){
  if(!pts||!pts.length)return pts;
  if(interval==='max')return pts;
  const now=Date.now();
  const ms={'1d':86400000,'5d':5*86400000,'1m':30*86400000}[interval];
  if(!ms)return pts;
  const cutoff=now-ms;
  // Filter by real timestamp if available, else fall back to slicing.
  // One pass, and each timestamp parsed once (see ptMs) -- this was two full
  // passes over the history with a fresh parse of every point in each.
  let hasRealTs=false;const filtered=[];
  for(const p of pts){
    if(!p||!p.t||!p.t.includes('T'))continue;
    if(p.t.includes('Z'))hasRealTs=true;
    if(ptMs(p)>=cutoff)filtered.push(p);
  }
  if(hasRealTs)return filtered.length>0?filtered:pts; // return all if nothing in range
  // Fallback: slice from end
  const counts={'1d':Math.min(pts.length,30),'5d':Math.min(pts.length,150),'1m':Math.min(pts.length,500)};
  return pts.slice(-counts[interval]);
}
function buildChartIntervalBar(canvasId,co){
  return '<div id="ibar-'+canvasId+'" style="display:flex;gap:2px;margin-bottom:6px">'+buildIntervalButtons(canvasId,co)+'</div>';
}
// Chart axis labels. Arizona, like every other time in JEX -- these used to
// use the DEVICE's timezone, so the same point on the same chart was labelled
// 9:15 AM in the classroom and 12:15 PM for a student at home, and the "Open"
// anchor below decided what counted as today by the device's calendar rather
// than Arizona's.
function fmtChartLabel(t,interval){
  if(!t)return '';
  // ISO timestamp
  if(t.includes('T')&&t.includes('Z')){
    const d=new Date(t);
    if(isNaN(d))return t;
    const o={timeZone:AZ_TZ};
    if(interval==='1d')return d.toLocaleTimeString('en-US',{...o,hour:'2-digit',minute:'2-digit'});
    if(interval==='5d')return d.toLocaleString('en-US',{...o,weekday:'short',hour:'2-digit',minute:'2-digit'});
    return d.toLocaleDateString('en-US',{...o,month:'short',day:'numeric'});
  }
  return t; // fallback for old string labels
}
// Labels the 1D chart's "Open" anchor point (the last point before this
// session started, used to give the day's line a starting reference) --
// literally "Open" only when that point genuinely IS from today. If the
// exchange was closed for a while before reopening, the anchor point can
// predate today by a day or more; calling it "Open" then would misleadingly
// imply it's today's opening price, so it shows its real date instead.
function anchorPointLabel(p){
  const d=p&&p.t?new Date(p.t):null;
  if(!d||isNaN(d))return'Open';
  // "Today" means today in Arizona, the same day boundary the rest of the app
  // uses -- not the device's, which for a student a few timezones away could
  // call yesterday's anchor today's open, or the reverse.
  const a=azParts(d), n=azParts(new Date());
  if(a.year===n.year&&a.month===n.month&&a.day===n.day)return'Open';
  return d.toLocaleDateString('en-US',{timeZone:AZ_TZ,month:'short',day:'numeric'})+' '
        +d.toLocaleTimeString('en-US',{timeZone:AZ_TZ,hour:'2-digit',minute:'2-digit'});
}
function destroyChart(canvasId){
  if(charts[canvasId]){
    try{charts[canvasId].destroy();}catch(e){}
    delete charts[canvasId];
  }
  // Also check Chart.js registry
  const canvas=get(canvasId);
  if(canvas&&window.Chart){
    const existing=Chart.getChart(canvas);
    if(existing)try{existing.destroy();}catch(e){}
  }
}
function buildChart(canvasId,co){
  destroyChart(canvasId);
  const canvas=get(canvasId);if(!canvas||!window.Chart)return;
  const interval=chartIntervals[canvasId]||'1d';
  const allPts=co.price_history||[];
  const{pts,anchoredAtOpen}=anchorToSessionOpen(allPts,interval);
  if(!pts.length)return;
  const prices=pts.map(p=>p.p);
  const labels=pts.map((p,i)=>{
    if(i===pts.length-1&&pts.length>1)return'Now';
    if(i===0&&anchoredAtOpen)return anchorPointLabel(p);
    return fmtChartLabel(p.t,interval);
  });
  // No real movement yet (fresh listing, or a session just opened with
  // nothing traded since) shouldn't read as a gain -- last>=first would
  // otherwise paint a completely flat line green, implying activity that
  // never happened. Grey it out instead, same as a real market shows a
  // flat/no-data line neutral rather than colored.
  const noMove=prices.length<2||prices[prices.length-1]===prices[0];
  const isUp=prices.length>0&&prices[prices.length-1]>=prices[0];
  const lc=noMove?'#8896a8':(isUp?'#00c896':'#ff4d6a');
  const fillColor=noMove?'rgba(136,150,168,0.06)':(isUp?'rgba(0,200,150,0.06)':'rgba(255,77,106,0.06)');
  try{
    charts[canvasId]=new Chart(canvas,{
      type:'line',
      data:{labels,datasets:[{
        data:prices,borderColor:lc,borderWidth:2,
        pointRadius:pts.length>50?0:pts.length>20?1:3,
        pointBackgroundColor:lc,
        fill:true,backgroundColor:fillColor,tension:0.3
      }]},
      options:{
        responsive:true,maintainAspectRatio:false,
        animation:{duration:200},
        plugins:{legend:{display:false},tooltip:{callbacks:{
          label:ctx=>fmt(ctx.parsed.y),
          title:ctx=>ctx[0]?.label||''
        }}},
        scales:{
          x:{grid:{color:'rgba(136,150,168,0.07)'},ticks:{color:'#4a5568',font:{size:10},maxTicksLimit:6,autoSkip:true}},
          y:{grid:{color:'rgba(136,150,168,0.07)'},ticks:{color:'#4a5568',font:{size:10},callback:v=>fmt(v)},beginAtZero:false}
        }
      }
    });
  }catch(e){console.warn('buildChart error:',e);}
}
function buildJxiIntervalButtons(canvasId){
  const intervals=[['1d','1D'],['5d','5D'],['1m','1M'],['max','Max']];
  const current=chartIntervals[canvasId]||'1d';
  return intervals.map(([val,label])=>`<button style="font-size:11px;padding:2px 8px;border-radius:4px;cursor:pointer;border:1px solid ${current===val?'var(--blue)':'var(--border2)'};background:${current===val?'var(--blue)':'transparent'};color:${current===val?'white':'var(--text2)'};font-family:var(--font)" onclick="setJxiChartInterval('${canvasId}','${val}')">${label}</button>`).join('');
}
function buildJxiChartIntervalBar(canvasId){
  return '<div id="ibar-'+canvasId+'" style="display:flex;gap:2px;margin-bottom:6px">'+buildJxiIntervalButtons(canvasId)+'</div>';
}
function setJxiChartInterval(canvasId,interval){
  if(interval)chartIntervals[canvasId]=interval;
  if(charts[canvasId])try{charts[canvasId].destroy();delete charts[canvasId];}catch(e){}
  const bar=document.getElementById('ibar-'+canvasId);
  if(bar)bar.innerHTML=buildJxiIntervalButtons(canvasId);
  // Keep the headline %-badge in sync with whichever interval is now
  // selected, same as the chart itself -- otherwise clicking 5D/1M/Max
  // would move the chart but leave the number next to it stuck on 1D's.
  const badge=document.getElementById('jxi-chg-badge');
  if(badge){
    const chg=intervalChg(getCo('JXI')?.price_history||[],chartIntervals[canvasId]||'1d');
    badge.className=chg>=0?'price-up':'price-down';
    badge.innerHTML=jxiChgBadgeHtml();
  }
  setTimeout(()=>buildJxiChart(canvasId),20);
}
function buildJxiChart(canvasId){
  destroyChart(canvasId);
  const canvas=get(canvasId);if(!canvas||!window.Chart)return;
  const interval=chartIntervals[canvasId]||'1d';
  // JXI's own jex_companies row, not the separate jex_index_history log --
  // see the header comment above renderIndexCard()'s equivalent read.
  const allPts=getCo('JXI')?.price_history||[];
  const{pts,anchoredAtOpen}=anchorToSessionOpen(allPts,interval);
  if(!pts.length)return;
  const prices=pts.map(p=>p.p);
  const labels=pts.map((p,i)=>{
    if(i===pts.length-1&&pts.length>1)return'Now';
    if(i===0&&anchoredAtOpen)return anchorPointLabel(p);
    return fmtChartLabel(p.t,interval);
  });
  // See buildChart()'s matching comment -- a flat line (nothing traded
  // yet this view) shouldn't read as a gain just because last>=first.
  const noMove=prices.length<2||prices[prices.length-1]===prices[0];
  const isUp=prices.length>0&&prices[prices.length-1]>=prices[0];
  const lc=noMove?'#8896a8':(isUp?'#00c896':'#ff4d6a');
  const fillColor=noMove?'rgba(136,150,168,0.06)':(isUp?'rgba(0,200,150,0.06)':'rgba(255,77,106,0.06)');
  try{
    charts[canvasId]=new Chart(canvas,{
      type:'line',
      data:{labels,datasets:[{
        data:prices,borderColor:lc,borderWidth:2,
        pointRadius:pts.length>50?0:pts.length>20?1:3,
        pointBackgroundColor:lc,
        fill:true,backgroundColor:fillColor,tension:0.3
      }]},
      options:{
        responsive:true,maintainAspectRatio:false,
        animation:{duration:200},
        plugins:{legend:{display:false},tooltip:{callbacks:{
          label:ctx=>ctx.parsed.y.toFixed(2),
          title:ctx=>ctx[0]?.label||''
        }}},
        scales:{
          x:{grid:{color:'rgba(136,150,168,0.07)'},ticks:{color:'#4a5568',font:{size:10},maxTicksLimit:6,autoSkip:true}},
          y:{grid:{color:'rgba(136,150,168,0.07)'},ticks:{color:'#4a5568',font:{size:10}},beginAtZero:false}
        }
      }
    });
  }catch(e){console.warn('buildJxiChart error:',e);}
}
function impactPreview(co,qty,dir){
  if(!qty||qty<=0)return'';
  if(co.is_index_fund){
    // impactPrice()'s liquidity formula is keyed off co.shares -- for JXI
    // that's units outstanding (often tiny), not a real liquidity pool, so
    // it would always read as a maxed-out fake "12% impact" regardless of
    // quantity. JXI fills always happen at the live index price instead,
    // no price impact, same as the real is_index_fund branch server-side.
    const total=Math.round(co.price*qty*100)/100;
    return `<div style="font-size:12px;margin-top:6px;padding:6px 10px;background:var(--bg3);border-radius:var(--radius)">Fill: <strong>${fmt(co.price)}</strong> <span style="color:var(--text2)">live index price, no price impact</span> &nbsp;|&nbsp; Total: <strong>${fmt(total)}</strong></div>`;
  }
  const np=impactPrice(co,qty,dir),delta=np-co.price,pct=((delta/co.price)*100).toFixed(2),cls=dir==='buy'||dir==='cover'?'price-up':'price-down';
  // The band note. Two different situations, because the server treats the two
  // sides differently on purpose:
  //
  //   sell/short/cover  the fill is CLAMPED at the band edge, so the price
  //                     above is already the real one and just needs
  //                     explaining -- otherwise a quantity that stops moving
  //                     the estimate looks like the app has frozen.
  //   buy               the order is REJECTED, so the price above is what it
  //                     would attempt, not what it would get. Better to say so
  //                     here than to let a student click and be refused.
  const b=bandLimits(co.ticker);
  let note='';
  if(b){
    if(dir==='buy'){
      const raw=Math.max(0.01,Math.round(Number((co.price*(1+Math.min((qty/(co.shares*0.05))*0.015,0.12))*100).toPrecision(12)))/100);
      // Mirrors the server's reject test: refused only if the order moves the
      // price FURTHER outside the band. A buy on a stock sitting below the
      // floor lifts it back toward the band and is allowed -- warning about
      // that one would be telling a student their order fails when it works.
      if(raw>b.upper&&raw>co.price)
        note=`<div style="margin-top:4px;color:var(--warn,#E0A800)">⚠ Above the price band ceiling of ${fmt(b.upper)} — this order will be refused. Try a smaller quantity.</div>`;
      else if(co.price<b.lower)
        note=`<div style="margin-top:4px;color:var(--text2)">${co.ticker} is below the ${fmt(b.lower)} band floor. Buying is allowed — it moves the price back toward the band.</div>`;
    } else if(dir==='cover'){
      // A cover is clamped, not refused: it closes at the ceiling.
      if(np>=b.upper&&co.price<b.upper)
        note=`<div style="margin-top:4px;color:var(--text2)">Limit up — held at the ${fmt(b.upper)} ceiling (±${b.pct}% from the ${fmt(b.open)} open). The cover still goes through.</div>`;
    } else if(np<=b.lower&&co.price>b.lower){
      note=`<div style="margin-top:4px;color:var(--text2)">Limit down — held at the ${fmt(b.lower)} floor (±${b.pct}% from the ${fmt(b.open)} open). The sale still goes through.</div>`;
    }
  }
  return `<div style="font-size:12px;margin-top:6px;padding:6px 10px;background:var(--bg3);border-radius:var(--radius)">Fill: <strong>${fmt(np)}</strong> <span class="${cls}">${delta>=0?'+':''}${fmt(delta)} (${delta>=0?'+':''}${pct}%)</span> &nbsp;|&nbsp; Total: <strong>${fmt(np*qty)}</strong>${note}</div>`;
}
// How many shares of a ticker are actually available to borrow.
//
// You can only short a share somebody is holding. jex_companies.shares is what
// has been ISSUED and shares_avail is what is still sitting unsold in the
// exchange pool -- nobody holds those, so they cannot be lent. What is
// borrowable is what is in circulation, minus whatever is already on loan to
// the shorts that are open.
//
// Without this, placeShort checked collateral and nothing else: with $10,000
// you could short 6,666 shares of a company that had only ever issued 1,000.
// checkShortSqueezes then read "666% short", and a squeeze alert that can say
// 666% is not saying anything.
//
// Index funds are exempt, for the same reason they are exempt from the
// shares_avail check on a buy: an index mints and burns units on demand rather
// than trading a fixed float, and rpc_trade_short prices it off NAV. There is
// no lender and nothing to run out of, so borrowable() returns null meaning
// "no limit" rather than 0 meaning "none left".
function borrowable(co){
  if(!co||co.is_index_fund)return null;
  const circulating=Math.max(0,(Number(co.shares)||0)-(Number(co.shares_avail)||0));
  let onLoan=0;
  for(const u of DB.users||[]) onLoan+=Number((u.shorts&&u.shorts[co.ticker]||{}).qty)||0;
  for(const f of DB.funds||[])  onLoan+=Number((f.shorts&&f.shorts[co.ticker]||{}).qty)||0;
  return Math.max(0,circulating-onLoan);
}
const borrowMsg=co=>'Only '+borrowable(co)+' share'+(borrowable(co)===1?'':'s')+' of '+co.ticker
  +' can be borrowed right now — you can only short shares somebody actually holds, '
  +'and the rest are already on loan to other short positions.';

// ── Position limit ───────────────────────────────────────
//
// Nothing capped how much of one company a single person could own, and at
// classroom scale that is not a theoretical gap. On this exchange today:
//
//   AZEI, 1,099 shares issued, 257 unsold, $27.19.
//   Buying all 257 moves the price 7.0%, so it fills near $29.10.
//   Total: about $7,478, against $10,000 of starting cash.
//
// One student, on day one, can buy every available share of a company and have
// $2,500 left over. After that nobody else can buy it at all and that student
// alone sets its price. In a market with thousands of participants this cannot
// happen; in a room of fifteen it is a Tuesday.
//
// 20% is the cap. It is not arbitrary: it is the neighbourhood of the
// thresholds real markets use to say "you are now big enough that this is
// everyone's business" -- a 13D filing at 5%, exchange concentration rules
// above that. It leaves room for a real conviction position while making a
// corner impossible.
//
// Index funds are exempt. A fund IS a basket by definition, and JXI mints
// units on demand rather than holding a fixed float.
//
// Returns null for "no limit", never 0 -- same discipline as borrowable(),
// because a 0 that should have been null silently blocks every trade.
const POSITION_CAP_PCT=0.20;
function positionCap(co){
  if(!co||co.is_index_fund)return null;
  const issued=Number(co.shares)||0;
  if(!(issued>0))return null;
  return Math.floor(issued*POSITION_CAP_PCT);
}
function positionHeadroom(co,user){
  const cap=positionCap(co);
  if(cap==null||!user)return null;
  return Math.max(0,cap-((holdings(user)[co.ticker])||0));
}
const positionCapMsg=(co,user)=>{
  const cap=positionCap(co),held=(holdings(user)[co.ticker])||0;
  // Two students were already ABOVE the cap when it shipped -- 33.9% and 31.3%
  // of AZEI, 85% of the float between them. Nobody is forced to sell: they keep
  // what they bought and simply cannot add. But the message has to say that,
  // rather than telling someone holding 373 shares that 373 "is the limit".
  return held>cap
    ? 'You hold '+held.toLocaleString()+' shares of '+co.ticker+' — above the '
      +Math.round(POSITION_CAP_PCT*100)+'% limit of '+cap.toLocaleString()+' of '
      +(Number(co.shares)||0).toLocaleString()+' introduced after you bought them. '
      +'You keep them, but you cannot buy more until you are back under.'
    : held===cap
    ? 'You hold '+held.toLocaleString()+' shares of '+co.ticker+', exactly the '
      +Math.round(POSITION_CAP_PCT*100)+'% limit one investor may own ('+cap.toLocaleString()
      +' of '+(Number(co.shares)||0).toLocaleString()+'). Sell some before buying more.'
    : 'One investor may hold at most '+Math.round(POSITION_CAP_PCT*100)+'% of '+co.ticker+' — '
      +cap.toLocaleString()+' of '+(Number(co.shares)||0).toLocaleString()+' shares. You hold '
      +held.toLocaleString()+', so you can buy '+(cap-held).toLocaleString()+' more.';
};
function shortPrev(co,qty){
  if(!qty||qty<=0)return'';
  const c=Math.round(co.price*qty*1.5*100)/100;
  // The borrow limit is shown here rather than only in the refusal, so it is
  // a number the student can plan against instead of one they discover by
  // being told no.
  const canBorrow=borrowable(co);
  const over=canBorrow!=null&&qty>canBorrow;
  // The sale itself moves the price like any other sell, so the fill is the
  // impacted one, not the quote; it said "@ quote" and then filled lower.
  // Collateral stays on the quote, which is what placeShort checks.
  const fill=co.is_index_fund?co.price:impactPrice(co,qty,'short');
  return `<div style="font-size:12px;margin-top:6px;padding:6px 10px;background:rgba(83,74,183,0.1);border-radius:var(--radius);color:#AFA9EC">Short ${qty} @ ~${fmt(fill)} | Collateral: <strong>${fmt(c)}</strong>`
    +(canBorrow==null?'':`<div style="margin-top:3px;color:${over?'var(--red)':'#AFA9EC'}">${over?'Only ':''}${canBorrow} available to borrow${over?' — this order would be refused':''}</div>`)
    +'</div>';
}
// ── Quick-quantity buttons (1/5/10/Max·All) shared by both trade panels
// (renderCompanyPage's Trade tab and openPanel's market-page side panel) --
// sets the quantity input and recomputes the preview in one click instead
// of typing a number and waiting for the next render.
//
// ── ...and the Fill line has to follow a TYPED number too ──
//
// Only the buttons refreshed the "Fill: $x | Total: $y" line. Typing 2 or 6
// into the company page's box left it showing whatever the last button said,
// and the market panel's box had its own copy of the logic wired by hand. And
// on both, the 20-second background repaint put the typed number back in the
// box (restoreFormState) while redrawing the Fill line for 1 share -- so the
// box said 6 and the total was for 1.
//
// Every quantity box that has these buttons registers here as it is drawn,
// with the ticker, mode and preview it belongs to. One delegated listener
// refreshes the preview on every keystroke, and render() refreshes all of them
// after putting typed values back, so the Fill line always prices the number in
// the box -- at the price on screen now, not the one when the panel opened.
const _qtyPreviews={};
function qtyPreviewHTML(co,mode,qty){
  // Covering is buying back borrowed shares: the price moves up like a buy,
  // but the server clamps it to the band instead of refusing it.
  const base=mode==='short'?shortPrev(co,qty):impactPreview(co,qty,mode==='sell'?'sell':mode==='cover'?'cover':'buy');
  const warn=qtyWarning(co,mode,qty);
  return base+(warn?`<div class="qty-warn" style="font-size:12px;margin-top:4px;padding:5px 10px;border-radius:var(--radius);color:var(--red);background:rgba(255,77,106,0.08)">${warn}</div>`:'');
}
// The refusal a click would get, said before the click. The same local checks
// placeBuy/placeSell/placeShort/coverShort make, plus the one they leave to the
// server: cash. A student with $11.62 could type 6, read "Total: $79.62" with
// nothing wrong on screen, and only learn it was unaffordable from the refusal.
//
// Advisory only -- the buttons and the server still decide. Each message says
// what WOULD work, not just that this will not.
function qtyWarning(co,mode,qty){
  const u=cu();
  if(!u||!co||!(qty>0))return'';
  const s=n=>n===1?'':'s';
  if(mode==='buy'){
    if(!co.is_index_fund&&qty>co.shares_avail)
      return 'Only '+co.shares_avail.toLocaleString()+' share'+s(co.shares_avail)+' available to buy.';
    const headroom=positionHeadroom(co,u);
    if(headroom!=null&&qty>headroom)return esc(positionCapMsg(co,u));
    const cost=co.is_index_fund?Math.round(co.price*qty*100)/100
      :Math.round(impactPrice(co,qty,'buy')*qty*100)/100;
    if(cost>u.cash){
      const n=maxAffordableQty(co,u.cash);
      return 'You have '+fmt(u.cash)+(n>0?' — enough for '+n.toLocaleString()+' '+(co.is_index_fund?'unit':'share')+s(n)+'.'
        :' — not enough for one '+(co.is_index_fund?'unit':'share')+'.');
    }
  } else if(mode==='sell'){
    const held=(holdings(u)[co.ticker])||0;
    if(qty>held)return 'You hold '+held.toLocaleString()+' '+(co.is_index_fund?'unit':'share')+s(held)+'.';
  } else if(mode==='short'){
    const need=Math.round(co.price*qty*1.5*100)/100;
    if(need>u.cash){
      const n=maxShortQty(co.price,u.cash);
      return 'You have '+fmt(u.cash)+' — enough collateral to short '+(n>0?n.toLocaleString():'none')+'.';
    }
  } else if(mode==='cover'){
    const open=((shorts(u))[co.ticker]||{}).qty||0;
    if(qty>open)return 'You have '+open.toLocaleString()+' shorted.';
  }
  return '';
}
function refreshQtyPreview(qtyInputId){
  const reg=_qtyPreviews[qtyInputId];if(!reg)return;
  const input=get(qtyInputId),preview=get(reg.previewId),co=getCo(reg.ticker);
  if(!input||!preview||!co)return;
  preview.innerHTML=qtyPreviewHTML(co,reg.mode,wholeQty(input.value));
}
function refreshQtyPreviews(){
  for(const id of Object.keys(_qtyPreviews))refreshQtyPreview(id);
  for(const id of Object.keys(_limitPreviews))refreshLimitPreview(id);
}
if(typeof document!=='undefined'){
  document.addEventListener('input',e=>{
    const t=e.target;if(!t||!t.id)return;
    if(_qtyPreviews[t.id])refreshQtyPreview(t.id);
    const lim=_limitInputs[t.id];if(lim)refreshLimitPreview(lim);
  });
}

// ── The same, for a limit order ──
//
// The limit form showed nothing until it was submitted: no total, no sign of
// whether it would fill now or wait, and placeLimitOrder's two refusals --
// a buy costing more than your cash, a sell of shares you do not hold --
// arrived only as a toast after the click. This line says all three while the
// quantity and price are being typed.
//
// Registered the same way as the Fill line, keyed by the preview's id, with
// both of its inputs pointing back at it.
const _limitPreviews={},_limitInputs={};
function limitPreviewSlot(ticker,side,qtyId,priceId,previewId){
  _limitPreviews[previewId]={ticker,side,qtyId,priceId};
  _limitInputs[qtyId]=previewId;_limitInputs[priceId]=previewId;
  return '<div id="'+previewId+'"></div>';
}
function limitPreviewHTML(co,side,qty,price){
  if(!co||!(qty>0))return'';
  const box=(inner,warn)=>`<div style="font-size:12px;margin-top:6px;padding:6px 10px;background:var(--bg3);border-radius:var(--radius)">${inner}</div>`
    +(warn?`<div class="qty-warn" style="font-size:12px;margin-top:4px;padding:5px 10px;border-radius:var(--radius);color:var(--red);background:rgba(255,77,106,0.08)">${warn}</div>`:'');
  // Nothing until a price is typed: the price box's placeholder already shows
  // the current price, and a line under every limit form on every page is noise.
  if(!(price>0))return'';
  const total=Math.round(qty*price*100)/100,u=cu();
  const s=n=>n===1?'':'s';
  // Whether it is marketable. A buy at or above the current price, or a sell
  // at or below it, can fill as soon as it is placed -- partly, if filling all
  // of it would push the price past the limit.
  const now=side==='buy'?price>=co.price:price<=co.price;
  const when=now
    ?`At ${side==='buy'?'or above':'or below'} the current ${fmt(co.price)}, so it can fill right away.`
    :`Waits until the price ${side==='buy'?'falls':'rises'} to ${fmt(price)}.`;
  let warn='';
  if(u){
    if(side==='buy'&&total>u.cash){
      const n=Math.floor(u.cash/price);
      warn='That would cost '+fmt(total)+' if it fills, and you have '+fmt(u.cash)
        +(n>0?' — enough for '+n.toLocaleString()+' at '+fmt(price)+'.':'.');
    } else if(side==='sell'){
      const held=(holdings(u)[co.ticker])||0;
      if(qty>held)warn='You hold '+held.toLocaleString()+' share'+s(held)+' — a limit sell has to be backed by shares you own.';
    }
  }
  return box(`If it fills: ${qty.toLocaleString()} × ${fmt(price)} = <strong>${fmt(total)}</strong> <span style="color:var(--text2)">· ${when}</span>`,warn);
}
function refreshLimitPreview(previewId){
  const reg=_limitPreviews[previewId];if(!reg)return;
  const p=get(previewId),q=get(reg.qtyId),pr=get(reg.priceId),co=getCo(reg.ticker);
  if(!p||!q||!pr||!co)return;
  p.innerHTML=limitPreviewHTML(co,reg.side,parseInt(q.value)||0,parseFloat(pr.value)||0);
}
function quickQtyButtonsHTML(ticker,mode,qtyInputId,previewId){
  _qtyPreviews[qtyInputId]={ticker,mode,previewId};
  const lastLabel=(mode==='sell'||mode==='cover')?'All':'Max';
  const lastVal=(mode==='sell'||mode==='cover')?'all':'max';
  return '<div style="display:flex;gap:6px;margin-top:6px">'
    +[1,5,10].map(n=>'<button type="button" class="btn btn-sm" onclick="quickSetQty(&quot;'+ticker+'&quot;,&quot;'+mode+'&quot;,&quot;'+qtyInputId+'&quot;,&quot;'+previewId+'&quot;,'+n+')">'+n+'</button>').join('')
    +'<button type="button" class="btn btn-sm" onclick="quickSetQty(&quot;'+ticker+'&quot;,&quot;'+mode+'&quot;,&quot;'+qtyInputId+'&quot;,&quot;'+previewId+'&quot;,&quot;'+lastVal+'&quot;)">'+lastLabel+'</button>'
    +'</div>';
}
function quickSetQty(ticker,mode,qtyInputId,previewId,value){
  const co=getCo(ticker);if(!co)return;
  const u=cu();if(!u)return;
  let qty;
  if(value==='max'){
    const affordable=maxAffordableQty(co,u.cash);
    if(mode==='buy'){
      qty=co.is_index_fund?affordable:Math.min(affordable,co.shares_avail);
      // ...and never more than the 20% position limit leaves room for. Same
      // rule the short path below already follows, and the same reason: Max
      // offering a number the trade would be refused for is the defect, not
      // the refusal. Measured against the real rpc_trade_buy over a grid of
      // price/float/cash combinations -- 27 of 75 non-zero Max values came
      // back "Position limit: one investor may hold at most 400 shares". A
      // student with $40,000 looking at a $30 stock on a 2,000-share float
      // was handed 1,190 and bounced every time.
      const headroom=positionHeadroom(co,u);
      if(headroom!=null)qty=Math.min(qty,headroom);
    } else if(mode==='short'){
      // 1.5x collateral requirement, same math as shortPrev()
      qty=maxShortQty(co.price,u.cash);
      // ...but never more than there is to borrow. Max offering a number the
      // trade would be refused for is the same defect as a dropdown listing a
      // ticker whose buttons cannot work.
      const canBorrow=borrowable(co);
      if(canBorrow!=null)qty=Math.min(qty,canBorrow);
    }
  } else if(value==='all'&&mode==='sell'){
    qty=(holdings(u)[ticker])||0;
  } else if(value==='all'&&mode==='cover'){
    // Full close-out -- can't cover more than the open short position.
    const short=(shorts(u))[ticker];
    qty=short?short.qty:0;
  } else {
    qty=parseInt(value)||0;
  }
  qty=Math.max(0,qty||0);
  const input=get(qtyInputId);if(input)input.value=qty;
  const preview=get(previewId);
  if(preview)preview.innerHTML=qtyPreviewHTML(co,mode,qty);
}
function dilPreview(co,ns){if(!ns||ns<=0)return'';const ta=co.shares+ns,np=Math.max(0.01,Math.round(co.price*(co.shares/ta)*100)/100);return `<div style="font-size:12px;padding:10px;background:var(--bg3);border-radius:var(--radius);margin-top:6px;display:grid;grid-template-columns:1fr 1fr 1fr;gap:10px"><div><div style="color:var(--text2);margin-bottom:2px">Total after</div><div style="font-weight:500">${ta.toLocaleString()}</div></div><div><div style="color:var(--text2);margin-bottom:2px">Increase</div><div style="font-weight:500;color:var(--amber)">+${Math.round((ns/co.shares)*100)}%</div></div><div><div style="color:var(--text2);margin-bottom:2px">Est. price</div><div style="font-weight:500;color:var(--red)">${fmt(np)}</div></div></div>`;}

// ═══════════════════════════════════════════════
// SHARE CLASSES & VOTES
// ═══════════════════════════════════════════════

// Helper: get class metadata for a ticker (or null if base class)
function getClassMeta(ticker){return (DB.shareClasses||[]).find(c=>c.ticker===ticker)||null;}
// A share class's CONVERSION RATIO: how many base shares one class share is
// worth. One ACME.B at ratio 5 has the economic claim of five ACME, so it lists
// at five times the base price, collects five times the dividend, and can be
// converted into five ACME by whoever holds it.
//
// Defaults to 1 in every direction it can be missing: the base class has no row
// at all, and every class issued before conversion rights existed was listed at
// whatever price was typed -- for the one class that exists, TCO1.B, that price
// was exactly the parent's, which IS a ratio of 1. So this reads correctly both
// before and after the migration, and a null, a 0, a string or a NaN in the
// column can never silently zero out a dividend or a conversion.
function classRatio(tickerOrMeta){
  const meta=typeof tickerOrMeta==='string'?getClassMeta(tickerOrMeta):tickerOrMeta;
  if(!meta)return 1;                       // base class, or unknown ticker
  const r=Number(meta.conversion_ratio);
  return r>0?r:1;
}
// What a holding is worth in BASE shares -- the unit dividends are actually
// paid in. Two ACME.B at ratio 5 is ten base-share equivalents, not two.
function baseEquivalent(user,tickers){
  const h=holdings(user)||{};
  return tickers.reduce((n,t)=>n+((h[t]||0)*classRatio(t)),0);
}
// "5 BWV" / "1 BWV (1:1)". Reads the same on a class row, an application row,
// the Chairman's queue and the admin list, so a ratio never appears as a bare
// number with nothing to multiply against.
function ratioLabel(metaOrRatio,parentTicker){
  const r=typeof metaOrRatio==='number'?(metaOrRatio>0?metaOrRatio:1):classRatio(metaOrRatio);
  const t=parentTicker||(metaOrRatio&&metaOrRatio.parent_ticker)||'base';
  return r+' '+t+(r===1?' (1:1)':'');
}
// Helper: get all tickers for a company (base + classes)
function getCompanyTickers(parentTicker){
  const base=[parentTicker];
  // Classes whose ticker differs from the parent (new classes like BWV.B)
  // Conversions share the same ticker as parent so we exclude duplicates
  const classes=(DB.shareClasses||[])
    .filter(c=>c.parent_ticker===parentTicker&&c.ticker!==parentTicker)
    .map(c=>c.ticker);
  return [...base,...classes];
}
// Helper: can this user see/trade this ticker?
// A share class's whitelist, always as an array of user ids.
//
// The column is jsonb. Until fix_class_application_whitelist.sql, no
// application had EVER been submitted -- the insert was rejected before it ran,
// because the RPC takes text[] and Postgres has no implicit cast from text[] to
// jsonb, and the database confirmed it: applications_ever = 0. So every reader
// of this field is about to run against live data for the first time, and the
// one class that does exist was created by some other route with a whitelist
// this code has never seen.
//
// '{}'::jsonb is an empty OBJECT, not an empty array. ({}).includes is
// undefined and ({}).map throws -- and canAccessTicker() below is called from
// renderTickerBar() and getMarketListed() on every render, so that is not a
// broken tab, it is a blank page.
const classWhitelist=meta=>{
  const w=meta&&meta.whitelist;
  if(Array.isArray(w))return w;
  // An array that made a round trip through something that keyed it by index.
  if(w&&typeof w==='object')return Object.values(w).filter(v=>typeof v==='string');
  return [];
};
function canAccessTicker(ticker,userId){
  const meta=getClassMeta(ticker);
  if(!meta)return true; // base class, always accessible
  if(!meta.restricted)return true;
  if(!userId)return false;
  const u=getUser(userId);
  if(u&&isAdmin(u))return true; // admins see all
  return classWhitelist(meta).includes(userId);
}
// Helper: voting power a user has for a company
function getVotingPower(userId,parentTicker){
  const u=getUser(userId);if(!u)return 0;
  const tickers=getCompanyTickers(parentTicker);
  return tickers.reduce((total,ticker)=>{
    const held=(holdings(u)[ticker])||0;if(!held)return total;
    const meta=getClassMeta(ticker);
    const vps=meta?meta.votes_per_share:1; // base class = 1 vote
    return total+held*vps;
  },0);
}

// ── Submit new share class application ───────────────────
// The IPO price is no longer typed. A new class is issued at a CONVERSION
// RATIO against its parent -- one ACME.B is worth N ACME -- and the listing
// price is derived from that, server-side, at the moment the Chairman approves
// it rather than the moment the form was filled in.
//
// Two things were wrong with a typed price. It could be anything, including a
// number with no relationship to the company it is a class of; and
// rpc_pay_dividend pays parent and classes the same cash per share, so a class
// listed cheap collected the same dividend as the parent for a fraction of the
// cost. The ratio is the number that makes both correct at once, and it gives
// the class a real ceiling: a holder can always convert and sell into the base.
async function submitClassApplication(parentTicker,classType,votesPerShare,shares,ratio,restricted,whitelistIds,reason){
  const co=getCo(parentTicker);if(!co)return;
  const u=cu();
  if(!canManageCompany(co))return toast('Only this company\'s owner or founders can apply for a new share class');
  if(!classType)return toast('Select a class type');
  votesPerShare=parseInt(votesPerShare);
  if(isNaN(votesPerShare)||votesPerShare<0)return toast('Enter valid votes per share');
  shares=parseInt(shares);ratio=parseFloat(ratio);
  if(isNaN(shares)||shares<=0)return toast('Enter valid share count');
  // Whole numbers only: a fractional ratio makes conversion produce fractional
  // shares, which nothing in this app can hold. Same rule server-side.
  if(isNaN(ratio)||ratio<1||ratio>100||ratio!==Math.floor(ratio))
    return toast('Conversion ratio must be a whole number from 1 to 100 base shares per class share');
  if(!(co.price>0))return toast(co.ticker+' has no price to anchor a share class to');
  const proposedTicker=parentTicker+'.'+classType;
  if(DB.companies.find(c=>c.ticker===proposedTicker)||DB.classApps.find(a=>a.proposed_ticker===proposedTicker&&a.status==='pending'))
    return toast('A '+classType+' class already exists or is pending for this company');
  // Runs server-side (rpc_submit_class_application), which derives owner_id
  // from the caller, re-checks they actually manage the parent company, and
  // derives the price from the parent rather than trusting a number from here.
  let app;
  try{app=await sb.rpc('rpc_submit_class_application',{p_parent_ticker:parentTicker,p_class:classType,
    p_votes_per_share:votesPerShare,p_shares:shares,p_conversion_ratio:ratio,p_restricted:!!restricted,
    p_whitelist:whitelistIds||[],p_reason:reason||'',p_convert:false});}
  catch(e){return toast(rpcErrorMessage(e));}
  DB.classApps.push(app);
  afterServerEvent();
  clearDraft('cls-reason');toast('Class '+classType+' application submitted — awaiting Chairman approval');
  UI.companyTab='classes';render();
}

// ── Conversion rights ────────────────────────────────────
//
// The right that makes a ratio mean something. A holder can turn N class shares
// into N x ratio base shares, one way, at any time. Two reasons it exists:
//
//   * it is what puts a ceiling on the class price. If ACME.B at ratio 5 ever
//     trades above 5 x ACME, anyone holding it converts and sells into ACME for
//     free money, and the gap closes. That is the mechanism holding GOOG and
//     GOOGL within about a percent of each other, and it is a far better thing
//     for a student to discover than a rule that forbids the price from moving.
//   * it is what makes the ratio honest. A number that only ever showed up in a
//     dividend calculation would be a house rule; a number you can act on is a
//     property of the share.
//
// It is deliberately one way. Base -> class would let anyone mint votes.
function renderConversionPanel(co,u){
  if(!u||!(u.role==='student'||u.role==='company'))return'';
  // Two ways to arrive here, and both have to work. A class is a listed company
  // in its own right, so a student can open BWV.B's page directly from the
  // market table -- where getCompanyTickers('BWV.B') is just ['BWV.B'] and
  // nothing has BWV.B as a parent. Looking only for children would have shown
  // the button on the parent's page and nowhere else, which is the page they
  // are least likely to be on when they want it.
  const rows=DB.shareClasses.filter(c=>c.ticker!==c.parent_ticker
    &&(c.parent_ticker===co.ticker||c.ticker===co.ticker)
    &&((holdings(u)[c.ticker])||0)>0);
  if(!rows.length)return'';
  return '<div style="padding:12px 0 2px">'
    +'<div style="font-size:12px;font-weight:500;margin-bottom:6px">Conversion rights'
    // This used to end "if the class is trading below its ratio, the base shares
    // you get back are worth more than what you gave up" -- which was true, and
    // was the app teaching students to run the arbitrage. It is refused now, so
    // the bubble explains the rule instead of the trick.
    +infoBubble('A class share carries the economic claim of its conversion ratio in the company\'s base shares. Converting swaps them at that ratio: the class shares are retired and the base shares are created, no money changes hands, and neither price moves. Because the two tickers trade separately, their prices can drift apart — and a swap that would hand you more value than you gave up is refused, since that value would have to come out of the company\'s pocket. In a real market this cannot happen: traders buying the cheap class is exactly what pushes it back to its conversion value. You can still convert at a loss if you want the voting rights. It is one way: base shares cannot be converted into a class.')
    +'</div>'
    +rows.map(c=>{
      const qty=(holdings(u)[c.ticker])||0, r=classRatio(c);
      const cls=getCo(c.ticker), parent=getCo(c.parent_ticker);
      const halted=isHalted(c.ticker)||isHalted(c.parent_ticker);
      const parentGone=!parent||parent.status!=='listed';
      // What the swap is worth right now, at both marks. Positive means the
      // class is trading below its ratio -- which is no longer "the better
      // side" but the case the server refuses, because that value would be
      // created out of nothing at the company's expense. Shown as the blocking
      // reason rather than as a green opportunity, which is how it used to read.
      const edge=cls&&parent&&parent.price>0?(r*parent.price)-cls.price:0;
      const blocked=edge>=0.005;
      return '<div class="app-row" style="margin-bottom:4px"><div class="app-info">'
        +'<div class="app-name"><span class="badge b-gray" style="font-family:var(--mono)">'+esc(c.ticker)+'</span> '
        +qty.toLocaleString()+' held → up to '+(qty*r).toLocaleString()+' '+esc(c.parent_ticker)+'</div>'
        +'<div class="app-meta">1 '+esc(c.ticker)+' = '+r+' '+esc(c.parent_ticker)
        +(cls&&parent?' · '+fmt(cls.price)+' vs '+fmt(r*parent.price)+' of '+esc(c.parent_ticker):'')
        // fmt() renders a negative as "$-10.00". Sign first, magnitude after.
        //
        // A positive edge is the refused case, so it is amber and says why. A
        // negative one is a real choice the holder is allowed to make -- give
        // up value for votes -- so it stays red and factual.
        +(cls&&parent&&blocked
          ? ' · <span style="color:var(--amber)">'+fmt(edge)+' per share more than you hold — refused, '
            +esc(c.ticker)+' has to reach '+fmt(r*parent.price)+'</span>'
          : (cls&&parent&&Math.abs(edge)>=0.01
             ? ' · <span style="color:var(--red)">-'+fmt(Math.abs(edge))+' per share converted</span>'
             : ''))
        +(halted?' · <span style="color:var(--amber)">paused while trading is halted</span>':'')
        +(parentGone?' · <span style="color:var(--amber)">'+esc(c.parent_ticker)+' is not trading</span>':'')
        +'</div></div>'
        +'<div style="display:flex;gap:6px;align-items:center">'
        +'<input type="number" id="conv-qty-'+esc(c.ticker)+'" min="1" max="'+qty+'" step="1" value="'+qty+'" style="width:90px;font-size:12px;padding:5px 8px">'
        +'<button class="btn btn-sm btn-primary"'+(halted||parentGone||blocked?' disabled':'')
        // Raw ticker, not esc()'d: inside an inline handler the browser decodes
        // the entities before the JS parser sees them, so HTML-escaping here
        // would break the call rather than protect it. Tickers are [A-Z0-9.]
        // and server-validated -- same as every other handler in this file.
        +' onclick="busy(this,&quot;Converting…&quot;,()=>convertShareClassForm(&quot;'+c.ticker+'&quot;))">Convert</button>'
        +'</div></div>';
    }).join('')
    +'</div>';
}
function convertShareClassForm(ticker){
  const el=document.getElementById('conv-qty-'+ticker);
  return convertShareClass(ticker,el?el.value:0); // returned for busy()
}
async function convertShareClass(ticker,qty){
  const u=cu();if(!u)return;
  const meta=getClassMeta(ticker);
  if(!meta||meta.ticker===meta.parent_ticker)return toast(ticker+' is not a convertible share class');
  const parent=getCo(meta.parent_ticker);if(!parent)return toast('Company not found');
  if(parent.status!=='listed')return toast(meta.parent_ticker+' is not trading — there is nothing to convert into right now');
  qty=wholeQty(qty);
  const held=(holdings(u)[ticker])||0;
  if(!qty)return toast('Enter how many '+ticker+' shares to convert, as a whole number');
  if(qty>held)return toast('You only hold '+held+' share'+(held===1?'':'s')+' of '+ticker);
  const r=classRatio(meta);
  // Whole shares only, both here and server-side. With integer ratios this
  // cannot trigger -- it exists because the column is numeric and a fractional
  // ratio set by any other route would otherwise mint a fraction of a share.
  if(qty*r!==Math.floor(qty*r))return toast('Converting '+qty+' '+ticker+' would produce a fractional share');
  if(isHalted(ticker)||isHalted(meta.parent_ticker))return toast('Conversions are paused while trading is halted');
  // A conversion must not create value out of nothing. The class and the parent
  // are separate tickers with separate prices and the ratio between them is
  // fixed, so while the class trades below ratio × parent the swap simply hands
  // the holder the difference -- which comes out of the company owner's cash
  // when the base shares are sold back. On a copy of production that was
  // $2,754.60 of profit in one cycle from $10,000 of starting cash.
  //
  // In a real market the arbitrage is what bids the class back to parity, so it
  // cannot persist. Converting here moves neither price, so nothing corrects it.
  // rpc_convert_share_class refuses this now; this is the same refusal said
  // earlier and in plainer words, so nobody has to read a server error to find
  // out why the button did nothing. The server is the boundary, not this.
  //
  // Converting at a LOSS stays allowed -- giving up market value for voting
  // rights is a real decision and it belongs to the holder.
  const clsCo=getCo(ticker);
  const parity=parent.price*r;
  if(clsCo&&clsCo.price>0&&parent.price>0&&clsCo.price*qty<parity*qty-0.005)
    return toast('Converting '+qty+' '+ticker+' ('+fmt(clsCo.price*qty)+') would return '
      +(qty*r)+' '+meta.parent_ticker+' ('+fmt(parity*qty)+') — a gain of '
      +fmt(parity*qty-clsCo.price*qty)+' out of nothing, so it is refused. '
      +ticker+' has to be trading at or above '+fmt(parity)+' for this swap to be even.');
  if(!confirm('Convert '+qty+' '+ticker+' into '+(qty*r)+' '+meta.parent_ticker+'?\n\nThis is one way — you cannot convert '+meta.parent_ticker+' back into '+ticker+'.'))return;
  if(!checkRateLimit(u.id,'trades'))return;
  // Runs server-side (rpc_convert_share_class): it derives the holder from the
  // caller, locks both companies before the user row (the lock order every
  // other RPC here uses), re-checks the holding, and retires/issues the shares
  // in the same transaction. Nothing below is the security boundary.
  let r2;
  try{r2=await sb.rpc('rpc_convert_share_class',{p_ticker:ticker,p_qty:qty});}
  catch(e){return toast(rpcErrorMessage(e));}
  const holder=getUser(r2.user_id)||u;
  if(r2.holdings)holder.holdings=r2.holdings;
  const cls=getCo(r2.class_ticker);if(cls&&r2.class_shares!=null)cls.shares=r2.class_shares;
  if(r2.parent_shares!=null)parent.shares=r2.parent_shares;
  afterServerEvent();
  toast('Converted '+r2.converted+' '+r2.class_ticker+' into '+r2.received+' '+r2.parent_ticker);
  pushBalances();render();
}

// ── Chairman: approve / reject class application ─────────
async function reviewClassApp(id,approve){
  const app=DB.classApps.find(a=>a.id===id);if(!app)return;
  // Runs server-side (rpc_review_class_application) -- this had NO auth
  // check at all before, not even client-side: any authenticated caller
  // could create a fake share class or listed company. The RPC requires
  // Chairman/President and does the same atomic pending-claim +
  // ticker-uniqueness check the client used to do unsafely.
  let r;
  try{r=await sb.rpc('rpc_review_class_application',{p_id:id,p_approve:!!approve});}
  catch(e){return toast(rpcErrorMessage(e));}
  app.status=approve?'approved':'rejected';
  if(r.approved){
    upsertById(DB.shareClasses,r.share_class,false,'ticker');
    if(r.is_conversion){
      afterServerEvent();
      toast(app.company_name+' ('+app.proposed_ticker+') converted to Class '+app.class+'!');
    } else {
      upsertById(DB.companies,r.company);
      afterServerEvent();
      toast(app.company_name+' Class '+app.class+' listed as '+app.proposed_ticker+'!');
    }
  } else {
    toast('Class application rejected');
  }
  render();
}

// ── Votes ─────────────────────────────────────────────────
// Votes always close 24 hours after being posted -- previously "closing
// date" was a free-text, purely cosmetic field ("e.g. Friday 3pm") with no
// enforcement anywhere, so votes could and did stay "open" indefinitely
// until someone remembered to click Close. isVoteOpen() is the single
// source of truth for "can this still be voted on / does it still count as
// open" everywhere in the UI; every v.status==='open' check that means
// "is this vote live" goes through it instead of the raw status field, so
// the 24-hour window is enforced the moment it passes rather than only
// after the next manual close. (See rpc_auto_close_expired_votes in the
// vote-deadline migration for the server-side sweep that eventually
// catches up jex_votes.status itself.)
const VOTE_WINDOW_MS=24*60*60*1000;
// The deadline, by the one rule the server now uses as well: closes_at when
// it is a real timestamp, created_at + 24 hours when it is not.
//
// closes_at was, until this feature, a free-text "informational" note ("e.g.
// Friday 3pm"), and old votes still hold that rather than a timestamp. This
// used to treat an unparseable deadline -- and a null one -- as "no deadline",
// leaving those votes open for ever. That was the safe reading while the
// deadline was cosmetic; it is the wrong one now that every vote is supposed
// to end, and the server was accepting ballots on them indefinitely to match.
//
// Falling back to created_at means every vote has an end without rewriting a
// single row, and the browser and the database agree on when it is.
function voteDeadline(v){
  // Only an ISO timestamp counts as a deadline, as on the server. new Date()
  // also "parses" free text like "October 20" (as the year 2001), so a legacy
  // row could read as long closed here while the server still took ballots.
  const t=/^\d{4}-\d{2}-\d{2}T/.test(String(v.closes_at||''))?new Date(v.closes_at).getTime():NaN;
  if(!isNaN(t))return t;
  const c=v.created_at?new Date(v.created_at).getTime():NaN;
  // Nothing usable to date it from at all: treat as open rather than
  // retroactively voiding a vote on a row we cannot place in time. The server
  // makes the same call, and rpc_post_vote now guarantees a real closes_at, so
  // this can only be reached by a row that predates all of it.
  return isNaN(c)?Infinity:c+VOTE_WINDOW_MS;
}
function isVoteOpen(v){
  if(v.status!=='open')return false;
  return Date.now()<voteDeadline(v);
}
async function postVote(parentTicker,question,optA,optB){
  if(!question||question.trim().length<5)return toast('Enter a question');
  if(!optA||!optB)return toast('Enter both options');
  const co=getCo(parentTicker);if(!co)return;
  const u=cu();
  if(!canManageCompany(co))return toast('Only this company\'s owner or founders can post a vote');
  const closesAt=new Date(Date.now()+24*60*60*1000).toISOString();
  // Runs server-side (rpc_post_vote), re-checking the same owner-or-
  // founder rule above -- it was client-side only, so a raw POST could
  // impersonate any company's governance action, posting a fake vote
  // shown to every shareholder exactly like a real one.
  let v;
  try{v=await sb.rpc('rpc_post_vote',{p_ticker:parentTicker,p_question:question.trim(),p_option_a:optA.trim(),p_option_b:optB.trim(),p_closes_at:closesAt});}
  catch(e){return toast(rpcErrorMessage(e));}
  // Newest first: jex_votes is loaded order=created_at.desc and the realtime
  // handler unshifts, so a vote pushed onto the END landed at the BOTTOM of
  // the company's vote list -- for the person who just posted it, and for
  // nobody else. DB.votes is not in the 20-second poll either, so it stayed
  // there until a full reload.
  upsertById(DB.votes,v,true);
  afterServerEvent();
  toast('Vote posted');UI.companyTab='votes';render();
}
async function castVote(voteId,choice){
  const v=DB.votes.find(x=>x.id===voteId);if(!v)return;
  const u=cu();if(!u)return;
  if(DB.ballots.find(b=>b.vote_id===voteId&&b.voter_id===u.id))return toast('You have already voted');
  const power=getVotingPower(u.id,v.parent_ticker);
  if(power<=0)return toast('You have no voting shares in this company');
  // Runs server-side (rpc_cast_vote), which re-derives the caller's real
  // voting power from their own holdings instead of trusting this
  // client-computed { voter_id, voting_power } -- a raw POST here used to
  // let anyone cast unlimited ballots with an arbitrary inflated
  // voting_power, single-handedly deciding any company's vote regardless
  // of actual share ownership.
  let ballot;
  try{ballot=await sb.rpc('rpc_cast_vote',{p_vote_id:voteId,p_choice:choice});}
  catch(e){return toast(rpcErrorMessage(e));}
  DB.ballots.push(ballot);
  toast('Vote cast — '+ballot.voting_power+' vote'+(ballot.voting_power!==1?'s':'')+' counted');render();
}
async function closeVote(voteId){
  const targetV=DB.votes.find(x=>x.id===voteId);if(!targetV)return;
  const targetCo=getCo(targetV.parent_ticker);
  if(!targetCo||!canModerateCompany(targetCo))return toast('Only this company\'s owner or founders, or an officer, can close its vote');
  if(!confirm('Close this vote?'))return;
  // Runs server-side (rpc_close_vote), re-checking the same owner-or-
  // founder rule above -- it was client-side only.
  try{await sb.rpc(moderationRpc(targetCo,'rpc_close_vote','rpc_admin_close_vote'),{p_vote_id:voteId});}
  catch(e){return toast(rpcErrorMessage(e));}
  const v=DB.votes.find(x=>x.id===voteId);if(v){
    v.status='closed';
    // Notify all who voted
    afterServerEvent();
  }
  toast('Vote closed');render();
}
function postVoteForm(parentTicker){
  return postVote(parentTicker,
    document.getElementById('vote-q')?.value,
    document.getElementById('vote-a')?.value,
    document.getElementById('vote-b')?.value);
}
async function deleteVote(voteId){
  const targetV=DB.votes.find(x=>x.id===voteId);if(!targetV)return;
  const targetCo=getCo(targetV.parent_ticker);
  if(!targetCo||!canModerateCompany(targetCo))return toast('Only this company\'s owner or founders, or an officer, can delete its vote');
  if(!confirm('Delete this vote and all ballots?'))return;
  // Runs server-side (rpc_delete_vote), re-checking the same owner-or-
  // founder rule above -- canManageCompany() was client-side only, so a
  // raw DELETE on jex_votes could remove any company's vote.
  try{await sb.rpc(moderationRpc(targetCo,'rpc_delete_vote','rpc_admin_delete_vote'),{p_vote_id:voteId});}
  catch(e){return toast(rpcErrorMessage(e));}
  DB.votes=DB.votes.filter(x=>x.id!==voteId);
  DB.ballots=DB.ballots.filter(b=>b.vote_id!==voteId);
  toast('Vote deleted');render();
}
function getVoteResults(voteId){
  const ballots=DB.ballots.filter(b=>b.vote_id===voteId);
  const powerA=ballots.filter(b=>b.choice==='A').reduce((s,b)=>s+b.voting_power,0);
  const powerB=ballots.filter(b=>b.choice==='B').reduce((s,b)=>s+b.voting_power,0);
  const total=powerA+powerB;
  return{powerA,powerB,total,pctA:total?Math.round(powerA/total*100):0,pctB:total?Math.round(powerB/total*100):0,count:ballots.length};
}

// ── Render: vote card ─────────────────────────────────────
function renderVoteCard(v,isOwner,isAdminUser){
  const res=getVoteResults(v.id);
  const u=cu();
  const myBallot=DB.ballots.find(b=>b.vote_id===v.id&&b.voter_id===u?.id);
  const myPower=u?getVotingPower(u.id,v.parent_ticker):0;
  const openNow=isVoteOpen(v);
  const canVote=!myBallot&&myPower>0&&openNow&&u?.role==='student';
  return '<div class="news-item" style="margin-bottom:12px">'
    +'<div style="display:flex;align-items:flex-start;justify-content:space-between;margin-bottom:8px">'
    +'<div><div style="font-weight:500;font-size:14px;margin-bottom:2px">'+esc(v.question)+'</div>'
    +'<div style="font-size:11px;color:var(--text2)">'+esc(v.company_name)+' · '+v.ts
    // The deadline by the same rule the server enforces, not the raw column.
    // This printed fmtAZTime(new Date("Friday 3pm")) -- an Invalid Date -- for
    // any vote still holding the old free-text value, and printed nothing at
    // all when closes_at was null, which was exactly the vote that never
    // closed. Both now show the real end.
    +((d=>isFinite(d)?' · '+(openNow?'closes ':'closed ')+fmtAZTime(new Date(d)):'')(voteDeadline(v)))+'</div></div>'
    +'<span class="badge '+(openNow?'b-green':'b-gray')+'">'+(openNow?'open':'closed')+'</span></div>'
    // Results bars
    +'<div style="margin-bottom:10px">'
    +'<div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:4px"><span>'+esc(v.option_a)+'</span><span style="font-family:var(--mono)">'+res.powerA+' votes ('+res.pctA+'%)</span></div>'
    +'<div style="height:8px;background:var(--bg3);border-radius:4px;overflow:hidden;margin-bottom:8px"><div style="height:100%;width:'+res.pctA+'%;background:var(--green);border-radius:4px;transition:width 0.3s"></div></div>'
    +'<div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:4px"><span>'+esc(v.option_b)+'</span><span style="font-family:var(--mono)">'+res.powerB+' votes ('+res.pctB+'%)</span></div>'
    +'<div style="height:8px;background:var(--bg3);border-radius:4px;overflow:hidden"><div style="height:100%;width:'+res.pctB+'%;background:var(--red);border-radius:4px;transition:width 0.3s"></div></div>'
    +'<div style="font-size:11px;color:var(--text2);margin-top:4px">'+res.count+' voter'+(res.count!==1?'s':'')+' · '+res.total+' total votes</div></div>'
    // Voting buttons
    +(canVote?'<div style="display:flex;gap:8px;margin-bottom:8px">'
      +'<button class="btn btn-sm btn-success" onclick="castVote(&quot;'+v.id+'&quot;,&quot;A&quot;)">Vote: '+esc(v.option_a)+'</button>'
      +'<button class="btn btn-sm btn-danger" onclick="castVote(&quot;'+v.id+'&quot;,&quot;B&quot;)">Vote: '+esc(v.option_b)+'</button>'
      +'<span style="font-size:11px;color:var(--text2);line-height:28px">Your voting power: <strong>'+myPower+'</strong></span></div>':'')
    +(myBallot?'<div class="ibox ibox-green" style="padding:6px 10px;margin-bottom:0">You voted: <strong>'+esc(myBallot.choice==='A'?v.option_a:v.option_b)+'</strong> ('+myBallot.voting_power+' votes)</div>':'')
    // Admin/owner controls
    // Only for someone rpc_close_vote/rpc_delete_vote will accept -- the
    // company's owner or a founder. Officers were shown both and always refused.
    +((c=>c&&canModerateCompany(c))(getCo(v.parent_ticker))?'<div style="display:flex;gap:6px;margin-top:8px">'
      // isVoteOpen, not the status column: a vote past its deadline is already
      // closed to ballots, and offering "Close vote" on it read as if it was not.
      +(openNow?'<button class="btn btn-sm btn-warning" onclick="closeVote(&quot;'+v.id+'&quot;)">Close vote</button>':'')
      +'<button class="btn btn-sm btn-danger" onclick="deleteVote(&quot;'+v.id+'&quot;)">Delete</button></div>':'')
    +'</div>';
}

// ═══════════════════════════════════════════════
// RENDER: CONFIG
// ═══════════════════════════════════════════════
function renderConfig(){return `<div class="config-page"><div class="config-card"><div style="font-family:var(--mono);font-size:22px;font-weight:600;margin-bottom:4px"><span style="color:var(--amber)">JEX</span> — Setup required</div><div style="font-size:13px;color:var(--text2);margin-bottom:24px">Connect JEX to your Supabase database.</div><div class="ibox ibox-amber" style="margin-bottom:20px"><strong>One-time setup:</strong><br>1. Go to <strong>supabase.com</strong> and create a free account.<br>2. Create a new project.<br>3. Go to <strong>SQL Editor</strong> → paste and run <code>supabase_setup.sql</code>.<br>4. Go to <strong>Project Settings → API</strong> → copy Project URL and anon key.<br>5. Open <code>index.html</code>, paste your values into the two config lines at the top of the script.<br>6. Upload to GitHub.</div><div class="ibox ibox-blue">After setup this screen will be replaced by the JEX login.<br><br>Default logins: <code>chairman@jted.edu / chairman1234</code> and <code>president@jted.edu / president1234</code><br>Secretary and Treasurer accounts must be created via Supabase SQL.</div></div></div>`;}

// ═══════════════════════════════════════════════
// LEGAL: Terms of Service & Bylaws
// ═══════════════════════════════════════════════
const TOS_HTML=`
  <h2>Terms of Service, Rules &amp; Regulations</h2>
  <div class="legal-meta">Effective upon account registration · Subject to amendment by the Chairman, President, or the Board of Trusted Securities (BoTS).</div>
  <p>These Terms of Service govern all participation in the JTED Stock Exchange (JEX), a simulated classroom financial market. By creating an account and agreeing to the Terms of Service at registration, you acknowledge that you have read, understood, and agree to be bound by all rules contained in this document. Ignorance of the rules is not an excuse for violations.</p>

  <h3>1. Participation &amp; Eligibility</h3>
  <p>JEX is a simulated stock exchange operated as part of the JTED program. All participants must be currently enrolled students or approved company representatives operating under instructor supervision.</p>
  <h4>1.1 Account Registration</h4>
  <ul>
    <li>Each participant may hold only one student account. Creating duplicate accounts is prohibited.</li>
    <li>Company accounts are tied to a registered business entity and may be co-managed by up to three approved founders.</li>
    <li>Account credentials (username and password) are the sole responsibility of the account holder. Do not share your password.</li>
    <li>All registrations are subject to Chairman or President approval before the account becomes active.</li>
  </ul>
  <h4>1.2 Account Conduct</h4>
  <ul>
    <li>Participants must use their real name and a valid school email address.</li>
    <li>Impersonating another student, company, or officer is grounds for immediate suspension.</li>
    <li>Accounts found to be operating under false identities will be permanently removed.</li>
  </ul>

  <h3>2. Trading Rules</h3>
  <p>All trading activity on JEX is subject to the following rules. Violations may result in account suspension, forced position closure, financial penalties, or permanent removal.</p>
  <h4>2.1 General Trading</h4>
  <ul>
    <li>Trading is only permitted during open trading sessions as declared by the Chairman or President.</li>
    <li>All trades are final and cannot be reversed except by Chairman or President discretion.</li>
    <li>Orders must be placed in good faith. Placing orders with no intent to hold is prohibited.</li>
    <li>The exchange reserves the right to cancel or void any order at any time without notice.</li>
  </ul>
  <h4>2.2 Prohibited Conduct</h4>
  <div class="legal-warn">The following activities are strictly prohibited and will result in immediate sanctions:</div>
  <ul>
    <li><strong>Wash trading:</strong> Buying and selling the same stock repeatedly to inflate volume or manipulate prices.</li>
    <li><strong>Spoofing:</strong> Placing large limit orders with intent to cancel before execution to mislead the market.</li>
    <li><strong>Front-running:</strong> Using non-public information to trade ahead of known orders.</li>
    <li><strong>Collusion:</strong> Coordinating with other participants to artificially move prices.</li>
    <li><strong>Insider trading:</strong> Executing trades based on material non-public information about a listed company.</li>
    <li><strong>Market manipulation:</strong> Any attempt to artificially influence a stock price through deceptive means.</li>
    <li><strong>Order stuffing:</strong> Placing excessive orders to slow down the exchange or harm other participants.</li>
  </ul>
  <h4>2.3 Short Selling</h4>
  <ul>
    <li>Short selling is permitted during open sessions only.</li>
    <li>A collateral requirement of <strong>150% of the position value</strong> is locked at the time of shorting.</li>
    <li>Short positions must be covered before the account holder's JEX participation ends.</li>
    <li>Uncovered short positions at the end of a final session may be force-closed by the Chairman or President.</li>
  </ul>
  <h4>2.4 Limit &amp; After-Hours Orders</h4>
  <ul>
    <li>Limit orders placed outside of session hours are queued as after-hours orders and activate when the next session opens.</li>
    <li>Day orders expire at session close if unfilled.</li>
    <li>Good-till-cancelled (GTC) orders remain active across sessions until filled or manually cancelled.</li>
  </ul>

  <h3>3. Company Rules</h3>
  <p>Companies listed on JEX are expected to operate transparently and in accordance with good corporate governance standards.</p>
  <h4>3.1 IPO Applications</h4>
  <ul>
    <li>IPO applications must include accurate company information, a realistic IPO price, and a legitimate business description.</li>
    <li>False or misleading IPO disclosures are grounds for immediate delisting and account suspension.</li>
    <li>Once approved, the ticker symbol is permanent and cannot be changed.</li>
  </ul>
  <h4>3.2 Financial Disclosures</h4>
  <ul>
    <li>Companies are expected to post news updates and financial summaries regularly.</li>
    <li>Material events (mergers, product launches, financial results) must be disclosed promptly.</li>
    <li>Deliberately withholding material information to benefit insider traders is a violation.</li>
  </ul>
  <h4>3.3 Dividends &amp; Buybacks</h4>
  <ul>
    <li>Dividends must be paid from actual company cash. Declaring dividends the company cannot afford is prohibited.</li>
    <li>Dividends exceeding the Treasurer-set threshold require prior Treasurer approval.</li>
    <li>Share buybacks reduce the total shares outstanding and must be conducted at fair market value.</li>
  </ul>
  <h4>3.4 Dilution</h4>
  <ul>
    <li>Issuing additional shares requires a formal dilution application approved by the Chairman or President.</li>
    <li>Dilution must be disclosed to all shareholders at the time of approval.</li>
    <li>Excessive dilution used as a tool to harm existing shareholders may be denied.</li>
  </ul>
  <h4>3.5 Delisting</h4>
  <ul>
    <li>A company leaves the exchange by applying to delist. The application must state whether the company is <strong>going private</strong> or is <strong>bankrupt</strong>, and must give a reason. The reason is published: shareholders are notified the moment it is filed, and can read it on the company&#39;s page.</li>
    <li>The President or Chairman reviews the application and sets what shareholders are paid per share. They may reject it, or approve it at a different price than the company proposed.</li>
    <li><strong>Going private:</strong> every outside shareholder is bought out in full at the settlement price, paid by the company. An application the company cannot afford in full cannot be approved.</li>
    <li><strong>Bankruptcy:</strong> the President sets what is left for shareholders, which may be nothing. If the company&#39;s cash will not cover it, every shareholder receives the same reduced fraction and the remainder is unpaid — as in a real insolvency, shareholders rank last.</li>
    <li>On settlement, open orders and stop-losses on the stock are cancelled, and any short position in it is closed at the settlement price.</li>
    <li>A company may withdraw its own application at any time before it is reviewed.</li>
    <li>The Chairman or President may also delist a company directly for compliance violations or fraudulent conduct. This is an enforcement action, not a settlement, and pays nothing.</li>
  </ul>

  <h3>4. Exchange Governance</h3>
  <h4>4.1 Officer Roles</h4>
  <table><thead><tr><th>Role</th><th>Primary Responsibilities</th></tr></thead><tbody>
    <tr><td>Chairman</td><td>Supreme authority. Opens/closes sessions. Approves IPOs, dilutions, share classes, and delistings.</td></tr>
    <tr><td>President</td><td>Deputy to the Chairman. Can open/close sessions. Reviews compliance reports. Co-manages governance.</td></tr>
    <tr><td>Secretary</td><td>Records meeting minutes. Maintains official notices. Documents exchange activity.</td></tr>
    <tr><td>Treasurer</td><td>Reviews and approves large dividend payments. Monitors exchange-wide financial health.</td></tr>
    <tr><td>Compliance Officer</td><td>Investigates suspected violations. Files compliance flags. Reports to Chairman and President.</td></tr>
  </tbody></table>
  <h4>4.2 Disputes &amp; Appeals</h4>
  <ul>
    <li>All disputes must be raised with the Compliance Officer in the first instance.</li>
    <li>The Chairman's decision on any dispute is final and binding.</li>
    <li>Participants who believe an error has occurred may request a review within one trading session.</li>
    <li>Filing repeated frivolous disputes is itself a violation.</li>
  </ul>
  <h4>4.3 Session Control</h4>
  <ul>
    <li>The Chairman or President may open, pause, or close the market at any time.</li>
    <li>Trading halts may be issued for individual stocks or the entire exchange.</li>
    <li>Circuit breakers trigger automatically if a stock moves beyond the set threshold from its session-open price.</li>
    <li>All decisions made under emergency session control are at the officers' sole discretion.</li>
  </ul>

  <h3>5. Sanctions &amp; Enforcement</h3>
  <p>Violations of these rules will be handled progressively, though the Chairman reserves the right to apply any sanction immediately and without prior warning for serious offences.</p>
  <table><thead><tr><th>Level</th><th>Examples</th><th>Possible Sanctions</th></tr></thead><tbody>
    <tr><td>Minor</td><td>Accidental rule breach, first offence, procedural error.</td><td>Written warning via notification. No financial penalty.</td></tr>
    <tr><td>Moderate</td><td>Repeated minor violations, incomplete disclosures, minor collusion.</td><td>Account freeze (1 session). Forced order cancellation.</td></tr>
    <tr><td>Serious</td><td>Wash trading, insider trading, spoofing, deliberate manipulation.</td><td>Account suspended. Positions force-closed at market price.</td></tr>
    <tr><td>Severe</td><td>Fraud, persistent cheating, abuse of officer role, hacking the exchange.</td><td>Permanent account removal. All holdings zeroed. Reported to the Chairman.</td></tr>
  </tbody></table>

  <h3>6. Privacy &amp; Data</h3>
  <p>JEX collects the information needed to run the exchange and the classroom activity built on it — your name, school email, login credentials, classroom assignment, and everything you do on the exchange (trades, orders, holdings, company filings, votes, messages to admins). The full list of what's collected, who can see it, which outside services JEX relies on, and how to request a copy or deletion of your data is in the <a onclick="openLegalModal('privacy')">Privacy Policy</a> — read it alongside these Terms.</p>
  <ul>
    <li>Account data is stored in a Supabase database. Within JEX, access is limited to accounts holding an exchange officer role — Chairman, President, Secretary, Treasurer, or Compliance Officer, typically held by fellow students as part of the exchange's peer-governance design — and to the instructor running this program.</li>
    <li>Trading history, portfolio data, and net worth records may be reviewed by officers at any time as part of normal exchange operation and compliance review.</li>
    <li>JEX does not sell your data or use it for advertising. A short list of service providers JEX relies on to operate (database hosting, email delivery, sign-in) is disclosed in the Privacy Policy.</li>
    <li>Your account stays active as long as you're enrolled in the program. If you leave the program (graduate, transfer, or withdraw) or stop using JEX, your account and data are deleted after a limited window, as described in the Privacy Policy's retention section.</li>
  </ul>

  <h3>7. Amendments</h3>
  <p>The Chairman, President, or the Board of Trusted Securities (BoTS), pursuant to Article II of the Bylaws — Corporate Governance section of the School Securities Exchange Application, reserves the right to amend, update, or replace these Terms of Service at any time. Changes will be announced via the JEX announcements system. Continued use of the exchange after an amendment constitutes acceptance of the updated terms. Participants who disagree with material changes should raise their concerns with the Compliance Officer or instructor.</p>

  <h3>8. Disclaimer</h3>
  <p>JEX is a <strong>simulated educational environment</strong>. All currency, stocks, and financial instruments within JEX are fictional and can never be withdrawn or exchanged for real money. No real money is involved. The exchange is operated solely for educational purposes as part of the JTED program. Any resemblance to real-world companies, stocks, or financial events is coincidental. A company's simulated balance may, at the instructor's sole discretion, factor into decisions about real classroom resources (such as materials or machine time) for that company's engineering project — but nothing on JEX entitles a participant to real money, and no real-world allocation is guaranteed by simulated performance alone.</p>
  <div class="legal-warn">Strategies or behaviours practised in JEX should not be applied to real financial markets without appropriate professional guidance. The exchange operators assume no liability for decisions made based on JEX participation.</div>

  <h4>By agreeing to the Terms of Service at registration, I confirm that:</h4>
  <ul>
    <li>I have read and understood these Terms of Service, Rules &amp; Regulations in full.</li>
    <li>I agree to abide by all rules set out in this document.</li>
    <li>I understand that violations may result in sanctions up to and including permanent account removal.</li>
    <li>I understand that JEX is a simulated educational environment and no real money is involved.</li>
    <li>I consent to my trading activity being monitored by exchange officers and the instructor.</li>
  </ul>
  <div class="legal-meta">JEX — JTED Stock Exchange | Terms of Service v1.0. This document supersedes all prior verbal or written agreements regarding JEX participation.</div>
`;
const BYLAWS_HTML=`
  <h2>School Securities Exchange — Bylaws</h2>
  <div class="legal-meta">JTED Securities and Exchange Commission · Application for, and Amendments to Application for, Registration as a School Securities Exchange</div>
  <h3>Bylaws — Corporate Governance</h3>
  <ul>
    <li><strong>Article I:</strong> Meetings are every Thursday, after the educational semester, per the Tucson Unified School District Calendar. The purpose of meetings is to elect the President of the Exchange and to approve or reapprove the rules and regulations of the Exchange.</li>
    <li><strong>Article II:</strong> Special meetings may be called by the Chairman, the President, or by at least 51% of public company representatives (hereinafter known as the "Board of Trusted Securities (BoTS)"), defined as board members listed on the Exchange. Every amendment to the bylaws can only be passed and enforced with a vote of 51% on the BoTS. Afterward, it must be signed by the President and only then may it pass. A vote of 2/3 of the vote may override the President's decision.</li>
    <li><strong>Article III:</strong> The President of the Exchange must be a member of the BoTS. To be eligible to run, an individual must first serve as an official board member. Each company is responsible for electing its board members and may establish its own rules for that process.</li>
    <li><strong>Article IV:</strong> The President will be elected through a general election in which only members of BoTS may vote. A candidate must receive a majority of at least 51% of the total vote to win. However, a supermajority of 80% or more automatically overrides the confirmation process.</li>
    <li><strong>Article V:</strong> After the election, the President-elect must be confirmed by the Chairman of the Exchange. If confirmed, the outgoing President transfers all powers and privileges to the new President. If the Chairman withholds confirmation, a new election is required unless the candidate has received a supermajority of 80% or more, in which case confirmation is automatic.</li>
    <li><strong>Article VI:</strong> The Chairman of the Exchange will always be Jeremy Bishop (hereinafter known as "Mr. Bishop"). He may not be removed from this position unless he resigns voluntarily. The Chairman is responsible for approving new users and allocating them capital to trade with, approving IPOs from companies, approving issuances, and new classes of stocks.</li>
    <li><strong>Article VII:</strong> The President may nominate a Secretary, Treasurer and a Compliance Officer. All officers must be confirmed by the Chairman. The President is responsible for approving new users and allocating them capital to trade with, approving IPOs from companies, approving issuances and new classes of stocks, opening and closing trading sessions, manual password resets, and other responsibilities that are reasonable for the day-to-day operations of the Exchange. The President will temporarily be Ariel Ramirez-Angulo until the next meeting.</li>
    <li><strong>Article VIII:</strong> The Secretary takes notes during meetings and is responsible for sending out e-mails or other communications to important board members or officers. The Secretary is also responsible for recording the minutes of every meeting and posting said minutes on the Exchange. The Secretary will temporarily be Kyle Nguyen until the next meeting.</li>
    <li><strong>Article IX:</strong> The Treasurer is responsible for authorizing all financial transactions and documents that the Exchange publishes to the public. The Treasurer is also responsible for monitoring the financial standings of every company listed on the Exchange. The Treasurer will temporarily be John Church until the next meeting.</li>
    <li><strong>Article X:</strong> The Compliance Officer is responsible for monitoring all trading on the Exchange. The Compliance Officer is also responsible for halting any suspicious trades or stocks on the Exchange. The Compliance Officer will temporarily be Benjamin Arvizu until the next meeting.</li>
  </ul>
  <div class="legal-meta">JTED Securities and Exchange Commission · 3300 S Park Ave, Tucson, AZ 85713</div>
`;
const PRIVACY_HTML=`
  <h2>JEX Privacy Policy</h2>
  <div class="legal-meta">Effective August 16, 2026 · Applies to Ariel Ramirez-Angulo, instructor for Pima JTED Engineering/Mechatronics &amp; Design's JTED Stock Exchange (JEX) · Read together with the Terms of Service.</div>
  <p>JEX is a simulated classroom stock exchange, built and operated independently by the instructor above as part of their own program — not by the school or district directly. This policy explains what information it collects from participants, why, who can see it, which outside services it relies on, and what choices you have.</p>

  <h3>Who this applies to</h3>
  <p>JEX is built for students 13 and older enrolled in Pima JTED Engineering/Mechatronics &amp; Design. It is not intended for use by anyone under 13. If you believe a child under 13 has registered an account, contact <a href="mailto:jexazei@gmail.com">jexazei@gmail.com</a> and it will be removed.</p>

  <h3>What we collect</h3>
  <ul>
    <li><strong>Account information:</strong> your real name, username, school email address, and classroom assignment.</li>
    <li><strong>Login credentials:</strong> a password (or, if you sign in with Google, your Google account identity), and a security question and answer used to recover your account. Both are stored hashed, not in plain text.</li>
    <li><strong>Exchange activity:</strong> everything you do on JEX — trades, orders, holdings, short positions, watchlist, dividends, and (if you operate a company account) company filings, financials, and applications.</li>
    <li><strong>Governance activity:</strong> votes you cast, and, if you hold an officer role, the actions you take as an officer.</li>
    <li><strong>Anything you submit to us directly:</strong> bug reports and messages sent through "Contact Admin."</li>
    <li><strong>A record of officer/admin actions</strong>, kept so that use of elevated account permissions is traceable and reviewable.</li>
  </ul>
  <p>We do not run advertising trackers or analytics on JEX, and we don't collect any information beyond what's listed above.</p>

  <h3>Why we collect it</h3>
  <p>To run the exchange itself (you can't trade a stock without a holdings record), to run the program built on top of it (officer roles, compliance review, recordkeeping — none of this affects your grade), and to keep the exchange fair (the audit trail exists specifically to catch misuse of officer permissions).</p>

  <h3>About the money on JEX</h3>
  <p>Everything you trade on JEX — cash, stock, dividends — is simulated. Nobody pays real money to get it, and it can never be withdrawn or cashed out as real money. However, a company's simulated balance is not purely for show: with the instructor's approval on a case-by-case basis, it can be used to help justify spending real classroom resources on that company's actual engineering project — for example materials, 3D-print time, or CNC machine time. That approval process happens directly between a company and the instructor, outside of JEX itself — JEX doesn't track spending requests as data.</p>

  <h3>Who can see it</h3>
  <ul>
    <li><strong>Exchange officers</strong> (Chairman, President, Secretary, Treasurer, Compliance Officer) can see other participants' balances, holdings, and trade history as part of running the exchange. These roles are held by fellow students and function more like a semi-independent, student-run club than a directly instructor-managed process — peer governance is a deliberate part of how the exchange is designed to teach responsibility and oversight, not an oversight gap. Nothing you do on JEX affects your grade, but your activity is still visible to whichever students hold these roles. If you're not comfortable with that, talk to your instructor before participating.</li>
    <li>The instructor operating JEX, as its administrator, retains the ability to access any participant's data for the purposes of running the program, whether or not they personally hold an officer role day to day.</li>
    <li>We do not sell your information, and we do not share it with anyone outside of running JEX and the program it's part of.</li>
  </ul>

  <h3>Service providers we use</h3>
  <p>Operating JEX means some data passes through a small number of outside services, each used only for the specific job listed:</p>
  <table><thead><tr><th>Service</th><th>What it's used for</th><th>What it sees</th></tr></thead><tbody>
    <tr><td>Supabase</td><td>Database, authentication, hosting</td><td>Everything listed under "What we collect"</td></tr>
    <tr><td>Google (Sign in with Google)</td><td>Optional sign-in method</td><td>Your name and email, if you choose to sign in this way</td></tr>
    <tr><td>EmailJS</td><td>Sending verification and opt-in trade-alert emails</td><td>Your email address and the content of those emails</td></tr>
    <tr><td>Google Fonts, Cloudflare, jsDelivr</td><td>Loading fonts and code libraries used by the app</td><td>Standard web request information (e.g., IP address) — no JEX account data</td></tr>
  </tbody></table>

  <h3>How long we keep it</h3>
  <p>Your account and data are kept as long as you're an active participant in the program — including across multiple program periods if you continue in the program (for example, returning the following semester or year). We don't tie deletion to a fixed calendar date for everyone, since not every participant leaves the program at the same time. Instead:</p>
  <ul>
    <li><strong>When you leave the program</strong> (you graduate, transfer, or withdraw), your account and data are deleted within 60 days of us learning that. If you want a copy of your data before that happens, ask before the 60 days are up.</li>
    <li><strong>If an account goes inactive</strong> (no login for 12 months) without us being told the participant left, it's deleted automatically on that basis — so data doesn't sit around indefinitely just because nobody updated a record.</li>
    <li><strong>You can ask for deletion at any time</strong>, whether or not you're leaving the program, by contacting <a href="mailto:jexazei@gmail.com">jexazei@gmail.com</a> or an exchange officer; we'll confirm once it's done. If you're a parent or guardian of a participant, you can make this request on their behalf.</li>
  </ul>

  <h3>Your choices and rights</h3>
  <ul>
    <li>You can review and update your account information at any time while your account is active.</li>
    <li>You can opt in or out of email alerts in Settings.</li>
    <li>You can request a copy of your data or ask for it to be deleted by contacting <a href="mailto:jexazei@gmail.com">jexazei@gmail.com</a>.</li>
    <li>If you're a parent or guardian of a participant, you can make the same requests on their behalf.</li>
  </ul>

  <h3>Security</h3>
  <p>Passwords and security-question answers are both hashed, not stored in plain text. Access to officer-level data is limited to accounts holding officer roles, and all officer/admin actions are logged.</p>

  <h3>Changes to this policy</h3>
  <p>If this policy changes in a material way, we'll announce it through JEX's announcements system, the same way changes to the Terms of Service are announced.</p>

  <h3>Contact</h3>
  <p>Questions about this policy or your data: <a href="mailto:jexazei@gmail.com">jexazei@gmail.com</a>.</p>
  <div class="legal-meta">JEX — JTED Stock Exchange | Privacy Policy v1.0</div>
`;
function openLegalModal(type){
  const root=document.getElementById('legal-modal-root');if(!root)return;
  root.innerHTML=renderLegalModalHTML(type);
}
function switchLegalTab(type){openLegalModal(type);}
function closeLegalModal(){const root=document.getElementById('legal-modal-root');if(root)root.innerHTML='';}
function renderLegalModalHTML(type){
  const tab=['tos','bylaws','privacy'].includes(type)?type:'tos';
  const html=tab==='tos'?TOS_HTML:tab==='bylaws'?BYLAWS_HTML:PRIVACY_HTML;
  return `<div class="legal-overlay" onclick="if(event.target===this)closeLegalModal()">
    <div class="legal-box">
      <div class="legal-header">
        <div class="legal-tabs">
          <button class="legal-tab ${tab==='tos'?'active':''}" onclick="switchLegalTab('tos')">Terms of Service</button>
          <button class="legal-tab ${tab==='bylaws'?'active':''}" onclick="switchLegalTab('bylaws')">Bylaws</button>
          <button class="legal-tab ${tab==='privacy'?'active':''}" onclick="switchLegalTab('privacy')">Privacy Policy</button>
        </div>
        <button class="legal-close" onclick="closeLegalModal()">✕</button>
      </div>
      <div class="legal-body">${html}</div>
    </div>
  </div>`;
}
function renderLegalFooter(){
  return `<div class="app-footer">JEX — JTED Stock Exchange &nbsp;·&nbsp; <a class="legal-link" onclick="openLegalModal('tos')">Terms of Service</a> &nbsp;·&nbsp; <a class="legal-link" onclick="openLegalModal('bylaws')">Bylaws</a> &nbsp;·&nbsp; <a class="legal-link" onclick="openLegalModal('privacy')">Privacy Policy</a> &nbsp;·&nbsp; <a class="legal-link" onclick="openContactAdminModal()">Contact Admin</a> &nbsp;·&nbsp; <span style="opacity:0.5">v${APP_VERSION}</span></div>`;
}

// ═══════════════════════════════════════════════
// BUG REPORTS
// ═══════════════════════════════════════════════
function openBugReportModal(){
  const root=document.getElementById('bug-modal-root');if(!root)return;
  root.innerHTML=renderBugReportModalHTML();
}
function closeBugReportModal(){const root=document.getElementById('bug-modal-root');if(root)root.innerHTML='';}
function renderBugReportModalHTML(){
  return `<div class="legal-overlay" onclick="if(event.target===this)closeBugReportModal()">
    <div class="legal-box" style="max-width:480px;max-height:none">
      <div class="legal-header">
        <div style="font-weight:600;font-size:14px">🐛 Report a bug</div>
        <button class="legal-close" onclick="closeBugReportModal()">✕</button>
      </div>
      <div class="legal-body">
        <div class="ibox ibox-blue" style="margin-bottom:12px">This goes straight to the Chairman and President. Describe what happened and, if you can, attach a screenshot.</div>
        <div class="frow"><label class="flabel">What went wrong?</label>
          <textarea id="bug-desc" rows="4" placeholder="e.g. When I tried to place a limit order on ACME, the price field reset to 0 and the button did nothing..."></textarea>
        </div>
        <div class="frow"><label class="flabel">Screenshot (optional, image files up to 5MB)</label>
          <input type="file" id="bug-screenshot" accept="image/*">
        </div>
        <button class="btn btn-primary" id="bug-submit-btn" onclick="submitBugReport()" style="width:100%">Send report</button>
      </div>
    </div>
  </div>`;
}
async function uploadBugScreenshot(file){
  const ext=(file.name.split('.').pop()||'png').toLowerCase().replace(/[^a-z0-9]/g,'').slice(0,8)||'png';
  const path=uid()+'.'+ext;
  const r=await fetch(SUPABASE_URL+'/storage/v1/object/bug-screenshots/'+path,{
    method:'POST',
    headers:{'apikey':SUPABASE_ANON_KEY,'Authorization':'Bearer '+SUPABASE_ANON_KEY,'Content-Type':file.type||'application/octet-stream'},
    body:file
  });
  if(!r.ok)throw new Error(await r.text());
  return SUPABASE_URL+'/storage/v1/object/public/bug-screenshots/'+path;
}
async function submitBugReport(){
  const u=cu();if(!u)return;
  const desc=(get('bug-desc')?.value||'').trim();
  if(desc.length<10)return toast('Please describe the bug in at least 10 characters');
  const fileInput=get('bug-screenshot');
  const file=fileInput&&fileInput.files&&fileInput.files[0];
  if(file&&file.size>5*1024*1024)return toast('Screenshot must be under 5MB');
  if(file&&!file.type.startsWith('image/'))return toast('Screenshot must be an image file');
  const btn=get('bug-submit-btn');if(btn){btn.disabled=true;btn.textContent='Sending…';}
  try{
    let screenshotUrl=null;
    if(file)screenshotUrl=await uploadBugScreenshot(file);
    // Runs server-side (rpc_submit_bug_report), which derives user_id and
    // user_name from the caller rather than accepting them.
    const rec=await sb.rpc('rpc_submit_bug_report',{p_description:desc,
      p_screenshot_url:screenshotUrl,p_page_url:window.location.href});
    DB.bugReports.unshift(rec);
    afterServerEvent();
    closeBugReportModal();
    clearDraft('bug-desc');toast('🐛 Bug report sent to the Chairman and President');
    render();
  }catch(e){
    toast('Failed to send bug report: '+(e.message||e));
    if(btn){btn.disabled=false;btn.textContent='Send report';}
  }
}
async function resolveBugReport(reportId){
  const r=DB.bugReports.find(x=>x.id===reportId);if(!r)return;
  const u=cu();
  // Runs server-side (rpc_admin_resolve_bug_report) -- this had NO check
  // at all before.
  let res;
  try{res=await sb.rpc('rpc_admin_resolve_bug_report',{p_report_id:reportId});}
  catch(e){return toast(rpcErrorMessage(e));}
  if(!res.resolved)return toast('This report was already resolved');
  r.status='resolved';r.resolved_by=u.name;
  toast('Bug report marked resolved');render();
}

// ═══════════════════════════════════════════════
// CONTACT ADMIN
// ═══════════════════════════════════════════════
function openContactAdminModal(){
  const root=document.getElementById('contact-modal-root');if(!root)return;
  root.innerHTML=renderContactAdminModalHTML();
  // Chairman/President emails aren't in bulk DB.users any more (see the
  // email-pii-exposure-fix migration) -- this modal is reachable from the
  // footer of every page, logged in or not, so it needs its own public RPC
  // rather than the Chairman/President-only bulk merge loadAll() does.
  safeRpc('rpc_get_leadership_contacts').then(rows=>{
    if(!rows)return;
    let changed=false;
    rows.forEach(r=>{const u=getUser(r.id);if(u&&u.email!==r.email){u.email=r.email;changed=true;}});
    if(changed&&root.innerHTML)root.innerHTML=renderContactAdminModalHTML();
  });
}
function closeContactAdminModal(){const root=document.getElementById('contact-modal-root');if(root)root.innerHTML='';}
const ADMIN_ROLE_ORDER={chairman:0,president:1,secretary:2,treasurer:3,compliance_officer:4};
const ADMIN_ROLE_LABELS={chairman:'Chairman',president:'President',secretary:'Secretary',treasurer:'Treasurer',compliance_officer:'Compliance Officer'};
function renderContactAdminModalHTML(){
  const u=cu();
  const officers=DB.users.filter(isChairman).sort((a,b)=>(ADMIN_ROLE_ORDER[a.role]??9)-(ADMIN_ROLE_ORDER[b.role]??9));
  return `<div class="legal-overlay" onclick="if(event.target===this)closeContactAdminModal()">
    <div class="legal-box" style="max-width:480px;max-height:none">
      <div class="legal-header">
        <div style="font-weight:600;font-size:14px">✉️ Contact Admin</div>
        <button class="legal-close" onclick="closeContactAdminModal()">✕</button>
      </div>
      <div class="legal-body">
        <div class="ibox ibox-blue" style="margin-bottom:12px">Click an officer's email below to contact them directly.</div>
        ${officers.length?`<div>${officers.map(o=>`<div style="display:flex;align-items:center;justify-content:space-between;padding:6px 0;border-bottom:1px solid var(--border)"><span style="font-size:13px">${esc(o.name)} <span class="badge b-gray" style="font-size:10px;margin-left:4px">${esc(ADMIN_ROLE_LABELS[o.role]||o.role)}</span></span><a href="mailto:${esc(o.email)}" class="legal-link" style="font-size:12px">${esc(o.email)}</a></div>`).join('')}</div>`:'<div class="empty">No officers to contact yet</div>'}
      </div>
    </div>
  </div>`;
}
// ═══════════════════════════════════════════════
// RENDER: LOGIN
// ═══════════════════════════════════════════════
function renderLogin(){
  const students=DB.users.filter(u=>u.role==='student'&&u.status==='approved');
  const companies=DB.users.filter(u=>u.role==='company'&&u.status==='approved');
  const roleOrder={chairman:0,president:1,secretary:2,treasurer:3,compliance_officer:4};
  const admins=DB.users.filter(u=>isAdmin(u)).sort((a,b)=>(roleOrder[a.role]??9)-(roleOrder[b.role]??9));
  const pending=DB.pending.length;
  if(UI.loginView==='forgot-email'){return `<div class="login-page"><div class="login-card"><div class="login-logo"><span class="jex">JEX</span></div><div class="login-sub">Forgot password — Step 1 of 3</div><div class="frow"><label class="flabel">Your email address</label><input type="email" id="forgot-email" placeholder="you@school.edu" onkeydown="if(event.key==='Enter')forgotStep1(get('forgot-email')?.value)"></div><div class="login-actions"><button class="btn btn-primary" onclick="forgotStep1(get('forgot-email')?.value)">Continue</button><button class="btn" onclick="UI.loginView='select';render()">Back</button></div></div></div>`;}
  if(UI.loginView==='forgot-secq'){const u=getUser(UI.forgotUserId);return `<div class="login-page"><div class="login-card"><div class="login-logo"><span class="jex">JEX</span></div><div class="login-sub">Forgot password — Step 2 of 3</div><div class="ibox ibox-blue" style="margin-bottom:12px">Account: <strong>${esc(u?.name)}</strong></div><div class="frow"><label class="flabel">${esc(u?.sec_q||'Security question')}</label><input type="text" id="forgot-ans" placeholder="Your answer" autocomplete="off" onkeydown="if(event.key==='Enter')forgotStep2(get('forgot-ans')?.value)"></div><div style="font-size:12px;color:var(--text2);margin-bottom:12px">Answers are not case-sensitive.</div><div class="login-actions"><button class="btn btn-primary" onclick="forgotStep2(get('forgot-ans')?.value)">Continue</button><button class="btn" onclick="UI.loginView='forgot-email';render()">Back</button></div></div></div>`;}
  if(UI.loginView==='forgot-newpw'){return `<div class="login-page"><div class="login-card"><div class="login-logo"><span class="jex">JEX</span></div><div class="login-sub">Forgot password — Step 3 of 3</div><div class="success-box">Security question answered correctly.</div><div class="frow"><label class="flabel">New password</label><div class="pw-wrap"><input type="password" id="forgot-pw1" placeholder="New password (min 6 characters)"><button type="button" class="pw-eye" onclick="togglePw('forgot-pw1')" tabindex="-1">👁</button></div></div><div class="frow"><label class="flabel">Confirm new password</label><div class="pw-wrap"><input type="password" id="forgot-pw2" placeholder="Repeat new password"><button type="button" class="pw-eye" onclick="togglePw('forgot-pw2')" tabindex="-1">👁</button></div></div><div class="login-actions"><button class="btn btn-primary" onclick="forgotStep3(get('forgot-pw1')?.value,get('forgot-pw2')?.value)">Reset password</button><button class="btn" onclick="UI.loginView='select';render()">Cancel</button></div></div></div>`;}
  if(UI.loginView==='recover-pw'){return `<div class="login-page"><div class="login-card"><div class="login-logo"><span class="jex">JEX</span></div><div class="login-sub">Set a new password</div><div class="ibox ibox-blue" style="margin-bottom:12px">You followed a password reset link. Choose a new password below.</div><div class="frow"><label class="flabel">New password</label><div class="pw-wrap"><input type="password" id="recover-pw1" placeholder="New password (min 6 characters)"><button type="button" class="pw-eye" onclick="togglePw('recover-pw1')" tabindex="-1">👁</button></div></div><div class="frow"><label class="flabel">Confirm new password</label><div class="pw-wrap"><input type="password" id="recover-pw2" placeholder="Repeat new password"><button type="button" class="pw-eye" onclick="togglePw('recover-pw2')" tabindex="-1">👁</button></div></div><div class="login-actions"><button class="btn btn-primary" onclick="finishPasswordRecovery(get('recover-pw1')?.value,get('recover-pw2')?.value)">Set password</button></div></div></div>`;}
  if(UI.loginView==='register'){
    const ga=UI.googleAuth;
    const gaName=ga?esc(ga.name||''):'';
    const gaEmail=ga?esc(ga.email||''):'';
    const gaUsername=ga?esc(genUsernameFromEmail(ga.email)):'';
    const gaBanner=ga?`<div class="ibox ibox-blue" style="margin-bottom:12px">🔵 Continuing with Google as <strong>${gaEmail}</strong> — no password needed.</div>`
      :`<button type="button" class="google-btn" style="margin-bottom:14px" onclick="signInWithGoogle()">${GOOGLE_G_SVG}<span>Sign up with Google</span></button><div style="text-align:center;font-size:11px;color:var(--text2);margin:-8px 0 14px">or fill in the form below</div>`;
    const studentSecretFields=ga?'':`<div class="frow"><label class="flabel">Password (min 6 characters)</label><div class="pw-wrap"><input type="password" id="reg-pw" placeholder="Choose a password"><button type="button" class="pw-eye" onclick="togglePw('reg-pw')" tabindex="-1">👁</button></div></div>
<div class="frow"><label class="flabel">Security question</label>${secQSelect('reg')}</div><div class="frow"><label class="flabel">Security answer</label><input type="text" id="reg-secq-answer" placeholder="Your answer" autocomplete="off"></div>`;
    const coSecretFields=ga?'':`<div class="frow"><label class="flabel">Password (min 6 characters)</label><div class="pw-wrap"><input type="password" id="reg-co-pw" placeholder="Choose a password"><button type="button" class="pw-eye" onclick="togglePw('reg-co-pw')" tabindex="-1">👁</button></div></div>`;
    const coSecQFields=ga?'':`<div class="frow"><label class="flabel">Security question</label>${secQSelect('reg-co')}</div><div class="frow"><label class="flabel">Security answer</label><input type="text" id="reg-co-secq-answer" placeholder="Your answer" autocomplete="off"></div>`;
    return `<div class="login-page"><div class="login-card"><div class="login-logo"><span class="jex">JEX</span></div><div class="login-sub">Create an account</div>${gaBanner}<div class="reg-tabs"><button class="reg-tab active" id="reg-tab-student" onclick="switchRegTab('student')">Student</button><button class="reg-tab" id="reg-tab-company" onclick="switchRegTab('company')">Company</button></div><div id="reg-student-fields"><div class="frow"><label class="flabel">Full name</label><input type="text" id="reg-name" placeholder="Your name" value="${gaName}"></div><div class="frow"><label class="flabel">Username</label><input type="text" id="reg-username" placeholder="e.g. arielk" autocomplete="username" value="${gaUsername}"></div><div class="frow"><label class="flabel">Email</label><input type="email" id="reg-email" placeholder="you@school.edu" value="${gaEmail}" ${ga?'readonly':''} oninput="onRegEmailChanged('reg')"></div><div id="reg-email-verify">${ga?'':renderRegEmailVerifyHTML('reg')}</div>${studentSecretFields}</div><div id="reg-company-fields" style="display:none"><div class="frow"><label class="flabel">Company name</label><input type="text" id="reg-co-name" placeholder="e.g. Acme Corp" value="${gaName}"></div><div class="frow"><label class="flabel">Username</label><input type="text" id="reg-co-username" placeholder="e.g. acmecorp" autocomplete="username" value="${gaUsername}"></div><div class="frow"><label class="flabel">Email</label><input type="email" id="reg-co-email" placeholder="you@school.edu" value="${gaEmail}" ${ga?'readonly':''} oninput="onRegEmailChanged('reg-co')"></div><div id="reg-co-email-verify">${ga?'':renderRegEmailVerifyHTML('reg-co')}</div>${coSecretFields}<div class="frow"><label class="flabel">Brief description</label><input type="text" id="reg-co-desc" placeholder="e.g. Renewable energy startup"></div><div class="ibox ibox-blue" style="margin-bottom:10px;font-size:12px">After your IPO is approved, you can invite up to 3 founders from My Stock → Founders.</div>${coSecQFields}</div><div style="font-size:12px;color:var(--text2);margin-bottom:12px">Your account will be reviewed before you can sign in. Your classroom will be assigned by your teacher after approval.</div><div class="frow" style="display:flex;align-items:flex-start;gap:8px"><input type="checkbox" id="reg-agree-tos" aria-label="I agree to the Terms of Service, Bylaws, and Privacy Policy" style="width:auto;margin-top:2px"><span style="font-size:12px;color:var(--text2)">I agree to the <a class="legal-link" onclick="openLegalModal('tos')">Terms of Service</a>, <a class="legal-link" onclick="openLegalModal('bylaws')">Bylaws</a>, and <a class="legal-link" onclick="openLegalModal('privacy')">Privacy Policy</a>.</span></div><div class="login-actions"><button class="btn btn-primary" onclick="busy(this,&quot;Submitting…&quot;,doRegister)">Submit for approval</button><button class="btn" onclick="UI.googleAuth=null;UI.loginView='select';render()">Back</button></div></div></div>`;}
  if(!['admin','company','student'].includes(UI.loginTab))UI.loginTab='student';
  const tabCounts={admin:admins.length,company:companies.length,student:students.length};
  return `<div class="login-page"><div class="login-card"><div class="login-logo"><span class="jex">JEX</span></div><div class="login-tagline">JTED Stock Exchange</div>
  <div class="reg-tabs">
    <button class="reg-tab ${UI.loginTab==='admin'?'active':''}" onclick="switchLoginTab('admin')">Administrators${pending?'<span class="badge b-blue" style="margin-left:4px">'+pending+' pending</span>':''}</button>
    <button class="reg-tab ${UI.loginTab==='company'?'active':''}" onclick="switchLoginTab('company')">Companies</button>
    <button class="reg-tab ${UI.loginTab==='student'?'active':''}" onclick="switchLoginTab('student')">Students</button>
  </div>
  ${UI.loginTab!=='admin'?`<button type="button" class="google-btn" style="margin-bottom:14px" onclick="signInWithGoogle()">${GOOGLE_G_SVG}<span>Sign in with Google</span></button><div style="text-align:center;font-size:11px;color:var(--text2);margin:-8px 0 14px">or use a username and password</div>`:''}
  <div class="login-heading">Log in</div>
  <div class="frow"><label class="flabel">Username or Email</label><input type="text" id="login-username" placeholder="username or you@school.edu" value="${esc(UI.loginUsername)}" autocomplete="username" onkeydown="if(event.key==='Enter')loginByForm()"></div>
  <div class="frow"><label class="flabel">Password</label><div class="pw-wrap"><input type="password" id="login-password" placeholder="Enter password" autocomplete="current-password" onkeydown="if(event.key==='Enter')loginByForm()"><button type="button" class="pw-eye" onclick="togglePw('login-password')" tabindex="-1">👁</button></div></div>
  ${UI.loginError?`<div class="login-error">${esc(UI.loginError)}</div>`:''}
  <div class="login-actions"><button class="btn btn-primary" onclick="loginByForm()">Log in</button></div>
  <div class="login-forgot"><button class="link-btn" onclick="UI.loginView='forgot-email';render()">Forgot password?</button></div>
  <div class="login-signup">Don't have an account? <a class="signup-link" onclick="openRegisterView()">Sign up</a></div></div></div>`;
}
function switchRegTab(type){document.querySelectorAll('.reg-tab').forEach(t=>t.classList.remove('active'));const tab=get('reg-tab-'+type);if(tab)tab.classList.add('active');get('reg-student-fields').style.display=type==='student'?'':'none';get('reg-company-fields').style.display=type==='company'?'':'none';}
function doRegister(){
  if(!get('reg-agree-tos')?.checked)return toast('You must agree to the Terms of Service to register');
  const active=document.querySelector('.reg-tab.active');const type=active?.id==='reg-tab-company'?'company':'student';
  const prefix=type==='student'?'reg':'reg-co';
  const email=norm((get(prefix+'-email')?.value||'').trim());
  const ga=UI.googleAuth;
  if(ga){
    if(norm(ga.email)!==email)return toast('Email must match your Google account');
    if(type==='student')return registerStudent(get('reg-name')?.value,get('reg-username')?.value,get('reg-email')?.value,null,null,null,true,'google',ga.authUid);
    else return registerCompany(get('reg-co-name')?.value,get('reg-co-username')?.value,get('reg-co-email')?.value,null,get('reg-co-desc')?.value,null,null,true,'google',ga.authUid);
    return;
  }
  const vState=UI.regVerify[prefix];
  const isVerified=!!(vState&&vState.status==='verified'&&vState.email===email);
  if(emailjsReady()&&!isVerified)return toast('Please verify your email address before submitting');
  if(type==='student')return registerStudent(get('reg-name')?.value,get('reg-username')?.value,get('reg-email')?.value,get('reg-pw')?.value,get('reg-secq')?.value,get('reg-secq-answer')?.value,isVerified);
  else return registerCompany(get('reg-co-name')?.value,get('reg-co-username')?.value,get('reg-co-email')?.value,get('reg-co-pw')?.value,get('reg-co-desc')?.value,get('reg-co-secq')?.value,get('reg-co-secq-answer')?.value,isVerified);
}

// ═══════════════════════════════════════════════
// RENDER: CHROME
// ═══════════════════════════════════════════════
// Initials for the avatar chip. Guarded because renderTopbar() is on EVERY
// signed-in page: if it throws, the user has no app at all and no way out of
// it from the browser. A row whose name is null should cost them an empty
// avatar, not the whole exchange.
function userInitials(name){
  // By character, not UTF-16 unit: x[0] of "🚀" is half an emoji and drew �.
  return Array.from(String(name==null?'':name).trim().split(/\s+/)
    .map(x=>Array.from(x)[0]||'').join('')).slice(0,2).join('').toUpperCase();
}
// A positive whole number of shares, or 0. parseInt read "1.5" as 1 and
// "1e3" as 1 and traded that, with nothing on screen to say so.
function wholeQty(v){const n=typeof v==='number'?v:Number(String(v??'').trim());return Number.isInteger(n)&&n>0?n:0;}
function renderTopbar(){
  const u=cu();
  const unread=myUnreadCount();
  const isLight=document.body.classList.contains('light-mode');
  const bellBtn=u.role==='student'||u.role==='company'?`<button class="logout-btn" style="position:relative;padding:3px 10px" onclick="UI.navTab='notifications';render()">
    🔔${unread?`<span style="position:absolute;top:-4px;right:-4px;background:var(--red);color:white;font-size:10px;min-width:16px;height:16px;border-radius:8px;display:flex;align-items:center;justify-content:center;font-weight:600">${unread}</span>`:''}
  </button>`:'';
  const rtConnected=_realtimeChannels.length>0;
  return `<div class="topbar"><div class="logo"><span class="jex">JEX</span><span class="sep"></span><span class="full">JTED Stock Exchange</span><span style="font-size:10px;margin-left:8px;color:${rtConnected?'var(--green)':'var(--text3)'}" title="${rtConnected?'Real-time connected':'Polling mode'}">${rtConnected?'●':'○'}</span></div><div class="user-pill"><div class="avatar ${avatarClass(u.role)}">${esc(userInitials(u.name))}</div><span>${esc(u.name||'')}</span>${roleBadge(u.role)}${bellBtn}<button class="logout-btn" onclick="openBugReportModal()" title="Report a bug">🐛</button><button class="theme-btn" onclick="toggleTheme()" title="Toggle light/dark mode">${isLight?'🌙':'☀️'}</button><button class="logout-btn" onclick="logout()">sign out</button></div></div>`;
}
function toggleTheme(){
  document.body.classList.toggle('light-mode');
  try{localStorage.setItem('jex-theme',document.body.classList.contains('light-mode')?'light':'dark');}catch(e){}
  // Re-render topbar only
  const tb=document.querySelector('.topbar');if(tb)tb.outerHTML=renderTopbar();
  render();
}
function renderBanner(){
  const s=DB.session,cls=s.status==='open'?'s-open':s.status==='paused'?'s-paused':'s-closed';
  // Was computed but never actually included in the returned HTML below --
  // Practice Mode has been silently missing its own banner this whole time.
  const _pracBanner=s&&s.practice_mode?'<div style="background:#f0a500;color:#000;text-align:center;padding:4px 12px;font-size:12px;font-weight:700">🎮 PRACTICE MODE — trades do not count toward rankings</div>':'';
  const _devBanner=s&&s.dev_mode?'<div style="background:#5b3ec9;color:#fff;text-align:center;padding:4px 12px;font-size:12px;font-weight:700">🛠️ DEV MODE — testing only, not visible to students</div>':'';
  const timer=s.ends_at?'<span id="timer-el" class="timer">...</span>':'';
  const u=cu();const canControl=isAdmin(u);
  // Session open/pause/close is Chairman/President only (isChairman() already covers
  // both roles) — a narrower gate than the other admin controls on this banner, like
  // deleting announcements, which stay open to every officer.
  const canControlSession=isChairman(u);
  const ann=DB.announcements&&DB.announcements[0]||null;
  let annHtml='';
  if(ann){
    const annColor=ann.level==='urgent'?'background:rgba(255,77,106,0.12);border-bottom:1px solid rgba(255,77,106,0.25);color:#ff4d6a':ann.level==='warning'?'background:rgba(240,165,0,0.1);border-bottom:1px solid rgba(240,165,0,0.2);color:var(--amber)':'background:rgba(55,138,221,0.08);border-bottom:1px solid rgba(55,138,221,0.2);color:#85B7EB';
    const delBtn=canControl?('<button class="btn btn-sm btn-danger" style="font-size:11px;padding:2px 8px;flex-shrink:0" onclick="deleteAnnouncement(&#39;'+ann.id+'&#39;)">&#x2715;</button>'):'';
    annHtml='<div style="'+annColor+';padding:8px 20px;font-size:13px;display:flex;align-items:center;justify-content:space-between;gap:8px"><span style="min-width:0;overflow-wrap:anywhere">📢 <strong>'+esc(ann.title)+'</strong>'+(ann.body?' — '+esc(ann.body):'')+' <span style="font-size:11px;opacity:0.7;margin-left:8px">'+esc(ann.author_name||'')+' · '+(ann.ts||'')+'</span></span>'+delBtn+'</div>';
  }
  let sessionBtns='';
  if(canControlSession){
    const openBtn=s.status!=='open'?'<button class="btn btn-sm btn-success" onclick="setSession(&quot;open&quot;)">Open</button>':'';
    const pauseBtn=s.status==='open'?'<button class="btn btn-sm" style="border-color:var(--amber);color:var(--amber)" onclick="setSession(&quot;paused&quot;)">Pause</button>':'';
    const closeBtn=s.status!=='closed'?'<button class="btn btn-sm btn-danger" onclick="setSession(&quot;closed&quot;)">Close</button>':'';
    sessionBtns='<div style="display:flex;gap:6px">'+openBtn+' '+pauseBtn+' '+closeBtn+'</div>';
  }
  return _devBanner+_pracBanner+annHtml+'<div class="session-banner '+cls+'"><span>'+s.label+timer+'</span>'+sessionBtns+'</div>';
}
// The tabs each role's nav offers.
function navTabsFor(u){
  let tabs;
  if(isChairman(u))tabs=[['admin','Admin'],['market','Market'],['funds','Funds'],['leaderboard','Leaderboard'],['trades','All trades'],['settings','Settings']];
  else if(isAdmin(u))tabs=[['admin','Admin'],['market','Market'],['funds','Funds'],['settings','Settings']];
  else if(u.role==='company')tabs=[['market','Market'],['exchange','Exchange'],['portfolio','Portfolio'],['funds','Funds'],['news','News'],['mystock','My stock'],['notifications','🔔'+(myUnreadCount()?` <span class="badge b-red" style="font-size:10px">${myUnreadCount()}</span>`:'')],['settings','Settings']];
  else tabs=[['market','Market'],['exchange','Exchange'],['portfolio','Portfolio'],['funds','Funds'],['leaderboard','Leaderboard'],['orders','Orders'+(()=>{if(!UI.userId)return'';const u=DB.users.find(x=>x.id===UI.userId);if(!u)return'';const open=(DB.limitOrders||[]).filter(o=>o.user_id===u.id&&o.status==='open').length;const ah=(DB.limitOrders||[]).filter(o=>o.user_id===u.id&&o.status==='after_hours').length;const sl=(DB.stopLossOrders||[]).filter(s=>s.user_id===u.id&&s.status==='active').length;const tot=open+ah+sl;return tot?' <span class="badge b-amber" style="font-size:10px">'+tot+'</span>':''})()],['trades','Trades'],['notifications','🔔'+(myUnreadCount()?` <span class="badge b-red" style="font-size:10px">${myUnreadCount()}</span>`:'')],['settings','Settings']];
  return tabs;
}
function renderNav(){
  const u=cu();
  const tabs=navTabsFor(u);
  return `<div class="nav">${tabs.map(([k,v])=>PAGE_ROUTES.has(k)
    ?`<a class="nav-btn ${UI.navTab===k?'active':''}" href="${pageHref(k)}">${v}</a>`
    :`<button class="nav-btn ${UI.navTab===k?'active':''}" onclick="setTab('${k}')">${v}</button>`).join('')}</div>`;
}

// ═══════════════════════════════════════════════
// RENDER: NEWS (public feed)
// ═══════════════════════════════════════════════
function renderNewsFeed(){
  const u=cu();
  const items=DB.news.filter(n=>!isHiddenTestEntity(getCo(n.ticker)?.owner_id));
  // The company's owner and founders (rpc_delete_news), or an officer
  // moderating (rpc_admin_delete_news).
  const canDelete=n=>{const co=getCo(n.ticker);return !!co&&canModerateCompany(co);};
  if(!items.length)return`<div class="card"><div class="empty">No company news yet. Companies can post updates from their News tab.</div></div>`;
  return items.map(n=>`<div class="news-item">
    <div class="news-headline">${esc(n.headline)}</div>
    ${n.body?`<div class="news-body">${esc(n.body||"")}</div>`:''}
    <div class="news-meta" style="justify-content:space-between">
      <div style="display:flex;align-items:center;gap:10px">
        <span class="news-ticker">${n.ticker}</span>
        <span>${esc(n.company_name)}</span>
        <span>${n.ts||''}</span>
      </div>
      ${canDelete(n)?`<button class="btn btn-sm btn-danger" onclick="deleteNews('${n.id}')">Delete</button>`:''}
    </div>
  </div>`).join('');
}

// ═══════════════════════════════════════════════
// RENDER: MARKET
// ═══════════════════════════════════════════════
function renderCompanyPage(parentTicker){
  const co=getCo(parentTicker);if(!co)return'<div class="empty">Company not found</div>';
  const u=cu();
  // Blocks direct/deep-link access to a hidden test company's page (not just
  // hiding it from the listing table) -- otherwise anyone who knew or
  // guessed the ticker could still open ?ticker=TCO straight to its trade
  // panel while Dev Mode is off. Same uniform dev_mode-gated rule as
  // everywhere else test entities show up (see isHiddenTestEntity) -- no
  // per-viewer exception, so the on/off switch stays a single simple gate.
  if(isHiddenTestEntity(co.owner_id))return'<div class="empty">Company not found</div>';
  const allTickers=getCompanyTickers(parentTicker);
  const held=(holdings(u)[parentTicker])||0;
  const short=(shorts(u))[parentTicker];
  const chg=priceChg(co);
  const canTrade=u.role==='student'||u.role==='company';
  const isOwner=co.owner_id===u.id;
  const isCoFounder=DB.companyMembers.some(m=>m.company_user_id===co.owner_id&&m.student_id===u.id&&m.status==='accepted');
  const isMember=isOwner||isCoFounder;
  const baseMeta=DB.shareClasses.find(c=>c.ticker===parentTicker);
  const companyVotes=DB.votes.filter(v=>v.parent_ticker===parentTicker);
  const companyNews=DB.news.filter(n=>n.ticker===parentTicker).slice(0,10);
  const companyDivs=DB.dividends.filter(d=>d.ticker===parentTicker).reverse();
  // Newest 30, which is what "Recent trades" below claims to show. This
  // reversed the newest-first list FIRST and then took the head, so it was
  // showing this company's oldest 30 trades ever -- on a page a student opens
  // right after trading, to see the trade they just made.
  const companyTrades=DB.trades.filter(t=>allTickers.includes(t.ticker)).slice(0,30);
  // Shareholders
  const shareholderMap=buildShareholderMap(allTickers);
  const shareholders=Object.values(shareholderMap);
  const totalCirculating=allTickers.reduce((s,t)=>{const c=getCo(t);return s+(c?c.shares-c.shares_avail:0);},0);

  const tab=UI.companyPageTab;

  let html=`<div id="company-page-content">
  <div style="display:flex;align-items:center;gap:10px;margin-bottom:16px;flex-wrap:wrap">
    <button class="btn btn-sm" onclick="closeCompanyPage()">← Market</button>
    ${co.logo?`<img src="${esc(co.logo)}" style="width:40px;height:40px;object-fit:cover;border-radius:8px;border:1px solid var(--border)">`:''}
    <div style="flex:1;min-width:0">
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
        <span style="font-size:18px;font-weight:500">${esc(co.name)}</span>
        ${isHalted(parentTicker)?`<span class="badge b-red">⚠️ Trading halted${esc((()=>{const h=DB.halts.find(x=>x.ticker===parentTicker);return h?' — '+h.reason:'';})())}</span>`:''}
        ${pendingDelisting(parentTicker)?`<span class="badge b-red">📋 Applying to delist — ${esc(DELIST_KIND_LABEL[pendingDelisting(parentTicker).kind]||pendingDelisting(parentTicker).kind)}</span>`:''}
        ${baseMeta?'<span class="badge b-amber">Class '+baseMeta.class+' · '+baseMeta.votes_per_share+'v</span>':''}
        <span class="badge b-gray" style="font-family:var(--mono)">${parentTicker}</span>
        ${canTrade?'<button class="wstar '+(isWatched(parentTicker)?'on':'')+'" onclick="toggleWatchAndRefresh(&quot;'+parentTicker+'&quot;)">'+(isWatched(parentTicker)?'★':'☆')+'</button>':''}
      </div>
      <div style="font-size:13px;color:var(--text2);margin-top:2px">${esc(co.description||'')}</div>
    </div>
    <div style="text-align:right">
      <div style="font-size:28px;font-weight:500;font-family:var(--mono)">${fmt(co.price)}</div>
      <div class="${chg>=0?'price-up':'price-down'}" style="font-size:14px">${fmtChg(chg)}</div>
    </div>
  </div>

  <div class="tab-row" style="margin-bottom:16px">
    <button class="tab ${tab==='overview'?'active':''}" onclick="UI.companyPageTab='overview';render()">Overview</button>
    <button class="tab ${tab==='trade'?'active':''}" onclick="UI.companyPageTab='trade';render()">${canTrade?'Trade':'Trade'}</button>

    ${co.is_index_fund?'':`<button class="tab ${tab==='news'?'active':''}" onclick="UI.companyPageTab='news';render()">News ${companyNews.length?'<span class="badge b-amber" style="margin-left:4px">'+companyNews.length+'</span>':''}</button>
    <button class="tab ${tab==='votes'?'active':''}" onclick="UI.companyPageTab='votes';render()">Votes ${companyVotes.filter(isVoteOpen).length?'<span class="badge b-green" style="margin-left:4px">'+companyVotes.filter(isVoteOpen).length+'</span>':''}</button>`}
    <button class="tab ${tab==='shareholders'?'active':''}" onclick="UI.companyPageTab='shareholders';render()">${co.is_index_fund?'Holders':'Shareholders'}</button>
    ${co.is_index_fund?'':`<button class="tab ${tab==='team'?'active':''}" onclick="UI.companyPageTab='team';render()">Team</button>
    <button class="tab ${tab==='financials'?'active':''}" onclick="UI.companyPageTab='financials';render()">Financials ${co.financials&&co.financials.length?'<span class="badge b-gray" style="margin-left:4px">'+co.financials.length+'</span>':''}</button>
    <button class="tab ${tab==='dividends'?'active':''}" onclick="UI.companyPageTab='dividends';render()">Dividends</button>`}
    ${canTrade?`<button class="tab ${tab==='alerts'?'active':''}" onclick="UI.companyPageTab='alerts';render()">🎯 Alerts ${DB.priceAlerts.filter(a=>a.user_id===u.id&&a.ticker===parentTicker&&!a.triggered).length?'<span class="badge b-blue" style="margin-left:4px">'+DB.priceAlerts.filter(a=>a.user_id===u.id&&a.ticker===parentTicker&&!a.triggered).length+'</span>':''}</button>`:''}
    <button class="tab ${tab==='trades'?'active':''}" onclick="UI.companyPageTab='trades';render()">Trade history</button>
  </div>`;
  // Index funds have no owner/company behind them -- if UI.companyPageTab
  // is left pointing at a tab that was just hidden above (e.g. navigated
  // here right after viewing a real company's Financials tab), fall back to
  // Overview instead of rendering a blank/broken tab body below.
  if(co.is_index_fund&&['news','votes','team','financials','dividends'].includes(tab)){UI.companyPageTab='overview';return renderCompanyPage(parentTicker);}

  if(tab==='overview'&&co.is_index_fund){
    // No owner, no IPO, no share classes, no shorting -- none of the usual
    // company-overview concepts apply to an index tracker. Composition
    // mirrors the constituents table on the market page's index card.
    // co.index_classroom_id scopes this to just that classroom's basket
    // for a classroom index; null (JXI itself) means the whole exchange.
    const idx=computeIndex(co.index_classroom_id||null);
    html+='<div class="grid4" style="margin-bottom:14px">'
      +'<div class="mcard"><div class="mlabel">Price</div><div class="mval" style="font-family:var(--mono)">'+fmt(co.price)+'</div></div>'
      +'<div class="mcard"><div class="mlabel">Holders</div><div class="mval">'+shareholders.length+'</div></div>'
      +'<div class="mcard"><div class="mlabel">Units outstanding</div><div class="mval">'+co.shares.toLocaleString()+'</div></div>'
      +'<div class="mcard"><div class="mlabel">Constituents</div><div class="mval">'+idx.constituents.length+'</div></div>'
      +'</div>'
      +'<div class="ibox ibox-blue" style="margin-bottom:14px">'+esc(co.description||'Tracks an equal-weighted average of its constituent companies. Price updates automatically to match the live index value and can\'t be manually adjusted. Buying mints new units at the live price; selling redeems them, so there\'s no fixed share supply.')+'</div>';
    html+='<div class="card"><div class="section-title">Composition</div><table><thead><tr><th>Company</th><th>Ticker</th><th class="r">Price</th><th class="r">Today</th></tr></thead>'
      +'<tbody>'+idx.constituents.map(c=>{const cco=getCo(c.ticker);const cchg=cco?priceChg(cco):0;return'<tr><td>'+esc(c.name)+'</td><td><span class="badge b-gray" style="font-family:var(--mono)">'+esc(c.ticker)+'</span></td><td class="r" style="font-family:var(--mono)">'+fmt(c.price)+'</td><td class="r '+(cchg>=0?'price-up':'price-down')+'">'+(cchg>=0?'+':'')+cchg.toFixed(2)+'%</td></tr>';}).join('')
      +'</tbody></table></div>';
  } else if(tab==='overview'){
    // Key stats
    const totalMktCap=allTickers.reduce((s,t)=>{const c=getCo(t);return s+(c?c.price*c.shares:0);},0);
    // Capital raised = total value of all shares sold from exchange pool
    const capitalRaised=capitalRaisedFor(allTickers);
    const owner=getUser(co.owner_id);
    // Short interest
    const totalShorted=DB.users.filter(u2=>u2.role==='student').reduce((s,u2)=>{
      const sh=u2.shorts||{};
      return s+allTickers.reduce((ts,t)=>ts+(sh[t]?.qty||0),0);
    },0);
    const totalFloat=allTickers.reduce((s,t)=>{const c=getCo(t);return s+(c?c.shares-c.shares_avail:0);},0);
    const shortInterestPct=totalFloat>0?Math.round(totalShorted/totalFloat*1000)/10:0;
    html+='<div class="grid4" style="margin-bottom:14px">'
      +'<div class="mcard"><div class="mlabel">Price</div><div class="mval" style="font-family:var(--mono)">'+fmt(co.price)+'</div></div>'
      +'<div class="mcard"><div class="mlabel">Total market cap</div><div class="mval" style="font-family:var(--mono)">'+fmt(totalMktCap)+'</div></div>'
      +'<div class="mcard"><div class="mlabel">Shareholders</div><div class="mval">'+shareholders.length+'</div></div>'
      +'<div class="mcard"><div class="mlabel">In circulation</div><div class="mval">'+totalCirculating.toLocaleString()+'</div></div>'
      +'</div>'
      +'<div class="grid4" style="margin-bottom:14px">'
      +(()=>{const hs=calcHealthScore(co);return hs!=null?'<div class="mcard"><div class="mlabel">Company health'+infoBubble('A 0-100 score combining price stability (up to ±20), the cash cushion the company holds relative to its market cap (up to +15), short-seller interest against it (up to -15), and dividend history (+5 to +10). Starts from a baseline of 50.')+'</div><div class="mval '+(hs>=70?'green':hs>=40?'':'red')+'" style="font-size:20px">'+hs+'/100</div><div style="font-size:10px;color:var(--text2);margin-top:2px">'+(hs>=70?'✓ Healthy':hs>=40?'⚠ Moderate':'✗ At risk')+'</div></div>':''})()
      +'<div class="mcard"><div class="mlabel">Short interest</div><div class="mval '+(shortInterestPct>20?'red':'')+'">'+shortInterestPct+'%</div><div style="font-size:11px;color:var(--text2);margin-top:2px">'+totalShorted+' shares short</div></div>'
      +'<div class="mcard"><div class="mlabel">Capital raised (IPO)</div><div class="mval" style="font-family:var(--mono);color:var(--green)">'+fmt(capitalRaised)+'</div></div>'
      +'<div class="mcard"><div class="mlabel">Company cash</div><div class="mval" style="font-family:var(--mono)">'+(owner?fmt(owner.cash):'—')+'</div><div style="font-size:10px;color:var(--text2);margin-top:2px">After dividends & buybacks</div></div>'
      +'<div class="mcard"><div class="mlabel">Available shares</div><div class="mval">'+allTickers.reduce((s,t)=>{const c=getCo(t);return s+(c?c.shares_avail:0);},0).toLocaleString()+'</div></div>'
      +'</div>'

    // Funding goal, if the company has set one
    if(co.funding_goal){
      const fundPct=Math.min(100,Math.round(capitalRaised/co.funding_goal*100));
      html+='<div class="card"><div class="section-title">Funding goal</div>'
        +'<div style="display:flex;justify-content:space-between;font-size:13px;margin-bottom:6px"><span style="font-weight:500">'+fmt(capitalRaised)+' raised</span><span style="color:var(--text2)">of '+fmt(co.funding_goal)+' goal ('+fundPct+'%)</span></div>'
        +'<div class="sbar-bg" style="height:8px"><div class="sbar-fill" style="height:8px;width:'+fundPct+'%;background:'+(fundPct>=100?'var(--green)':'var(--blue)')+'"></div></div>'
        +(co.use_of_funds?'<div style="font-size:13px;color:var(--text2);margin-top:10px;white-space:pre-wrap">'+esc(co.use_of_funds)+'</div>':'')
        +'</div>';
    }

    // Latest financials, if the company has posted any
    if(co.financials&&co.financials.length){
      const lf=co.financials[0];
      html+='<div class="card" style="cursor:pointer" onclick="UI.companyPageTab=&quot;financials&quot;;render()"><div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px"><div class="section-title" style="margin-bottom:0">Latest financials — '+esc(lf.period)+'</div><span style="font-size:12px;color:var(--blue)">View all →</span></div><div class="grid3"><div class="mcard"><div class="mlabel">Revenue</div><div class="mval" style="font-family:var(--mono)">'+fmt(lf.revenue)+'</div></div><div class="mcard"><div class="mlabel">Profit</div><div class="mval" style="font-family:var(--mono);color:'+(lf.profit>=0?'var(--green)':'var(--red)')+'">'+fmt(lf.profit)+'</div></div><div class="mcard"><div class="mlabel">Margin</div><div class="mval" style="font-family:var(--mono)">'+(lf.revenue>0?Math.round(lf.profit/lf.revenue*100)+'%':'—')+'</div></div></div></div>';
    }

    // All share classes
    html+='<div class="card"><div class="section-title">Share classes</div>';
    allTickers.forEach(ticker=>{
      const stock=getCo(ticker);if(!stock)return;
      const meta=getClassMeta(ticker);
      const chartId='cp-chart-'+ticker;
      const classLabel=meta?'Class '+meta.class:'Common';
      const classColor=meta?(meta.class==='A'?'b-blue':meta.class==='B'?'b-amber':'b-teal'):'b-gray';
      html+='<div style="display:grid;grid-template-columns:2fr 1fr 1fr 1fr 1fr;gap:12px;align-items:center;padding:10px 0;border-bottom:1px solid var(--border)">'
        +'<div><div style="display:flex;align-items:center;gap:6px;margin-bottom:2px"><span style="font-family:var(--mono);font-weight:500">'+ticker+'</span><span class="badge '+classColor+'">'+classLabel+'</span>'+(meta&&meta.restricted?'<span class="badge b-red">Restricted</span>':'')+'</div>'
        +'<div style="font-size:11px;color:var(--text2)">'+(meta?meta.votes_per_share+' vote'+(meta.votes_per_share!==1?'s':'')+'/share':'1 vote/share')
        +(meta&&meta.ticker!==meta.parent_ticker?' · converts to '+ratioLabel(meta,meta.parent_ticker):'')+'</div></div>'
        +'<div><div style="font-size:11px;color:var(--text2);margin-bottom:2px">Price</div><div style="font-family:var(--mono);font-weight:500">'+fmt(stock.price)+'</div></div>'
        +'<div><div style="font-size:11px;color:var(--text2);margin-bottom:2px">Change</div><div id="chg-badge-'+chartId+'" class="'+tickerChgClass(chartId,stock)+'" style="font-family:var(--mono)">'+tickerChgBadgeHtml(chartId,stock)+'</div></div>'
        +'<div><div style="font-size:11px;color:var(--text2);margin-bottom:2px">Available</div><div style="font-size:13px">'+stock.shares_avail.toLocaleString()+' / '+stock.shares.toLocaleString()+'</div></div>'
        +'<div><div style="font-size:11px;color:var(--text2);margin-bottom:2px">Mkt cap</div><div style="font-family:var(--mono);font-size:13px">'+fmt(stock.price*stock.shares)+'</div></div>'
        +'</div>';
    });
    html+=renderConversionPanel(co,u);
    html+='</div>';
  }
  if(tab==='overview'){
    // Price charts -- shared by both branches above (index funds still get
    // their own price chart, just none of the company-specific sections).
    html+='<div class="card"><div class="section-title">Price charts</div>'
      +'<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:16px">';
    allTickers.forEach(ticker=>{
      const stock=getCo(ticker);if(!stock)return;
      const meta=getClassMeta(ticker);
      const chartId='cp-chart-'+ticker;
      // An index fund with zero live constituents has nothing real behind
      // its price -- price_history can still hold points from before its
      // last constituent delisted (e.g. Dev Mode testing companies that
      // got hidden again once Dev Mode ended), and drawing those as a
      // normal-looking chart implies live market movement that isn't
      // actually happening right now. Matches renderIndexCard()'s own
      // "if(!idx.constituents.length)return''" guard on the Market page.
      if(stock.is_index_fund&&!computeIndex(stock.index_classroom_id||null).constituents.length){
        html+='<div><div style="margin-bottom:4px">'
          +'<div style="font-size:12px;font-weight:500;font-family:var(--mono);color:var(--text2)">'+ticker+'</div></div>'
          +'<div class="ibox ibox-blue" style="font-size:12px">No live constituents right now — the chart will start once companies are listed.</div></div>';
        return;
      }
      html+='<div><div style="margin-bottom:4px">'
        +'<div style="font-size:12px;font-weight:500;font-family:var(--mono);color:var(--text2)">'+ticker+(meta?' Class '+meta.class:'')+'</div></div>'
        +buildChartIntervalBar(chartId,stock)
        +'<div style="position:relative;height:140px"><canvas id="'+chartId+'"></canvas></div></div>';
    });
    html+='</div></div>';


  }

  else if(tab==='trade'){
    if(!canTrade){html+='<div class="card"><div class="empty">Sign in as a student or company to trade.</div></div>';}
    else{
      const mode=UI.panelMode;
      const book=getOrderBook(parentTicker);
      // Order book display
      html+='<div class="card" style="margin-bottom:14px"><div class="section-title" style="display:flex;align-items:center;justify-content:space-between"><span>Order book'+infoBubble('The list of limit orders waiting to be filled: bids are buy orders below or at their price, asks are sell orders at or above theirs. When a bid and ask cross, they match and trade instantly. If nothing crosses, orders sit here until they do (or a market order fills them from the JEX pool).')+' <span style="font-size:12px;font-weight:400;color:var(--text2)">'+parentTicker+'</span></span></div>';
      if(!book.bids.length&&!book.asks.length){
        html+='<div style="font-size:12px;color:var(--text2);padding:8px 0">No open limit orders — all trades go directly to JEX pool.</div>';
      } else {
        html+='<div style="display:grid;grid-template-columns:1fr 1fr;gap:16px">';
        // Asks (sells) - shown in red, best ask at top
        html+='<div><div style="font-size:11px;font-weight:600;color:var(--red);margin-bottom:6px;letter-spacing:0.5px">ASKS (sellers)</div>';
        if(book.asks.length){
          // Show up to 5 best asks
          book.asks.slice(0,5).forEach(o=>{
            const displayQty=o.iceberg_visible||o.qty;
            const isIceberg=o.iceberg_visible&&o.qty>o.iceberg_visible;
            const pct=book.asks[0]?Math.round((o.limit_price/book.asks[0].limit_price)*100):100;
            html+='<div style="display:flex;align-items:center;justify-content:space-between;padding:4px 8px;margin-bottom:3px;border-radius:4px;position:relative;overflow:hidden">'
              +'<div style="position:absolute;right:0;top:0;bottom:0;background:rgba(255,77,106,0.08);width:'+pct+'%"></div>'
              +'<span style="font-family:var(--mono);font-size:13px;font-weight:500;color:var(--red);position:relative">'+fmt(o.limit_price)+'</span>'
              +'<span style="font-size:12px;color:var(--text2);position:relative">'+displayQty+(isIceberg?'<span title="Iceberg order"> 🧊</span>':'')+' shares</span>'
              +'</div>';
          });
          if(book.asks.length>5)html+='<div style="font-size:11px;color:var(--text3);padding:2px 8px">+' +(book.asks.length-5)+' more</div>';
        } else html+='<div style="font-size:12px;color:var(--text3);padding:4px 8px">No asks</div>';
        html+='</div>';
        // Bids (buys) - shown in green, best bid at top
        html+='<div><div style="font-size:11px;font-weight:600;color:var(--green);margin-bottom:6px;letter-spacing:0.5px">BIDS (buyers)</div>';
        if(book.bids.length){
          book.bids.slice(0,5).forEach(o=>{
            const bidDisplayQty=o.iceberg_visible||o.qty;
            const isBidIceberg=o.iceberg_visible&&o.qty>o.iceberg_visible;
            const pct=book.bids[0]?Math.round((o.limit_price/book.bids[0].limit_price)*100):100;
            html+='<div style="display:flex;align-items:center;justify-content:space-between;padding:4px 8px;margin-bottom:3px;border-radius:4px;position:relative;overflow:hidden">'
              +'<div style="position:absolute;left:0;top:0;bottom:0;background:rgba(0,200,150,0.08);width:'+pct+'%"></div>'
              +'<span style="font-family:var(--mono);font-size:13px;font-weight:500;color:var(--green);position:relative">'+fmt(o.limit_price)+'</span>'
              +'<span style="font-size:12px;color:var(--text2);position:relative">'+bidDisplayQty+(isBidIceberg?'<span title="Iceberg order"> 🧊</span>':'')+' shares</span>'
              +'</div>';
          });
          if(book.bids.length>5)html+='<div style="font-size:11px;color:var(--text3);padding:2px 8px">+' +(book.bids.length-5)+' more</div>';
        } else html+='<div style="font-size:12px;color:var(--text3);padding:4px 8px">No bids</div>';
        html+='</div></div>';
        // Spread
        if(book.spread!==null){
          html+='<div style="display:flex;gap:16px;margin-top:10px;padding-top:10px;border-top:1px solid var(--border);font-size:12px">'
            +'<span style="color:var(--text2)">Best bid: <strong style="color:var(--green);font-family:var(--mono)">'+fmt(book.bestBid)+'</strong></span>'
            +'<span style="color:var(--text2)">Best ask: <strong style="color:var(--red);font-family:var(--mono)">'+fmt(book.bestAsk)+'</strong></span>'
            +'<span style="color:var(--text2)">Spread: <strong style="font-family:var(--mono)">'+fmt(book.spread)+'</strong></span>'
            +'</div>';
        }
      }
      html+='</div>';
      html+='<div class="grid4" style="margin-bottom:14px">'
        +'<div class="mcard"><div class="mlabel">Current price</div><div class="mval" style="font-family:var(--mono)">'+fmt(co.price)+'</div></div>'
        +'<div class="mcard"><div class="mlabel">Your cash</div><div class="mval" style="font-family:var(--mono)">'+fmt(u.cash)+'</div></div>'
        +'<div class="mcard"><div class="mlabel">You hold</div><div class="mval">'+held+' shares</div></div>'
        +'<div class="mcard"><div class="mlabel">Short position</div><div class="mval '+(short?'red':'')+'">'+( short?short.qty+' @ '+fmt(short.avgPrice):'—')+'</div></div>'
        +'</div>';
      // JXI (is_index_fund): only market buy/sell are wired up server-side
      // (see rpc_trade_buy/sell/short/cover_short's is_index_fund branches)
      // -- limit orders still assume order-book dynamics that don't apply
      // to a NAV-priced instrument, so that control stays hidden. Shorting
      // is enabled: it's collateral-backed borrowing against the live NAV,
      // same shape as any other stock, just priced off jxi_live_value()
      // instead of price-impact.
      const idxFund=!!co.is_index_fund;
      // An index with an empty basket is closed for OPENING trades -- there is
      // no defined price to open one against (see indexHasNoBasket). Closing
      // stays available so nobody is trapped in units they bought while the
      // basket still had companies in it. Showing the reason here rather than
      // only toasting on click: the price on the page looks perfectly normal,
      // so a disabled-looking button with no explanation reads as a glitch.
      const noBasket=indexHasNoBasket(co);
      // The mode is remembered across tickers and across a cover that closes
      // the position. With nothing left to cover, 'cover' drew no tab as
      // selected and an empty body -- just after a full cover, or on any other
      // stock opened next. Buy is the panel's own default.
      const effMode=coverFallback(mode,short);
      html+='<div class="card"><div class="ot-toggle">'
        +'<button class="ot-btn '+(effMode==='buy'?'ot-buy':'')+'" onclick="UI.panelMode=&quot;buy&quot;;render()">Buy</button>'
        +'<button class="ot-btn '+(effMode==='sell'?'ot-sell':'')+'" onclick="UI.panelMode=&quot;sell&quot;;render()">Sell</button>'
        +'<button class="ot-btn '+(effMode==='short'?'ot-short':'')+'" onclick="UI.panelMode=&quot;short&quot;;render()">Short</button>'
        +(short&&short.qty>0?'<button class="ot-btn '+(effMode==='cover'?'ot-cover':'')+'" onclick="UI.panelMode=&quot;cover&quot;;render()">Cover</button>':'')
        +'</div>';
      if(noBasket&&(effMode==='buy'||effMode==='short')){
        html+='<div class="ibox ibox-amber" style="font-size:12px">'+esc(emptyIndexMsg(co))
          +(held>0?' You can still sell the units you already hold.':'')+'</div>';
      } else if(effMode==='buy'){
        html+=(idxFund?'<p style="font-size:12px;color:var(--text2);margin-bottom:8px">Buys mint new units at the live index price — there\'s no fixed supply to run out of.</p>':
          '<p style="font-size:12px;color:var(--text2);margin-bottom:8px">Available: <strong>'+co.shares_avail+'</strong> of '+co.shares.toLocaleString()+'</p>')
          +'<div class="row" style="align-items:flex-end"><div class="frow" style="flex:1"><label class="flabel">Quantity</label><input type="number" id="cp-qty" value="1" min="1"'+(idxFund?'':' max="'+co.shares_avail+'"')+'></div>'
          +'<div style="padding-bottom:12px"><button class="btn btn-success" onclick="busy(this,&quot;Buying…&quot;,()=>cpTrade(&quot;buy&quot;))">Buy now</button></div></div>'
          +quickQtyButtonsHTML(parentTicker,'buy','cp-qty','cp-preview')
          +'<div id="cp-preview">'+impactPreview(co,1,'buy')+'</div>'
          +(idxFund?'':'<hr class="divider" style="margin:10px 0"><div style="font-size:12px;font-weight:500;margin-bottom:8px;color:var(--text2)">Or place a limit buy'+infoBubble('A limit order only fills at your chosen price or better, instead of the current market price right now. It may sit unfilled until the price crosses your limit, or fill instantly if it already has.')+'</div>'
          +'<div class="row" style="align-items:flex-end"><div class="frow" style="flex:1"><label class="flabel">Qty</label><input type="number" id="cp-lmt-qty" value="1" min="1"></div>'
          +'<div class="frow" style="flex:1"><label class="flabel">Limit price ($)</label><input type="number" id="cp-lmt-price" placeholder="'+co.price.toFixed(2)+'" step="0.01" min="0.01"></div>'
          +'<div class="frow" style="flex:1"><label class="flabel">Order type</label><select id="limit-order-type"><option value="gtc">GTC (Good till cancelled)</option><option value="day">Day order (expires at close)</option></select></div>'
          +'<div style="padding-bottom:12px"><button class="btn btn-primary" onclick="busy(this,&quot;Placing…&quot;,()=>cpLimit(&quot;buy&quot;))">Place limit</button></div></div>'
          +limitPreviewSlot(parentTicker,'buy','cp-lmt-qty','cp-lmt-price','cp-lmt-preview'));
      } else if(effMode==='sell'){
        html+='<p style="font-size:12px;color:var(--text2);margin-bottom:8px">You hold: <strong>'+held+'</strong></p>';
        if(held>0){
          html+='<div class="row" style="align-items:flex-end"><div class="frow" style="flex:1"><label class="flabel">Quantity</label><input type="number" id="cp-qty" value="1" min="1" max="'+held+'"></div>'
            +'<div style="padding-bottom:12px"><button class="btn btn-danger" onclick="busy(this,&quot;Selling…&quot;,()=>cpTrade(&quot;sell&quot;))">Sell now</button></div></div>'
            +quickQtyButtonsHTML(parentTicker,'sell','cp-qty','cp-preview')
            +'<div id="cp-preview">'+impactPreview(co,1,'sell')+'</div>'
            +(idxFund?'':'<hr class="divider" style="margin:10px 0"><div style="font-size:12px;font-weight:500;margin-bottom:8px;color:var(--text2)">Or place a limit sell'+infoBubble('A limit order only fills at your chosen price or better, instead of the current market price right now. It may sit unfilled until the price crosses your limit, or fill instantly if it already has.')+'</div>'
            +'<div class="row" style="align-items:flex-end"><div class="frow" style="flex:1"><label class="flabel">Qty</label><input type="number" id="cp-lmt-sty" value="1" min="1" max="'+held+'"></div>'
            +'<div class="frow" style="flex:1"><label class="flabel">Limit price ($)</label><input type="number" id="cp-lmt-sprice" placeholder="'+co.price.toFixed(2)+'" step="0.01" min="0.01"></div>'
            +'<div class="frow" style="flex:1"><label class="flabel">Type</label><select id="limit-order-type-sell"><option value="gtc">GTC</option><option value="day">Day</option><option value="fok">FOK</option></select></div>'
            +'<div style="padding-bottom:12px"><button class="btn btn-danger" onclick="busy(this,&quot;Placing…&quot;,()=>cpLimit(&quot;sell&quot;))">Place limit</button></div></div>'
            +limitPreviewSlot(parentTicker,'sell','cp-lmt-sty','cp-lmt-sprice','cp-lmt-preview'));
        } else {
          html+='<div class="empty" style="padding:16px">You don&#39;t hold any '+parentTicker+'.</div>';
        }
      } else if(effMode==='short'){
        html+='<div class="ibox ibox-purple">Short selling'+infoBubble('Short selling profits when a price FALLS, the opposite of a normal buy. You borrow shares and sell them now; later you buy them back to cover, hopefully at a lower price. The difference is your profit or loss, but losses are uncapped since a price can rise indefinitely.')+' — borrow and sell shares expecting price to fall. Requires 1.5× collateral.</div>'
          +'<div class="row" style="align-items:flex-end"><div class="frow" style="flex:1"><label class="flabel">Quantity to short</label><input type="number" id="cp-qty" value="1" min="1"></div>'
          +'<div style="padding-bottom:12px"><button class="btn btn-purple" onclick="busy(this,&quot;Shorting…&quot;,()=>cpTrade(&quot;short&quot;))">Short sell</button></div></div>'
          +quickQtyButtonsHTML(parentTicker,'short','cp-qty','cp-preview')
          +'<div id="cp-preview">'+shortPrev(co,1)+'</div>';
      } else if(short){
        html+='<div class="ibox ibox-purple">Buy back borrowed shares to close your position.</div>'
          +'<div style="font-size:13px;margin-bottom:10px">Open: <strong>'+short.qty+' shares</strong> @ avg '+fmt(short.avgPrice)+' | P&L: <span class="'+(( short.avgPrice-co.price)*short.qty>=0?'price-up':'price-down')+'">'+fmt((short.avgPrice-co.price)*short.qty)+'</span></div>'
          +'<div class="row" style="align-items:flex-end"><div class="frow" style="flex:1"><label class="flabel">Quantity to cover</label><input type="number" id="cp-qty" value="'+short.qty+'" min="1" max="'+short.qty+'"></div>'
          +'<div style="padding-bottom:12px"><button class="btn btn-warning" onclick="busy(this,&quot;Covering…&quot;,()=>cpTrade(&quot;cover&quot;))">Cover short</button></div></div>'
          +quickQtyButtonsHTML(parentTicker,'cover','cp-qty','cp-preview')
          +'<div id="cp-preview">'+impactPreview(co,short.qty,'cover')+'</div>';
      }
      // Stop-loss section -- not offered for JXI, same reasoning as limit/short above.
      if(!idxFund){
      const myStopLoss=DB.stopLossOrders.find(s=>s.user_id===u.id&&s.ticker===parentTicker&&s.status==='active');
      html+='<div class="card" style="margin-top:14px"><div class="section-title">🛑 Stop-loss order</div>'
        // Says what actually happens. rpc_place_stop_loss records the holding
        // as it stands when the order is placed, and rpc_trigger_stop_loss
        // sells least(held_now, that_number) -- so selling some beforehand
        // shrinks it, but buying more afterwards does NOT extend the
        // protection. "All your shares" promised the second thing.
        +'<div class="ibox ibox-purple">Automatically sells the '+held+' '+esc(parentTicker)+' you hold now, if the price drops to your trigger price. Shares you buy later are not covered — set it again to include them.</div>';
      if(myStopLoss){
        html+='<div style="display:flex;align-items:center;justify-content:space-between;padding:8px 0;margin-bottom:8px">'
          +'<div><div style="font-size:13px">Active: sell '+myStopLoss.shares+'×'+parentTicker+' if price ≤ <strong style="color:var(--red);font-family:var(--mono)">'+fmt(myStopLoss.trigger_price)+'</strong></div>'
          +'<div style="font-size:11px;color:var(--text2)">Set '+myStopLoss.ts+'</div></div>'
          +'<button class="btn btn-sm btn-danger" onclick="cancelStopLoss(&quot;'+myStopLoss.id+'&quot;)">Cancel</button></div>';
      } else if(held>0) {
        html+='<div class="row" style="align-items:flex-end">'
          +'<div class="frow" style="flex:1"><label class="flabel">Trigger price ($) — current: '+fmt(co.price)+'</label>'
          +'<input type="number" id="sl-price-'+parentTicker+'" placeholder="e.g. '+Math.round(co.price*0.85*100)/100+'" step="0.01" min="0.01" max="'+( Math.round(co.price*0.999*100)/100)+'"></div>'
          +'<div style="padding-bottom:12px"><button class="btn btn-danger" onclick="doPlaceStopLoss(&quot;'+parentTicker+'&quot;)">Set stop-loss</button></div>'
          +'</div>';
      } else {
        html+='<div style="font-size:13px;color:var(--text2)">You don&#39;t hold any '+parentTicker+' shares.</div>';
      }
      html+='</div>';
      }
      html+='</div>';
    }
  }

  else if(tab==='news'){
    html+=companyNews.length?'<div class="card"><div class="section-title">News</div>'+companyNews.map(n=>'<div class="news-item"><div class="news-headline">'+esc(n.headline)+'</div>'+(n.body?'<div class="news-body">'+esc(n.body)+'</div>':'')+'<div class="news-meta">'+(n.ts||'')+'</div></div>').join('')+'</div>':'<div class="card"><div class="empty">No news posted yet.</div></div>';
  }

  else if(tab==='votes'){
    html+=companyVotes.length?companyVotes.map(v=>renderVoteCard(v,isOwner,isAdmin(u))).join(''):'<div class="card"><div class="empty">No votes posted yet.</div></div>';
  }

  else if(tab==='shareholders'){
    html+='<div class="card"><div class="section-title" style="display:flex;align-items:center;justify-content:space-between">Shareholders <span id="shareholder-loading" style="font-size:11px;font-weight:400;color:var(--text2)">Loading fresh data...</span></div><div id="shareholder-table">';
    if(!shareholders.length){html+='<div class="empty">No shareholders yet.</div>';}
    else{
      html+=shareholderTableHTML(shareholders,allTickers);
    }
    // Also trigger async fresh fetch
    sb.get('jex_users','role=in.(student,company)&status=eq.approved&select='+JEX_USERS_SAFE_SELECT).then(freshUsers=>{
      freshUsers.forEach(fu=>{const local=getUser(fu.id);if(local)Object.assign(local,fu);else DB.users.push(fu);});
      const freshMap=buildShareholderMap(allTickers);
      const loadingLabel=document.getElementById('shareholder-loading');if(loadingLabel)loadingLabel.remove();
      const el=document.getElementById('shareholder-table');if(!el)return;
      const freshSh=Object.values(freshMap);
      if(!freshSh.length){el.innerHTML='<div class="empty">No shareholders yet.</div>';return;}
      el.innerHTML=shareholderTableHTML(freshSh,allTickers);
    }).catch(()=>{const loadingLabel=document.getElementById('shareholder-loading');if(loadingLabel)loadingLabel.remove();});
    html+='</div></div>';
  }

  else if(tab==='team'){
    html+=renderCompanyTeamTab(co);
  }

  if(tab==='alerts'&&(u.role==='student'||u.role==='company')){
    const myAlerts=DB.priceAlerts.filter(a=>a.user_id===u.id&&a.ticker===parentTicker&&!a.triggered);
    const triggeredAlerts=DB.priceAlerts.filter(a=>a.user_id===u.id&&a.ticker===parentTicker&&a.triggered);
    html+='<div class="card"><div class="section-title">Set a price alert</div>'
      +'<div class="ibox ibox-blue">Get notified when '+parentTicker+' crosses a price level.</div>'
      +'<div class="row" style="align-items:flex-end">'
      +'<div class="frow" style="flex:1"><label class="flabel">Direction</label><select id="alert-dir"><option value="above">Above</option><option value="below">Below</option></select></div>'
      +'<div class="frow" style="flex:1"><label class="flabel">Target price ($)</label><input type="number" id="alert-price" placeholder="'+co.price.toFixed(2)+'" step="0.01" min="0.01"></div>'
      +'<div style="padding-bottom:12px"><button class="btn btn-primary" onclick="busy(this,&quot;Adding…&quot;,()=>addAlertForm(&quot;'+parentTicker+'&quot;))">Set alert</button></div></div>'
      +(myAlerts.length?'<hr class="divider"><div style="font-size:12px;font-weight:500;margin-bottom:8px">Active alerts</div>'
        +myAlerts.map(a=>'<div class="app-row" style="margin-bottom:6px"><div class="app-info"><div class="app-name">'+(a.direction||a['direction']||'?')+' '+fmt(parseFloat(a.target_price||a['target_price'])||0)+'</div></div>'
          +'<button class="btn btn-sm btn-danger" onclick="deletePriceAlert(&quot;'+a.id+'&quot;)">Remove</button></div>').join(''):'')
      +(triggeredAlerts.length?'<hr class="divider"><div style="font-size:12px;color:var(--text2)">'+triggeredAlerts.length+' triggered alert'+(triggeredAlerts.length!==1?'s':'')+' (historical)</div>':'')
      +'</div>';
  }

  else if(tab==='dividends'){
    if(!companyDivs.length){html+='<div class="card"><div class="empty">No dividends paid yet.</div></div>';}
    else{
      html+='<div class="card"><div class="section-title">Dividend history</div>'
        +'<table><thead><tr><th>Time</th><th>Per share</th><th>Total paid</th><th>Recipients</th><th>Note</th></tr></thead><tbody>'
        +companyDivs.map(d=>'<tr><td style="color:var(--text2)">'+d.ts+'</td><td style="font-family:var(--mono)">'+fmt(d.per_share)+'</td><td style="color:var(--green);font-family:var(--mono)">'+fmt(d.total)+'</td><td>'+(d.payouts||[]).length+'</td><td style="font-size:12px;color:var(--text2)">'+esc(d.note)+'</td></tr>').join('')
        +'</tbody></table></div>';
    }
  }

  else if(tab==='financials'){
    html+=renderFinancialsHistory(co.financials);
  }

  else if(tab==='trades'){
    if(!companyTrades.length){html+='<div class="card"><div class="empty">No trades yet.</div></div>';}
    else{
      html+='<div class="card"><div class="section-title">Recent trades</div>'
        +'<table><thead><tr><th>Time</th><th>Ticker</th><th>Price</th><th>Qty</th><th>Value</th><th>Type</th></tr></thead><tbody>'
        +companyTrades.map(t=>'<tr><td style="color:var(--text2)">'+t.ts+'</td><td><span class="badge b-gray" style="font-family:var(--mono)">'+t.ticker+'</span></td><td style="font-family:var(--mono)">'+fmt(t.price)+'</td><td>'+t.qty+'</td><td style="font-family:var(--mono)">'+fmt(t.price*t.qty)+'</td><td><span class="badge '+(t.type==='short'?'b-purple':t.type==='cover'?'b-amber':'b-gray')+'">'+( t.type||'market')+'</span></td></tr>').join('')
        +'</tbody></table></div>';
    }
  }

  return html;
}

function renderTickerBar(){const u=cu();return `<div class="ticker-bar">${groupByCompany(DB.companies.filter(c=>c.status==='listed'&&canAccessTicker(c.ticker,u?.id)&&!isHiddenTestEntity(c.owner_id))).map(c=>{const chg=priceChg(c),w=isWatched(c.ticker),halted=isHalted(c.ticker);
  const preMarket=!isOpen()?getPreMarketPrice(c.ticker):null;
  return `<div class="ticker-item ${UI.panelTicker===c.ticker?'active-t':''} ${w?'watched':''} ${halted?'halted-ticker':''}" onclick="openCompanyPage('${c.ticker}')" style="${c.brand_color?'border-color:'+c.brand_color+'30':''}">
  ${c.logo?`<img src="${esc(c.logo)}" style="width:24px;height:24px;object-fit:cover;border-radius:4px;margin-bottom:3px">`:``}
  <div class="tsym">${c.ticker}${w?' ★':''}${halted?' ⚠️':''}</div>
  <div class="tprice" style="${halted?'color:var(--red)':''}">${fmt(c.price)}</div>
  ${preMarket?`<div style="font-size:10px;color:var(--amber)">pre: ${fmt(preMarket)}</div>`:`<div class="tchg ${chg>=0?'price-up':'price-down'}">${fmtChg(chg)}</div>`}
  </div>`;}).join('')}</div>`;}
// Shared by the initial render() and setJxiChartInterval()'s in-place patch
// (see below) so the headline badge and the chart it sits next to always
// agree on what timeframe they're both showing.
function jxiChgBadgeHtml(){
  const interval=chartIntervals['jxi-chart']||'1d';
  const chg=intervalChg(getCo('JXI')?.price_history||[],interval);
  const label=intervalChgLabel(interval);
  return`${chg>=0?'+':''}${chg}% <span style="font-size:11px;color:var(--text2);font-weight:400">${label}</span>`;
}
function renderIndexCard(){
  const idx=computeJXI();
  if(!idx.constituents.length)return'';
  const interval=chartIntervals['jxi-chart']||'1d';
  // Both the badge and the chart below read JXI's own jex_companies row
  // (kept fresh by every JXI trade, including real-backing basket moves) --
  // not the separate jex_index_history log, which only advances when
  // snapshotJXI() runs and can drift out of sync with it. Reading two
  // different histories for "the same" %-change is exactly what produced
  // a headline that disagreed with the ticker bar/market table (both of
  // which already use priceChg(), i.e. this same company-row history).
  const jxiHistory=getCo('JXI')?.price_history||[];
  const chg=intervalChg(jxiHistory,interval);
  return `<div class="card">
    <div style="display:flex;align-items:center;gap:16px;flex-wrap:wrap;margin-bottom:10px">
      <div>
        <div class="section-title" style="margin-bottom:2px">JXI <span style="font-weight:400;color:var(--text2);font-size:12px">JEX Composite</span></div>
        <div style="font-size:28px;font-weight:500;font-family:var(--mono)">${idx.value.toFixed(2)}</div>
      </div>
      <div id="jxi-chg-badge" class="${chg>=0?'price-up':'price-down'}" style="font-size:15px;font-weight:500">${jxiChgBadgeHtml()}</div>
      <div style="margin-left:auto;font-size:12px;color:var(--text2)">${idx.constituents.length} listed compan${idx.constituents.length!==1?'ies':'y'} · equal-weighted · base 1000</div>
    </div>
    ${jxiHistory.length>=2?`${buildJxiChartIntervalBar('jxi-chart')}<div style="position:relative;height:160px;margin-bottom:14px"><canvas id="jxi-chart"></canvas></div>`:'<div class="ibox ibox-blue" style="margin-bottom:14px;font-size:12px">Chart builds up as trades happen — check back after some activity.</div>'}
    <table><thead><tr><th>Company</th><th>Ticker</th><th class="r">Price</th><th class="r">Today</th></tr></thead>
    <tbody>${idx.constituents.map(c=>{const co=getCo(c.ticker);const chg=co?priceChg(co):Math.round(((c.ratio-1)*100)*100)/100;return `<tr><td>${esc(c.name)}</td><td><span class="badge b-gray" style="font-family:var(--mono)">${esc(c.ticker)}</span></td><td class="r" style="font-family:var(--mono)">${fmt(c.price)}</td><td class="r ${chg>=0?'price-up':'price-down'}">${chg>=0?'+':''}${chg.toFixed(2)}%</td></tr>`;}).join('')}</tbody></table>
  </div>`;
}
// ── Keeping a company's tickers together ────────────────
//
// A share class is its own jex_companies row -- ACME.B is a separate listing
// from ACME, with its own price, float and chart. The market list used to sort
// on nothing but "index fund first", so every other row kept creation order,
// and a class landed wherever it happened to be approved. A company that added
// a Class B in week six appeared at the BOTTOM of the table, several unrelated
// companies away from its own base stock, and nothing on either row said the
// two were the same business. It looked coherent only when a class happened to
// be created immediately after its parent.
//
// Now a company's tickers travel together. The family keeps the position of
// its base stock, so the table's overall order is unchanged for anyone without
// share classes; inside a family the base stock comes first and its classes
// follow in letter order.
const classParentOf=c=>{
  const meta=getClassMeta(c.ticker);
  return meta&&meta.parent_ticker&&meta.parent_ticker!==c.ticker?meta.parent_ticker:null;
};
const familyOf=c=>classParentOf(c)||c.ticker;
// '' sorts before any letter, which puts the base stock at the head of its own
// family. A class with no letter recorded sorts last rather than jumping it.
const classRank=c=>{const meta=getClassMeta(c.ticker);
  return classParentOf(c)?(meta&&meta.class||'￿'):'';};
function groupByCompany(list){
  // Where each family first appears in the incoming order. Taken from the
  // first member SEEN rather than from the parent specifically, so a class
  // whose parent is filtered out (a search, a delisting) still sorts sanely
  // instead of losing its seat.
  const seat=new Map();
  list.forEach((c,i)=>{const f=familyOf(c);if(!seat.has(f))seat.set(f,i);});
  return list.slice().sort((a,b)=>
       (b.is_index_fund?1:0)-(a.is_index_fund?1:0)
    || seat.get(familyOf(a))-seat.get(familyOf(b))
    || classRank(a).localeCompare(classRank(b))
    || a.ticker.localeCompare(b.ticker));
}
function getMarketListed(u){
  const searchQ=(document.getElementById('market-search')?.value||'').toLowerCase();
  // Searching a company finds its whole family. Typing "acme" used to miss
  // ACME.B unless the class row's own name happened to contain it, so a
  // student searching for a company could be shown some of its stock and not
  // the rest.
  const matches=c=>!searchQ||c.name.toLowerCase().includes(searchQ)||c.ticker.toLowerCase().includes(searchQ);
  const visible=DB.companies.filter(c=>c.status==='listed'&&canAccessTicker(c.ticker,u?.id)&&!isHiddenTestEntity(c.owner_id));
  const hitFamilies=new Set(visible.filter(matches).map(familyOf));
  // JXI stays pinned to the top, like a benchmark instrument on a real
  // exchange, and is never pulled in as somebody's family member.
  return groupByCompany(visible.filter(c=>hitFamilies.has(familyOf(c))||matches(c)));
}
let _marketLastPrices={};
function renderMarketRows(u,listed){
  return listed.map((c,ci)=>{const chg=priceChg(c),fin=c.financials&&c.financials[0];const meta=getClassMeta(c.ticker);
    const classBadge=meta?'<span class="badge" style="font-size:10px;background:rgba(240,165,0,0.12);color:var(--amber);margin-left:4px">Class '+meta.class+' · '+meta.votes_per_share+'v</span>':'';
    const restrictBadge=meta&&meta.restricted?'<span class="badge b-red" style="font-size:10px;margin-left:4px">Restricted</span>':'';
    const idxBadge=c.is_index_fund?'<span class="badge b-blue" style="font-size:10px;margin-left:4px">'+(c.index_classroom_id?'Index — '+esc(getClassroomName(c.index_classroom_id)||''):'Index')+'</span>':'';
    // Ticker-style flash on the price cell when a price actually moves since
    // the last render (realtime pushes from other clients' trades, or the
    // 3s order-matching poll) — not on every re-render (search typing,
    // watchlist toggles, etc. don't touch c.price so no flash fires).
    const prevPrice=_marketLastPrices[c.ticker];
    const flashClass=prevPrice!=null&&prevPrice!==c.price?(c.price>prevPrice?' flash-up':' flash-down'):'';
    _marketLastPrices[c.ticker]=c.price;
    // Sorting puts a class under its parent; this says WHY it is there.
    // Adjacency on its own is a coincidence the reader has to guess at, and
    // "ACME Inc (Class B)" only reads as related if you already know ACME is
    // the base ticker. The rule and the ratio are the two things a student
    // needs before deciding whether the cheaper line is the same investment.
    const parentTicker=classParentOf(c);
    const parentCo=parentTicker?getCo(parentTicker):null;
    const ratio=parentTicker&&meta&&meta.conversion_ratio?Number(meta.conversion_ratio):null;
    const parentLine=parentTicker?`<br><span style="font-size:11px;color:var(--text3)">↳ share class of <span class="badge b-gray" style="font-family:var(--mono);font-size:10px">${esc(parentTicker)}</span>${parentCo?' '+esc(parentCo.name):''}${ratio&&ratio!==1?` · converts 1 → ${ratio}`:ratio===1?' · converts 1 → 1':''}</span>`:'';
    return`<tr style="cursor:pointer" onclick="openCompanyPage('${c.ticker}')"><td${parentTicker?' style="padding-left:20px;border-left:2px solid var(--border)"':''}><span style="font-weight:500">${esc(c.name)}</span>${idxBadge}${classBadge}${restrictBadge}${parentLine}<br><span style="font-size:11px;color:var(--text2)">${esc(c.description||"")}</span>${fin?`<br><span style="font-size:11px;color:var(--text3)">Rev ${fmt(fin.revenue)} | Profit ${fmt(fin.profit)}</span>`:''}</td><td><span class="badge b-gray copy-ticker" style="font-family:var(--mono)" onclick="copyTicker('${c.ticker}')" title="Click to copy">${c.ticker}</span></td><td class="${flashClass}" style="font-weight:500;font-family:var(--mono)">${fmt(c.price)}${(u.role==='student'&&(holdings(u)[c.ticker]||0)>0)?`<div style="font-size:10px;color:var(--green)">You: ${holdings(u)[c.ticker]}</div>`:''}</td><td class="${chg>=0?'price-up':'price-down'}">${fmtChg(chg)}</td><td>${sparklineSVG(c)}</td><td>${sharesBar(c)}</td>${(u.role==='student'||u.role==='company')?`<td><button class="wstar ${isWatched(c.ticker)?'on':''}" onclick="toggleWatch('${c.ticker}')">${isWatched(c.ticker)?'★':'☆'}</button></td>${(()=>{const hs=calcHealthScore(c);return hs!=null?`<td style="vertical-align:middle"><span style="font-family:var(--mono);font-size:13px;font-weight:700;color:${hs>=70?'var(--green)':hs>=40?'var(--amber)':'var(--red)'}">${hs}/100</span></td>`:'<td>—</td>';})()}<td><button class="btn btn-sm btn-primary" onclick="openCompanyPage('${c.ticker}')">View</button></td>`:''}</tr>`;}).join('')+(!listed.length?`<tr><td colspan="7"><div class="empty">No listed companies yet</div></td></tr>`:'');
}
function renderMarket(){
  const u=cu();
  const listed=getMarketListed(u);
  const visibleNews=DB.news.filter(n=>!isHiddenTestEntity(getCo(n.ticker)?.owner_id));
  const recentNews=visibleNews.slice(0,5);
  const visibleVotes=DB.votes.filter(v=>isVoteOpen(v)&&!isHiddenTestEntity(getCo(v.parent_ticker)?.owner_id));
  return `${renderTickerBar()}
    ${renderIndexCard()}
    <div class="card"><div style="display:flex;align-items:center;gap:12px;margin-bottom:14px">
      <div class="section-title" style="margin-bottom:0;flex:1">Listed companies</div>
      <input type="text" id="market-search" placeholder="Search by name or ticker..." style="max-width:240px;padding:6px 10px;font-size:13px" oninput="renderMarketInPlace()">
    </div>
      <table><thead><tr><th>Company</th><th>Ticker</th><th>Price</th><th>Change</th><th>Chart</th><th>Shares</th>${(u.role==='student'||u.role==='company')?'<th>Watch</th><th>Health'+infoBubble('A 0-100 score combining price stability (up to ±20), the companys cash cushion relative to its market cap (up to +15), short-seller interest against it (up to -15), and dividend history (+5 to +10). Starts from a baseline of 50.')+'</th><th></th>':''}</tr></thead>
      <tbody id="market-rows">${renderMarketRows(u,listed)}</tbody></table>
    </div>
    ${(DB.minutes||[]).filter(m=>m.type==='official_notice').length?`<div class="card" style="margin-bottom:14px;border-left:3px solid var(--blue)"><div class="section-title">📋 Official notices</div>${DB.minutes.filter(m=>m.type==='official_notice').slice(0,2).map(m=>`<div style="padding:10px 0;border-bottom:1px solid var(--border)"><div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:4px"><div><span class="badge b-blue" style="margin-right:6px;font-size:10px">Notice</span><strong style="font-size:13px">${esc(m.title)}</strong></div><span style="font-size:11px;color:var(--text2)">${m.ts}</span></div><div style="font-size:12px;color:var(--text2);white-space:pre-line;max-height:80px;overflow:hidden">${esc(m.body)}</div></div>`).join('')}</div>`:''}
    ${(DB.minutes||[]).filter(m=>m.type==='minutes').length?`<div class="card" style="margin-bottom:14px"><div class="section-title">📋 Meeting minutes</div>${DB.minutes.filter(m=>m.type==='minutes').slice(0,3).map(m=>`<div style="padding:10px 0;border-bottom:1px solid var(--border)"><div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:4px"><strong style="font-size:13px">${esc(m.title)}</strong><span style="font-size:11px;color:var(--text2)">${m.ts} — ${esc(m.author_name)}</span></div><div style="font-size:12px;color:var(--text2);white-space:pre-line;max-height:80px;overflow:hidden">${esc(m.body)}</div></div>`).join('')}${DB.minutes.filter(m=>m.type==='minutes').length>3?`<div style="font-size:12px;color:var(--text2);text-align:center;padding-top:8px">${DB.minutes.filter(m=>m.type==='minutes').length-3} older entries</div>`:''}</div>`:''}
    ${visibleVotes.length?`<div class="card"><div class="section-title">Active shareholder votes</div>`
      +visibleVotes.map(v=>renderVoteCard(v,false,isAdmin(u))).join('')
      +'</div>':''}
    ${recentNews.length?`<div class="card"><div class="section-title" style="display:flex;align-items:center;justify-content:space-between">Company news <span style="font-size:12px;font-weight:400;color:var(--text2)">${visibleNews.length} post${visibleNews.length!==1?'s':''}</span></div>${recentNews.map(n=>`<div class="news-item"><div class="news-headline">${esc(n.headline)}</div>${n.body?`<div class="news-body">${esc(n.body||"")}</div>`:''}<div class="news-meta" style="justify-content:space-between"><div style="display:flex;align-items:center;gap:10px"><span class="news-ticker">${n.ticker}</span><span>${esc(n.company_name)}</span><span>${n.ts||''}</span></div>${canModerateCompany(getCo(n.ticker)||{})?`<button class="btn btn-sm btn-danger" onclick="deleteNews('${n.id}')">Delete</button>`:''}</div></div>`).join('')}${visibleNews.length>5?`<div style="font-size:12px;color:var(--text2);text-align:center;padding:8px">Showing 5 of ${visibleNews.length} posts</div>`:''}</div>`:''}
    <div id="trade-panel"></div>`;
}
// A market-row sparkline, as inline SVG.
//
// This was one Chart.js instance per listed company, built and torn down on
// EVERY market render -- every click, every realtime trade from any student in
// the room, every autoRefresh -- because render() rebuilds app.innerHTML
// wholesale and takes every <canvas> with it. Thirteen companies meant
// thirteen chart constructions and thirteen destructions per repaint, on top
// of the JXI chart, and each one builds scales, controllers and a resize
// observer before drawing a single pixel.
//
// Nothing in a 100x36 sparkline needs a charting library: no axes, no
// tooltips, no legend, no animation, nothing to click. It is a stroked path.
// As SVG it also arrives WITH the row instead of 80ms later out of a
// setTimeout, so the table stops flashing empty boxes on every repaint.
const SPARK_W=100,SPARK_H=36,SPARK_PAD=2.5,SPARK_MAX_PTS=80;
// One entry per ticker, keyed on everything the drawing depends on. The market
// table is re-rendered by every realtime trade anyone makes, and the row for a
// company nobody has touched draws the identical path every time -- which
// still means walking its whole price history to find the session-open anchor.
const _sparkCache=new Map();
function sparklineSVG(co){
  const hist=co.price_history||[],newest=hist[hist.length-1];
  const key=hist.length+'|'+(newest?newest.t+'@'+newest.p:'-')+'|'+co.price
    +'|'+(DB.session.session_started_at||0);
  const hit=_sparkCache.get(co.ticker);
  if(hit&&hit.key===key)return hit.svg;
  const svg=drawSparkline(co);
  _sparkCache.set(co.ticker,{key,svg});
  return svg;
}
function drawSparkline(co){
  // Today's move, same window as everything else on the row (priceChg(), the
  // full-size charts) -- anchored to session open rather than "the last N raw
  // points", which could span several days.
  const all=(co.price_history||[]).filter(p=>p&&typeof p.p==='number');
  const{pts:anchoredPts}=anchorToSessionOpen(all,'1d');
  // Right after the exchange reopens, before anyone has traded today, the
  // anchored view collapses to 0-1 points. Falling back to raw history would
  // show whatever dramatic move happened BEFORE today's reset; a flat line at
  // the current price is the honest picture, same as a real market's intraday
  // chart before the first trade of the day.
  const pts=anchoredPts.length>=2?anchoredPts
    :[anchoredPts[0]||{p:co.price},{p:co.price}];
  // A hundred pixels wide cannot show a term of history point by point, and
  // drawing 3000 invisible segments per row is most of what made this
  // expensive. Sample down, always keeping the first and last -- those two are
  // what set the colour and the visible endpoints.
  let ys=[];
  if(pts.length<=SPARK_MAX_PTS){for(const p of pts)ys.push(p.p);}
  else{
    const stride=(pts.length-1)/(SPARK_MAX_PTS-1);
    for(let i=0;i<SPARK_MAX_PTS;i++)ys.push(pts[Math.round(i*stride)].p);
    ys[ys.length-1]=pts[pts.length-1].p;
  }
  let lo=Infinity,hi=-Infinity;
  for(const v of ys){if(v<lo)lo=v;if(v>hi)hi=v;}
  const span=hi-lo;
  const n=ys.length;
  const X=i=>SPARK_PAD+(SPARK_W-2*SPARK_PAD)*(n<2?0.5:i/(n-1));
  const Y=v=>span>0?(SPARK_H-SPARK_PAD)-((v-lo)/span)*(SPARK_H-2*SPARK_PAD):SPARK_H/2;
  const noMove=ys[n-1]===ys[0];
  const isUp=ys[n-1]>=ys[0];
  const color=noMove?'#8896a8':(isUp?'#00c896':'#ff4d6a');
  // The same gentle smoothing Chart.js applied at tension 0.3: each control
  // point offset along the line between a point's two neighbours. With evenly
  // spaced x the two weights are equal, which is why this is one constant.
  const T=0.15;
  const px=i=>X(Math.min(Math.max(i,0),n-1)),py=i=>Y(ys[Math.min(Math.max(i,0),n-1)]);
  let d='M'+px(0).toFixed(1)+' '+py(0).toFixed(1);
  for(let i=0;i<n-1;i++){
    const c1x=px(i)+T*(px(i+1)-px(i-1)), c1y=py(i)+T*(py(i+1)-py(i-1));
    const c2x=px(i+1)-T*(px(i+2)-px(i)), c2y=py(i+1)-T*(py(i+2)-py(i));
    d+='C'+c1x.toFixed(1)+' '+c1y.toFixed(1)+','+c2x.toFixed(1)+' '+c2y.toFixed(1)
      +','+px(i+1).toFixed(1)+' '+py(i+1).toFixed(1);
  }
  return '<svg class="spark" width="'+SPARK_W+'" height="'+SPARK_H+'" viewBox="0 0 '+SPARK_W+' '+SPARK_H
    +'" style="display:block" aria-hidden="true"><path d="'+d+'" fill="none" stroke="'+color
    +'" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
}

function openCompanyPage(ticker){
  UI.companyPage=ticker;UI.companyPageTab='overview';UI.panelMode='buy';UI.tradePage=0;
  destroyCharts();render();
  window.scrollTo({top:0,behavior:'smooth'});
  // Set up swipe navigation after render
  setTimeout(setupCompanyPageSwipe,100);
  // Reflect the open company in the URL (market.html?ticker=X, i.e. today
  // index.html since market has no page file of its own) so the address
  // bar is an actual shareable link, not just in-memory UI state. Only
  // called from the market page's ticker list/table, so no page-identity
  // check needed here.
  if(typeof history!=='undefined')history.pushState({ticker},'','?ticker='+encodeURIComponent(ticker));
  loadCompanyTeamContacts(ticker);
}
// Back and Forward. openCompanyPage pushes ?ticker=X and nothing listened for
// the browser walking that history, so Back changed the address bar and left
// the company page on screen -- on Android, the back gesture did nothing.
if(typeof window!=='undefined')window.addEventListener('popstate',()=>{
  let t=null;try{t=new URLSearchParams(location.search).get('ticker');}catch(e){}
  const next=t&&getCo(t)?t:null;
  if(next===UI.companyPage)return;
  UI.companyPage=next;UI.companyPageTab='overview';UI.tradePage=0;
  destroyCharts();render();
  if(next){setTimeout(setupCompanyPageSwipe,100);loadCompanyTeamContacts(next);}
});
// Backs the public "Contact the people behind this company" Team tab and
// the owner's own Founders list -- both need owner+accepted-founder emails,
// which bulk DB.users no longer carries (see the email-pii-exposure-fix
// migration). Memoized per ticker for the page session so switching tabs
// back and forth doesn't refetch; invalidated on respondToInvite() below,
// the one place a company's team composition actually changes client-side.
const _teamContactsLoaded=new Set();
async function loadCompanyTeamContacts(ticker){
  if(!ticker||_teamContactsLoaded.has(ticker))return;
  _teamContactsLoaded.add(ticker);
  const rows=await safeRpc('rpc_get_company_team_contacts',{p_ticker:ticker});
  if(!rows){_teamContactsLoaded.delete(ticker);return;}
  let changed=false;
  rows.forEach(r=>{const u=getUser(r.id);if(u&&u.email!==r.email){u.email=r.email;changed=true;}});
  if(changed)render();
}
function setupCompanyPageSwipe(){
  const el=document.getElementById('company-page-content');
  if(!el||el._swipeInit)return;
  el._swipeInit=true;
  let startX=0,startY=0;
  el.addEventListener('touchstart',e=>{startX=e.touches[0].clientX;startY=e.touches[0].clientY;},{passive:true});
  el.addEventListener('touchend',e=>{
    const dx=e.changedTouches[0].clientX-startX;
    const dy=e.changedTouches[0].clientY-startY;
    if(Math.abs(dx)<Math.abs(dy)||Math.abs(dx)<50)return; // not a horizontal swipe
    // The tabs this page actually rendered, in order. A fixed list named
    // 'buyback' and 'dilution', which the company page has no tab for, so a
    // swipe landed on an empty body; and it skipped team, financials, alerts.
    const tabs=[...document.querySelectorAll('button.tab[onclick^="UI.companyPageTab=\'"]')]
      .map(b=>(b.getAttribute('onclick').match(/companyPageTab='(\w+)'/)||[])[1]).filter(Boolean);
    const cur=tabs.indexOf(UI.companyPageTab);
    if(dx<0&&cur<tabs.length-1){UI.companyPageTab=tabs[cur+1];render();setTimeout(setupCompanyPageSwipe,100);}
    else if(dx>0&&cur>0){UI.companyPageTab=tabs[cur-1];render();setTimeout(setupCompanyPageSwipe,100);}
  },{passive:true});
}
function addAlertForm(ticker){
  return addPriceAlert(ticker,document.getElementById('alert-price')?.value,document.getElementById('alert-dir')?.value); // returned for busy()
}
function cpTrade(mode){
  // Returned so busy() can hold the button for the REAL duration of the
  // trade rather than a fixed guess (disableTradeBtn's flat 1500ms, which
  // both unlocked too early on a slow request and sat disabled after a fast
  // one).
  const t=UI.companyPage;const q=get('cp-qty')?.value;
  if(mode==='buy')return placeBuy(t,q);
  if(mode==='sell')return placeSell(t,q);
  if(mode==='short')return placeShort(t,q);
  if(mode==='cover')return coverShort(t,q);
}
function cpLimit(side){
  const t=UI.companyPage;
  if(side==='buy'){
    return placeLimitOrder(t,'buy',get('cp-lmt-qty')?.value,get('cp-lmt-price')?.value);
  } else {
    // No sync needed: placeLimitOrder reads the select that belongs to the
    // side being traded. The copy that used to live here could never have
    // worked -- its target lives in the buy panel, which is not rendered while
    // the sell panel is.
    return placeLimitOrder(t,'sell',get('cp-lmt-sty')?.value,get('cp-lmt-sprice')?.value);
  }
}
function toggleWatchAndRefresh(ticker){toggleWatch(ticker).then(()=>openCompanyPage(ticker));}
function renderMarketInPlace(){
  // Only re-renders the results tbody, never #market-search itself -- replacing
  // the input's own DOM node (the old full-section innerHTML= did that) drops
  // whatever was just typed and loses focus/caret on every keystroke, which is
  // what actually made the search box look broken.
  const u=cu();
  const rows=document.getElementById('market-rows');
  // The sparklines come back with the rows now -- they are SVG in the row
  // markup, not canvases waiting on a deferred chart build.
  if(rows)rows.innerHTML=renderMarketRows(u,getMarketListed(u));
}
function closeCompanyPage(){
  UI.companyPage=null;destroyCharts();render();
  if(typeof history!=='undefined')history.replaceState({},'',location.pathname);
}
// Both trade panels: 'cover' only while there is a short to cover.
function coverFallback(mode,short){
  return mode==='cover'&&!(short&&Number(short.qty)>0)?'buy':mode;
}
function openPanel(ticker){
  // Trade actions call this after an async round-trip (placeBuy/placeSell/
  // placeShort/coverShort) -- by the time it resolves, the user may have
  // navigated off the Market tab (or logged out) entirely, so #market-content
  // and cu() are not guaranteed to still be there. Bail quietly rather than
  // throwing on a null DOM node or a null user.
  const marketContent=document.getElementById('market-content');
  const c=getCo(ticker),u=cu();
  if(!marketContent||!c||!u)return;
  UI.panelTicker=ticker;
  const held=(holdings(u)[ticker])||0,short=(shorts(u))[ticker];
  destroyCharts();
  marketContent.innerHTML=renderMarket();
  const panel=get('trade-panel');if(!panel)return;
  const mode=UI.panelMode,fin=c.financials&&c.financials[0];
  // See the identical idxFund/effMode handling in renderCompanyPage's trade
  // tab -- limit orders still aren't wired up for JXI (hidden here too),
  // but shorting is (rpc_trade_short/cover_short's is_index_fund branch).
  const idxFund=!!c.is_index_fund;
  // Same rule as the company page: an index with no listed constituents is
  // closed for opening trades and open for closing ones.
  const noBasket=indexHasNoBasket(c);
  const effMode=coverFallback(mode,short);
  panel.innerHTML=`<div class="card" style="border-color:var(--blue)">
    <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:14px">
      <div><span style="font-weight:500;font-size:15px">${esc(c.name)}</span> <span class="badge b-gray" style="font-family:var(--mono)">${esc(ticker)}</span>
        <button class="wstar ${isWatched(ticker)?'on':''}" onclick="toggleWatch('${ticker}').then(()=>openPanel('${ticker}'))" style="margin-left:6px">${isWatched(ticker)?'★':'☆'}</button></div>
      <button class="btn btn-sm" onclick="closePanel()">close</button>
    </div>
    <div class="grid4"><div class="mcard"><div class="mlabel">Price</div><div class="mval" style="font-family:var(--mono)">${fmt(c.price)}</div></div><div class="mcard"><div class="mlabel">Your cash</div><div class="mval" style="font-family:var(--mono)">${fmt(u.cash)}</div></div><div class="mcard"><div class="mlabel">You hold</div><div class="mval">${held} shares</div></div><div class="mcard"><div class="mlabel">Short position</div><div class="mval ${short?'red':''}">${short?short.qty+' @ '+fmt(short.avgPrice):'—'}</div></div></div>
    <div style="margin-bottom:4px">${buildChartIntervalBar('panel-chart',c)}</div>
    <div style="position:relative;height:160px;margin-bottom:6px"><canvas id="panel-chart"></canvas></div>
    <div style="display:flex;justify-content:space-between;font-size:12px;color:var(--text2);margin-bottom:10px"><span id="chg-meta-panel-chart">${tickerChartMetaHtml('panel-chart',c)}</span><span id="chg-badge-panel-chart" class="${tickerChgClass('panel-chart',c)}">${tickerChgBadgeHtml('panel-chart',c)}</span></div>
    ${fin?`<div style="font-size:12px;padding:8px 10px;background:var(--bg3);border-radius:var(--radius);margin-bottom:10px">Latest: Rev <strong>${fmt(fin.revenue)}</strong> | Profit <strong>${fmt(fin.profit)}</strong> — <span style="color:var(--text2)">${esc(fin.summary)}</span></div>`:''}
    <hr class="divider">
    <div class="ot-toggle">
      <button class="ot-btn ${effMode==='buy'?'ot-buy':''}" onclick="UI.panelMode='buy';openPanel('${ticker}')">Buy</button>
      <button class="ot-btn ${effMode==='sell'?'ot-sell':''}" onclick="UI.panelMode='sell';openPanel('${ticker}')">Sell</button>
      <button class="ot-btn ${effMode==='short'?'ot-short':''}" onclick="UI.panelMode='short';openPanel('${ticker}')">Short</button>
      ${short&&short.qty>0?`<button class="ot-btn ${effMode==='cover'?'ot-cover':''}" onclick="UI.panelMode='cover';openPanel('${ticker}')">Cover</button>`:''}
    </div>
    ${noBasket&&(effMode==='buy'||effMode==='short')?`<div class="ibox ibox-amber" style="font-size:12px">${esc(emptyIndexMsg(c))}${held>0?' You can still sell the units you already hold.':''}</div>`
    :effMode==='buy'?`<p style="font-size:12px;color:var(--text2);margin-bottom:8px">${idxFund?`Buys mint new units at the live index price — there's no fixed supply to run out of.`:`Buy pushes price up. Available: <strong>${c.shares_avail}</strong> of ${c.shares.toLocaleString()}.`}</p>
    <div class="row" style="align-items:flex-end"><div class="frow" style="flex:1"><label class="flabel">Quantity</label><input type="number" id="t-qty" value="1" min="1"${idxFund?'':` max="${c.shares_avail}"`}></div><div style="padding-bottom:12px"><button class="btn btn-success" onclick="busy(this,&quot;Buying…&quot;,()=>placeBuy('${ticker}',get('t-qty')?.value))">Buy now</button></div></div>
    ${quickQtyButtonsHTML(ticker,'buy','t-qty','t-preview')}
    <div id="t-preview">${impactPreview(c,1,'buy')}</div>
    ${idxFund?'':`<hr class="divider" style="margin:10px 0">
    <div style="font-size:12px;font-weight:500;margin-bottom:8px;color:var(--text2)">Or place a limit buy${infoBubble('A limit order only fills at your chosen price or better, instead of the current market price right now. It may sit unfilled until the price crosses your limit, or fill instantly if it already has.')}</div>
    <div class="row" style="align-items:flex-end">
      <div class="frow" style="flex:1"><label class="flabel">Qty</label><input type="number" id="t-lmt-qty" value="1" min="1"></div>
      <div class="frow" style="flex:1"><label class="flabel">Limit price ($)</label><input type="number" id="t-lmt-price" placeholder="${fmt(c.price)}" step="0.01" min="0.01"></div>
      <div style="padding-bottom:12px"><button class="btn btn-primary" onclick="busy(this,&quot;Placing…&quot;,()=>placeLimitOrder('${ticker}','buy',get('t-lmt-qty')?.value,get('t-lmt-price')?.value))">Place limit</button></div>
    </div>${limitPreviewSlot(ticker,'buy','t-lmt-qty','t-lmt-price','t-lmt-preview')}`}`
    :effMode==='sell'?`<p style="font-size:12px;color:var(--text2);margin-bottom:8px">${idxFund?'Sells redeem your units at the live index price.':'Sell pushes price down.'} You hold: <strong>${held}</strong>.</p>${held>0?`<div class="row" style="align-items:flex-end"><div class="frow" style="flex:1"><label class="flabel">Quantity</label><input type="number" id="t-qty" value="1" min="1" max="${held}"></div><div style="padding-bottom:12px"><button class="btn btn-danger" onclick="busy(this,&quot;Selling…&quot;,()=>placeSell('${ticker}',get('t-qty')?.value))">Sell now</button></div></div>
    ${quickQtyButtonsHTML(ticker,'sell','t-qty','t-preview')}
    <div id="t-preview">${impactPreview(c,1,'sell')}</div>
    ${idxFund?'':`<hr class="divider" style="margin:10px 0">
    <div style="font-size:12px;font-weight:500;margin-bottom:8px;color:var(--text2)">Or place a limit sell${infoBubble('A limit order only fills at your chosen price or better, instead of the current market price right now. It may sit unfilled until the price crosses your limit, or fill instantly if it already has.')}</div>
    <div class="row" style="align-items:flex-end">
      <div class="frow" style="flex:1"><label class="flabel">Qty</label><input type="number" id="t-lmt-qty" value="1" min="1" max="${held}"></div>
      <div class="frow" style="flex:1"><label class="flabel">Limit price ($)</label><input type="number" id="t-lmt-price" placeholder="${fmt(c.price)}" step="0.01" min="0.01"></div>
      <div style="padding-bottom:12px"><button class="btn btn-primary" onclick="busy(this,&quot;Placing…&quot;,()=>placeLimitOrder('${ticker}','sell',get('t-lmt-qty')?.value,get('t-lmt-price')?.value))">Place limit</button></div>
    </div>${limitPreviewSlot(ticker,'sell','t-lmt-qty','t-lmt-price','t-lmt-preview')}`}`:`<div class="empty" style="padding:16px">You don't hold any ${ticker}.</div>`}`
    :effMode==='short'?`<div class="ibox ibox-purple">Short selling${infoBubble('Short selling profits when a price FALLS, the opposite of a normal buy. You borrow shares and sell them now; later you buy them back to cover, hopefully at a lower price. The difference is your profit or loss, but losses are uncapped since a price can rise indefinitely.')} — borrow and sell shares expecting price to fall. Requires 1.5× collateral.</div><div class="row" style="align-items:flex-end"><div class="frow" style="flex:1"><label class="flabel">Quantity to short</label><input type="number" id="t-qty" value="1" min="1"></div><div style="padding-bottom:12px"><button class="btn btn-purple" onclick="busy(this,&quot;Shorting…&quot;,()=>placeShort('${ticker}',get('t-qty')?.value))">Short sell</button></div></div>${quickQtyButtonsHTML(ticker,'short','t-qty','t-preview')}<div id="t-preview">${shortPrev(c,1)}</div>`
    :short?`<div class="ibox ibox-purple">Buy back borrowed shares to close your position.</div><div style="font-size:13px;margin-bottom:10px">Open: <strong>${short.qty} shares</strong> @ avg ${fmt(short.avgPrice)} | P&L: <span class="${(short.avgPrice-c.price)*short.qty>=0?'price-up':'price-down'}">${fmt((short.avgPrice-c.price)*short.qty)}</span></div><div class="row" style="align-items:flex-end"><div class="frow" style="flex:1"><label class="flabel">Quantity to cover</label><input type="number" id="t-qty" value="${short.qty}" min="1" max="${short.qty}"></div><div style="padding-bottom:12px"><button class="btn btn-warning" onclick="busy(this,&quot;Covering…&quot;,()=>coverShort('${ticker}',get('t-qty')?.value))">Cover short</button></div></div>${quickQtyButtonsHTML(ticker,'cover','t-qty','t-preview')}<div id="t-preview">${impactPreview(c,short.qty,'cover')}</div>`:''}
  </div>`;
  // Typing into t-qty refreshes t-preview through the delegated listener
  // beside quickQtyButtonsHTML, which every quantity box here registers with.
  // Priced once now as well: this panel can open without a render(), and the
  // first line should carry its warning (can't afford even 1) straight away.
  refreshQtyPreview('t-qty');refreshLimitPreview('t-lmt-preview');
  panel.scrollIntoView({behavior:'smooth',block:'nearest'});setTimeout(()=>{destroyChart('panel-chart');buildChart('panel-chart',c);},50);
}
function closePanel(){UI.panelTicker=null;destroyCharts();document.getElementById('market-content').innerHTML=renderMarket();}

// ═══════════════════════════════════════════════
// RENDER: LEADERBOARD
// ═══════════════════════════════════════════════
// Whether the stored snapshot is the standings at the close we are in now.
//
// Only a Chairman clicking Close takes one (setSession). A timed session
// running out, a scheduled close and the weekly schedule all close the market
// server-side and take none, so the snapshot still on jex_session was from the
// last MANUAL close -- possibly days old -- and the leaderboard showed it,
// badged "Frozen at close", as tonight's result. Pausing did the same: a pause
// is not a close, but status!=='open' was all it took, so the room watched
// last week's standings for as long as the pause lasted.
//
// A snapshot counts only while the market is closed, and only if nothing has
// traded since it was taken -- a trade after it means a later session ran and
// closed without taking one. Two sessions in one day share a
// session_started_at, so the trades are the test that holds either way. One
// with no taken_at (stored before this field existed) cannot be placed, so it
// is not trusted. Falling back to live standings is safe: with the market
// closed nothing moves, so they are the closing standings anyway.
function lbSnapshotIsCurrent(snap){
  if(!Array.isArray(snap)||!snap.length)return false;
  if(DB.session.status!=='closed')return false;
  const taken=Number(snap[0]&&snap[0].taken_at);
  if(!(taken>0))return false;
  const raw=DB.session.session_started_at;
  const started=raw?new Date(raw).getTime():NaN;
  if(!isNaN(started)&&taken<started)return false;
  return !(DB.trades||[]).some(t=>new Date(t.created_at||0).getTime()>taken);
}
function renderLeaderboard(){
  const lbSnap=DB.session.leaderboard_snapshot;
  // .length matters: [] is truthy, so a session closed with no approved
  // students stored an empty snapshot that froze the leaderboard BLANK until
  // some later close happened to overwrite it. Fall back to live standings.
  const isFrozen=lbSnapshotIsCurrent(lbSnap);
  let ranked=isFrozen?lbSnap:DB.users.filter(u=>u.role==='student'&&u.status==='approved').map(u=>({...u,_nw:nwMark(u),_divs:divRec(u),name:u.name,id:u.id,classroom_id:u.classroom_id})).sort(byNwThenName('_nw'));
  ranked=ranked.filter(u=>!isHiddenTestEntity(u.id));
  // The frozen snapshot is a copy of the standings taken by setSession() at
  // session close and stored on jex_session. Removing a student updates
  // jex_users but never touches that copy, so a deleted account kept
  // appearing on the leaderboard -- with their old net worth -- until the
  // next close happened to overwrite it. Re-check every frozen entry
  // against the live roster so a removed or no-longer-approved account
  // drops out immediately, including from snapshots already stored.
  if(isFrozen)ranked=ranked.filter(e=>{
    const live=getUser(e.id);
    return live&&live.role==='student'&&live.status==='approved';
  });
  if(UI.lbClassroom)ranked=ranked.filter(u=>u.classroom_id===UI.lbClassroom);
  const lbRanks=tieRanks(ranked.map(u=>u.nw||u._nw||0));
  const rc=i=>i===0?'r-gold':i===1?'r-silver':i===2?'r-bronze':'';
  const frozenBadge=isFrozen?'<span class="badge b-amber" style="font-size:11px;font-weight:400">📸 Frozen at close</span>':'';
  const classroomPicker=DB.classrooms.length?`<select id="lb-classroom" style="width:auto;font-size:12px;padding:5px 8px" onchange="UI.lbClassroom=this.value||null;render()">
      <option value="">All classrooms</option>
      ${DB.classrooms.map(c=>`<option value="${c.id}" ${UI.lbClassroom===c.id?'selected':''}>${esc(c.name)}</option>`).join('')}
    </select>`:'';
  return `<div class="card"><div class="section-title" style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap"><span>Net worth leaderboard<span class="info-bubble" tabindex="0">?<span class="info-tip">Each holding is valued at that stock&#39;s volume-weighted average price for the session, not its last trade. The last trade is one order and easy to choose; to move a VWAP you have to be most of the day&#39;s volume. Your Portfolio page shows the live value at the current price, so the two can differ during a session — that difference is the same one between a fund&#39;s live marks and its official NAV.</span></span></span><div style="display:flex;align-items:center;gap:8px">${frozenBadge}${classroomPicker}</div></div>${ranked.length?ranked.map((u,i)=>`<div class="lb-row"><div class="lb-rank ${rc(lbRanks[i]-1)}">#${lbRanks[i]}</div><div><div class="lb-name">${esc(u.name)}${!UI.lbClassroom&&getClassroomName(u.classroom_id)?` <span class="badge b-gray" style="font-size:9px">${esc(getClassroomName(u.classroom_id))}</span>`:''}</div><div style="font-size:12px;color:var(--text2)">${isFrozen?'NW: '+fmt(u.nw||u._nw||0):'Cash '+fmt(u.cash)+' | Portfolio '+fmt(pvMark(u))+' | Dividends '+fmt(u._divs||0)}</div></div><div class="lb-val ${(u.nw||u._nw||0)>=startFor(u)?'price-up':'price-down'}">${fmt(u.nw||u._nw||0)}</div></div>`).join(''):`<div class="empty">${UI.lbClassroom?'No students in this classroom':'No students yet'}</div>`}</div>${renderFundLeaderboard()}`;
}
function renderFundLeaderboard(){
  const ranked=(DB.funds||[]).filter(f=>!isHiddenTestEntity(f.manager_id)).map(f=>{
    const nav=currentFundNav(f);
    const ret=Math.round(((nav/10-1)*100)*100)/100;
    return{...f,_nav:nav,_ret:ret};
  }).sort((a,b)=>b._ret-a._ret);
  const rc=i=>i===0?'r-gold':i===1?'r-silver':i===2?'r-bronze':'';
  return `<div class="card"><div class="section-title">Fund leaderboard</div>${ranked.length?ranked.map((f,i)=>`<div class="lb-row" style="cursor:pointer" onclick="UI.navTab='funds';openFundPage('${f.id}')"><div class="lb-rank ${rc(i)}">#${i+1}</div><div><div class="lb-name">${esc(f.name)}${f.status!=='active'?' <span class="badge b-gray" style="font-size:9px">Closed</span>':''}</div><div style="font-size:12px;color:var(--text2)">Managed by ${esc(f.manager_name)} · AUM ${fmt(fundAUM(f))}</div></div><div class="lb-val ${f._ret>=0?'price-up':'price-down'}">${f._ret>=0?'+':''}${f._ret}%</div></div>`).join(''):'<div class="empty">No funds yet</div>'}</div>`;
}

// ═══════════════════════════════════════════════
// RENDER: PORTFOLIO
// ═══════════════════════════════════════════════
// ═══════════════════════════════════════════════
// RENDER: FUNDS
// ═══════════════════════════════════════════════
function openFundPage(id){UI.fundPage=id;render();}
function backToFundList(){UI.fundPage=null;render();}
function renderFundsPage(){
  if(UI.fundPage)return renderFundDetail(UI.fundPage);
  return renderFundList();
}
// The fund's total assets, and the one definition of them: currentFundNav()
// divides this by units outstanding, so the "NAV / unit" and "Assets under
// management" cards on the same page cannot disagree.
//
// This used to be cash + holdings only, which is wrong for any fund with a
// short. Opening a short locks 150% of the position value out of f.cash and
// credits no proceeds, so a fund that shorted $2,000 of stock appeared to lose
// $3,000 of assets the instant it did -- on the funds list, the leaderboard,
// and its own detail card -- while its NAV correctly did not move. The
// collateral is still the fund's money; it is escrowed, not spent, and it comes
// back on cover. The short P&L belongs here for the same reason: it is value
// the fund has made or lost that is in neither cash nor holdings.
//
// This is the fourth copy of this sum in the codebase. Two of the earlier
// three had already drifted apart server-side (rpc_fund_deposit valued a fund
// without the collateral while rpc_fund_withdraw valued it with, which let
// anyone deposit low and withdraw high at the other unit-holders' expense).
// That is why there is now exactly one of it on each side.
function fundAUM(f){
  const holdingsValue=Object.entries(f.holdings||{}).reduce((s,[t,q])=>{const c=getCo(t);return s+(c?c.price*q:0);},0);
  return Math.round((f.cash+holdingsValue+fundShortPnl(f)+fundShortCollateral(f))*100)/100;
}
function renderFundList(){
  const u=cu();
  const visibleFunds=DB.funds.filter(f=>!isHiddenTestEntity(f.manager_id));
  const activeFunds=visibleFunds.filter(f=>f.status==='active');
  const closedFunds=visibleFunds.filter(f=>f.status!=='active');
  let html='';
  if(u.role==='company'){
    html+=`<div class="card"><div class="section-title">Launch a fund</div>
      <div class="ibox ibox-blue" style="margin-bottom:12px">Raise pooled capital from other students and companies, then trade it across the exchange on their behalf. You earn a performance fee only on the profit each depositor realizes when they withdraw — nothing if the fund loses money.</div>
      <div class="frow"><label class="flabel">Fund name</label><input type="text" id="fund-name" placeholder="e.g. Acme Capital Growth Fund"></div>
      <div class="frow"><label class="flabel">Performance fee (0–${MAX_FUND_FEE_PCT}%, charged only on a depositor's profit at withdrawal)</label><input type="number" id="fund-fee" placeholder="10" min="0" max="${MAX_FUND_FEE_PCT}" step="0.1" value="10"></div>
      <button class="btn btn-primary" onclick="createFund(get('fund-name')?.value,get('fund-fee')?.value)">Launch fund</button>
    </div>`;
  }
  html+='<div class="card"><div class="section-title">Active funds</div>';
  if(!activeFunds.length){html+='<div class="empty">No active funds yet</div>';}
  else{
    html+='<table><thead><tr><th>Fund</th><th>Manager</th><th class="r">NAV</th><th class="r">AUM</th><th class="r">Since inception</th><th class="r">Fee</th></tr></thead><tbody>'
      +activeFunds.map(f=>{
        const nav=currentFundNav(f);
        const ret=Math.round(((nav/10-1)*100)*100)/100;
        return `<tr style="cursor:pointer" onclick="openFundPage('${f.id}')">
          <td style="font-weight:500">${esc(f.name)}</td>
          <td style="color:var(--text2)">${esc(f.manager_name)}</td>
          <td class="r" style="font-family:var(--mono)">${fmt(nav)}</td>
          <td class="r" style="font-family:var(--mono)">${fmt(fundAUM(f))}</td>
          <td class="r ${ret>=0?'price-up':'price-down'}">${ret>=0?'+':''}${ret}%</td>
          <td class="r">${f.fee_pct}%</td>
        </tr>`;
      }).join('')
      +'</tbody></table>';
  }
  html+='</div>';
  if(closedFunds.length){
    html+='<div class="card"><div class="section-title">Closed funds</div><table><thead><tr><th>Fund</th><th>Manager</th><th class="r">NAV</th></tr></thead><tbody>'
      +closedFunds.map(f=>`<tr style="cursor:pointer" onclick="openFundPage('${f.id}')"><td>${esc(f.name)}</td><td style="color:var(--text2)">${esc(f.manager_name)}</td><td class="r" style="font-family:var(--mono)">${fmt(currentFundNav(f))}</td></tr>`).join('')
      +'</tbody></table></div>';
  }
  return html;
}
function renderFundDetail(fundId){
  const f=getFund(fundId);
  if(!f)return '<div class="empty">Fund not found</div><button class="btn btn-sm" onclick="backToFundList()">← Funds</button>';
  const u=cu();
  const nav=currentFundNav(f);
  const aum=fundAUM(f);
  const ret=Math.round(((nav/10-1)*100)*100)/100;
  const isManager=u.id===f.manager_id;
  const myPos=(u.role==='student'||u.role==='company')?fundUnits(u)[fundId]:null;

  let html=`<div style="display:flex;align-items:center;gap:10px;margin-bottom:16px;flex-wrap:wrap">
    <button class="btn btn-sm" onclick="backToFundList()">← Funds</button>
    <div style="flex:1;min-width:0"><div style="font-size:18px;font-weight:500">${esc(f.name)}</div><div style="font-size:12px;color:var(--text2)">Managed by ${esc(f.manager_name)} ${f.status!=='active'?'<span class="badge b-gray">Closed to new deposits</span>':''}</div></div>
    ${canManageFund(f)&&f.status==='active'?`<button class="btn btn-sm btn-danger" onclick="if(confirm('Close this fund to new deposits? Existing depositors can still withdraw.'))closeFund('${f.id}')">Close fund</button>`:''}
  </div>
  <div class="grid4" style="margin-bottom:14px">
    <div class="mcard"><div class="mlabel">NAV / unit${infoBubble("Total fund value ÷ units outstanding — the price you buy or sell units at, like a stock price.")}</div><div class="mval" style="font-family:var(--mono)">${fmt(nav)}</div></div>
    <div class="mcard"><div class="mlabel">Assets under management</div><div class="mval" style="font-family:var(--mono)">${fmt(aum)}</div></div>
    <div class="mcard"><div class="mlabel">Since inception</div><div class="mval ${ret>=0?'green':'red'}">${ret>=0?'+':''}${ret}%</div></div>
    <div class="mcard"><div class="mlabel">Performance fee</div><div class="mval">${f.fee_pct}%</div></div>
  </div>`;

  html+='<div class="card"><div class="section-title">Holdings</div>';
  const posEntries=Object.entries(f.holdings||{});
  if(!posEntries.length&&!f.cash){html+='<div class="empty">No positions yet</div>';}
  else{
    html+='<table><thead><tr><th>Position</th><th class="r">Qty</th><th class="r">Value</th></tr></thead><tbody>'
      +posEntries.map(([t,q])=>{const c=getCo(t);return `<tr><td style="font-family:var(--mono)">${esc(t)}</td><td class="r">${q}</td><td class="r" style="font-family:var(--mono)">${fmt(c?c.price*q:0)}</td></tr>`;}).join('')
      +`<tr><td>Cash</td><td class="r">—</td><td class="r" style="font-family:var(--mono)">${fmt(f.cash)}</td></tr>`
      +'</tbody></table>';
  }
  html+='</div>';

  const shortEntries=Object.entries(fundShorts(f)).filter(([,s])=>s.qty>0);
  if(shortEntries.length){
    const shortPnl=fundShortPnl(f);
    html+=`<div class="card"><div class="section-title">Short positions</div>
      <table><thead><tr><th>Ticker</th><th class="r">Qty</th><th class="r">Avg price</th><th class="r">Current</th><th class="r">P&L</th><th class="r">Collateral</th></tr></thead><tbody>`
      +shortEntries.map(([t,pos])=>{const c=getCo(t);const p=c?Math.round((pos.avgPrice-c.price)*pos.qty*100)/100:0;
        return `<tr><td style="font-family:var(--mono)">${esc(t)}</td><td class="r">${pos.qty}</td><td class="r" style="font-family:var(--mono)">${fmt(pos.avgPrice)}</td><td class="r" style="font-family:var(--mono)">${c?fmt(c.price):'—'}</td><td class="r ${p>=0?'green':'red'}" style="font-family:var(--mono)">${p>=0?'+':''}${fmt(p)}</td><td class="r" style="font-family:var(--mono)">${fmt(pos.collateral)}</td></tr>`;
      }).join('')
      +`</tbody></table>
      <div style="font-size:12px;color:var(--text2);margin-top:6px">Unrealised short P&L: <strong class="${shortPnl>=0?'green':'red'}">${shortPnl>=0?'+':''}${fmt(shortPnl)}</strong></div>
    </div>`;
  }

  if(u.role==='student'||u.role==='company'){
    html+='<div class="card"><div class="section-title">Your position</div>';
    if(myPos&&myPos.units>0){
      const myValue=Math.round((myPos.units*nav)*100)/100;
      const myGain=Math.round(((nav-myPos.costBasis)*myPos.units)*100)/100;
      html+=`<div class="grid3" style="margin-bottom:12px">
        <div class="mcard"><div class="mlabel">Units held</div><div class="mval">${myPos.units}</div></div>
        <div class="mcard"><div class="mlabel">Current value</div><div class="mval" style="font-family:var(--mono)">${fmt(myValue)}</div></div>
        <div class="mcard"><div class="mlabel">Unrealized gain</div><div class="mval ${myGain>=0?'green':'red'}" style="font-family:var(--mono)">${myGain>=0?'+':''}${fmt(myGain)}</div></div>
      </div>
      <div class="frow"><label class="flabel">Withdraw units (up to ${myPos.units})</label><div style="display:flex;gap:8px"><input type="number" id="fund-withdraw-units" placeholder="units" min="0" max="${myPos.units}" step="0.0001" style="flex:1"><button class="btn btn-danger btn-sm" onclick="busy(this,&quot;Withdrawing…&quot;,()=>withdrawFromFund('${f.id}',get('fund-withdraw-units')?.value))">Withdraw</button></div>
      <div style="font-size:11px;color:var(--text2);margin-top:4px">A ${f.fee_pct}% performance fee applies only to your realized profit at withdrawal.</div></div>`;
    } else {
      html+='<div class="empty" style="margin-bottom:12px">You have no position in this fund</div>';
    }
    if(f.status==='active'){
      html+=`<div class="frow"><label class="flabel">Deposit amount</label><div style="display:flex;gap:8px"><input type="number" id="fund-deposit-amount" placeholder="e.g. 500" min="0" step="0.01" style="flex:1"><button class="btn btn-primary btn-sm" onclick="busy(this,&quot;Depositing…&quot;,()=>depositToFund('${f.id}',get('fund-deposit-amount')?.value))">Deposit</button></div></div>`;
    }
    html+='</div>';
  }

  if(isManager&&f.status==='active'){
    // Index funds are kept out of this list. One dropdown drives six buttons
    // here -- Buy/Sell/Short/Cover AND Limit buy/Limit sell -- and the two
    // limit buttons cannot work on an index: placeLimitOrder refuses them
    // client-side and rpc_place_limit_order refuses them server-side. Every
    // other place an index can be traded (the market panel, the company page
    // trade tab) hides its limit row for exactly that reason, but a shared
    // dropdown has no way to hide half of itself, so JXI sat in the list
    // offering two buttons that were always going to be rejected.
    //
    // Restricted classes come out for the same reason, filtered by the
    // MANAGER's access because that is whose whitelist rpc_fund_buy checks
    // ("the fund manager is not on the whitelist").
    //
    // A fund is a portfolio of companies; the index is a measure of those
    // companies. Letting a fund hold units of the index that is measuring its
    // own constituents is a layer students do not need, and the manager can
    // still buy index units on their own account.
    //
    // But a fund that ALREADY holds index units, or is short them, keeps the
    // row: dropping it outright would strand the position, because this
    // dropdown is the fund's only sell/cover control -- the Holdings table
    // above is display-only. Same rule as an index with no constituents:
    // closed for opening, open for closing.
    const fundShortQty=t=>((fundShorts(f)[t]||{}).qty)||0;
    const fundHasPos=t=>(((f.holdings||{})[t])||0)>0||fundShortQty(t)>0;
    // Test companies come out too. Sixteen other lists hide them -- the market
    // table, the ticker bar, the index basket, the leaderboard, the funds list,
    // news, votes, shareholder registries -- and this dropdown was the only
    // ticker list in the app that did not, so a test company appeared here and
    // nowhere else.
    const tradable=DB.companies.filter(c=>c.status==='listed'&&c.owner_id!==f.manager_id
      &&!isHiddenTestEntity(c.owner_id)
      &&(!c.is_index_fund||fundHasPos(c.ticker))&&canAccessTicker(c.ticker,f.manager_id));
    html+=`<div class="card"><div class="section-title">Trade on behalf of the fund</div>
      <div class="ibox ibox-amber" style="margin-bottom:12px">Fund cash available: <strong>${fmt(f.cash)}</strong>. You cannot trade your own company's stock through this fund.</div>
      <div class="frow"><label class="flabel">Ticker</label><select id="fund-trade-ticker">${tradable.map(c=>`<option value="${c.ticker}">${c.ticker} — ${esc(c.name)} (${fmt(c.price)})</option>`).join('')}</select></div>
      <div class="frow"><label class="flabel">Quantity</label><input type="number" id="fund-trade-qty" min="1" step="1" placeholder="e.g. 10"></div>
      <div class="btn-row"><button class="btn btn-success btn-sm" onclick="busy(this,&quot;Buying…&quot;,()=>fundBuy('${f.id}',get('fund-trade-ticker')?.value,get('fund-trade-qty')?.value))">Buy</button><button class="btn btn-danger btn-sm" onclick="busy(this,&quot;Selling…&quot;,()=>fundSell('${f.id}',get('fund-trade-ticker')?.value,get('fund-trade-qty')?.value))">Sell</button><button class="btn btn-warning btn-sm" onclick="busy(this,&quot;Shorting…&quot;,()=>fundShort('${f.id}',get('fund-trade-ticker')?.value,get('fund-trade-qty')?.value))">Short</button><button class="btn btn-sm" onclick="busy(this,&quot;Covering…&quot;,()=>fundCoverShort('${f.id}',get('fund-trade-ticker')?.value,get('fund-trade-qty')?.value))">Cover</button></div>
      <div style="font-size:11px;color:var(--text2);margin-top:4px">Short${infoBubble('Short selling profits when a price FALLS, the opposite of a normal buy. The fund borrows shares and sells them now; Cover buys them back later to close the position. 1.5x the position value gets locked from the fund cash as collateral until covered.')} sells borrowed shares betting the price falls; Cover closes the position.</div>
      <hr class="divider" style="margin:10px 0">
      <div style="font-size:12px;font-weight:500;margin-bottom:8px;color:var(--text2)">Or place a limit order${infoBubble('A limit order only fills at your chosen price or better, instead of the current market price right now. It may sit unfilled until the price crosses your limit, or fill instantly if it already has.')}</div>
      <div class="frow"><label class="flabel">Limit price ($)</label><input type="number" id="fund-lmt-price" step="0.01" min="0.01" placeholder="e.g. 10.00"></div>
      <div class="btn-row"><button class="btn btn-primary btn-sm" onclick="busy(this,&quot;Placing…&quot;,()=>placeLimitOrder(get('fund-trade-ticker')?.value,'buy',get('fund-trade-qty')?.value,get('fund-lmt-price')?.value,'${f.id}'))">Limit buy</button><button class="btn btn-primary btn-sm" onclick="busy(this,&quot;Placing…&quot;,()=>placeLimitOrder(get('fund-trade-ticker')?.value,'sell',get('fund-trade-qty')?.value,get('fund-lmt-price')?.value,'${f.id}'))">Limit sell</button></div>
    </div>`;
    const fundOpenOrders=DB.limitOrders.filter(o=>o.fund_id===f.id&&o.status==='open');
    if(fundOpenOrders.length){
      html+=`<div class="card"><div class="section-title">Fund's open limit orders</div>
        <table><thead><tr><th>Ticker</th><th>Side</th><th>Qty</th><th class="r">Limit price</th><th></th></tr></thead><tbody>`
        +fundOpenOrders.map(o=>`<tr><td style="font-family:var(--mono)">${esc(o.ticker)}</td><td><span class="badge ${o.side==='buy'?'b-teal':'b-red'}">${o.side}</span></td><td>${o.qty}</td><td class="r" style="font-family:var(--mono)">${fmt(o.limit_price)}</td><td><button class="btn btn-sm btn-danger" onclick="cancelLimitOrder('${o.id}')">Cancel</button></td></tr>`).join('')
        +'</tbody></table></div>';
    }
  }
  // A closed fund still holding stock or shorts can only shrink: the server
  // lets it sell and cover, and this is the only place the manager can.
  if(isManager&&f.status==='closed'){
    const pos=[...new Set([...Object.keys(f.holdings||{}).filter(t=>(f.holdings[t]||0)>0),
      ...Object.keys(fundShorts(f)).filter(t=>((fundShorts(f)[t]||{}).qty||0)>0)])];
    if(pos.length){
      html+=`<div class="card"><div class="section-title">Wind down the fund</div>
        <div class="ibox ibox-amber" style="margin-bottom:12px">This fund is closed but still holds positions. Sell and cover them so investors can withdraw.</div>
        <div class="frow"><label class="flabel">Ticker</label><select id="fund-trade-ticker">${pos.map(t=>`<option value="${esc(t)}">${esc(t)}</option>`).join('')}</select></div>
        <div class="frow"><label class="flabel">Quantity</label><input type="number" id="fund-trade-qty" min="1" step="1" placeholder="e.g. 10"></div>
        <div class="btn-row"><button class="btn btn-danger btn-sm" onclick="busy(this,&quot;Selling…&quot;,()=>fundSell('${f.id}',get('fund-trade-ticker')?.value,get('fund-trade-qty')?.value))">Sell</button><button class="btn btn-sm" onclick="busy(this,&quot;Covering…&quot;,()=>fundCoverShort('${f.id}',get('fund-trade-ticker')?.value,get('fund-trade-qty')?.value))">Cover</button></div>
      </div>`;
    }
  }

  return html;
}
function renderPortfolio(){
  const u=cu(),_pv=pv(u),_spnl=sPnl(u),_nw=nw(u);
  const held=Object.entries(holdings(u)),sh=Object.entries(shorts(u)).filter(([,s])=>s.qty>0);
  const _divs=divRec(u),watched=DB.companies.filter(c=>c.status==='listed'&&isWatched(c.ticker));
  const myDivs=DB.dividends.filter(d=>(d.payouts||[]).some(p=>p.userId===u.id)).reverse();

  const tabs=`<div class="tab-row">
    <button class="tab ${UI.portfolioTab==='holdings'?'active':''}" onclick="UI.portfolioTab='holdings';render()">Holdings</button>
    <button class="tab ${UI.portfolioTab==='shorts'?'active':''}" onclick="UI.portfolioTab='shorts';render()">Shorts ${sh.length?'<span class="badge b-purple" style="margin-left:4px">'+sh.length+'</span>':''}</button>
    <button class="tab ${UI.portfolioTab==='watchlist'?'active':''}" onclick="UI.portfolioTab='watchlist';render()">Watchlist ${watched.length?'<span class="badge b-teal" style="margin-left:4px">'+watched.length+'</span>':''}</button>
    <button class="tab ${UI.portfolioTab==='dividends'?'active':''}" onclick="UI.portfolioTab='dividends';render()">Dividends</button>
    <button class="tab ${UI.portfolioTab==='history'?'active':''}" onclick="UI.portfolioTab='history';render()">Trade history</button>
    <button class="tab ${UI.portfolioTab==='nwchart'?'active':''}" onclick="UI.portfolioTab='nwchart';render()">Net worth chart</button>
    <button class="tab" onclick="exportStudentPDF()" style="margin-left:auto;color:var(--blue)">📄 Export PDF</button>
  </div>`;

  if(UI.portfolioTab==='holdings'){
    const rows=held.length?held.map(([t,q])=>{
      const c=getCo(t);if(!c)return'';
      const val=c.price*q,chg=priceChg(c);
      return '<tr><td><span class="badge b-gray" style="font-family:var(--mono)">'+t+'</span></td><td>'+esc(c.name)+'</td><td>'+q+'</td><td style="font-family:var(--mono)">'+fmt(c.price)+'</td><td style="font-weight:500;font-family:var(--mono)">'+fmt(val)+'</td><td class="'+(chg>=0?'price-up':'price-down')+'">'+fmtChg(chg)+'</td><td><button class="btn btn-sm" onclick="UI.companyPage=null;setTab(&quot;market&quot;);setTimeout(()=>openPanel(&quot;'+t+'&quot;),50)">Trade</button></td></tr>';
    }).join(''):'<tr><td colspan="7"><div class="empty">No holdings</div></td></tr>';
    const _sharpe=calcSharpe(u.id),_beta=calcBeta(u.id),_var=calcVaR(u.id),_pnl=calcPnLAttribution(u.id);
    const analyticsRow=(_sharpe!=null||_beta!=null||_var!=null)?
      `<div class="grid4" style="margin-bottom:14px">
        ${_sharpe!=null?`<div class="mcard"><div class="mlabel">Sharpe ratio${infoBubble('Measures return per unit of risk you took to get it: your average return divided by how much your returns bounced around. Above 1 is generally considered good, below 0 means you lost money on average.')}</div><div class="mval ${_sharpe>1?'green':_sharpe<0?'red':''}" style="font-size:18px;font-family:var(--mono)">${_sharpe}</div><div style="font-size:10px;color:var(--text2);margin-top:2px">return ÷ risk</div></div>`:''}
        ${_beta!=null?`<div class="mcard"><div class="mlabel">Portfolio beta${infoBubble('How much your portfolio moves relative to the overall market. A beta of 1 means you move with the market; above 1 means bigger swings than the market (more volatile); below 1 means smaller swings.')}</div><div class="mval" style="font-size:18px;font-family:var(--mono)">${_beta}</div><div style="font-size:10px;color:var(--text2);margin-top:2px">vs market</div></div>`:''}
        ${_var!=null?`<div class="mcard"><div class="mlabel">Value at Risk 95%${infoBubble('Based on your worst trading sessions so far, this is roughly how much you could lose in a single session on a bad day (the 5th-percentile loss). It is an estimate from history, not a hard cap.')}</div><div class="mval red" style="font-size:18px;font-family:var(--mono)">${fmt(_var)}</div><div style="font-size:10px;color:var(--text2);margin-top:2px">max 1-session loss</div></div>`:''}
        ${_pnl?`<div class="mcard"><div class="mlabel">Total P&L</div><div class="mval ${_pnl.total>=0?'green':'red'}" style="font-size:18px;font-family:var(--mono)">${_pnl.total>=0?'+':''}${fmt(_pnl.total)}</div></div>`:''}
      </div>
      ${_pnl&&(_pnl.trade||_pnl.dividend||_pnl.unrealised||_pnl.short)?`<div class="card" style="margin-bottom:14px"><div class="section-title">P&L Attribution</div><div class="grid4">
        <div class="mcard"><div class="mlabel">Realised trades</div><div class="mval ${_pnl.trade>=0?'green':'red'}" style="font-size:16px;font-family:var(--mono)">${_pnl.trade>=0?'+':''}${fmt(_pnl.trade)}</div></div>
        <div class="mcard"><div class="mlabel">Unrealised gain</div><div class="mval ${_pnl.unrealised>=0?'green':'red'}" style="font-size:16px;font-family:var(--mono)">${_pnl.unrealised>=0?'+':''}${fmt(_pnl.unrealised)}</div></div>
        <div class="mcard"><div class="mlabel">Dividends</div><div class="mval green" style="font-size:16px;font-family:var(--mono)">+${fmt(_pnl.dividend)}</div></div>
        <div class="mcard"><div class="mlabel">Short P&L</div><div class="mval ${_pnl.short>=0?'green':'red'}" style="font-size:16px;font-family:var(--mono)">${_pnl.short>=0?'+':''}${fmt(_pnl.short)}</div></div>
      </div></div>`:''}` : '';
    const _starting=startFor(u);
    const _gain=_nw-_starting;
    const _gainPct=Math.round(_gain/_starting*1000)/10;
    return tabs+`<div style="padding:12px 0 14px">
      <div style="font-size:28px;font-weight:700;font-family:var(--mono)">${fmt(_nw)}</div>
      <div style="font-size:14px;color:${_gain>=0?'var(--green)':'var(--red)'};margin-top:2px">${_gain>=0?'+':''}${fmt(_gain)} (${_gain>=0?'+':''}${_gainPct}%) since start</div>
    </div>
    <div class="grid4"><div class="mcard"><div class="mlabel">Cash</div><div class="mval" style="font-family:var(--mono)">${fmt(u.cash)}</div></div><div class="mcard"><div class="mlabel">Portfolio</div><div class="mval" style="font-family:var(--mono)">${fmt(_pv)}</div></div><div class="mcard"><div class="mlabel">Short P&L</div><div class="mval ${_spnl>=0?'green':'red'}" style="font-family:var(--mono)">${fmt(_spnl)}</div></div><div class="mcard"><div class="mlabel">Dividends</div><div class="mval green" style="font-family:var(--mono)">${fmt(_divs)}</div></div></div>${analyticsRow}
    <div class="card"><div class="section-title">Holdings</div><table><thead><tr><th>Ticker</th><th>Company</th><th>Shares</th><th>Price</th><th>Value</th><th title="The stock's change since today's open, not your gain on it">Today</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`;
  }

  if(UI.portfolioTab==='shorts'){
    const shortRows=sh.length?sh.map(([t,pos])=>{
      const c=getCo(t);if(!c)return'';const p=(pos.avgPrice-c.price)*pos.qty;
      // The price at which this position gets closed for you, and how close it
      // already is. A margin call that arrives with no warning is a rule the
      // student never had a chance to act on, so the number lives beside the
      // position from the moment it is opened -- not only once it is nearly
      // hit. It goes amber inside 25% of the way there.
      const mline=shortMarginLine(pos);
      const near=mline!=null&&c.price>=pos.avgPrice+(mline-pos.avgPrice)*0.75;
      const marginCell=mline==null?'':'<div><div style="color:var(--text2)">Closed out at'
        +infoBubble('If the price rises this far, your losses have used up 80% of the collateral you posted and the position is bought back automatically. That is what stops a short losing more than you put up.')
        +'</div><div style="font-family:var(--mono);color:'+(near?'var(--amber)':'var(--text2)')+'">'+fmt(mline)+'</div></div>';
      return '<div class="short-pos"><div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px"><span style="font-weight:500">'+esc(c.name)+' <span class="badge b-gray" style="font-family:var(--mono)">'+t+'</span></span><button class="btn btn-sm btn-warning" onclick="UI.companyPage=null;setTab(&quot;market&quot;);UI.panelMode=&quot;cover&quot;;setTimeout(()=>openPanel(&quot;'+t+'&quot;),50)">Cover</button></div><div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(90px,1fr));gap:8px;font-size:12px"><div><div style="color:var(--text2)">Qty</div><div>'+pos.qty+'</div></div><div><div style="color:var(--text2)">Avg price</div><div style="font-family:var(--mono)">'+fmt(pos.avgPrice)+'</div></div><div><div style="color:var(--text2)">Current</div><div style="font-family:var(--mono)">'+fmt(c.price)+'</div></div><div><div style="color:var(--text2)">P&L</div><div style="font-family:var(--mono);color:'+(p>=0?'var(--green)':'var(--red)')+'">'+fmt(p)+'</div></div>'+marginCell+'</div></div>';
    }).join(''):'<div class="empty">No open short positions</div>';
    const collTotal=Object.values(shorts(u)).reduce((s,p)=>s+p.collateral,0);
    return tabs+`<div class="grid3"><div class="mcard"><div class="mlabel">Open shorts</div><div class="mval">${sh.length}</div></div><div class="mcard"><div class="mlabel">Unrealised P&L</div><div class="mval ${_spnl>=0?'green':'red'}" style="font-family:var(--mono)">${fmt(_spnl)}</div></div><div class="mcard"><div class="mlabel">Collateral locked${infoBubble('When you short a stock, 1.5x the value of the shares you borrowed gets set aside from your cash as a safety deposit. You get it back (plus or minus your profit or loss) when you cover the position.')}</div><div class="mval" style="font-family:var(--mono)">${fmt(collTotal)}</div></div></div>${shortRows}`;
  }

  if(UI.portfolioTab==='watchlist'){
    if(!watched.length)return tabs+'<div class="empty">No stocks on your watchlist.<br>Click ☆ on any stock to add it.</div>';
    const wrows=watched.map(c=>{const chg=priceChg(c);return '<tr><td><span class="badge b-gray" style="font-family:var(--mono)">'+c.ticker+'</span></td><td>'+esc(c.name)+'</td><td style="font-family:var(--mono)">'+fmt(c.price)+'</td><td class="'+(chg>=0?'price-up':'price-down')+'">'+fmtChg(chg)+'</td><td>'+c.shares_avail.toLocaleString()+'</td><td><button class="wstar on" onclick="toggleWatch(&quot;'+c.ticker+'&quot;)">★</button></td><td><button class="btn btn-sm btn-primary" onclick="UI.companyPage=null;setTab(&quot;market&quot;);setTimeout(()=>openPanel(&quot;'+c.ticker+'&quot;),50)">Trade</button></td></tr>';}).join('');
    return tabs+'<div class="card"><div class="section-title">Watched stocks</div><table><thead><tr><th>Ticker</th><th>Company</th><th>Price</th><th>Change</th><th>Avail.</th><th></th><th></th></tr></thead><tbody>'+wrows+'</tbody></table></div>';
  }

  if(UI.portfolioTab==='history') return tabs+renderTradingHistory();
  if(UI.portfolioTab==='nwchart') return tabs+renderNWChart(u);

  // dividends tab
  if(!myDivs.length)return tabs+'<div class="empty">No dividends received yet</div>';
  const divRows=myDivs.map(d=>{const p=(d.payouts||[]).find(x=>x.userId===u.id);if(!p)return'';return '<tr><td style="color:var(--text2)">'+d.ts+'</td><td><span class="badge b-gray" style="font-family:var(--mono)">'+d.ticker+'</span></td><td style="font-family:var(--mono)">'+fmt(d.per_share)+'</td><td>'+p.shares+'</td><td style="color:var(--green);font-family:var(--mono)">'+fmt(p.payout)+'</td><td style="font-size:12px;color:var(--text2)">'+esc(d.note)+'</td></tr>';}).join('');
  return tabs+'<div class="card"><div class="section-title">Dividend history</div><table><thead><tr><th>Time</th><th>Company</th><th>Per share</th><th>Shares</th><th>Received</th><th>Note</th></tr></thead><tbody>'+divRows+'</tbody></table></div>';
}

// ═══════════════════════════════════════════════
// RENDER: TRADES
// ═══════════════════════════════════════════════
const TRADE_TAPE_MAX=200;
function renderTrades(adminView){
  const u=cu();const trades=adminView?DB.trades:DB.trades.filter(t=>t.buyer_id===u.id||t.seller_id===u.id);
  // Newest first, and capped. DB.trades starts at the last 200 rows but grows
  // for as long as the tab stays open -- the 20-second poll and the realtime
  // feed both merge in every trade anyone on the exchange makes, and nothing
  // ever trims it. This built one <tr> per trade on EVERY render, which is
  // every three seconds, so a tab left open through a class day was rebuilding
  // thousands of rows over and over. The same 200 the PDF export already
  // shows, from the same end of the list.
  const shown=trades.slice(0,TRADE_TAPE_MAX);
  const more=trades.length-shown.length;
  return `<div class="card"><div class="section-title">${adminView?'All trades':'Your trades'}${more>0?` <span style="font-size:12px;font-weight:400;color:var(--text2)">latest ${TRADE_TAPE_MAX} of ${trades.length}</span>`:''}</div><table><thead><tr><th>Time</th><th>Ticker</th><th>Price</th><th>Qty</th><th>Type</th>${adminView?'<th>Buyer</th><th>Seller</th>':''}</tr></thead><tbody>${shown.length?shown.map(t=>`<tr><td style="color:var(--text2)">${t.ts}</td><td><span class="badge b-gray" style="font-family:var(--mono)">${t.ticker}</span></td><td style="font-family:var(--mono)">${fmt(t.price)}</td><td>${t.qty}</td><td><span class="badge ${t.type==='short'?'b-purple':t.type==='cover'?'b-amber':t.type==='book_match'?'b-teal':t.type==='limit_buy'||t.type==='limit_sell'?'b-blue':'b-gray'}">${t.type==='book_match'?'matched':t.type==='limit_buy'?'limit buy':t.type==='limit_sell'?'limit sell':t.type||'market'}</span></td>${adminView?`<td>${['exchange','short'].includes(t.buyer_id)?'JEX':esc(getUser(t.buyer_id)?.name||'?')}</td><td>${['exchange','cover'].includes(t.seller_id)?'JEX':esc(getUser(t.seller_id)?.name||'?')}</td>`:''}</tr>`).join(''):`<tr><td colspan="7"><div class="empty">No trades yet</div></td></tr>`}</tbody></table></div>`;
}

// ═══════════════════════════════════════════════
// RENDER: SETTINGS
// ═══════════════════════════════════════════════
function renderSettings(){
  const u=cu();
  const sheetsSection=isChairman(u)?`<div class="card"><div class="section-title">Google Sheets sync</div>
    <div class="ibox ibox-blue">Paste your Google Apps Script web app URL here. JEX will automatically push balance updates to your sheet after every trade, dividend, and balance adjustment.</div>
    <div class="frow"><label class="flabel">Web app URL</label><input type="text" id="sheets-url" placeholder="https://script.google.com/macros/s/..." value="${SHEETS_URL||''}"></div>
    <div style="display:flex;gap:8px">
      <button class="btn btn-primary" onclick="saveSheetsUrl(get('sheets-url')?.value)">Save URL</button>
      <button class="btn btn-success" onclick="pushBalances().then(()=>toast('Manual sync sent to Sheets'))">Push now</button>
      ${SHEETS_URL?'<button class="btn btn-danger" onclick="saveSheetsUrl(&quot;&quot;)">Clear</button>':''}
    </div>
    ${SHEETS_URL?'<div style="font-size:12px;color:var(--text2);margin-top:8px">✓ Sync active — pushing to Sheets automatically</div>':''}
  </div>`:'';
  const emailjsSection=isChairman(u)?`<div class="card"><div class="section-title">Email notifications (EmailJS)</div>
    <div class="ibox ibox-blue">Paste your EmailJS service/template/public key here to enable email alerts for students who opt in under Settings → Email notifications. Get these from your EmailJS account dashboard.</div>
    <div class="frow"><label class="flabel">Service ID</label><input type="text" id="ejs-service" placeholder="service_xxxxxxx" value="${DB.session.emailjs_service_id||''}"></div>
    <div class="frow"><label class="flabel">Template ID</label><input type="text" id="ejs-template" placeholder="template_xxxxxxx" value="${DB.session.emailjs_template_id||''}"></div>
    <div class="frow"><label class="flabel">Public key</label><input type="text" id="ejs-pubkey" placeholder="e.g. AbCdEfGhIjKlMnOp" value="${DB.session.emailjs_public_key||''}"></div>
    <div class="frow"><label class="flabel">App URL (optional)</label><input type="text" id="ejs-siteurl" placeholder="https://yourname.github.io/JEX/" value="${esc(DB.session.emailjs_site_url||'')}"></div>
    <button class="btn btn-primary" onclick="saveEmailJSConfig()">Save</button>
    ${DB.session.emailjs_service_id&&DB.session.emailjs_template_id&&DB.session.emailjs_public_key?'<div style="font-size:12px;color:var(--text2);margin-top:8px">✓ Configured — email alerts will send for students with it enabled</div>':''}
    <hr class="divider">
    <div class="ibox ibox-amber">Emails now send from the server, not this browser — EmailJS requires a <strong>Private Key</strong> (Account → API Keys → "Access Token") for that. It's stored server-side only and never shown again once saved.</div>
    <div class="frow"><label class="flabel">Private key</label><input type="password" id="ejs-secret" placeholder="${DB.session.emailjs_secret_configured?'••••••••  (already set — leave blank to keep)':'paste private key'}"></div>
    <button class="btn btn-primary" onclick="saveEmailJSSecret()">Save private key</button>
    ${DB.session.emailjs_secret_configured?'<div style="font-size:12px;color:var(--text2);margin-top:8px">✓ Private key is set</div>':'<div style="font-size:12px;color:var(--amber);margin-top:8px">⚠ No private key set — email sending is disabled until one is saved</div>'}
  </div>`:'';
  const isGoogleAccount=u.auth_provider==='google';
  const isMigratedLocal=!!u.auth_uid&&!isGoogleAccount;
  // Secretary/Treasurer/Compliance Officer sign in with a username only — their
  // backing email is an implementation detail, not something they see or manage,
  // unlike Chairman/President.
  const emailRestrictedRole=['secretary','treasurer','compliance_officer'].includes(u.role);
  const accountCard=`<div class="card"><div class="section-title">Account</div>
    <div class="grid2" style="margin-bottom:12px">
      <div class="mcard"><div class="mlabel">Name</div><div class="mval" style="font-size:16px">${esc(u.name)}</div></div>
      ${emailRestrictedRole?'':`<div class="mcard"><div class="mlabel">Email (login)</div><div class="mval" style="font-size:14px;margin-top:4px;word-break:break-all">${esc(u.email)}</div></div>`}
    </div>
    ${emailRestrictedRole?'':isGoogleAccount?`<div class="ibox ibox-blue">This account uses <strong>Google Sign-In</strong>. Your email is managed by Google and can't be changed here — sign in anytime with the "Sign in with Google" button on the login screen.</div>`
    :isMigratedLocal?`
    <div class="section-title" style="font-size:13px;margin-bottom:8px">Change email address</div>
    <div class="frow"><label class="flabel">New email address</label><input type="email" id="new-email" placeholder="${esc(u.email||'')}" autocomplete="email"></div>
    ${UI.pendingEmail?`<div class="ibox ibox-blue" style="margin-bottom:10px">Waiting for you to confirm <strong>${esc(UI.pendingEmail)}</strong>. Until you click the link we emailed, keep signing in with your current address.</div>`:''}
    <button class="btn btn-primary" onclick="changeEmailSupa('${u.id}',get('new-email')?.value)">Update email</button>`
    :`
    <div class="section-title" style="font-size:13px;margin-bottom:8px">Change email address</div>
    <div class="frow"><label class="flabel">New email address</label><input type="email" id="new-email" placeholder="${esc(u.email||'')}" autocomplete="email"></div>
    <div class="frow"><label class="flabel">Confirm with password</label><div class="pw-wrap"><input type="password" id="email-confirm-pw" placeholder="Current password"><button type="button" class="pw-eye" onclick="togglePw('email-confirm-pw')" tabindex="-1">👁</button></div></div>
    <button class="btn btn-primary" onclick="changeEmail('${u.id}',get('new-email')?.value,get('email-confirm-pw')?.value)">Update email</button>`}
  </div>`;
  const passwordCard=isGoogleAccount?`<div class="card"><div class="section-title">Set a password (optional)</div><div class="ibox ibox-blue" style="margin-bottom:10px">Add a password as a backup way to sign in, in case Google Sign-In is ever unavailable. The "Sign in with Google" button keeps working either way.</div><div class="frow"><label class="flabel">New password</label><div class="pw-wrap"><input type="password" id="pw-new" placeholder="New password (min 6 characters)"><button type="button" class="pw-eye" onclick="togglePw('pw-new')" tabindex="-1">👁</button></div></div><div class="frow"><label class="flabel">Confirm new password</label><div class="pw-wrap"><input type="password" id="pw-conf" placeholder="Repeat new password"><button type="button" class="pw-eye" onclick="togglePw('pw-conf')" tabindex="-1">👁</button></div></div><button class="btn btn-primary" onclick="changePwSupa(get('pw-new')?.value,get('pw-conf')?.value)">Set password</button></div>`
    :isMigratedLocal?`<div class="card"><div class="section-title">Change password</div><div class="frow"><label class="flabel">New password</label><div class="pw-wrap"><input type="password" id="pw-new" placeholder="New password (min 6 characters)"><button type="button" class="pw-eye" onclick="togglePw('pw-new')" tabindex="-1">👁</button></div></div><div class="frow"><label class="flabel">Confirm new password</label><div class="pw-wrap"><input type="password" id="pw-conf" placeholder="Repeat new password"><button type="button" class="pw-eye" onclick="togglePw('pw-conf')" tabindex="-1">👁</button></div></div><button class="btn btn-primary" onclick="changePwSupa(get('pw-new')?.value,get('pw-conf')?.value)">Update password</button></div>`
    :`<div class="card"><div class="section-title">Change password</div><div class="frow"><label class="flabel">Current password</label><div class="pw-wrap"><input type="password" id="pw-cur" placeholder="Current password"><button type="button" class="pw-eye" onclick="togglePw('pw-cur')" tabindex="-1">👁</button></div></div><div class="frow"><label class="flabel">New password</label><div class="pw-wrap"><input type="password" id="pw-new" placeholder="New password (min 6 characters)"><button type="button" class="pw-eye" onclick="togglePw('pw-new')" tabindex="-1">👁</button></div></div><div class="frow"><label class="flabel">Confirm new password</label><div class="pw-wrap"><input type="password" id="pw-conf" placeholder="Repeat new password"><button type="button" class="pw-eye" onclick="togglePw('pw-conf')" tabindex="-1">👁</button></div></div><button class="btn btn-primary" onclick="changePw('${u.id}',get('pw-cur')?.value,get('pw-new')?.value,get('pw-conf')?.value)">Update password</button></div>`;
  return sheetsSection+emailjsSection+accountCard+passwordCard+
  `${u.role==='company'?`<div class="card"><div class="section-title">Company branding</div>
    <div class="ibox ibox-blue" style="margin-bottom:10px">Upload a logo image for your company. Shown on your ticker chip and company page. Max 200KB recommended.</div>
    ${(()=>{const co=DB.companies.find(c=>c.owner_id===u.id);return co&&co.logo?`<div style="margin-bottom:10px"><img src="${esc(co.logo)}" style="width:60px;height:60px;object-fit:cover;border-radius:8px;border:1px solid var(--border)"></div>`:'';})()}
    <div class="frow"><label class="flabel">Logo image</label><input type="file" id="logo-upload" accept="image/*" onchange="previewLogo(this)"></div>
    <div id="logo-preview" style="margin-bottom:10px"></div>
    <button class="btn btn-primary" onclick="saveLogo()">Save logo</button>
  </div>`:''}
  <div class="card"><div class="section-title">Notifications</div>
    ${(()=>{
      const pushStatus=typeof Notification==='undefined'?'unsupported':Notification.permission;
      const pushRow='<div style="display:flex;align-items:center;justify-content:space-between;padding:12px 0;border-bottom:1px solid var(--border)">'
        +'<div><div style="font-size:13px;font-weight:500;margin-bottom:2px">Browser popup notifications</div>'
        +'<div style="font-size:12px;color:'+(pushStatus==='granted'?'var(--green)':pushStatus==='denied'?'var(--red)':'var(--text2)')+'">'+
          (pushStatus==='unsupported'?'Not supported in this browser':pushStatus==='granted'?'✓ Enabled':pushStatus==='denied'?'Blocked — enable in your browser settings':'Not enabled yet')
        +'</div></div>'
        +'<div>'+(pushStatus==='granted'?'<button class="btn btn-sm" onclick="showBrowserPush(&quot;JEX&quot;,&quot;Test notification!&quot;)">Send test</button>':pushStatus==='denied'?'':pushStatus==='unsupported'?'':'<button class="btn btn-sm btn-primary" onclick="requestPushPermission().then(ok=>{ok?toast(&quot;✓ Notifications enabled&quot;):toast(&quot;Permission denied — check browser settings&quot;);render();})">Enable</button>')+'</div>'
        +'</div>';
      const emailRow='<div style="padding:12px 0">'
        +'<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:'+(u.email_notifications?'10px':'0')+'">'
        +'<div><div style="font-size:13px;font-weight:500;margin-bottom:2px">Email notifications</div>'
        +'<div style="font-size:12px;color:var(--text2)">'+(u.email_notifications?'Enabled — sending to '+(u.notification_email||u.email):'Get important alerts sent to your email')+'</div></div>'
        +'<label style="display:flex;align-items:center;gap:6px;cursor:pointer;font-size:13px"><input type="checkbox" id="email-notif-toggle" '+(u.email_notifications?'checked':'')+'  onchange="toggleEmailNotifications(this.checked)"><span>'+(u.email_notifications?'On':'Off')+'</span></label>'
        +'</div>'
        +(u.email_notifications?'<div class="frow" style="margin-bottom:8px"><label class="flabel">Send to email address</label><input type="email" id="notif-email" placeholder="'+(u.notification_email||u.email)+'" value="'+(u.notification_email||'')+'" autocomplete="email"></div>'
          +'<div style="display:flex;align-items:center;gap:8px"><button class="btn btn-sm btn-primary" onclick="saveNotifEmail()">Save</button>'
          +'<span style="font-size:11px;color:var(--text2)">Alerts for: dividends, session open/close, IPO, stop-loss, order fills</span></div>':'')
        +'</div>';
      const emailNotifRestricted=['secretary','treasurer','compliance_officer'].includes(u.role);
      return pushRow+(emailNotifRestricted?'':emailRow);
    })()}
  </div>
  ${isGoogleAccount?'':`<div class="card"><div class="section-title">Security question</div><div class="ibox ibox-blue" style="margin-bottom:10px">Current question: <strong>${esc(u.sec_q||'Not set')}</strong></div><div class="frow"><label class="flabel">New security question</label>${secQSelect('settings')}</div><div class="frow"><label class="flabel">New security answer</label><input type="text" id="settings-secq-answer" placeholder="Your answer" autocomplete="off"></div><div class="frow"><label class="flabel">Confirm with current password</label><div class="pw-wrap"><input type="password" id="settings-secq-pw" placeholder="Current password"><button type="button" class="pw-eye" onclick="togglePw('settings-secq-pw')" tabindex="-1">👁</button></div></div><button class="btn btn-primary" onclick="updateSecQ('${u.id}',get('settings-secq-pw')?.value,get('settings-secq')?.value,get('settings-secq-answer')?.value)">Update security question</button></div>`}`;
}

// ═══════════════════════════════════════════════
// RENDER: COMPANY PAGES
// ═══════════════════════════════════════════════
function renderApply(){
  const myApp=DB.ipoApps.find(a=>a.user_id===UI.userId);
  return `<div class="tab-row"><button class="tab ${UI.appTab==='status'?'active':''}" onclick="UI.appTab='status';render()">Status</button><button class="tab ${UI.appTab==='apply'?'active':''}" onclick="UI.appTab='apply';render()">${myApp&&myApp.status!=='rejected'?'View':'New application'}</button></div>${UI.appTab==='status'?renderAppStatus(myApp):renderAppForm(myApp)}`;
}
function renderAppStatus(app){
  if(!app)return`<div class="card"><div class="empty">No application yet.<br><br><button class="btn btn-primary" onclick="UI.appTab='apply';render()">Start application</button></div></div>`;
  const co=app.status==='approved'?DB.companies.find(c=>c.ticker===app.ticker):null;
  const sm={pending:'b-amber',approved:'b-green',rejected:'b-red'};
  const notif=app.status==='approved'
    ?'<div class="ibox ibox-green" style="margin-bottom:14px">🎉 <strong>Congratulations! Your IPO has been approved.</strong> Your company <strong>'+esc(app.name)+'</strong> is now listed on JEX as <span style="font-family:var(--mono)">'+esc(app.ticker)+'</span>. Go to <strong>My stock</strong> to manage it.</div>'
    :app.status==='rejected'
    ?'<div class="ibox ibox-red" style="margin-bottom:14px">❌ <strong>Your IPO application was rejected.</strong> You can submit a new application with a different ticker or details.</div>'
    :'<div class="ibox ibox-amber" style="margin-bottom:14px">⏳ <strong>Your application is under review.</strong> The Chairman will approve or reject it shortly.</div>';
  return`<div class="card"><div class="section-title">${esc(app.name)} (${esc(app.ticker)})</div>
    ${notif}
    <div style="display:flex;align-items:center;gap:8px;margin-bottom:14px"><span class="badge ${sm[app.status]||'b-gray'}">${app.status}</span><span style="font-size:12px;color:var(--text2)">Submitted ${app.ts}</span></div>
    <div class="grid2"><div class="mcard"><div class="mlabel">IPO price</div><div class="mval" style="font-family:var(--mono)">${fmt(app.price)}</div></div><div class="mcard"><div class="mlabel">Shares issued</div><div class="mval">${app.shares.toLocaleString()}</div></div></div>
    ${app.status==='approved'&&co?`<hr class="divider"><div class="grid3"><div class="mcard"><div class="mlabel">Current price</div><div class="mval" style="font-family:var(--mono)">${fmt(co.price)}</div></div><div class="mcard"><div class="mlabel">Available shares</div><div class="mval">${co.shares_avail.toLocaleString()}</div></div><div class="mcard"><div class="mlabel">Market cap${infoBubble('Market capitalization: the total value of every share the company has issued, calculated as current price times total shares. It is what the whole company would be worth if you bought up every share at the current price.')}</div><div class="mval" style="font-family:var(--mono)">${fmt(co.price*co.shares)}</div></div></div>`:''}
    ${app.status==='rejected'?`<button class="btn btn-primary" onclick="reapply()">Submit new application</button>`:''}
  </div>`;
}
async function reapply(){
  // Runs server-side (rpc_set_own_app_status) -- withdraws any pending IPO
  // application and resets app_status, both scoped to the caller's own row
  // via auth.uid() rather than a client-supplied id.
  try{await sb.rpc('rpc_set_own_app_status',{p_status:'none'});}catch(e){return toast(rpcErrorMessage(e));}
  const idx=DB.ipoApps.findIndex(a=>a.user_id===UI.userId);if(idx>=0)DB.ipoApps.splice(idx,1);
  const self=cu();if(self)self.app_status='none';
  UI.appTab='apply';render();
}
function renderAppForm(app){
  if(app&&app.status==='pending')return`<div class="card"><div class="empty">Application under review.</div></div>`;
  if(app&&app.status==='approved')return`<div class="card"><div class="empty">Your company is already listed!</div></div>`;
  return`<div class="card"><div class="section-title">IPO application${infoBubble('IPO stands for Initial Public Offering — the first time a company sells shares to the public. Once approved, your stock gets listed on the market and anyone can buy or sell shares of it.')}</div><div class="row"><div class="frow" style="flex:1"><label class="flabel">Company name</label><input type="text" id="ipo-name" placeholder="Acme Corp"></div><div class="frow" style="flex:1"><label class="flabel">Ticker (3-4 letters)</label><input type="text" id="ipo-ticker" placeholder="ACM" maxlength="4" style="text-transform:uppercase"></div></div><div class="row"><div class="frow" style="flex:1"><label class="flabel">IPO price ($)</label><input type="number" id="ipo-price" placeholder="25.00" min="0.01" step="0.01"></div><div class="frow" style="flex:1"><label class="flabel">Total shares</label><input type="number" id="ipo-shares" placeholder="1000" min="1"></div></div><div class="frow"><label class="flabel">Description</label><textarea id="ipo-desc" rows="2" placeholder="Describe your business..."></textarea></div><button class="btn btn-primary" onclick="busy(this,&quot;Submitting…&quot;,submitIPOForm)">Submit</button></div>`;
}
function renderMyStock(){
  const u=cu();
  // Lead founder or co-founder
  const co=getMyCompany(u.id);
  const isLead=co&&co.owner_id===u.id;
  if(!co)return renderApply();
  loadCompanyTeamContacts(co.ticker);
  const pendingDil=DB.dilApps.find(d=>d.ticker===co.ticker&&d.status==='pending');
  const myDils=DB.dilApps.filter(d=>d.ticker===co.ticker).reverse();
  const myDivs=DB.dividends.filter(d=>d.ticker===co.ticker).reverse();
  const myBBs=DB.buybacks.filter(b=>b.ticker===co.ticker).reverse();
  const myNews=DB.news.filter(n=>n.ticker===co.ticker);
  const pendingClassApp=DB.classApps.filter(a=>a.owner_id===u.id&&a.status==='pending').length;
  const myVotes=DB.votes.filter(v=>v.parent_ticker===co.ticker);
  return`<div class="tab-row">
    <button class="tab ${UI.companyTab==='stock'?'active':''}" onclick="UI.companyTab='stock';render()">Overview</button>
    <button class="tab ${UI.companyTab==='founders'?'active':''}" onclick="UI.companyTab='founders';render()">Founders</button>
    <button class="tab ${UI.companyTab==='classes'?'active':''}" onclick="UI.companyTab='classes';render()">Share classes ${pendingClassApp?'<span class="badge b-amber" style="margin-left:4px">'+pendingClassApp+'</span>':''}</button>
    <button class="tab ${UI.companyTab==='votes'?'active':''}" onclick="UI.companyTab='votes';render()">Votes ${myVotes.length?'<span class="badge b-purple" style="margin-left:4px">'+myVotes.length+'</span>':''}</button>
    <button class="tab ${UI.companyTab==='news'?'active':''}" onclick="UI.companyTab='news';render()">News ${myNews.length?'<span class="badge b-amber" style="margin-left:4px">'+myNews.length+'</span>':''}</button>

    <button class="tab ${UI.companyTab==='financials'?'active':''}" onclick="UI.companyTab='financials';render()">Financials</button>
    <button class="tab ${UI.companyTab==='dividends'?'active':''}" onclick="UI.companyTab='dividends';render()">Dividends</button>
    <button class="tab ${UI.companyTab==='buyback'?'active':''}" onclick="UI.companyTab='buyback';render()">Buyback</button>
    <button class="tab ${UI.companyTab==='delisting'?'active':''}" onclick="UI.companyTab='delisting';render()">Delisting ${pendingDelisting(co.ticker)?'<span class="badge b-red" style="margin-left:4px">1</span>':''}</button>
    <button class="tab ${UI.companyTab==='dilution'?'active':''}" onclick="UI.companyTab='dilution';render()">Dilution ${DB.dilApps.filter(d=>getCompanyTickers(co.ticker).includes(d.ticker)&&d.status==='pending').length?'<span class="badge b-amber" style="margin-left:4px">'+DB.dilApps.filter(d=>getCompanyTickers(co.ticker).includes(d.ticker)&&d.status==='pending').length+'</span>':''}</button>
  </div>
  ${UI.companyTab==='stock'?renderStockOverview(co,u)
  :UI.companyTab==='founders'?renderFoundersTab(co,u)
  :UI.companyTab==='classes'?renderClassesTab(co)
  :UI.companyTab==='votes'?renderCompanyVotesTab(co)
  :UI.companyTab==='news'?renderCompanyNewsTab(co,myNews)
  :UI.companyTab==='financials'?renderFinancialsMgmtTab(co,co.financials)
  :UI.companyTab==='dividends'?renderDivTab(co,myDivs)
  :UI.companyTab==='buyback'?renderBBTab(co,myBBs)
  :UI.companyTab==='delisting'?renderDelistTab(co)
  :renderDilTab(co)}`;
}

async function convertBaseClass(parentTicker,classType,votesPerShare,restricted,whitelistIds,reason){
  const co=getCo(parentTicker);if(!co)return;
  const u=cu();
  if(!canManageCompany(co))return toast('Only this company\'s owner or founders can convert its share class');
  if(!classType)return toast('Select a class type');
  votesPerShare=parseInt(votesPerShare);
  if(isNaN(votesPerShare)||votesPerShare<0)return toast('Enter valid votes per share');
  if(!reason||reason.trim().length<5)return toast('Please add a reason');
  // Check not already converted
  if(DB.shareClasses.find(c=>c.ticker===parentTicker))return toast('This stock is already classified');
  if(DB.classApps.find(a=>a.proposed_ticker===parentTicker&&a.status==='pending'))return toast('A conversion is already pending');
  // Same server-side path as applyShareClass, with p_convert -- the RPC
  // takes the share count and price from the live company row instead of
  // the form, so a conversion can no longer be filed claiming any numbers
  // at all.
  let app;
  // Ratio 1, and the server forces it to 1 regardless: a conversion
  // reclassifies the SAME shares, so one of them is still one of them.
  try{app=await sb.rpc('rpc_submit_class_application',{p_parent_ticker:parentTicker,p_class:classType,
    p_votes_per_share:votesPerShare,p_shares:null,p_conversion_ratio:1,p_restricted:!!restricted,
    p_whitelist:whitelistIds||[],p_reason:reason||'',p_convert:true});}
  catch(e){return toast(rpcErrorMessage(e));}
  DB.classApps.push(app);
  clearDraft('conv-reason');toast('Conversion request submitted — awaiting Chairman approval');
  UI.companyTab='classes';render();
}
function convertBaseClassForm(parentTicker){
  const classType=document.getElementById('conv-type')?.value;
  const votes=document.getElementById('conv-votes')?.value;
  const restrictedVal=document.getElementById('conv-restricted')?.value;
  const restricted=restrictedVal==='yes';
  const whitelistEl=document.getElementById('conv-whitelist');
  const whitelist=restricted&&whitelistEl?Array.from(whitelistEl.selectedOptions).map(o=>o.value):[];
  const reason=document.getElementById('conv-reason')?.value;
  return convertBaseClass(parentTicker,classType,votes,restricted,whitelist,reason); // returned for busy()
}

function renderStockOverview(co,u){
  const allTickers=getCompanyTickers(co.ticker);
  const baseMeta=DB.shareClasses.find(c=>c.ticker===co.ticker);
  // Aggregate totals across all classes
  const totalShares=allTickers.reduce((s,t)=>{const c=getCo(t);return s+(c?c.shares:0);},0);
  const totalMarketCap=allTickers.reduce((s,t)=>{const c=getCo(t);return s+(c?c.price*c.shares:0);},0);

  let html=`<div class="grid4">
    <div class="mcard"><div class="mlabel">Base price</div><div class="mval" style="font-family:var(--mono)">${fmt(co.price)}</div></div>
    <div class="mcard"><div class="mlabel">Total market cap</div><div class="mval" style="font-family:var(--mono)">${fmt(totalMarketCap)}</div></div>
    <div class="mcard"><div class="mlabel">Total shares issued</div><div class="mval">${totalShares.toLocaleString()}</div></div>
    <div class="mcard"><div class="mlabel">Company cash</div><div class="mval" style="font-family:var(--mono)">${fmt((getUser(co.owner_id)||u).cash)}</div></div>
  </div>`;

  // Funding goal & use of funds
  html+=`<div class="card"><div class="section-title">Funding goal</div>
    <div class="ibox ibox-blue" style="margin-bottom:12px">Shown to investors on your public company page, with your progress toward it based on capital raised through share sales.</div>
    <div class="frow"><label class="flabel">Goal amount (optional)</label><input type="number" id="fund-goal" placeholder="e.g. 5000" min="0" step="0.01" value="${co.funding_goal!=null?co.funding_goal:''}"></div>
    <div class="frow"><label class="flabel">What will the funds be used for?</label><textarea id="fund-use" rows="3" placeholder="e.g. Filament and print time for prototyping our water bottle design...">${esc(co.use_of_funds||'')}</textarea></div>
    <button class="btn btn-primary btn-sm" onclick="updateFundingGoal('${co.ticker}',get('fund-goal')?.value,get('fund-use')?.value)">Save funding goal</button>
  </div>`;

  // Base stock card
  html+='<div class="card"><div class="section-title">Share classes</div>';

  allTickers.forEach((ticker,i)=>{
    const stock=getCo(ticker);if(!stock)return;
    const meta=getClassMeta(ticker);
    const chartId='co-chart-'+ticker;
    const classLabel=meta?'Class '+meta.class:'Unclassified';
    const classColor=meta?meta.class==='A'?'b-blue':meta.class==='B'?'b-amber':'b-teal':'b-gray';
    const vps=meta?meta.votes_per_share:1;
    html+='<div style="padding:12px;'+(i>0?'border-top:1px solid var(--border);':'')+'display:grid;grid-template-columns:2fr 1fr 1fr 1fr 1fr;gap:12px;align-items:center">'
      +'<div><div style="display:flex;align-items:center;gap:8px;margin-bottom:3px">'
      +'<span style="font-family:var(--mono);font-weight:500">'+ticker+'</span>'
      +'<span class="badge '+classColor+'">'+classLabel+'</span>'
      +(meta&&meta.restricted?'<span class="badge b-red">Restricted</span>':'')
      +'</div>'
      +'<div style="font-size:11px;color:var(--text2)">'+vps+' vote'+(vps!==1?'s':'')+'/share'+(meta&&meta.restricted?' · '+classWhitelist(meta).length+' whitelisted':'')+'</div>'
      +'</div>'
      +'<div><div style="font-size:11px;color:var(--text2);margin-bottom:2px">Price</div><div style="font-family:var(--mono);font-weight:500">'+fmt(stock.price)+'</div></div>'
      +'<div><div style="font-size:11px;color:var(--text2);margin-bottom:2px">Change</div><div id="chg-badge-'+chartId+'" class="'+tickerChgClass(chartId,stock)+'" style="font-family:var(--mono)">'+tickerChgBadgeHtml(chartId,stock)+'</div></div>'
      +'<div><div style="font-size:11px;color:var(--text2);margin-bottom:2px">Shares</div><div style="font-size:13px">'+stock.shares.toLocaleString()+' <span style="color:var(--text2);font-size:11px">('+stock.shares_avail.toLocaleString()+' free)</span></div></div>'
      +'<div><div style="font-size:11px;color:var(--text2);margin-bottom:2px">Market cap</div><div style="font-family:var(--mono);font-size:13px">'+fmt(stock.price*stock.shares)+'</div></div>'
      +'</div>';
  });

  html+='</div>';
  // One chart per ticker with interval buttons
  html+='<div class="card"><div class="section-title">Price charts</div>'
    +'<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:16px">';
  allTickers.forEach(ticker=>{
    const stock=getCo(ticker);if(!stock)return;
    const meta=getClassMeta(ticker);
    const label=ticker===co.ticker?ticker+' (base)':(ticker+' Class '+(meta?meta.class:''));
    const chartId='co-chart-'+ticker;
    html+='<div>'
      +'<div style="font-size:12px;font-weight:500;font-family:var(--mono);margin-bottom:4px;color:var(--text2)">'+label+'</div>'
      +buildChartIntervalBar(chartId,stock)
      +'<div style="position:relative;height:140px"><canvas id="'+chartId+'"></canvas></div>'
      +'</div>';
  });
  html+='</div></div>';
  return html;
}
function renderCompanyTeamTab(co){
  const owner=getUser(co.owner_id);
  const founders=DB.companyMembers.filter(m=>m.company_user_id===co.owner_id&&m.status==='accepted').map(m=>getUser(m.student_id)).filter(Boolean);
  let html='<div class="card"><div class="section-title">Team</div>';
  html+='<div class="ibox ibox-blue" style="margin-bottom:12px">Contact the people behind this company directly.</div>';
  const rows=[];
  if(owner)rows.push({name:owner.name,email:owner.email,role:'Owner'});
  founders.forEach(f=>rows.push({name:f.name,email:f.email,role:'Founder'}));
  if(!rows.length){html+='<div class="empty">No team information available</div>';}
  else{
    html+=rows.map(r=>`<div class="app-row"><div class="app-info"><div class="app-name">${esc(r.name)} <span class="badge b-blue">${r.role}</span></div><div class="app-meta">${r.email?`<a href="mailto:${esc(r.email)}" class="legal-link">${esc(r.email)}</a>`:'No email on file'}</div></div></div>`).join('');
  }
  html+='</div>';
  return html;
}
function renderFoundersTab(co,u){
  const members=DB.companyMembers.filter(m=>m.company_user_id===co.owner_id&&m.status!=='removed');
  const accepted=members.filter(m=>m.status==='accepted');
  const pending=members.filter(m=>m.status==='pending');
  const allTickers=getCompanyTickers(co.ticker);
  const availableStudents=DB.users.filter(u2=>
    u2.role==='student'&&u2.status==='approved'&&
    !members.find(m=>m.student_id===u2.id&&m.status!=='declined')
  );
  const myInvites=DB.companyMembers.filter(m=>m.student_id===u.id&&m.status==='pending');
  let html='';

  if(myInvites.length){
    html+='<div class="card"><div class="section-title">Pending invitations</div>';
    myInvites.forEach(inv=>{
      const invCo=DB.companies.find(c=>c.owner_id===inv.company_user_id);
      html+='<div class="app-row"><div class="app-info">'
        +'<div class="app-name">Founder invitation: <strong>'+esc((invCo?.name||'Unknown'))+'</strong></div>'
        +'<div class="app-meta">Invited by '+inv.invited_by+' · '+inv.ts+'</div></div>'
        +'<div class="btn-row">'
        +'<button class="btn btn-success btn-sm" onclick="respondToInvite(&quot;'+inv.id+'&quot;,true)">Accept</button>'
        +'<button class="btn btn-danger btn-sm" onclick="respondToInvite(&quot;'+inv.id+'&quot;,false)">Decline</button>'
        +'</div></div>';
    });
    html+='</div>';
  }

  html+='<div class="card"><div class="section-title">Founders ('+accepted.length+'/3 accepted)</div>';
  if(!accepted.length&&!pending.length){
    html+='<div class="ibox ibox-amber">No founders yet. Use the form below to invite students as founders.</div>';
  }
  accepted.forEach(m=>{
    const s=getUser(m.student_id);
    html+='<div class="app-row"><div class="app-info">'
      +'<div class="app-name">'+esc((s?.name||'?'))+' <span class="badge b-blue">Founder</span></div>'
      +'<div class="app-meta">'+esc(s?.email||'')+'</div></div>'
      +'<button class="btn btn-sm btn-danger" onclick="removeFounder(&quot;'+m.id+'&quot;)">Remove</button>'
      +'</div>';
  });
  pending.forEach(m=>{
    const s=getUser(m.student_id);
    html+='<div class="app-row"><div class="app-info">'
      +'<div class="app-name">'+esc((s?.name||'?'))+' <span class="badge b-gray">Invite pending</span></div>'
      +'<div class="app-meta">Waiting for response</div></div></div>';
  });
  html+='</div>';

  if(accepted.length+pending.length<3){
    html+='<div class="card"><div class="section-title">Invite a founder</div>'
      +'<div class="ibox ibox-blue">Up to 3 students can be founders. They can post news, financials, votes, and request share allocations.</div>'
      +'<div class="row" style="align-items:flex-end">'
      +'<div class="frow" style="flex:1"><label class="flabel">Select student</label>'
      +'<select id="invite-student"><option value="">— Select a student —</option>'
      +availableStudents.map(s=>'<option value="'+s.id+'">'+esc(s.name)+'</option>').join('')
      +'</select></div>'
      +'<div style="padding-bottom:12px"><button class="btn btn-primary" onclick="busy(this,&quot;Inviting…&quot;,()=>doInviteFounder(&quot;'+co.owner_id+'&quot;))">Send invite</button></div>'
      +'</div></div>';
  } else {
    html+='<div class="ibox ibox-teal">Maximum 3 founders reached.</div>';
  }

  if(co.status==='listed'){
    const allAllocs=DB.founderAllocations.filter(a=>allTickers.includes(a.ticker));
    html+='<div class="card"><div class="section-title">Founder share allocations</div>'
      +'<div class="ibox ibox-teal">Request shares from any share class for any founder. Each request requires Chairman approval.</div>'
      +'<div style="display:grid;grid-template-columns:1fr 1fr 1fr 1fr;gap:8px;margin-bottom:12px">'
      +'<div><label class="flabel">Founder</label>'
      +'<select id="alloc-student"><option value="">— Select —</option>'
      +accepted.map(m=>{const s=getUser(m.student_id);return s?'<option value="'+s.id+'">'+esc(s.name)+'</option>':''}).join('')
      +'</select></div>'
      +'<div><label class="flabel">Share class</label>'
      +'<select id="alloc-ticker"><option value="">— Select —</option>'
      +allTickers.map(t=>{const stock=getCo(t);if(!stock)return'';const meta=getClassMeta(t);return'<option value="'+t+'">'+t+' '+(meta?'(Class '+meta.class+')':'(base)')+' — '+stock.shares_avail+' avail.</option>';}).join('')
      +'</select></div>'
      +'<div><label class="flabel">Shares</label><input type="number" id="alloc-shares" placeholder="e.g. 100" min="1"></div>'
      +'<div><label class="flabel">Reason</label><input type="text" id="alloc-reason" placeholder="Founder compensation"></div>'
      +'</div>'
      +'<button class="btn btn-warning" onclick="busy(this,&quot;Requesting…&quot;,()=>doRequestFounderAlloc())">Submit allocation request</button>'
      +(allAllocs.length?'<hr class="divider"><table><thead><tr><th>Founder</th><th>Ticker</th><th>Shares</th><th>Reason</th><th>Status</th></tr></thead><tbody>'
        +allAllocs.map(a=>'<tr><td>'+esc(a.student_name)+'</td><td><span class="badge b-gray" style="font-family:var(--mono)">'+a.ticker+'</span></td><td>'+a.shares.toLocaleString()+'</td><td style="font-size:12px;color:var(--text2)">'+esc(a.reason||'—')+'</td><td><span class="badge '+(a.status==='approved'?'b-green':a.status==='rejected'?'b-red':'b-amber')+'">'+a.status+'</span></td></tr>').join('')
        +'</tbody></table>':'')
      +'</div>';
  }
  return html;
}

function renderClassesTab(co){
  const myClasses=DB.shareClasses.filter(c=>c.parent_ticker===co.ticker&&c.ticker!==co.ticker);
  const myApps=DB.classApps.filter(a=>a.parent_ticker===co.ticker).reverse();
  const students=DB.users.filter(u=>u.role==='student'&&u.status==='approved');
  const studentOptions=students.map(s=>'<option value="'+s.id+'">'+esc(s.name)+'</option>').join('');
  const baseIsConverted=!!DB.shareClasses.find(c=>c.ticker===co.ticker);
  const basePendingConversion=!!DB.classApps.find(a=>a.proposed_ticker===co.ticker&&a.status==='pending');
  // Get base class metadata if converted
  const baseMeta=DB.shareClasses.find(c=>c.ticker===co.ticker);
  let html='';

  // ── Current class status ──────────────────────────────
  html+='<div class="card"><div class="section-title">Current share structure</div>';
  if(baseMeta){
    html+='<div class="app-row"><div class="app-info">'
      +'<div class="app-name"><span class="badge b-gray" style="font-family:var(--mono)">'+co.ticker+'</span> <span class="badge b-amber">Class '+baseMeta.class+'</span>'
      +(baseMeta.restricted?'<span class="badge b-red" style="margin-left:4px">Restricted</span>':'')+'</div>'
      +'<div class="app-meta">'+baseMeta.votes_per_share+' vote'+(baseMeta.votes_per_share!==1?'s':'')+'/share · '+co.shares.toLocaleString()+' shares · '+fmt(co.price)
      +(baseMeta.restricted?' · Whitelist: '+classWhitelist(baseMeta).map(id=>getUser(id)?.name||id).join(', '):'')+'</div>'
      +'</div></div>';
  } else {
    html+='<div class="app-row"><div class="app-info">'
      +'<div class="app-name"><span class="badge b-gray" style="font-family:var(--mono)">'+co.ticker+'</span> <span class="badge b-gray">Unclassified</span></div>'
      +'<div class="app-meta">No class set · '+co.shares.toLocaleString()+' shares · '+fmt(co.price)+'</div>'
      +'</div></div>';
  }
  if(myClasses.length){
    html+=myClasses.map(c=>{
      const co2=getCo(c.ticker);
      return '<div class="app-row"><div class="app-info">'
        +'<div class="app-name"><span class="badge b-gray" style="font-family:var(--mono)">'+c.ticker+'</span> <span class="badge b-amber">Class '+c.class+'</span>'
        +(c.restricted?'<span class="badge b-red" style="margin-left:4px">Restricted</span>':'')+'</div>'
        +'<div class="app-meta">'+c.votes_per_share+' vote'+(c.votes_per_share!==1?'s':'')+'/share'
        +' · converts to '+ratioLabel(c,co.ticker)
        +(co2?' · '+co2.shares.toLocaleString()+' shares · '+fmt(co2.price):'')
        +(c.restricted?' · Whitelist: '+classWhitelist(c).map(id=>getUser(id)?.name||id).join(', '):'')+'</div>'
        +'</div></div>';
    }).join('');
  }
  html+='</div>';

  // ── Convert existing stock ────────────────────────────
  if(!baseIsConverted&&!basePendingConversion){
    html+='<div class="card"><div class="section-title">Convert '+co.ticker+' to a share class</div>'
      +'<div class="ibox ibox-amber">This reclassifies your existing <strong>'+co.ticker+'</strong> stock by assigning it a class type and voting rights. The ticker stays the same. Requires Chairman approval.</div>'
      +'<div class="frow"><label class="flabel">Class type</label>'
      +'<select id="conv-type"><option value="">— Select —</option>'
      +'<option value="A">Class A — Standard voting</option>'
      +'<option value="B">Class B — High voting power</option>'
      +'<option value="C">Class C — No votes, dividends only</option>'
      +'</select></div>'
      +'<div class="frow"><label class="flabel">Votes per share</label><input type="number" id="conv-votes" value="1" min="0" placeholder="e.g. 10"></div>'
      +'<div class="frow"><label class="flabel">Restrict to specific students? (optional)</label>'
      +'<select id="conv-restricted"><option value="">No restriction</option><option value="yes">Yes — restricted</option></select></div>'
      +'<div id="conv-whitelist-wrap" style="display:none"><div class="frow"><label class="flabel">Select allowed students</label>'
      +'<select id="conv-whitelist" multiple style="height:90px">'+studentOptions+'</select></div></div>'
      +'<div class="frow"><label class="flabel">Reason</label><textarea id="conv-reason" rows="2" placeholder="e.g. Converting to Class B for founder control..."></textarea></div>'
      +'<button class="btn btn-warning" onclick="busy(this,&quot;Submitting…&quot;,()=>convertBaseClassForm(&quot;'+co.ticker+'&quot;))">Submit conversion request</button>'
      +'</div>';
  } else if(basePendingConversion){
    html+='<div class="ibox ibox-amber">A conversion request for <strong>'+co.ticker+'</strong> is pending Chairman approval.</div>';
  }

  // ── Issue new class ───────────────────────────────────
  html+='<div class="card"><div class="section-title">Issue a new share class</div>'
    +'<div class="ibox ibox-teal">Issues a new class with its own ticker (e.g. '+co.ticker+'.B), price, and share count. Trades independently. Requires Chairman approval.</div>'
    +'<div class="frow"><label class="flabel">Class type</label>'
    +'<select id="cls-type"><option value="">— Select —</option>'
    +'<option value="A">Class A — Standard voting</option>'
    +'<option value="B">Class B — High voting power</option>'
    +'<option value="C">Class C — No votes, dividends only</option>'
    +'</select></div>'
    +'<div class="grid2" style="margin-bottom:12px">'
    +'<div class="frow" style="margin-bottom:0"><label class="flabel">Votes per share</label><input type="number" id="cls-votes" value="1" min="0" placeholder="e.g. 10"></div>'
    +'<div class="frow" style="margin-bottom:0"><label class="flabel">Conversion ratio '+infoBubble('One '+co.ticker+' Class share is worth this many '+co.ticker+'. It sets the listing price ('+co.ticker+'’s price × the ratio, derived when the Chairman approves), it sets the dividend (a class share is paid as that many base shares), and it is a right: whoever holds a class share can convert it into that many '+co.ticker+' at any time. That last part is what stops the class trading far above its ratio — anyone could convert and sell into '+co.ticker+'.')+'</label>'
    +'<input type="number" id="cls-ratio" value="1" min="1" max="100" step="1" oninput="updateClassPricePreview(&quot;'+co.ticker+'&quot;)"></div>'
    +'</div>'
    +'<div id="cls-price-preview" style="font-size:12px;color:var(--text2);margin:-4px 0 12px">'+classPricePreview(co,1)+'</div>'
    +'<div class="frow"><label class="flabel">Total shares to issue</label><input type="number" id="cls-shares" placeholder="1000" min="1"></div>'
    +'<div class="frow"><label class="flabel">Restrict to specific students? (optional)</label>'
    +'<select id="cls-restricted"><option value="">No restriction — open to all</option><option value="yes">Yes — restricted to selected students</option></select></div>'
    +'<div id="cls-whitelist-wrap" style="display:none"><div class="frow"><label class="flabel">Select allowed students (hold Ctrl/Cmd for multiple)</label>'
    +'<select id="cls-whitelist" multiple style="height:100px">'+studentOptions+'</select></div></div>'
    +'<div class="frow"><label class="flabel">Reason for issuance</label><textarea id="cls-reason" rows="2" placeholder="e.g. Issuing Class B to founders..."></textarea></div>'
    +'<button class="btn btn-primary" onclick="busy(this,&quot;Submitting…&quot;,()=>submitClassAppForm(&quot;'+co.ticker+'&quot;))">Submit for approval</button>'
    +'</div>';

  // ── Application history ───────────────────────────────
  if(myApps.length){
    html+='<div class="card"><div class="section-title">Application history</div>'
    +myApps.map(a=>{
      const isConv=a.reason&&a.reason.startsWith('[CONVERT]');
      return '<div class="app-row"><div class="app-info">'
        +'<div class="app-name">'+(isConv?'Convert ':'New class ')+'<span class="badge b-gray" style="font-family:var(--mono)">'+a.proposed_ticker+'</span> Class '+a.class+'</div>'
        +'<div class="app-meta">'+a.votes_per_share+' vote'+(a.votes_per_share!==1?'s':'')+'/share'
        +(isConv?'':' · converts to '+ratioLabel(Number(a.conversion_ratio)||1,a.parent_ticker)+' · '+a.shares.toLocaleString()+' shares @ ~'+fmt(a.price))
        +(a.restricted?' · Restricted':'')+'</div>'
        +'<div class="app-meta">'+a.ts+'</div></div>'
        +'<span class="badge '+(a.status==='approved'?'b-green':a.status==='rejected'?'b-red':'b-amber')+'">'+a.status+'</span></div>';
    }).join('')+'</div>';
  }
  return html;
}
// What the class will list at, spelled out before it is applied for. The number
// the server actually uses is derived again at approval from the parent price
// at THAT moment, so this says so rather than presenting it as fixed.
function classPricePreview(co,ratio){
  const r=Number(ratio);
  if(!(r>=1)||r!==Math.floor(r)||r>100)return '<span style="color:var(--amber)">Enter a whole number from 1 to 100.</span>';
  if(!(co&&co.price>0))return '<span style="color:var(--amber)">'+esc(co?co.ticker:'This stock')+' has no price to anchor a class to yet.</span>';
  return 'Lists at <strong style="font-family:var(--mono)">'+fmt(co.price*r)+'</strong> — '+esc(co.ticker)+' at '+fmt(co.price)
    +(r===1?'':' × '+r)+'. Recalculated from '+esc(co.ticker)+'’s price when the Chairman approves it.'
    +(r===1?'':' Each class share is paid '+r+'× the dividend, and converts into '+r+' '+esc(co.ticker)+'.');
}
function updateClassPricePreview(parentTicker){
  const el=document.getElementById('cls-price-preview');if(!el)return;
  const co=getCo(parentTicker);if(!co)return;
  el.innerHTML=classPricePreview(co,document.getElementById('cls-ratio')?.value);
}
function submitClassAppForm(parentTicker){
  const clsType=document.getElementById('cls-type')?.value;
  const votes=document.getElementById('cls-votes')?.value;
  const ratio=document.getElementById('cls-ratio')?.value;
  const shares=document.getElementById('cls-shares')?.value;
  const restrictedVal=document.getElementById('cls-restricted')?.value;
  const restricted=restrictedVal==='yes';
  const whitelistEl=document.getElementById('cls-whitelist');
  const whitelist=restricted&&whitelistEl?Array.from(whitelistEl.selectedOptions).map(o=>o.value):[];
  const reason=document.getElementById('cls-reason')?.value;
  return submitClassApplication(parentTicker,clsType,votes,shares,ratio,restricted,whitelist,reason); // returned for busy()
}
// Toggle whitelist UI
function previewLogo(input){
  const file=input.files[0];if(!file)return;
  if(file.size>500000){toast('Image too large — please use under 500KB');input.value='';return;}
  const reader=new FileReader();
  reader.onload=e=>{
    const p=document.getElementById('logo-preview');
    if(p)p.innerHTML='<img src="'+e.target.result+'" style="width:60px;height:60px;object-fit:cover;border-radius:8px;border:1px solid var(--border);margin-top:4px">';
    window._pendingLogo=e.target.result;
  };
  reader.readAsDataURL(file);
}
async function saveLogo(){
  const logo=window._pendingLogo;if(!logo)return toast('Select an image first');
  const u=cu();const co=DB.companies.find(c=>c.owner_id===u.id);if(!co)return;
  // Runs server-side (rpc_save_company_logo), re-checking ownership.
  try{await sb.rpc('rpc_save_company_logo',{p_ticker:co.ticker,p_logo:logo});}
  catch(e){return toast(rpcErrorMessage(e));}
  co.logo=logo;
  window._pendingLogo=null;
  toast('Logo saved');render();
}
document.addEventListener('change',function(e){
  if(e.target&&e.target.id==='cls-restricted'){
    const wrap=document.getElementById('cls-whitelist-wrap');
    if(wrap)wrap.style.display=e.target.value==='yes'?'':'none';
  }
  if(e.target&&e.target.id==='conv-restricted'){
    const wrap=document.getElementById('conv-whitelist-wrap');
    if(wrap)wrap.style.display=e.target.value==='yes'?'':'none';
  }
});

function renderCompanyVotesTab(co){
  const u=cu();
  const myVotes=DB.votes.filter(v=>v.parent_ticker===co.ticker);
  return '<div class="card"><div class="section-title">Post a shareholder vote</div>'
    +'<div class="ibox ibox-purple">Students vote weighted by shares × votes-per-share across all your share classes. Every vote closes automatically 24 hours after you post it.</div>'
    +'<div class="frow"><label class="flabel">Question</label><input type="text" id="vote-q" placeholder="e.g. Should we expand to renewable energy?"></div>'
    +'<div class="grid2" style="margin-bottom:12px">'
    +'<div class="frow" style="margin-bottom:0"><label class="flabel">Option A</label><input type="text" id="vote-a" placeholder="Yes" value="Yes"></div>'
    +'<div class="frow" style="margin-bottom:0"><label class="flabel">Option B</label><input type="text" id="vote-b" placeholder="No" value="No"></div>'
    +'</div>'
    +'<button class="btn btn-primary" onclick="busy(this,&quot;Posting…&quot;,()=>postVoteForm(&quot;'+co.ticker+'&quot;))">Post vote</button>'
    +'</div>'
    +(myVotes.length?'<div class="section-title" style="margin-bottom:10px">Active & past votes</div>'+myVotes.map(v=>renderVoteCard(v,true,false)).join('')
    :'<div class="card"><div class="empty">No votes posted yet.</div></div>')+
  // Show closed vote results
  (()=>{const closed=myVotes.filter(v=>v.status==='closed');if(!closed.length)return'';
    return'<div class="card"><div class="section-title">📊 Vote results</div>'+closed.map(v=>{
      // Same tally as the vote card: ballots say 'A'/'B' and carry voting_power.
      const r=getVoteResults(v.id);
      const opts=[[v.option_a,r.powerA,'A'],[v.option_b,r.powerB,'B']];
      const winKey=r.powerA>r.powerB?'A':r.powerB>r.powerA?'B':null;
      return'<div style="padding:10px 0;border-bottom:1px solid var(--border)"><div style="font-weight:500;margin-bottom:8px">'+esc(v.question)+'</div>'
        +opts.map(([opt,votes,key])=>{const pct=r.total>0?Math.round(votes/r.total*100):0;const win=key===winKey;
          return'<div style="margin-bottom:6px"><div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:3px"><span '+(win?'style="font-weight:600;color:var(--green)"':'')+'>'+esc(opt)+(win?' ✓':'')+'</span><span style="color:var(--text2)">'+votes+' ('+pct+'%)</span></div>'
          +'<div style="background:var(--bg3);border-radius:3px;height:8px"><div style="background:'+(win?'var(--green)':'var(--blue)')+';width:'+pct+'%;height:100%;border-radius:3px"></div></div></div>';}).join('')+'</div>';
    }).join('')+'</div>';})();
}

function renderCompanyNewsTab(co,myNews){
  return`<div class="card"><div class="section-title">Post a news update</div>
    <div class="frow"><label class="flabel">Headline</label><input type="text" id="news-headline" placeholder="e.g. Q2 results exceed expectations" maxlength="120"></div>
    <div class="frow"><label class="flabel">Body (optional)</label><textarea id="news-body" rows="3" placeholder="Add more detail here..."></textarea></div>
    <label style="display:flex;align-items:center;gap:6px;font-size:12px;margin-top:8px;cursor:pointer"><input type="checkbox" id="news-notify"> Notify all shareholders</label>
    <button class="btn btn-primary" onclick="postNews('${co.ticker}',get('news-headline')?.value,get('news-body')?.value)">Post news</button>
  </div>
  ${myNews.length?`<div class="card"><div class="section-title">Your posts</div>
    ${myNews.map(n=>`<div class="news-item">
      <div class="news-headline">${esc(n.headline)}</div>
      ${n.body?`<div class="news-body">${esc(n.body||"")}</div>`:''}
      <div class="news-meta" style="justify-content:space-between">
        <div style="display:flex;align-items:center;gap:10px"><span class="news-ticker">${n.ticker}</span><span>${n.ts||''}</span></div>
        <button class="btn btn-sm btn-danger" onclick="deleteNews('${n.id}')">Delete</button>
      </div>
    </div>`).join('')}</div>`:'<div class="card"><div class="empty">No news posted yet. Use the form above to post your first update.</div></div>'}`;
}

// Also render the company News tab from nav (non-mystock view)
function renderNewsPage(){
  const u=cu();
  const co=DB.companies.find(c=>c.owner_id===u.id);
  if(!co)return`<div class="card"><div class="empty">You need a listed company to post news.<br><br><button class="btn btn-primary" onclick="setTab('mystock')">Apply for IPO</button></div></div>`;
  const myNews=DB.news.filter(n=>n.ticker===co.ticker);
  return renderCompanyNewsTab(co,myNews);
}


function renderDivTab(co,myDivs){
  const owner=getUser(co.owner_id)||cu();   // company cash, also for a co-founder
  const allT=getCompanyTickers(co.ticker);
  const totalCirc=allT.reduce((s,t)=>{const c=getCo(t);return s+(c?c.shares-c.shares_avail:0);},0);
  // Fetch fresh holders async and populate. role=in.(student,company) --
  // was role=eq.student only, so a company whose stock is held entirely by
  // a fund or an index (JXI/classroom) instead of directly by students
  // showed zero shareholders and hid the whole Pay a dividend form, even
  // though real circulating shares (and real economic owners, just one
  // layer removed) existed.
  sb.get('jex_users','role=in.(student,company)&status=eq.approved&select='+JEX_USERS_SAFE_SELECT).then(freshUsers=>{
    freshUsers.forEach(fu=>{const local=getUser(fu.id);if(local)Object.assign(local,fu);else DB.users.push(fu);});
    const freshMap=buildShareholderMap(allT);
    const el=document.getElementById('div-sh-count');if(el)el.textContent=Object.keys(freshMap).length;
    const form=document.getElementById('div-form');
    if(form){
      // What was being typed, from the live fields or from the repaint that
      // just replaced them -- a realtime trade arriving mid-entry wiped both.
      const typed=['div-ps','div-note'].map(id=>get(id)?.value||(_lastFormSnapshot&&_lastFormSnapshot[id]?.v)||'');
      if(totalCirc>0){
        form.innerHTML=`<div class="frow"><label class="flabel">Dividend per share ($)</label><input type="number" id="div-ps" placeholder="e.g. 0.50" min="0.01" step="0.01" oninput="updateDivPrev('${co.ticker}')"></div><div id="div-prev"></div><div class="frow" style="margin-top:10px"><label class="flabel">Note to investors</label><input type="text" id="div-note" placeholder="e.g. Q1 earnings dividend"></div><button class="btn btn-success" onclick="busy(this,&quot;Paying…&quot;,()=>issueDividend('${co.ticker}',get('div-ps')?.value,get('div-note')?.value))">Pay dividend now</button>`;
        ['div-ps','div-note'].forEach((id,n)=>{const el=get(id);if(el&&typed[n]&&!el.value)el.value=typed[n];});
        if(typed[0])updateDivPrev(co.ticker);
      } else {
        form.innerHTML='<div class="empty">No shareholders yet.</div>';
      }
    }
  }).catch(()=>{});
  return`<div class="card"><div class="section-title">Pay a dividend${infoBubble('A dividend is a cash payment your company makes to its shareholders, split proportionally by how many shares each person holds. It comes out of the company account cash, not from thin air.')}</div>
    <div class="ibox ibox-teal">Paid from company cash (raised at IPO) to all shareholders. Company cash grows when investors buy shares; dividends reduce it.</div>
    <div class="grid3"><div class="mcard"><div class="mlabel">Company cash</div><div class="mval" style="font-family:var(--mono)">${fmt(owner.cash)}</div></div>
    <div class="mcard"><div class="mlabel">Shareholders</div><div class="mval" id="div-sh-count">loading...</div></div>
    <div class="mcard"><div class="mlabel">In circulation</div><div class="mval">${totalCirc.toLocaleString()}</div></div></div>
    <div id="div-form"><div style="font-size:12px;color:var(--text2);padding:8px 0">Loading shareholders...</div></div>
  </div>${myDivs.length?`<div class="card"><div class="section-title">History</div><table><thead><tr><th>Time</th><th>Per share</th><th>Total</th><th>Recipients</th><th>Note</th></tr></thead><tbody>${myDivs.map(d=>`<tr><td style="color:var(--text2)">${d.ts}</td><td style="font-family:var(--mono)">${fmt(d.per_share)}</td><td style="color:var(--green);font-family:var(--mono)">${fmt(d.total)}</td><td>${(d.payouts||[]).length}</td><td style="font-size:12px;color:var(--text2)">${esc(d.note)}</td></tr>`).join('')}</tbody></table></div>`:''}`;
}
function updateDivPrev(ticker){const co=getCo(ticker);if(!co)return;const ps=parseFloat(get('div-ps')?.value)||0,p=get('div-prev');if(!p)return;if(ps<=0){p.innerHTML='';return;}
  // Use fresh DB state for preview (may be stale but better than nothing).
  // Total is computed the same way (student/company/fund/index holders)
  // regardless of role -- this used to only count direct student holders,
  // so a company held entirely through a fund or an index showed a $0
  // preview even though a real payment was about to go out.
  const allT=getCompanyTickers(ticker);
  const holderCount=Object.keys(buildShareholderMap(allT)).length;
  const total=dividendCost(ticker,Math.round(ps*100)/100,DB.users.filter(u=>u.role==='student'&&u.status==='approved'));
  const owner=getUser(co.owner_id)||cu(),ok=owner.cash>=total;p.innerHTML=`<div style="font-size:12px;padding:10px;background:var(--bg3);border-radius:var(--radius);margin-top:6px"><div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:10px;margin-bottom:6px"><div><div style="color:var(--text2);margin-bottom:2px">Shareholders</div><div style="font-weight:500">${holderCount}</div></div><div><div style="color:var(--text2);margin-bottom:2px">Total</div><div style="color:var(--green);font-family:var(--mono)">${fmt(total)}</div></div><div><div style="color:var(--text2);margin-bottom:2px">After</div><div style="font-family:var(--mono);color:${ok?'var(--text)':'var(--red)'}">${fmt(owner.cash-total)}</div></div></div>${!ok?`<div style="color:var(--red);font-weight:500">Insufficient funds</div>`:''}</div>`;}
function renderFinancialsHistory(financials){
  if(!financials||!financials.length)return'<div class="card"><div class="empty">No financial reports posted yet.</div></div>';
  return financials.map(f=>`<div class="card" style="margin-bottom:10px"><div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px"><div class="section-title" style="margin-bottom:0">${esc(f.period)}</div><span style="font-size:11px;color:var(--text2)">${f.ts}</span></div><div class="grid3" style="margin-bottom:8px"><div class="mcard"><div class="mlabel">Revenue</div><div class="mval" style="font-family:var(--mono)">${fmt(f.revenue)}</div></div><div class="mcard"><div class="mlabel">Profit</div><div class="mval" style="font-family:var(--mono);color:${f.profit>=0?'var(--green)':'var(--red)'}">${fmt(f.profit)}</div></div><div class="mcard"><div class="mlabel">Margin</div><div class="mval" style="font-family:var(--mono)">${f.revenue>0?Math.round(f.profit/f.revenue*100)+'%':'—'}</div></div></div><div style="font-size:13px;color:var(--text2)">${esc(f.summary)}</div></div>`).join('');
}
function renderFinancialsMgmtTab(co,myFinancials){
  // postFinancials takes the owner account only; a co-founder was shown the
  // whole form and refused at "Post report".
  if(cu()?.id!==co.owner_id)return`<div class="card"><div class="section-title">Post financial results</div><div class="ibox ibox-blue">Financial results are posted from the company account.</div></div>`+renderFinancialsHistory(myFinancials);
  return`<div class="card"><div class="section-title">Post financial results</div><div class="ibox ibox-blue" style="margin-bottom:12px">Give investors something to evaluate before an IPO, dilution round, or just to build confidence in the stock. Posted reports notify all current shareholders.</div><div class="frow"><label class="flabel">Period</label><input type="text" id="fin-period" placeholder="e.g. Q1 2026"></div><div class="row"><div class="frow" style="flex:1"><label class="flabel">Revenue ($)</label><input type="number" id="fin-revenue" placeholder="10000" min="0" step="0.01"></div><div class="frow" style="flex:1"><label class="flabel">Profit ($, negative for a loss)</label><input type="number" id="fin-profit" placeholder="2500" step="0.01"></div></div><div class="frow"><label class="flabel">Summary for investors</label><textarea id="fin-summary" rows="3" placeholder="e.g. Revenue grew 20% quarter over quarter driven by..."></textarea></div><button class="btn btn-primary" onclick="postFinancials('${co.ticker}',get('fin-period')?.value,get('fin-revenue')?.value,get('fin-profit')?.value,get('fin-summary')?.value)">Post report</button></div><div class="section-title" style="margin:16px 0 8px">History</div>${renderFinancialsHistory(myFinancials)}`;
}
function renderBBTab(co,myBBs){
  const sold=co.shares-co.shares_avail,owner=getUser(co.owner_id)||cu();
  const asks=(DB.limitOrders||[]).filter(o=>o.ticker===co.ticker&&o.side==='sell'&&o.status==='open'&&o.user_id!==co.owner_id);
  const askQty=asks.reduce((n,o)=>n+(Number(o.qty)||0),0);
  const tender=(DB.limitOrders||[]).find(o=>o.ticker===co.ticker&&o.order_type==='buyback'&&o.status==='open');
  return`<div class="card"><div class="section-title">Share buyback${infoBubble('A buyback works down three steps and stops as soon as it has enough. First it cancels shares the company never sold — those already belong to the company, so no money changes hands. Then it buys from anyone who has posted a sell order, paying them their own asking price. Anything still left over is posted as a public offer above the market price, which sits on the exchange until a shareholder decides to take it. The company can never take shares from someone who has not chosen to sell.')}</div><div class="grid3"><div class="mcard"><div class="mlabel">Company cash</div><div class="mval" style="font-family:var(--mono)">${fmt(owner.cash)}</div></div><div class="mcard"><div class="mlabel">Unsold (free to cancel)</div><div class="mval">${co.shares_avail.toLocaleString()}</div></div><div class="mcard"><div class="mlabel">Held by investors</div><div class="mval">${sold.toLocaleString()}</div></div></div>
    <div class="ibox ibox-blue" style="margin:12px 0">${co.shares_avail>0?`Your first ${co.shares_avail.toLocaleString()} come out of unsold stock at no cost. `:''}${askQty>0?`${askQty.toLocaleString()} share${askQty===1?' is':'s are'} currently offered for sale and would be bought next.`:'Nobody is offering shares for sale right now, so anything beyond that needs a premium to tempt a seller.'}</div>
    ${tender?`<div class="ibox ibox-amber" style="margin-bottom:12px">Open offer: <b>${tender.qty.toLocaleString()}</b> shares at <b>${fmt(tender.limit_price)}</b>. It stays on the exchange until a shareholder takes it. <button class="btn btn-sm btn-danger" style="margin-left:8px" onclick="busy(this,&quot;Cancelling…&quot;,()=>cancelLimitOrder(&quot;${tender.id}&quot;))">Cancel offer</button></div>`:''}
    ${co.shares>0?`<div class="row" style="align-items:flex-end"><div class="frow" style="flex:1"><label class="flabel">Shares to buy back</label><input type="number" id="bb-qty" placeholder="50" min="1" max="${co.shares}" oninput="updateBBPrev('${co.ticker}')"></div><div class="frow" style="flex:1"><label class="flabel">Offer premium (%, 0–${MAX_TENDER_PREMIUM_PCT})${infoBubble('Only used if there is nothing left to cancel and nobody is selling. The leftover shares are posted as a public offer at this much above the current price. A bigger premium is more tempting but costs more, and it is refused if it would push the price outside the day’s allowed range.')}</label><input type="number" id="bb-prem" placeholder="0" min="0" max="${MAX_TENDER_PREMIUM_PCT}" step="1" oninput="updateBBPrev('${co.ticker}')"></div><div style="padding-bottom:12px"><button class="btn btn-primary" onclick="busy(this,&quot;Buying back…&quot;,()=>doBuyback('${co.ticker}',get('bb-qty')?.value,get('bb-prem')?.value))">Buy back</button></div></div><div id="bb-prev"></div>`:'<div class="empty">No shares issued.</div>'}</div>${myBBs.length?`<div class="card"><div class="section-title">History</div><table><thead><tr><th>Time</th><th>Qty</th><th>Price</th><th>Total</th></tr></thead><tbody>${myBBs.map(b=>`<tr><td style="color:var(--text2)">${b.ts}</td><td>${b.qty}</td><td style="font-family:var(--mono)">${fmt(b.price)}</td><td style="font-weight:500;font-family:var(--mono)">${fmt(b.total)}</td></tr>`).join('')}</tbody></table></div>`:''}`;
}
// Walks the same three rungs rpc_buyback walks, so the CEO sees which of them
// their order actually lands on before they commit. It used to show
// impactPreview(co,q,'buy') -- the price move of an ordinary market buy -- which
// described neither the old behaviour nor the new one: cancelling unsold stock
// moves no price at all, and the other two rungs trade at a counterparty's
// price rather than at an impact-model price.
function updateBBPrev(ticker){
  const co=getCo(ticker);if(!co)return;
  const p=get('bb-prev');if(!p)return;
  const q=parseInt(get('bb-qty')?.value)||0;
  const prem=parseFloat(get('bb-prem')?.value)||0;
  if(!(q>0)){p.innerHTML='';return;}
  let left=q,spend=0,bought=0;const rows=[];
  // The price the tender's premium is measured from. rpc_buyback carries
  // v_last_price through the cascade and prices the bid off the LAST ask it
  // lifted, not off the price showing now -- lifting asks moves the price
  // before the tender is posted. Previewing the premium against co.price
  // quoted a CEO $31.50 on a tender that rested at $32.55.
  let lastPrice=Number(co.price)||0;
  const fromFloat=Math.min(left,Math.max(0,Number(co.shares_avail)||0));
  if(fromFloat>0){rows.push(fromFloat.toLocaleString()+' cancelled from unsold stock — <b>no cost</b>');left-=fromFloat;}
  if(left>0){
    // The asks rpc_buyback will actually lift (buyback_self_dealing.sql): not
    // the caller's, the owner's or a founder's, and none above today's band.
    const me=cu()?.id,band=bandLimits(ticker);
    const insider=id=>id===co.owner_id||id===me||DB.companyMembers.some(m=>m.company_user_id===co.owner_id&&m.student_id===id&&m.status==='accepted');
    const asks=(DB.limitOrders||[]).filter(o=>o.ticker===ticker&&o.side==='sell'&&o.status==='open'
        &&!(o.user_id&&insider(o.user_id))&&!(band&&o.limit_price>band.upper))
      .sort((a,b)=>(a.limit_price-b.limit_price)||String(a.created_at||'').localeCompare(String(b.created_at||'')));
    const cashFor=Number(getUser(co.owner_id)?.cash)||0;
    for(const a of asks){
      if(left<=0)break;
      // Only what the company can still afford, as the server does; cheapest
      // first, so once one is out of reach nothing further is.
      const take=Math.min(Number(a.qty)||0,left,Math.floor((cashFor-spend)/a.limit_price+1e-9));
      if(take<=0)break;
      spend=Math.round((spend+take*a.limit_price)*100)/100;bought+=take;left-=take;
      lastPrice=Number(a.limit_price)||lastPrice;
    }
    if(bought>0)rows.push(bought.toLocaleString()+' bought from sellers for <b>'+fmt(spend)+'</b>');
  }
  let tenderCost=0,overBand=null;
  if(left>0){
    if(prem>0){
      const bid=Math.max(0.01,Math.round(lastPrice*(1+prem/100)*100)/100);
      tenderCost=Math.round(left*bid*100)/100;
      // The server refuses a tender priced above the band's ceiling outright.
      // Showing the bid without saying so sends a CEO into an exception after
      // the preview told them the number.
      const band=bandLimits(ticker);
      if(band&&bid>band.upper)overBand=band.upper;
      rows.push(left.toLocaleString()+' offered at <b>'+fmt(bid)+'</b> ('+prem+'% above '+fmt(lastPrice)+') — '+fmt(tenderCost)+' if it is all taken');
      if(overBand!=null)rows.push('<b>That bid is above today\'s '+fmt(overBand)+' price-band ceiling</b>, so it would be refused. Offer a smaller premium.');
    }else{
      rows.push('<b>'+left.toLocaleString()+' with nowhere to go</b> — nobody is offering shares. Set a premium to make an offer.');
    }
  }
  const owner=getUser(co.owner_id);
  // The server checks the tender against what is left AFTER the ask fills, so
  // the warning has to count both. It used to weigh the fills alone and let a
  // CEO commit to a tender the company could not cover.
  const cash=Number(owner&&owner.cash)||0;
  const short=owner&&(spend+tenderCost)>cash;
  p.innerHTML='<div class="ibox '+((short||overBand!=null)?'ibox-red':'ibox-blue')+'" style="margin-top:8px">'+rows.join('<br>')
    +(short?'<br><b>The company only holds '+fmt(cash)+'</b> and this would come to '+fmt(spend+tenderCost)+', so it would be refused.':'')+'</div>';
}
function renderDilTab(co){
  // Get all tickers for this company: base + classes
  const allTickers=getCompanyTickers(co.ticker);
  let html='<div class="ibox ibox-blue">Dilution'+infoBubble('Dilution means issuing new shares of your company. It raises new capital, but each existing share now represents a smaller slice of the company, so the price adjusts down proportionally when new shares are approved.')+' issues new shares to raise capital. Requires Chairman approval.</div>';
  allTickers.forEach(ticker=>{
    const stock=getCo(ticker);if(!stock)return;
    const meta=getClassMeta(ticker);
    const label=ticker===co.ticker?'<span class="badge b-gray" style="font-family:var(--mono)">'+ticker+'</span> (base stock)'
      :'<span class="badge b-gray" style="font-family:var(--mono)">'+ticker+'</span> <span class="badge b-amber">Class '+meta.class+'</span>';
    const pending=DB.dilApps.find(d=>d.ticker===ticker&&d.status==='pending');
    const history=DB.dilApps.filter(d=>d.ticker===ticker).reverse();
    html+='<div class="card"><div class="section-title">Dilution — '+label+'</div>';
    if(pending){
      html+='<div class="ibox ibox-amber">A dilution application for <strong>'+ticker+'</strong> is pending Chairman approval.</div>';
    } else {
      html+='<div class="grid2" style="margin-bottom:12px">'
        +'<div class="mcard"><div class="mlabel">Current shares</div><div class="mval">'+stock.shares.toLocaleString()+'</div></div>'
        +'<div class="mcard"><div class="mlabel">Current price</div><div class="mval" style="font-family:var(--mono)">'+fmt(stock.price)+'</div></div>'
        +'</div>'
        +'<div class="frow"><label class="flabel">New shares to issue</label><input type="number" id="dil-shares-'+ticker+'" placeholder="200" min="1" oninput="updateDilPrevFor(&quot;'+ticker+'&quot;)"></div>'
        +'<div id="dil-prev-'+ticker+'"></div>'
        +'<div class="frow" style="margin-top:10px"><label class="flabel">Reason</label><textarea id="dil-reason-'+ticker+'" rows="2" placeholder="e.g. Raising capital for expansion..."></textarea></div>'
        +'<button class="btn btn-warning" onclick="busy(this,&quot;Submitting…&quot;,()=>submitDilutionFor(&quot;'+ticker+'&quot;))">Submit application</button>';
    }
    if(history.length){
      html+='<hr class="divider"><div class="section-title" style="font-size:13px;margin-bottom:8px">History</div>'
        +'<table><thead><tr><th>Time</th><th>New shares</th><th>+%</th><th>Reason</th><th>Status</th></tr></thead><tbody>'
        +history.map(d=>'<tr><td style="color:var(--text2)">'+d.ts+'</td><td>+'+d.new_shares.toLocaleString()+'</td><td style="color:var(--amber)">+'+d.pct_increase+'%</td><td style="font-size:12px">'+esc(d.reason)+'</td><td><span class="badge '+(d.status==='approved'?'b-green':d.status==='rejected'?'b-red':'b-amber')+'">'+d.status+'</span></td></tr>').join('')
        +'</tbody></table>';
    }
    html+='</div>';
  });
  return html;
}
function updateDilPrevFor(ticker){
  const co=getCo(ticker);if(!co)return;
  const ns=parseInt(document.getElementById('dil-shares-'+ticker)?.value)||0;
  const p=document.getElementById('dil-prev-'+ticker);
  if(p)p.innerHTML=dilPreview(co,ns);
}
function submitDilutionFor(ticker){
  const newShares=document.getElementById('dil-shares-'+ticker)?.value;
  const reason=document.getElementById('dil-reason-'+ticker)?.value;
  return submitDilution(ticker,newShares,reason); // returned for busy()
}

// ═══════════════════════════════════════════════
// RENDER: ADMIN
// ═══════════════════════════════════════════════
function renderAdmin(){
  const u=cu();
  // renderNav() only ever showed the "Admin" nav button to admin roles, so
  // this had no check of its own -- any other caller fell through the tab
  // ternary below into the secretary/treasurer tab set by default, showing
  // real student balances and org-wide activity to whoever reached this
  // function. That was already reachable from devtools (UI.navTab='admin'
  // is just a global var), but admin.html turns it into a page anyone can
  // type into the address bar, so it needs its own real check now.
  if(!isAdmin(u))return'<div class="card"><div class="empty">Admin access required.</div></div>';
  const chair=isChairman(u);
  const students=DB.users.filter(u=>u.role==='student'&&u.status==='approved');
  const companies=DB.users.filter(u=>u.role==='company'&&u.status==='approved');
  const pIPO=DB.ipoApps.filter(a=>a.status==='pending'),rIPO=DB.ipoApps.filter(a=>a.status!=='pending');
  const pDil=DB.dilApps.filter(d=>d.status==='pending'),rDil=DB.dilApps.filter(d=>d.status!=='pending');
  const pS=DB.pending.filter(r=>r.role==='student'),pC=DB.pending.filter(r=>r.role==='company');

  const openFlags=(DB.flags||[]).filter(f=>f.status==='open').length;
  const openBugReports=(DB.bugReports||[]).filter(b=>b.status==='open').length;
  const errorCount=(DB.clientErrors||[]).length;
  const clientErrorsTabEntry=['client_errors',errorCount?'Errors <span class="badge b-red">'+errorCount+'</span>':'Errors'];
  const retentionCount=(DB.retentionCandidates||[]).length;
  const retentionTabEntry=['retention',retentionCount?'Data retention <span class="badge b-amber">'+retentionCount+'</span>':'Data retention'];
  // President can only see: session, balances, passwords
  const presidentTabs=[['dashboard','Dashboard'],['session','Session'],['announcements','Announcements'],['balances','Balances'],['passwords','Reset passwords'],['news','News'],['activity','Activity log']];
  const secretaryTabs=[['announcements','Announcements'],['minutes','Minutes'],['notices','Official notices'],['shareholders','Shareholder registry'],['votes_all','Vote oversight'],['news','News']];
  const sectreTabs=u.role==='secretary'?secretaryTabs:[['announcements','Announcements'],['balances','Balances'],['news','News'],['activity','Activity log']];
  const complianceTabs=[['dashboard','Dashboard'],['balances','Balances'],['trades','All trades'],['activity','Activity log'],['listed','Listed'],['news','News'],['announcements','Announcements'],['flags','Flags'],clientErrorsTabEntry];
  // retentionTabEntry is only ever added to chairmanTabs below -- Chairman
  // and President are the only roles that reach chairmanTabs (see the
  // `tabs=` line), so this keeps the data-retention panel restricted to
  // exactly those two roles without a separate permission check here.
  const chairmanTabs=[['dashboard','Dashboard'],['session','Session'],['announcements','Announcements'],['registrations','Registrations'],['passwords','Reset passwords'],['ipo','IPO'],['dilution','Dilution'],['delisting','Delisting'],['classes','Share classes'],['founder_allocs','Founder shares'],['balances','Balances'],['users','Users'],['listed','Listed'],['news','News'],['activity','Activity log'],['flags',openFlags?'Flags <span class="badge b-red">'+openFlags+'</span>':'Flags'],['bug_reports',openBugReports?'Bug reports <span class="badge b-red">'+openBugReports+'</span>':'Bug reports'],retentionTabEntry,['snapshots','Snapshots'],clientErrorsTabEntry];
  const treasurerTabs=[['balances','Balances'],['cashflow','Cash flow'],['dividends_audit','Dividend audit'],['price_adj_log','Price adjustments'],['budget_warnings','Budget warnings'],['activity','Activity log'],clientErrorsTabEntry];
  const tabs=(chair||isPresident(u))?chairmanTabs:u.role==='compliance_officer'?complianceTabs:u.role==='treasurer'?treasurerTabs:sectreTabs;
  const allowedTabs=tabs.map(([k])=>k);
  if(!allowedTabs.includes(UI.adminTab))UI.adminTab=tabs[0][0];

  return`<div class="tab-row">${tabs.map(([k,v])=>`<button class="tab ${UI.adminTab===k?'active':''}" onclick="UI.adminTab='${k}';render()">${v}${k==='registrations'&&DB.pending.length?` <span class="badge b-blue" style="margin-left:4px">${DB.pending.length}</span>`:''} ${k==='ipo'&&pIPO.length?`<span class="badge b-amber" style="margin-left:4px">${pIPO.length}</span>`:''} ${k==='dilution'&&pDil.length?`<span class="badge b-coral" style="margin-left:4px">${pDil.length}</span>`:''} ${k==='delisting'&&pendingDelistings().length?`<span class="badge b-red" style="margin-left:4px">${pendingDelistings().length}</span>`:''}</button>`).join('')}</div>
  ${UI.adminTab==='session'?renderAdminSession(students)
  :UI.adminTab==='registrations'?renderAdminRegs(pS,pC,students,companies)
  :UI.adminTab==='passwords'?renderAdminPasswords(students,companies)
  :UI.adminTab==='ipo'?renderAdminIPO(pIPO,rIPO)
  :UI.adminTab==='dilution'?renderAdminDilution(pDil,rDil)
  :UI.adminTab==='delisting'?renderAdminDelisting()
  // Hidden test accounts out, as on the leaderboard: this table is ranked and
  // exported for grading, and a test account in it pushed real students down
  // a place here while the leaderboard showed them where they belong.
  :UI.adminTab==='balances'?renderAdminBalances(students.filter(s=>!isHiddenTestEntity(s.id)))
  :UI.adminTab==='users'?renderAdminUsers(students,companies,DB.users.filter(u2=>['secretary','treasurer','compliance_officer'].includes(u2.role)&&u2.status==='approved'),DB.users.filter(u2=>['chairman','president'].includes(u2.role)&&u2.status==='approved'))
  :UI.adminTab==='dashboard'?renderAdminDashboard()
  :UI.adminTab==='flags'?renderAdminFlags()
  :UI.adminTab==='bug_reports'?renderAdminBugReports()
  :UI.adminTab==='client_errors'?renderAdminClientErrors()
  :UI.adminTab==='retention'?renderAdminRetention()
  :UI.adminTab==='snapshots'?renderSnapshotTab()
  :UI.adminTab==='minutes'?renderAdminMinutes()
  :UI.adminTab==='notices'?renderAdminOfficialNotices()
  :UI.adminTab==='shareholders'?renderAdminShareholderRegistry()
  :UI.adminTab==='votes_all'?renderAdminVoteOversight()
  :UI.adminTab==='cashflow'?renderTreasurerCashFlow()
  :UI.adminTab==='dividends_audit'?renderTreasurerDividendAudit()
  :UI.adminTab==='price_adj_log'?renderTreasurerPriceLog()
  :UI.adminTab==='budget_warnings'?renderTreasurerBudgetWarnings()
  :UI.adminTab==='founder_allocs'?renderAdminFounderAllocs()
  :UI.adminTab==='news'?renderAdminNews()
  :UI.adminTab==='announcements'?renderAdminAnnouncements()
  :UI.adminTab==='classes'?renderAdminClasses()
  :UI.adminTab==='activity'?renderActivityLog()
  // complianceTabs offers ['trades','All trades'], but there was no branch
  // for it -- it fell off the end of this chain into renderAdminListed(), so
  // a compliance officer clicking "All trades" got the Listed panel instead.
  :UI.adminTab==='trades'?renderTrades(true)
  :renderAdminListed()}`;
}

function renderWeeklySchedule(){
  const ws=DB.session.weekly_schedule||{};
  const today=WEEKDAY_KEYS[getAZTime().getDay()];
  return `<div class="section-title" style="font-size:13px;margin-bottom:6px">Weekly schedule</div>
    <div class="ibox ibox-purple" style="margin-bottom:12px">Repeats every week. Enable a day and set its open/close time (Arizona time) — trading will open and close automatically on that schedule, no need to reset it each day. A manual Pause/Close overrides the schedule until its window ends.</div>
    ${WEEKDAY_KEYS.map(day=>{
      const d=ws[day]||{enabled:false,open:{h:16,m:0},close:{h:18,m:30}};
      return `<div class="wk-row ${day===today?'wk-today':''}">
        <label class="wk-daylabel"><input type="checkbox" id="wk-${day}-on" ${d.enabled?'checked':''}> <span>${WEEKDAY_LABELS[day]}</span></label>
        <div class="wk-times">
          <input type="time" id="wk-${day}-open" value="${pad(d.open.h)}:${pad(d.open.m)}" title="Open time">
          <span class="wk-to">to</span>
          <input type="time" id="wk-${day}-close" value="${pad(d.close.h)}:${pad(d.close.m)}" title="Close time">
        </div>
        ${day===today?'<span class="badge b-purple wk-todaybadge">today</span>':''}
      </div>`;
    }).join('')}
    <button class="btn btn-primary btn-sm" style="margin-top:8px" onclick="saveWeeklySchedule()">Save weekly schedule</button>
    ${DB.session.weekly_active?'<div class="ibox ibox-green" style="margin-top:10px">🟢 Currently open via the weekly schedule</div>':''}
    ${DB.session.weekly_override?'<div class="ibox ibox-amber" style="margin-top:10px">⏸ Manually overridden for the rest of today\'s window</div>':''}`;
}
function renderAdminSession(students){
  // fmtAZTime() takes a real instant; `az` below is a wall-clock Date and is
  // only used for the scheduler's hour/minute fields.
  const az=getAZTime(),sched=DB.session.scheduled_close;
  return`<div class="card"><div class="section-title">Session control</div>
    <div class="grid3" style="margin-bottom:14px"><div class="mcard"><div class="mlabel">Status</div><div class="mval">${DB.session.status}</div></div><div class="mcard"><div class="mlabel">Time remaining</div><div class="mval" id="admin-timer-txt">${DB.session.ends_at?Math.max(0,Math.round((DB.session.ends_at-Date.now())/1000))+'s':'—'}</div></div><div class="mcard"><div class="mlabel">Active students</div><div class="mval">${students.length}</div></div></div>
    <div class="ibox ibox-blue" style="margin-bottom:14px">Arizona time (MST, UTC−7): <strong style="font-family:var(--mono)">${fmtAZTime()}</strong><br><span style="font-size:11px;opacity:0.8">Arizona does not observe Daylight Saving Time.</span></div>
    <div class="divider"></div>
    <div class="section-title" style="font-size:13px;margin-bottom:10px">Schedule trading hours (MST)</div>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-bottom:12px">
      <div><label class="flabel">Open time (24h)</label><div style="display:flex;gap:8px;align-items:center"><input type="number" id="sched-start-h" placeholder="HH" min="0" max="23" value="${DB.session.scheduled_open?pad(DB.session.scheduled_open.h):'8'}" style="width:60px"><span style="color:var(--text2);font-weight:500">:</span><input type="number" id="sched-start-m" placeholder="MM" min="0" max="59" value="${DB.session.scheduled_open?pad(DB.session.scheduled_open.m):'0'}" style="width:60px"></div></div>
      <div><label class="flabel">Close time (24h)</label><div style="display:flex;gap:8px;align-items:center"><input type="number" id="sched-end-h" placeholder="HH" min="0" max="23" value="${sched?pad(sched.h):'15'}" style="width:60px"><span style="color:var(--text2);font-weight:500">:</span><input type="number" id="sched-end-m" placeholder="MM" min="0" max="59" value="${sched?pad(sched.m):'0'}" style="width:60px"></div></div>
    </div>
    <div style="display:flex;gap:8px;margin-bottom:14px"><button class="btn btn-primary" onclick="scheduleSession()">Set schedule</button><button class="btn" onclick="clearSchedule()">Clear schedule</button></div>
    ${DB.session.scheduled_open||DB.session.scheduled_close?`<div class="ibox ibox-teal" style="margin-bottom:14px">Scheduled: ${DB.session.scheduled_open?pad(DB.session.scheduled_open.h)+':'+pad(DB.session.scheduled_open.m)+' – ':''}${sched?pad(sched.h)+':'+pad(sched.m):''} MST</div>`:''}
    <div class="divider"></div>
    ${renderWeeklySchedule()}
    <div class="divider"></div>
    <div class="section-title" style="font-size:13px;margin-bottom:10px">Circuit breakers</div>
    <div class="ibox ibox-blue" style="margin-bottom:10px">If any stock moves this % from its session-open price, trading is auto-halted for 5 minutes, then gets a 20-minute cooldown before the breaker can trip on it again.</div>
    <div class="row" style="align-items:flex-end;margin-bottom:14px">
      <div class="frow" style="flex:1"><label class="flabel">Trigger threshold (%)</label><input type="number" id="cb-pct" value="${DB.session.circuit_breaker_pct||20}" min="1" max="100" step="1"></div>
      <div style="padding-bottom:12px"><button class="btn btn-primary" onclick="saveCBPct()">Save</button></div>
      <div style="padding-bottom:12px;margin-left:4px"><button class="btn" onclick="saveSession({circuit_breaker_pct:null}).then(()=>toast('Circuit breakers disabled'))">Disable</button></div>
    </div>
    ${DB.session.circuit_breaker_pct?`<div style="font-size:12px;color:var(--text2);margin-bottom:4px">Active — halts if any stock moves ±${DB.session.circuit_breaker_pct}% from open</div>`:'<div style="font-size:12px;color:var(--text2);margin-bottom:4px">Circuit breakers disabled</div>'}
    ${(()=>{const now=Date.now();const cooling=Object.entries(DB.session.circuit_cooldowns||{}).filter(([t,until])=>until>now);return cooling.length?`<div style="font-size:12px;color:var(--text2);margin-bottom:4px">Cooling down (won't re-trigger yet): ${cooling.map(([t,until])=>t+' for '+Math.ceil((until-now)/60000)+'m').join(', ')}</div>`:'';})()}
    <div class="divider"></div>
    <div class="section-title" style="font-size:13px;margin-bottom:10px">Price bands</div>
    <div class="ibox ibox-blue" style="margin-bottom:10px">Orders outside ±this% of the session-open price are rejected. Prevents accidental price collapses.</div>
    <div class="row" style="align-items:flex-end;margin-bottom:10px">
      <div class="frow" style="flex:1"><label class="flabel">Price band (% from session open)</label><input type="number" id="band-pct" value="${DB.session.price_band_pct||30}" min="1" max="100" step="1"></div>
      <div style="padding-bottom:12px"><button class="btn btn-primary" onclick="savePriceBand()">Save</button></div>
      <div style="padding-bottom:12px;margin-left:4px"><button class="btn" onclick="saveSession({price_band_pct:null}).then(()=>toast('Price bands disabled'))">Disable</button></div>
    </div>
    ${DB.session.price_band_pct?`<div style="font-size:12px;color:var(--text2);margin-bottom:4px">Active — orders must be within ±${DB.session.price_band_pct}% of session-open price</div>`:'<div style="font-size:12px;color:var(--text2);margin-bottom:4px">Price bands disabled</div>'}
    <div class="divider"></div>
    <div class="section-title" style="font-size:13px;margin-bottom:10px">Manual countdown timer</div>
    <div class="row" style="align-items:flex-end;margin-bottom:14px"><div class="frow" style="flex:1"><label class="flabel">Duration (minutes)</label><input type="number" id="sess-mins" value="10" min="1" max="120"></div><div style="padding-bottom:12px"><button class="btn btn-success" onclick="startTimer(parseInt(get('sess-mins').value)||10)">Start timer</button></div></div>
    <div class="divider"></div>
    <div class="section-title" style="font-size:13px;margin-bottom:10px">Manual override</div>
    ${isChairman(cu())?`<div style="display:flex;gap:8px"><button class="btn btn-success" onclick="setSession('open')">Open now</button><button class="btn btn-warning" onclick="setSession('paused')">Pause</button><button class="btn btn-danger" onclick="setSession('closed')">Close now</button></div>`:`<div class="ibox ibox-blue">Only the Chairman or President can open, pause, or close trading.</div>`}
    <div class="divider"></div>
    <div class="section-title" style="font-size:13px;margin-bottom:10px">Stock halts</div>
    ${DB.halts.length?`<div style="margin-bottom:10px">${DB.halts.map(h=>`<div class="app-row" style="margin-bottom:6px"><div class="app-info"><div class="app-name"><span class="badge b-gray" style="font-family:var(--mono)">${h.ticker}</span> <span class="badge b-red">Halted</span></div><div class="app-meta">${esc(h.reason)} — by ${esc(h.halted_by)} at ${h.ts}</div></div><button class="btn btn-sm btn-success" onclick="resumeStock('${h.ticker}')">Resume</button></div>`).join('')}</div>`:'<div style="font-size:12px;color:var(--text2);margin-bottom:10px">No stocks currently halted.</div>'}
    <div class="row" style="align-items:flex-end">
      <div class="frow" style="flex:1"><label class="flabel">Halt a stock</label>
        <select id="halt-ticker"><option value="">— Select ticker —</option>${DB.companies.map(c=>`<option value="${esc(c.ticker)}">${esc(c.ticker)} — ${esc(c.name)}</option>`).join('')}</select>
      </div>
      <div class="frow" style="flex:2"><label class="flabel">Reason</label><input type="text" id="halt-reason" placeholder="e.g. Suspected market manipulation"></div>
      <div style="padding-bottom:12px"><button class="btn btn-danger" onclick="haltStock(get('halt-ticker')?.value,get('halt-reason')?.value)">Halt</button></div>
    </div>
    <div class="divider"></div>
    <div class="section-title" style="font-size:13px;margin-bottom:10px">Order rate limit</div>
    <div class="ibox ibox-blue" style="margin-bottom:10px">Max orders/min (default: 10). Also enforces 0.8s minimum between orders and a burst limit of 3 per 5 seconds. Buttons disable briefly after each trade.</div>
    <div class="row" style="align-items:flex-end;margin-bottom:14px">
      <div class="frow" style="flex:1"><label class="flabel">Orders per minute per student</label><input type="number" id="rate-limit" value="${DB.session.order_rate_limit||10}" min="1" max="60" step="1"></div>
      <div style="padding-bottom:12px"><button class="btn btn-primary" onclick="saveSession({order_rate_limit:parseInt(get('rate-limit')?.value)||10}).then(()=>toast('Rate limit updated'))">Save</button></div>
    </div>
    <div class="divider"></div>
    <div class="section-title" style="font-size:13px;margin-bottom:10px">Treasurer thresholds</div>
    <div class="ibox ibox-blue" style="margin-bottom:10px">These defaults can be changed by Chairman or President. Treasurer can also adjust them from Budget warnings.</div>
    <div class="grid2" style="margin-bottom:12px">
      <div><label class="flabel">Low cash warning ($)</label>
        <div class="row" style="align-items:flex-end">
          <input type="number" id="bw-threshold-session" value="${DB.session.budget_warning_threshold||500}" min="0" step="100" style="flex:1">
          <button class="btn btn-sm btn-primary" onclick="saveBudgetThresholdFrom('bw-threshold-session')">Save</button>
        </div>
      </div>
      <div><label class="flabel">Dividend approval required above ($)</label>
        <div class="row" style="align-items:flex-end">
          <input type="number" id="div-threshold-session" value="${DB.session.dividend_approval_threshold||1000}" min="0" step="100" style="flex:1">
          <button class="btn btn-sm btn-primary" onclick="saveDivThresholdFrom('div-threshold-session')">Save</button>
        </div>
      </div>
    </div>
    <div class="divider"></div>
    <div class="section-title" style="font-size:13px;margin-bottom:10px">🏫 Classroom management</div>
    <div class="ibox ibox-blue" style="margin-bottom:12px">Classrooms are just a way of organizing which students and companies belong together — they don't restrict trading times. Cross-classroom trading is always allowed and display only.</div>

    ${DB.classrooms.length?`<div style="margin-bottom:12px">
      ${DB.classrooms.map(cls=>{
        const isShowing=UI.classroomFilter===cls.id;
        const members=DB.users.filter(u=>u.classroom_id===cls.id&&!isAdmin(u));
        return`<div style="padding:8px;background:var(--bg3);border-radius:var(--radius);margin-bottom:6px">
          <div style="display:flex;align-items:center;gap:8px">
            <div style="flex:1">
              <div style="font-weight:500">${esc(cls.name)}</div>
              <div style="font-size:11px;color:var(--text2)">${DB.users.filter(u=>u.classroom_id===cls.id&&u.role==='student').length} students · ${DB.users.filter(u=>u.classroom_id===cls.id&&u.role==='company').length} companies</div>
            </div>
            <button class="btn btn-sm" style="color:var(--text2)" onclick="UI.classroomFilter=UI.classroomFilter===&quot;${cls.id}&quot;?null:&quot;${cls.id}&quot;;render()">${isShowing?'Hide':'View members'}</button>
            <button class="btn btn-sm btn-danger" onclick="deleteClassroom('${cls.id}')">✕</button>
          </div>
          ${isShowing?`<div style="margin-top:8px;padding-top:8px;border-top:1px solid var(--border)">${members.length?members.map(u=>`<div style="font-size:12px;color:var(--text2);padding:3px 0">${esc(u.name)} <span style="opacity:0.7">[${u.role}]</span></div>`).join(''):'<div style="font-size:12px;color:var(--text2)">No members yet</div>'}</div>`:''}
        </div>`;
      }).join('')}
    </div>`:'<div style="font-size:12px;color:var(--text2);margin-bottom:12px">No classrooms yet</div>'}

    <div class="section-title" style="font-size:12px;margin-bottom:8px">Add classroom</div>
    <div class="row" style="align-items:flex-end;gap:8px">
      <div class="frow" style="flex:1;margin-bottom:0"><label class="flabel">Classroom name</label><input type="text" id="cls-name" placeholder="e.g. Period 1"></div>
      <div><button class="btn btn-primary btn-sm" onclick="busy(this,&quot;Creating…&quot;,()=>createClassroom())">+ Add classroom</button></div>
    </div>

    <div class="divider" style="margin:14px 0"></div>
    <div class="section-title" style="font-size:12px;margin-bottom:8px">Assign user / company to classroom</div>
    <div class="row" style="align-items:flex-end;gap:8px;flex-wrap:wrap">
      <div class="frow" style="flex:2;min-width:180px"><label class="flabel">User or company</label>
        <select id="reassign-uid">
          <option value="">— Select —</option>
          ${DB.users.filter(u=>!isAdmin(u)).map(u=>`<option value="${u.id}">${esc(u.name)} [${u.role}] — ${esc(getClassroomName(u.classroom_id)||'unassigned')}</option>`).join('')}
        </select>
      </div>
      <div class="frow" style="flex:2;min-width:150px"><label class="flabel">Assign to classroom</label>
        <select id="reassign-cid-select">
          <option value="">— Unassigned —</option>
          ${DB.classrooms.map(c=>`<option value="${c.id}">${esc(c.name)}</option>`).join('')}
        </select>
      </div>
      <div><button class="btn btn-primary btn-sm" onclick="reassignClassroom()">Assign</button></div>
    </div>
    <div class="divider" style="margin:14px 0"></div>
    <div class="section-title" style="font-size:12px;margin-bottom:8px">Create classroom index</div>
    <div class="ibox ibox-blue" style="margin-bottom:12px">Same idea as JXI, scoped to one classroom — an equal-weighted tracker of just that classroom's listed companies. One index per classroom.</div>
    <div class="row" style="align-items:flex-end;gap:8px;flex-wrap:wrap">
      <div class="frow" style="flex:2;min-width:150px"><label class="flabel">Classroom</label>
        <select id="cls-idx-classroom">
          <option value="">— Select —</option>
          ${DB.classrooms.filter(c=>!DB.companies.some(co=>co.is_index_fund&&co.index_classroom_id===c.id)).map(c=>`<option value="${c.id}">${esc(c.name)}</option>`).join('')}
        </select>
      </div>
      <div class="frow" style="min-width:100px"><label class="flabel">Ticker</label><input type="text" id="cls-idx-ticker" placeholder="e.g. PD1X" style="text-transform:uppercase" maxlength="8"></div>
      <div class="frow" style="flex:2;min-width:150px"><label class="flabel">Name</label><input type="text" id="cls-idx-name" placeholder="e.g. Period 1 Index"></div>
      <div><button class="btn btn-primary btn-sm" onclick="busy(this,&quot;Creating…&quot;,()=>createClassroomIndex())">+ Create index</button></div>
    </div>
    <div class="divider"></div>
    <div class="section-title" style="font-size:13px;margin-bottom:10px">🎮 Practice mode</div>
    <div class="ibox ibox-blue" style="margin-bottom:10px">Starting practice mode automatically saves a snapshot. Ending it automatically restores that snapshot, so cash, holdings, and prices go back to exactly where they were before practice started. Students can see they are in practice mode.</div>
    <div style="display:flex;align-items:center;gap:12px;margin-bottom:10px">
      <div style="font-size:13px">${DB.session.practice_mode?'<span style="color:var(--amber);font-weight:500">🎮 Practice mode is ON</span>':'Practice mode is off'}</div>
      <button class="btn btn-sm ${DB.session.practice_mode?'btn-warning':'btn-primary'}" onclick="togglePracticeMode()">
        ${DB.session.practice_mode?'End practice mode':'Start practice mode'}
      </button>
    </div>
    <div class="divider"></div>
    <div class="section-title" style="font-size:13px;margin-bottom:10px">🛠️ Dev mode</div>
    <div class="ibox ibox-blue" style="margin-bottom:10px">Locks the exchange to Chairman/President and test accounts only (flagged below in the user list) — every other logged-in student is signed out within seconds and can't sign back in until Dev Mode ends. Starting it automatically saves a snapshot; ending it automatically restores that snapshot, same guarantee as Practice mode.</div>
    <div style="display:flex;align-items:center;gap:12px;margin-bottom:10px">
      <div style="font-size:13px">${DB.session.dev_mode?'<span style="color:#5b3ec9;font-weight:500">🛠️ Dev mode is ON</span>':'Dev mode is off'}</div>
      <button class="btn btn-sm ${DB.session.dev_mode?'btn-warning':'btn-primary'}" onclick="toggleDevMode()">
        ${DB.session.dev_mode?'End dev mode':'Start dev mode'}
      </button>
    </div>
    <div class="divider"></div>
    <div class="section-title" style="font-size:13px;margin-bottom:6px;color:var(--red)">⚠ Danger zone</div>
    <div class="ibox ibox-red" style="margin-bottom:10px">Resets JEX to a clean slate. Deletes all students, companies, trades, and data. Chairman, President, Secretary, Treasurer and Compliance Officer accounts are kept.</div>
    <button class="btn btn-danger" onclick="resetExchange()">🗑 Reset JEX (full wipe)</button>
  </div>`;
}
function renderAdminRegs(pS,pC,students,companies){
  return`<div class="card">
    ${pS.length?`<div class="section-title">Pending students</div>${pS.map(r=>`<div class="app-row"><div class="app-info"><div class="app-name">${esc(r.name)} <span class="badge b-blue">student</span></div><div class="app-meta">${esc(r.email)} ${r.email_verified?'<span class="badge b-green" style="font-size:9px">✓ verified</span>':'<span class="badge b-gray" style="font-size:9px">not verified</span>'} — ${r.ts}</div></div><div class="btn-row" style="align-items:center"><select id="classroom-${r.id}" style="width:110px;font-size:11px"><option value="">No classroom</option>${DB.classrooms.map(c=>`<option value="${c.id}">${esc(c.name)}</option>`).join('')}</select><input type="number" id="cash-${r.id}" placeholder="Starting $" value="${DB.session.starting_cash||10000}" min="0" style="width:100px"><button class="btn btn-success btn-sm" onclick="busy(this,&quot;Approving…&quot;,()=>approveReg('${r.id}',get('cash-${r.id}')?.value))">Approve</button><button class="btn btn-danger btn-sm" onclick="busy(this,&quot;Rejecting…&quot;,()=>rejectReg('${r.id}'))">Reject</button></div></div>`).join('')}<hr class="divider">`:''}
    ${pC.length?`<div class="section-title">Pending companies</div>${pC.map(r=>`<div class="app-row"><div class="app-info"><div class="app-name">${esc(r.name)} <span class="badge b-amber">company</span></div><div class="app-meta">${esc(r.email)} ${r.email_verified?'<span class="badge b-green" style="font-size:9px">✓ verified</span>':'<span class="badge b-gray" style="font-size:9px">not verified</span>'} — ${esc(r.description||'')} — ${r.ts}</div></div><div class="btn-row" style="align-items:center"><select id="classroom-${r.id}" style="width:110px;font-size:11px"><option value="">No classroom</option>${DB.classrooms.map(c=>`<option value="${c.id}">${esc(c.name)}</option>`).join('')}</select><input type="number" id="cash-${r.id}" placeholder="Starting $" value="${DB.session.starting_cash||10000}" min="0" style="width:110px"><button class="btn btn-success btn-sm" onclick="busy(this,&quot;Approving…&quot;,()=>approveReg('${r.id}',get('cash-${r.id}')?.value))">Approve</button><button class="btn btn-danger btn-sm" onclick="busy(this,&quot;Rejecting…&quot;,()=>rejectReg('${r.id}'))">Reject</button></div></div>`).join('')}<hr class="divider">`:''}
    ${!DB.pending.length?`<div class="empty" style="padding:16px">No pending registrations</div><hr class="divider">`:''}
    <div class="section-title" style="margin-top:4px">Approved accounts</div>
    ${[...students,...companies].length?`<table><thead><tr><th>Name</th><th>Role</th><th>Email</th><th class="r">Cash</th></tr></thead><tbody>${[...students,...companies].map(u=>`<tr><td>${esc(u.name)}</td><td>${roleBadge(u.role)}</td><td style="color:var(--text2)">${esc(u.email)}</td><td class="r" style="font-family:var(--mono)">${fmt(u.cash)}</td></tr>`).join('')}</tbody></table>`:'<div class="empty">No approved accounts yet</div>'}
  </div>`;
}
function renderAdminPasswords(students,companies){
  const u=cu();
  // Officers whose passwords can be reset (not other chairmen/presidents)
  const officers=DB.users.filter(x=>['secretary','treasurer','compliance_officer'].includes(x.role)&&x.status==='approved');
  const resetableUsers=[...students,...companies,...officers];
  // The Chairman alone can set the President's password (see adminSetPresidentPw).
  const presidents=u?.role==='chairman'?DB.users.filter(x=>x.role==='president'&&x.status==='approved'):[];
  const presCard=presidents.length?`<div class="card"><div class="section-title">President's password</div>
    <p style="font-size:13px;color:var(--text2);margin-bottom:14px">Set a new password for the President, for example if they are locked out. They are signed out on every device and told you changed it.</p>
    <div class="frow"><label class="flabel">President</label><select id="admin-pres-uid">${presidents.map(x=>`<option value="${x.id}">${esc(x.name)}</option>`).join('')}</select></div>
    <div class="frow"><label class="flabel">New password</label><div class="pw-wrap"><input type="password" id="admin-pres-pw1" placeholder="New password (6 to 72 characters)" autocomplete="new-password"><button type="button" class="pw-eye" onclick="togglePw('admin-pres-pw1')" tabindex="-1">👁</button></div></div>
    <div class="frow"><label class="flabel">Confirm new password</label><div class="pw-wrap"><input type="password" id="admin-pres-pw2" placeholder="Repeat new password" autocomplete="new-password"><button type="button" class="pw-eye" onclick="togglePw('admin-pres-pw2')" tabindex="-1">👁</button></div></div>
    <button class="btn btn-primary" onclick="busy(this,&quot;Changing…&quot;,()=>adminSetPresidentPw(get('admin-pres-uid')?.value,get('admin-pres-pw1')?.value,get('admin-pres-pw2')?.value))">Change President's password</button>
  </div>`:'';
  return presCard+`<div class="card"><div class="section-title">Manual password reset</div>
    <p style="font-size:13px;color:var(--text2);margin-bottom:14px">Use only if a user has forgotten both their password and security answer. Chairman and President passwords are not reset here${presidents.length?' — the President\'s is set above':''}.</p>
    <div class="frow"><label class="flabel">Select user</label><select id="admin-reset-uid" onchange="renderAdminResetForm()"><option value="">— Select a user —</option>${resetableUsers.map(x=>`<option value="${x.id}">${esc(x.name)}${['secretary','treasurer','compliance_officer'].includes(x.role)?'':' ('+esc(x.email)+')'} — ${esc(x.role)}</option>`).join('')}</select></div>
    <div id="admin-reset-form"></div>
  </div>`;
}
function renderAdminResetForm(){
  const uid2=get('admin-reset-uid')?.value;const form=get('admin-reset-form');if(!form)return;
  if(!uid2){form.innerHTML='';return;}const u=getUser(uid2);if(!u){form.innerHTML='';return;}
  const header=`<div style="font-size:13px;margin-bottom:10px;padding:10px;background:var(--bg3);border-radius:var(--radius)">Resetting: <strong>${esc(u.name)}</strong></div>`;
  if(u.auth_uid||u.auth_provider==='google'){
    // Covers both migrated and Google-linked accounts — either way this uses real
    // Supabase Auth, not the legacy password system, so a direct reset here wouldn't
    // actually change their credential. A reset email works regardless of whether a
    // password already exists (Google accounts can now optionally set one too).
    form.innerHTML=header+`<div class="ibox ibox-blue" style="margin-bottom:10px">This account uses real sign-in, not the legacy password system — a direct reset here wouldn't actually change their credential. Send them a password reset email instead.</div><button class="btn btn-primary" onclick="adminSendResetEmail('${u.id}')">Send password reset email</button>`;
    return;
  }
  form.innerHTML=header+`<div style="font-size:12px;color:var(--text2);margin-bottom:10px">Security question: ${esc(u.sec_q||'—')}</div><div class="frow"><label class="flabel">New password</label><div class="pw-wrap"><input type="password" id="admin-reset-pw" placeholder="New password (min 6 characters)"><button type="button" class="pw-eye" onclick="togglePw('admin-reset-pw')" tabindex="-1">👁</button></div></div><button class="btn btn-primary" onclick="adminResetPw('${u.id}',get('admin-reset-pw')?.value)">Reset password</button>`;
}
function renderAdminIPO(pIPO,rIPO){
  return`<div class="card"><div class="section-title">Pending IPO applications</div>${pIPO.length?pIPO.map(a=>`<div class="app-row"><div class="app-info"><div class="app-name">${esc(a.name)} <span class="badge b-gray" style="font-family:var(--mono)">${esc(a.ticker)}</span></div><div class="app-meta">${a.shares.toLocaleString()} shares @ ${fmt(a.price)} — ${esc(a.description||'no desc')}</div></div><div class="btn-row"><button class="btn btn-success btn-sm" onclick="busy(this,&quot;Working…&quot;,()=>reviewIPO('${a.id}',true))">Approve</button><button class="btn btn-danger btn-sm" onclick="busy(this,&quot;Working…&quot;,()=>reviewIPO('${a.id}',false))">Reject</button></div></div>`).join(''):'<div class="empty">No pending IPO applications</div>'}${rIPO.length?`<hr class="divider">${rIPO.map(a=>`<div class="app-row"><div class="app-info"><div class="app-name">${esc(a.name)} <span class="badge b-gray" style="font-family:var(--mono)">${esc(a.ticker)}</span></div></div><span class="badge ${a.status==='approved'?'b-green':'b-red'}">${a.status}</span></div>`).join('')}`:''}`;
}
// ── Delisting ─────────────────────────────────────────────
//
// Leaving the exchange is a process, not a button. A company applies, gives a
// reason that everyone can read, and the President (or Chairman) decides what
// shareholders are paid before the stock stops trading.
//
// The two kinds are genuinely different events, which is the point of asking:
//
//   going private  the company buys its investors out and carries on privately.
//                  It must be able to afford the whole buyout; the server
//                  refuses the approval and names the shortfall if it cannot.
//   bankruptcy     the company is winding up. The President sets what is left
//                  for shareholders -- possibly nothing -- and if the cash will
//                  not stretch, everyone takes the same proportional haircut.
//
// Every number here is decided server-side by rpc_review_delisting. The client
// shows the arithmetic so nobody is surprised by it, but never computes the
// settlement itself.
const pendingDelisting=ticker=>(DB.delistApps||[]).find(a=>a.ticker===ticker&&a.status==='pending');
const pendingDelistings=()=>(DB.delistApps||[]).filter(a=>a.status==='pending');
const DELIST_KIND_LABEL={going_private:'Going private',bankruptcy:'Bankruptcy'};

// What a buyout would cost, from the client's own copy of who holds what. Only
// ever shown as guidance -- the server recomputes it under a lock, and its
// answer is the one that counts.
function delistExposure(ticker){
  let shares=0,holders=0;
  const co=getCo(ticker);
  for(const u of DB.users||[]){
    if(co&&u.id===co.owner_id)continue; // the company is not bought out from itself
    const q=Number((u.holdings||{})[ticker])||0;
    if(q>0){shares+=q;holders++;}
  }
  for(const f of DB.funds||[]){
    const q=Number((f.holdings||{})[ticker])||0;
    if(q>0){shares+=q;holders++;}
  }
  let shorts=0;
  for(const u of DB.users||[]){
    const q=Number(((u.shorts||{})[ticker]||{}).qty)||0;
    if(q>0)shorts++;
  }
  return{shares,holders,shorts};
}
function companyCash(ticker){
  const co=getCo(ticker);if(!co)return 0;
  const owner=getUser(co.owner_id);
  return owner?Number(owner.cash)||0:0;
}
async function submitDelisting(ticker){
  const co=getCo(ticker);if(!co)return;
  if(!canManageCompany(co))return toast('Only this company\'s owner or founders can apply to delist it');
  const kind=get('delist-kind-'+ticker)?.value;
  const reason=(get('delist-reason-'+ticker)?.value||'').trim();
  const price=get('delist-price-'+ticker)?.value;
  if(!kind)return toast('Choose going private or bankruptcy');
  if(reason.length<20)return toast('Give shareholders a real reason — at least 20 characters. It is published to everyone.');
  if(kind==='going_private'&&!(parseFloat(price)>0))return toast('Going private means buying your shareholders out — propose a price per share');
  let app;
  try{app=await sb.rpc('rpc_request_delisting',{p_ticker:ticker,p_kind:kind,p_reason:reason,
    p_proposed_price:kind==='going_private'?parseFloat(price):null});}
  catch(e){return toast(rpcErrorMessage(e));}
  DB.delistApps.push(app);
  clearDraft('delist-reason-'+ticker);
  // Shareholders are told immediately. Finding out only once the stock has
  // stopped trading is exactly the surprise this feature exists to prevent.
  afterServerEvent();
  toast('Delisting application submitted — the President will review it');
  render();
}
async function withdrawDelisting(id){
  const app=(DB.delistApps||[]).find(a=>a.id===id);if(!app)return;
  if(!confirm('Withdraw the delisting application for '+app.ticker+'?'))return;
  try{await sb.rpc('rpc_cancel_delisting',{p_app_id:id});}
  catch(e){return toast(rpcErrorMessage(e));}
  app.status='cancelled';
  toast('Application withdrawn');render();
}
// The President's decision. The settlement price is read from the form; for a
// going-private it defaults to whatever the company proposed.
async function reviewDelisting(id,approve){
  const app=(DB.delistApps||[]).find(a=>a.id===id);if(!app)return;
  const priceEl=get('delist-settle-'+id);
  const noteEl=get('delist-note-'+id);
  const raw=priceEl?priceEl.value:'';
  // '' and 0 are different answers: blank means "not filled in", 0 means
  // "they get nothing", which is a legitimate bankruptcy outcome.
  const price=(raw===''||raw===null||raw===undefined)?null:parseFloat(raw);
  if(approve){
    if(price===null||isNaN(price))return toast('Set what shareholders are paid per share — enter 0 if they are wiped out');
    if(price<0)return toast('A settlement price cannot be negative');
    if(app.kind==='going_private'&&!(price>0))return toast('Going private means buying shareholders out. Reject it and let them refile as bankruptcy if they are to get nothing.');
    const ex=delistExposure(app.ticker);
    if(!confirm('Approve delisting of '+app.ticker+' at '+fmt(price)+' per share?\n\n'
      +ex.holders+' holder(s), '+ex.shares.toLocaleString()+' shares, '+ex.shorts+' short position(s) will be settled.\n\n'
      +'This cannot be undone.'))return;
  }
  let r;
  try{r=await sb.rpc('rpc_review_delisting',{p_app_id:id,p_approve:!!approve,
    p_settlement_price:approve?price:null,p_note:noteEl?noteEl.value:null});}
  catch(e){return toast(rpcErrorMessage(e));}
  if(!r.approved){
    app.status='rejected';
    toast('Delisting rejected — '+app.ticker+' stays listed');render();return;
  }
  // Apply exactly what the server reported. Nothing is recomputed locally.
  Object.assign(app,{status:'approved',settlement_price:r.settlement_price,
    shareholders_paid:r.shareholders_paid,shares_settled:r.shares_settled,
    total_paid:r.total_paid,shortfall:r.shortfall,payout_ratio:r.payout_ratio,
    shorts_closed:r.shorts_closed});
  const co=getCo(app.ticker);
  if(co){co.status='delisted';co.shares_avail=co.shares;}
  for(const p of r.payouts||[]){
    if(!p.id)continue;
    const holder=getUser(p.id);
    if(holder){holder.cash=Math.round((Number(holder.cash)+Number(p.paid))*100)/100;delete holder.holdings[app.ticker];}
  }
  const owner=getUser(r.owner_id);
  if(owner){owner.cash=r.owner_cash;if(owner.holdings)delete owner.holdings[app.ticker];}
  for(const {id:oid} of r.cancelled_orders||[]){
    const o=DB.limitOrders.find(x=>x.id===oid);if(o)o.status='cancelled';
  }
  for(const sid of r.cancelled_stop_loss||[]){
    const st=(DB.stopLossOrders||[]).find(x=>x.id===sid);if(st)st.status='cancelled';
  }
  afterServerEvent();
  toast(app.ticker+' delisted — '+fmt(r.total_paid)+' paid to '+r.shareholders_paid+' holder(s)'
    +(Number(r.shortfall)>0?', '+fmt(r.shortfall)+' unpaid':''));
  render();
}
// A settled application, shown the same way wherever it appears.
function delistOutcomeHTML(a){
  if(a.status!=='approved')return'';
  const ratio=Number(a.payout_ratio);
  return '<div class="app-meta">Settled at '+fmt(a.settlement_price)+' per share — '
    +fmt(a.total_paid)+' paid to '+a.shareholders_paid+' holder(s) for '
    +Number(a.shares_settled).toLocaleString()+' shares'
    +(a.shorts_closed?', '+a.shorts_closed+' short position(s) closed':'')
    +(ratio<1?' — only '+Math.round(ratio*1000)/10+'% of the promised amount could be paid, '+fmt(a.shortfall)+' went unpaid':'')
    +'</div>'
    +(a.settlement_note?'<div class="app-meta" style="font-style:italic">"'+esc(a.settlement_note)+'"</div>':'');
}
function renderDelistTab(co){
  const u=cu(),app=pendingDelisting(co.ticker);
  const history=(DB.delistApps||[]).filter(a=>a.ticker===co.ticker).slice().reverse();
  const ex=delistExposure(co.ticker),cash=companyCash(co.ticker);
  let html='<div class="card"><div class="section-title">Delisting — leaving the exchange</div>';
  if(co.status!=='listed'){
    html+='<div class="ibox ibox-amber">'+esc(co.name)+' is not currently listed, so there is nothing to delist.</div>';
  } else if(app){
    html+='<div class="ibox ibox-amber"><strong>'+(DELIST_KIND_LABEL[app.kind]||app.kind)+'</strong> application filed '+esc(app.ts||'')
      +' and awaiting the President.<br><br>"'+esc(app.reason)+'"'
      +(app.proposed_price!=null?'<br><br>Proposed buyout: <strong>'+fmt(app.proposed_price)+'</strong> per share.':'')
      +'</div>'
      +'<button class="btn btn-sm" onclick="withdrawDelisting(&quot;'+app.id+'&quot;)">Withdraw application</button>';
  } else {
    html+='<div class="ibox ibox-teal">Applying to delist is public. Your shareholders are told immediately, and see your reason.</div>'
      +'<div class="grid2" style="margin-bottom:12px">'
      +'<div class="mcard"><div class="mlabel">Held by others</div><div class="mval">'+ex.shares.toLocaleString()+'</div><div style="font-size:10px;color:var(--text2);margin-top:2px">'+ex.holders+' holder'+(ex.holders===1?'':'s')+(ex.shorts?', '+ex.shorts+' short':'')+'</div></div>'
      +'<div class="mcard"><div class="mlabel">Company cash</div><div class="mval" style="font-family:var(--mono)">'+fmt(cash)+'</div></div>'
      +'</div>'
      +'<div class="frow"><label class="flabel">Why are you leaving?</label>'
      +'<select id="delist-kind-'+co.ticker+'" onchange="updateDelistPreview(&quot;'+co.ticker+'&quot;)">'
      +'<option value="">— Select —</option>'
      +'<option value="going_private">Going private — buy our investors out</option>'
      +'<option value="bankruptcy">Bankruptcy — we are winding up</option>'
      +'</select></div>'
      +'<div class="frow"><label class="flabel">Offer per share (going private only)</label>'
      +'<input type="number" step="0.01" min="0.01" id="delist-price-'+co.ticker+'" placeholder="'+Number(co.price).toFixed(2)+'" oninput="updateDelistPreview(&quot;'+co.ticker+'&quot;)"></div>'
      +'<div id="delist-prev-'+co.ticker+'"></div>'
      +'<div class="frow" style="margin-top:10px"><label class="flabel">Reason (published to everyone)</label>'
      +'<textarea id="delist-reason-'+co.ticker+'" rows="3" placeholder="e.g. We are buying out our investors to continue as a private company."></textarea></div>'
      +'<button class="btn btn-danger" onclick="busy(this,&quot;Filing…&quot;,()=>submitDelisting(&quot;'+co.ticker+'&quot;))">File delisting application</button>';
  }
  if(history.length){
    html+='<hr class="divider"><div class="section-title" style="font-size:13px;margin-bottom:8px">History</div>'
      +history.map(a=>'<div class="app-row"><div class="app-info"><div class="app-name">'+(DELIST_KIND_LABEL[a.kind]||a.kind)
        +' <span style="color:var(--text2);font-size:12px">'+esc(a.ts||'')+'</span></div>'
        +'<div class="app-meta">"'+esc(a.reason)+'"</div>'+delistOutcomeHTML(a)+'</div>'
        +'<span class="badge '+(a.status==='approved'?'b-green':a.status==='rejected'?'b-red':a.status==='cancelled'?'b-gray':'b-amber')+'">'+a.status+'</span></div>').join('');
  }
  return html+'</div>';
}
function updateDelistPreview(ticker){
  const el=get('delist-prev-'+ticker);if(!el)return;
  const kind=get('delist-kind-'+ticker)?.value;
  const price=parseFloat(get('delist-price-'+ticker)?.value);
  const ex=delistExposure(ticker),cash=companyCash(ticker);
  if(kind==='going_private'){
    if(!(price>0)){el.innerHTML='';return;}
    const cost=Math.round(ex.shares*price*100)/100;
    el.innerHTML=cost<=cash
      ? '<div class="ibox ibox-teal">Buying out '+ex.shares.toLocaleString()+' shares at '+fmt(price)+' costs <strong>'+fmt(cost)+'</strong>. The company holds '+fmt(cash)+'.</div>'
      : '<div class="ibox ibox-red">Buying out '+ex.shares.toLocaleString()+' shares at '+fmt(price)+' costs <strong>'+fmt(cost)+'</strong>, but the company only holds '+fmt(cash)+'. The President cannot approve this — lower the offer, or file as bankruptcy.</div>';
  } else if(kind==='bankruptcy'){
    el.innerHTML='<div class="ibox ibox-amber">The President decides what shareholders receive, which may be nothing. If the company cannot cover it, everyone is paid the same reduced share of what is left.</div>';
  } else el.innerHTML='';
}
function renderAdminDelisting(){
  const pend=pendingDelistings();
  const done=(DB.delistApps||[]).filter(a=>a.status!=='pending').slice().reverse();
  const card=a=>{
    const ex=delistExposure(a.ticker),cash=companyCash(a.ticker);
    const suggested=a.kind==='going_private'?Number(a.proposed_price):0;
    const cost=Math.round(ex.shares*suggested*100)/100;
    return '<div class="app-row" style="align-items:flex-start"><div class="app-info" style="flex:1">'
      +'<div class="app-name">'+esc(a.company_name)+' <span class="badge b-gray" style="font-family:var(--mono)">'+a.ticker+'</span> '
      +'<span class="badge '+(a.kind==='bankruptcy'?'b-red':'b-blue')+'">'+(DELIST_KIND_LABEL[a.kind]||a.kind)+'</span></div>'
      +'<div class="app-meta">"'+esc(a.reason)+'"</div>'
      +'<div class="app-meta">'+ex.holders+' holder(s) · '+ex.shares.toLocaleString()+' shares held by others · '
      +ex.shorts+' short position(s) · company cash '+fmt(cash)
      +(a.kind==='going_private'?' · proposed '+fmt(a.proposed_price)+' = '+fmt(cost)+(cost>cash?' (MORE than it holds)':''):'')+'</div>'
      +'<div class="grid2" style="margin-top:8px">'
      +'<div><label class="flabel">Settlement per share</label>'
      +'<input type="number" step="0.01" min="0" id="delist-settle-'+a.id+'" value="'+(a.kind==='going_private'?Number(a.proposed_price).toFixed(2):'0.00')+'"></div>'
      +'<div><label class="flabel">Note (public)</label><input type="text" id="delist-note-'+a.id+'" placeholder="Reasoning for the record"></div>'
      +'</div></div>'
      +'<div class="btn-row" style="margin-left:10px"><button class="btn btn-success btn-sm" onclick="busy(this,&quot;Settling…&quot;,()=>reviewDelisting(&quot;'+a.id+'&quot;,true))">Approve &amp; settle</button>'
      +'<button class="btn btn-danger btn-sm" onclick="busy(this,&quot;Working…&quot;,()=>reviewDelisting(&quot;'+a.id+'&quot;,false))">Reject</button></div></div>';
  };
  return '<div class="card"><div class="section-title">Delisting applications</div>'
    +'<div class="ibox ibox-teal">A company that files to leave the exchange must say why, and that reason is public. '
    +'<strong>Going private</strong> buys every outside shareholder out and can only be approved if the company can afford it in full. '
    +'<strong>Bankruptcy</strong> pays whatever you decide, possibly nothing — and if the cash will not stretch, every shareholder takes the same proportional cut.</div>'
    +(pend.length?pend.map(card).join(''):'<div class="empty">No pending delisting applications</div>')
    +(done.length?'<hr class="divider">'+done.map(a=>'<div class="app-row"><div class="app-info">'
      +'<div class="app-name">'+esc(a.company_name)+' <span class="badge b-gray" style="font-family:var(--mono)">'+a.ticker+'</span> '
      +'<span class="badge b-gray">'+(DELIST_KIND_LABEL[a.kind]||a.kind)+'</span></div>'
      +'<div class="app-meta">"'+esc(a.reason)+'"</div>'+delistOutcomeHTML(a)
      +(a.reviewed_by_name?'<div class="app-meta" style="color:var(--text3)">reviewed by '+esc(a.reviewed_by_name)+'</div>':'')
      +'</div><span class="badge '+(a.status==='approved'?'b-green':a.status==='rejected'?'b-red':'b-gray')+'">'+a.status+'</span></div>').join(''):'')
    +'</div>';
}
function renderAdminDilution(pDil,rDil){
  return`<div class="card"><div class="section-title">Pending dilution requests</div>${pDil.length?pDil.map(d=>`<div class="app-row"><div class="app-info"><div class="app-name">${esc(d.company_name)} <span class="badge b-gray" style="font-family:var(--mono)">${d.ticker}</span> <span class="badge b-coral">+${d.pct_increase}%</span></div><div class="app-meta">+${d.new_shares.toLocaleString()} shares — "${esc(d.reason)}"</div></div><div class="btn-row"><button class="btn btn-success btn-sm" onclick="busy(this,&quot;Working…&quot;,()=>reviewDilution('${d.id}',true))">Approve</button><button class="btn btn-danger btn-sm" onclick="busy(this,&quot;Working…&quot;,()=>reviewDilution('${d.id}',false))">Reject</button></div></div>`).join(''):'<div class="empty">No pending dilution requests</div>'}${rDil.length?`<hr class="divider">${rDil.map(d=>`<div class="app-row"><div class="app-info"><div class="app-name">${esc(d.company_name)} <span class="badge b-gray" style="font-family:var(--mono)">${d.ticker}</span></div><div class="app-meta">+${d.new_shares.toLocaleString()} shares</div></div><span class="badge ${d.status==='approved'?'b-green':'b-red'}">${d.status}</span></div>`).join('')}`:''}`;
}
function renderAdminBalances(students){
  // Marked, not last-print. This table and the CSV it exports are the graded
  // artifact, so they use the session VWAP -- see markPrice(). A student who
  // walks a thin stock up in the last minute of a session moves the last print
  // and barely moves this.
  const rows=students.map(u=>({name:u.name,cash:Math.round(u.cash*100)/100,portfolio:Math.round(pvMark(u)*100)/100,divs:Math.round(divRec(u)*100)/100,nw:nwMark(u),start:startFor(u)})).sort(byNwThenName('nw'));
  const balRanks=tieRanks(rows.map(r=>r.nw));
  // Same guard as exportCSV: a student named "=HYPERLINK(...)" was a live
  // formula in the instructor's spreadsheet when this file was opened.
  const csvEscape=v=>{if(v==null)return'';const s=neutralizeFormula(String(v).replace(/[\r\n]+/g,' '));return s.includes(',')||s.includes('"')?'"'+s.replace(/"/g,'""')+'"':s;};
  const csv=[['Rank','Name','Cash','Portfolio (VWAP)','Dividends','Net worth (VWAP)','Starting cash','vs Start'],...rows.map((r,i)=>[balRanks[i],r.name,r.cash.toFixed(2),r.portfolio.toFixed(2),r.divs.toFixed(2),r.nw.toFixed(2),r.start.toFixed(2),(r.nw-r.start).toFixed(2)])].map(r=>r.map(csvEscape).join(',')).join('\n');
  window._jexCSV=csv;
  return`<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:12px"><span style="font-size:12px;color:var(--text2)">Live student balances</span><div style="display:flex;gap:8px"><button class="btn btn-sm" style="background:var(--purple);color:white;border-color:var(--purple)" onclick="generatePDFReport()">📄 Full PDF report</button><button class="btn btn-sm btn-success" onclick="downloadCSV()">Download CSV</button><button class="btn btn-sm btn-primary" onclick="const p=get('csv-panel');p.style.display=p.style.display==='none'?'block':'none'">Show CSV to copy</button></div></div>
  <div class="grid4" style="margin-bottom:14px"><div class="mcard"><div class="mlabel">Students</div><div class="mval">${rows.length}</div></div><div class="mcard"><div class="mlabel">Avg net worth</div><div class="mval ${rows.length&&rows.reduce((s,r)=>s+r.nw-r.start,0)>=0?'green':''}" style="font-family:var(--mono)">${rows.length?fmt(rows.reduce((s,r)=>s+r.nw,0)/rows.length):'—'}</div></div><div class="mcard"><div class="mlabel">Leader</div><div class="mval" style="font-size:15px;margin-top:4px">${esc(rows[0]?.name||'—')}</div></div><div class="mcard"><div class="mlabel">Total dividends paid</div><div class="mval green" style="font-family:var(--mono)">${fmt(rows.reduce((s,r)=>s+r.divs,0))}</div></div></div>
  <div class="card" style="padding:0;overflow:hidden"><table><thead><tr><th style="padding-left:14px">Rank</th><th>Student</th><th class="r">Cash</th><th class="r">Portfolio</th><th class="r">Dividends</th><th class="r">Net worth <span class="info-bubble" tabindex="0">?<span class="info-tip">Marked at each stock&#39;s volume-weighted average price for the session, not its last trade. A single trade sets the last price and is easy to choose; to move a VWAP you have to be most of the day&#39;s volume. Real funds strike their official NAV the same way, and for the same reason.</span></span></th><th class="r">vs Start</th></tr></thead>
  <tbody>${rows.length?rows.map((r,i)=>{const vs=r.nw-r.start,vc=vs>=0?'price-up':'price-down',rk=balRanks[i];return`<tr><td style="padding-left:14px;font-family:var(--mono);font-weight:500;color:${rk===1?'var(--amber)':rk===2?'var(--text2)':rk===3?'#993C1D':'var(--text3)'}">#${rk}</td><td style="font-weight:500">${esc(r.name)}</td><td class="r" style="font-family:var(--mono)">${fmt(r.cash)}</td><td class="r" style="font-family:var(--mono)">${fmt(r.portfolio)}</td><td class="r" style="color:var(--green);font-family:var(--mono)">${fmt(r.divs)}</td><td class="r" style="font-weight:500;font-family:var(--mono)">${fmt(r.nw)}</td><td class="r ${vc}" style="font-family:var(--mono)">${vs>=0?'+':''}${fmt(vs)}</td></tr>`;}).join(''):`<tr><td colspan="7"><div class="empty">No approved students yet</div></td></tr>`}
  </tbody></table></div>
  <div id="csv-panel" style="display:none;margin-top:12px"><div class="ibox ibox-teal">Click inside the box, press <strong>Ctrl+A</strong> (Cmd+A) to select all, then <strong>Ctrl+C</strong> to copy.</div><textarea readonly onclick="this.select()" style="width:100%;font-family:var(--mono);font-size:12px;padding:10px;border:1px solid var(--border2);border-radius:var(--radius);background:var(--bg3);color:var(--text);resize:vertical;min-height:160px;line-height:1.5">${esc(csv)}</textarea></div>`;
}
function downloadCSV(){const csv=window._jexCSV;if(!csv)return;saveBlob('jex_balances.csv',new Blob([csv],{type:'text/csv'}));}
async function adjustCompanyCash(uid2){
  if(!isAdmin(cu()))return toast('Admin access required');
  const u=getUser(uid2);if(!u)return;
  const op=document.getElementById('co-cash-op-'+uid2)?.value;
  const amt=parseFloat(document.getElementById('co-cash-amt-'+uid2)?.value);
  if(isNaN(amt)||amt<0)return toast('Enter a valid amount');
  if(!op)return toast('Select an operation');
  const prev=u.cash;
  let newCash;
  // Authorization is re-checked server-side too (admin_adjust_cash resolves the
  // caller's own role from their real Supabase Auth identity), not just trusted
  // from the isAdmin() check above — same defense-in-depth pattern used
  // elsewhere today.
  try{newCash=await sb.rpc('admin_adjust_cash',{p_target_id:uid2,p_op:op,p_amount:amt});}
  catch(e){return toast('Failed to adjust balance: '+(e.message||e));}
  u.cash=newCash;
  afterServerEvent();
  toast(u.name+"'s balance updated to "+fmt(newCash));render();
}
async function adjustCash(uid2){
  if(!isAdmin(cu()))return toast('Admin access required');
  const u=getUser(uid2);if(!u)return;
  const op=get('cash-op-'+uid2)?.value;
  const amt=parseFloat(get('cash-amt-'+uid2)?.value);
  if(isNaN(amt)||amt<0)return toast('Enter a valid amount');
  if(!op)return toast('Select an operation');
  const prev=u.cash;
  let newCash;
  try{newCash=await sb.rpc('admin_adjust_cash',{p_target_id:uid2,p_op:op,p_amount:amt});}
  catch(e){return toast('Failed to adjust balance: '+(e.message||e));}
  u.cash=newCash;
  afterServerEvent();
  pushBalances();
  toast(u.name+"'s balance updated to "+fmt(newCash));render();
}
function renderAdminUsers(students,companies,officers,leadership){
  const u=cu();
  const isTrueChairman=u?.role==='chairman';
  return`${leadership&&leadership.length?`<div class="card"><div class="section-title">Leadership</div>
    <div class="ibox ibox-purple" style="margin-bottom:14px">Chairman and President accounts.${isTrueChairman?' You cannot remove your own account.':' Only the Chairman can remove Chairman/President accounts.'}</div>
    ${leadership.map(x=>`<div class="app-row">
      <div class="app-info">
        <div class="app-name">${esc(x.name)} ${roleBadge(x.role)}${x.id===u?.id?' <span class="badge b-gray">you</span>':''}</div>
        <div class="app-meta">${esc(x.email)}</div>
      </div>
      ${isTrueChairman&&x.id!==u?.id?`<button class="btn btn-sm btn-danger" onclick="removeUser('${x.id}')">Remove</button>`:''}
    </div>`).join('')}
  </div>`:''}
  ${officers&&officers.length?`<div class="card"><div class="section-title">Officers</div>
    <div class="ibox ibox-blue" style="margin-bottom:14px">Secretary, Treasurer, and Compliance Officer accounts.</div>
    ${officers.map(u=>`<div class="app-row">
      <div class="app-info">
        <div class="app-name">${esc(u.name)} ${roleBadge(u.role)}</div>
      </div>
    </div>`).join('')}
  </div>`:''}
  <div class="card"><div class="section-title">Students — balance adjustment</div>
    <div class="ibox ibox-blue" style="margin-bottom:14px">Select an operation, enter an amount, and click Apply to update a student's cash balance. Subtract will not go below $0.</div>
    ${students.length?students.map(u=>`<div class="app-row">
      <div class="app-info">
        <div class="app-name">${esc(u.name)}${u.departed_at?' <span class="badge b-amber">left the program '+esc(daysAgo(u.departed_at))+'</span>':''}</div>
        <div class="app-meta">${esc(u.email)} &nbsp;|&nbsp; Cash: <strong style="font-family:var(--mono);color:var(--green)">${fmt(u.cash)}</strong> &nbsp;|&nbsp; Net worth: <strong style="font-family:var(--mono)">${fmt(nw(u))}</strong></div>
      </div>
      <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
        <select id="cash-op-${u.id}" style="width:90px;font-size:12px;padding:5px 8px">
          <option value="add">Add</option>
          <option value="subtract">Subtract</option>
          <option value="set">Set to</option>
        </select>
        <input type="number" id="cash-amt-${u.id}" placeholder="Amount" min="0" step="0.01" style="width:100px;font-size:12px;padding:5px 8px">
        <button class="btn btn-sm btn-primary" onclick="adjustCash('${u.id}')">Apply</button>
        <button class="btn btn-sm ${u.is_test_account?'btn-warning':''}" title="Test accounts stay usable during Dev Mode" onclick="setTestAccount('${u.id}',${!u.is_test_account})">${u.is_test_account?'🛠️ Test account':'Mark as test account'}</button>
        <button class="btn btn-sm" title="Starts the Privacy Policy's 60-day deletion window" onclick="${u.departed_at?`unmarkDeparted('${u.id}')`:`markDeparted('${u.id}')`}">${u.departed_at?'Undo — still enrolled':'Mark left the program'}</button>
        <button class="btn btn-sm btn-danger" onclick="removeUser('${u.id}')">Remove</button>
      </div>
    </div>`).join(''):`<div class="empty">No students yet</div>`}
  </div>
  ${companies.length?`<div class="card"><div class="section-title">Companies — balance adjustment</div>
    <div class="ibox ibox-blue">Adjust a company account&#39;s cash balance directly.</div>
    ${companies.map(u=>`<div class="app-row">
      <div class="app-info">
        <div class="app-name">${esc(u.name)}${u.departed_at?' <span class="badge b-amber">left the program '+esc(daysAgo(u.departed_at))+'</span>':''}</div>
        <div class="app-meta">${esc(u.email)} &nbsp;|&nbsp; Cash: <strong style="font-family:var(--mono);color:var(--green)">${fmt(u.cash)}</strong></div>
      </div>
      <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
        <select id="co-cash-op-${u.id}" style="width:90px;font-size:12px;padding:5px 8px">
          <option value="add">Add</option>
          <option value="subtract">Subtract</option>
          <option value="set">Set to</option>
        </select>
        <input type="number" id="co-cash-amt-${u.id}" placeholder="Amount" min="0" step="0.01" style="width:100px;font-size:12px;padding:5px 8px">
        <button class="btn btn-sm btn-primary" onclick="adjustCompanyCash('${u.id}')">Apply</button>
        <button class="btn btn-sm ${u.is_test_account?'btn-warning':''}" title="Test accounts stay usable during Dev Mode" onclick="setTestAccount('${u.id}',${!u.is_test_account})">${u.is_test_account?'🛠️ Test account':'Mark as test account'}</button>
        <button class="btn btn-sm" title="Starts the Privacy Policy's 60-day deletion window" onclick="${u.departed_at?`unmarkDeparted('${u.id}')`:`markDeparted('${u.id}')`}">${u.departed_at?'Undo — still enrolled':'Mark left the program'}</button>
        <button class="btn btn-sm btn-danger" onclick="removeCompany('${u.id}')">Remove</button>
      </div>
    </div>`).join('')}
  </div>`:''}`;
}
function renderAdminClasses(){
  const pending=DB.classApps.filter(a=>a.status==='pending');
  const reviewed=DB.classApps.filter(a=>a.status!=='pending');
  // Group active share classes by company
  const byCompany={};
  DB.shareClasses.forEach(c=>{
    if(!byCompany[c.parent_ticker])byCompany[c.parent_ticker]={name:c.company_name,classes:[]};
    byCompany[c.parent_ticker].classes.push(c);
  });
  const activeEntries=Object.entries(byCompany);
  return '<div class="card"><div class="section-title">Pending share class applications '
    +(pending.length?'<span class="badge b-amber" style="margin-left:4px">'+pending.length+'</span>':'')+'</div>'
    +(pending.length?pending.map(a=>'<div class="app-row"><div class="app-info">'
      +'<div class="app-name">'+esc(a.company_name)+' — <span class="badge b-gray" style="font-family:var(--mono)">'+a.proposed_ticker+'</span> Class '+a.class+'</div>'
      +'<div class="app-meta">'+a.votes_per_share+' vote'+(a.votes_per_share!==1?'s':'')+'/share · '+a.shares.toLocaleString()+' shares'
      // The price is derived from the parent at the moment of approval, so what
      // this row shows is what approving RIGHT NOW would list it at -- not the
      // number filed when the application was written, which may be days stale.
      +(a.reason&&a.reason.startsWith('[CONVERT]')?'':(()=>{
        const parent=getCo(a.parent_ticker),r=Number(a.conversion_ratio)||1;
        const at=parent&&parent.price>0?fmt(parent.price*r):fmt(a.price);
        return ' · converts to '+ratioLabel(r,a.parent_ticker)+' · lists at '+at
          +(parent&&parent.price>0?' ('+a.parent_ticker+' '+fmt(parent.price)+(r===1?'':' × '+r)+', as of now)':'');
      })())
      +(a.restricted?' · <span class="badge b-red">Restricted</span> to: '+esc(classWhitelist(a).map(id=>getUser(id)?.name||id).join(', ')):'')+'</div>'
      +(a.reason?'<div class="app-meta">Reason: '+esc(a.reason.replace('[CONVERT]','[Conversion]'))+'</div>':'')
      +'</div><div class="btn-row">'
      +'<button class="btn btn-success btn-sm" onclick="busy(this,&quot;Working…&quot;,()=>reviewClassApp(&quot;'+a.id+'&quot;,true))">Approve</button>'
      +'<button class="btn btn-danger btn-sm" onclick="busy(this,&quot;Working…&quot;,()=>reviewClassApp(&quot;'+a.id+'&quot;,false))">Reject</button>'
      +'</div></div>').join('')
    :'<div class="empty">No pending applications</div>')
    +'</div>'
    +(activeEntries.length?'<div class="card"><div class="section-title">Active share classes</div>'
      +'<div class="ibox ibox-blue">Removing a <strong>conversion</strong> strips the class label but keeps the stock trading. Removing a <strong>new class</strong> delists it entirely.</div>'
      +activeEntries.map(([parentTicker,entry])=>{
        return '<div style="padding:10px 0;border-bottom:1px solid var(--border)">'
          +'<div style="font-size:12px;font-weight:500;color:var(--text2);margin-bottom:8px;padding:0 2px">'+esc(entry.name)+' ('+parentTicker+')</div>'
          +entry.classes.map(c=>{
            const isConv=c.ticker===c.parent_ticker;
            return '<div class="app-row" style="margin-bottom:4px"><div class="app-info">'
              +'<div class="app-name"><span class="badge b-gray" style="font-family:var(--mono)">'+c.ticker+'</span> <span class="badge b-amber">Class '+c.class+'</span>'
              +(isConv?'<span class="badge b-blue" style="margin-left:4px">Conversion</span>':'<span class="badge b-teal" style="margin-left:4px">New class</span>')
              +(c.restricted?'<span class="badge b-red" style="margin-left:4px">Restricted</span>':'')+'</div>'
              +'<div class="app-meta">'+c.votes_per_share+' vote'+(c.votes_per_share!==1?'s':'')+'/share'
              +(isConv?'':' · converts to '+ratioLabel(c,c.parent_ticker))
              +(c.restricted?' · '+classWhitelist(c).length+' whitelisted':'')+'</div>'
              +'</div>'
              +'<button class="btn btn-sm btn-danger" onclick="removeShareClass(&quot;'+c.ticker+'&quot;)">Remove</button>'
              +'</div>';
          }).join('')
          +'</div>';
      }).join('')+'</div>':'')
    +(reviewed.length?'<div class="card"><div class="section-title">Application history</div>'
      +reviewed.map(a=>'<div class="app-row"><div class="app-info">'
        +'<div class="app-name">'+esc(a.company_name)+' — '+a.proposed_ticker+' Class '+a.class+'</div>'
        +'<div class="app-meta">'+a.ts+'</div></div>'
        +'<span class="badge '+(a.status==='approved'?'b-green':a.status==='rejected'?'b-red':'b-gray')+'">'+a.status+'</span></div>'
      ).join('')+'</div>':'');
}
function renderAdminFlags(){
  const u=cu();
  const isCO=u.role==='compliance_officer';
  const isChairPres=u.role==='chairman'||u.role==='president';
  const openFlags=DB.flags.filter(f=>f.status==='open');
  const closedFlags=DB.flags.filter(f=>f.status!=='open');
  const students=DB.users.filter(u2=>u2.role==='student'&&u2.status==='approved');
  const companies=DB.companies.filter(c=>c.status==='listed');

  let html='';

  // Flag creation form (CO only)
  if(isCO){
    html+=`<div class="card"><div class="section-title">Flag an account or trade</div>
      <div class="ibox ibox-purple">Flagging notifies the Chairman and President immediately. Use this when you observe rule violations, suspicious trading patterns, or misleading disclosures.</div>
      <div class="grid2" style="margin-bottom:12px">
        <div><label class="flabel">Type</label>
          <select id="flag-type" onchange="updateFlagTargets()">
            <option value="student">Student</option>
            <option value="company">Company</option>
          </select>
        </div>
        <div><label class="flabel">Target</label>
          <select id="flag-target">
            <option value="">— Select —</option>
            ${students.map(s=>`<option value="${s.id}|${esc(s.name)}|student">${esc(s.name)}</option>`).join('')}
          </select>
        </div>
      </div>
      <div class="frow"><label class="flabel">Reason for flagging</label>
        <textarea id="flag-reason" rows="3" placeholder="e.g. Suspected wash trading — student bought and sold BWV 12 times in 5 minutes to inflate price artificially..."></textarea>
      </div>
      <button class="btn btn-danger" onclick="busy(this,&quot;Filing…&quot;,submitFlagForm)">🚩 Submit flag</button>
    </div>`;
  }

  // Open flags
  html+=`<div class="card"><div class="section-title" style="display:flex;align-items:center;justify-content:space-between">
    Open flags ${openFlags.length?`<span class="badge b-red">${openFlags.length}</span>`:''}
  </div>`;
  if(!openFlags.length){
    html+='<div class="empty">No open flags</div>';
  } else {
    openFlags.forEach(f=>{
      const flaggedUser=getUser(f.target_id);
      const isHaltedTarget=f.target_type==='company'&&DB.companies.find(c=>c.owner_id===f.target_id||c.ticker===f.target_id);
      html+=`<div style="padding:12px;border:1px solid var(--red);border-radius:var(--radius);margin-bottom:10px;background:rgba(255,77,106,0.04)">
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px">
          <span style="font-size:16px">🚩</span>
          <strong>${esc(f.target_name)}</strong>
          <span class="badge b-red">${f.target_type}</span>
          <span style="font-size:11px;color:var(--text2);margin-left:auto">${f.ts} — flagged by ${esc(f.flagged_by_name)}</span>
        </div>
        <div style="font-size:13px;color:var(--text2);margin-bottom:10px">${esc(f.reason)}</div>
        ${isChairPres?`<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <input type="text" id="res-note-${f.id}" placeholder="Resolution note (optional)" style="flex:1;font-size:12px;padding:5px 8px">
          <button class="btn btn-sm btn-success" onclick="busy(this,&quot;Resolving…&quot;,()=>resolveFlagForm('${f.id}','resolved'))">✓ Resolve</button>
          <button class="btn btn-sm btn-warning" onclick="busy(this,&quot;Resolving…&quot;,()=>resolveFlagForm('${f.id}','dismissed'))">Dismiss</button>
        </div>`:'<div style="font-size:12px;color:var(--text2)">Awaiting Chairman/President review</div>'}
      </div>`;
    });
  }
  html+='</div>';

  // Closed flags history
  if(closedFlags.length){
    html+=`<div class="card"><div class="section-title">Resolved / dismissed flags</div>
      <table><thead><tr><th>Target</th><th>Type</th><th>Reason</th><th>Status</th><th>Resolved by</th><th>Note</th><th>Time</th></tr></thead>
      <tbody>${closedFlags.map(f=>`<tr>
        <td style="font-weight:500">${esc(f.target_name)}</td>
        <td><span class="badge b-gray">${f.target_type}</span></td>
        <td style="font-size:12px;color:var(--text2);max-width:200px">${esc(f.reason)}</td>
        <td><span class="badge ${f.status==='resolved'?'b-green':'b-gray'}">${f.status}</span></td>
        <td style="font-size:12px;color:var(--text2)">${esc(f.resolved_by)||'—'}</td>
        <td style="font-size:12px;color:var(--text2)">${esc(f.resolution_note)||'—'}</td>
        <td style="font-size:12px;color:var(--text2)">${f.ts||''}</td>
      </tr>`).join('')}</tbody></table>
    </div>`;
  }
  return html;
}
function renderAdminBugReports(){
  const openReports=(DB.bugReports||[]).filter(b=>b.status==='open');
  const closedReports=(DB.bugReports||[]).filter(b=>b.status!=='open');
  let html=`<div class="card"><div class="section-title" style="display:flex;align-items:center;justify-content:space-between">
    Open bug reports ${openReports.length?`<span class="badge b-red">${openReports.length}</span>`:''}
  </div>`;
  if(!openReports.length){
    html+='<div class="empty">No open bug reports</div>';
  } else {
    openReports.forEach(b=>{
      html+=`<div style="padding:12px;border:1px solid var(--red);border-radius:var(--radius);margin-bottom:10px;background:rgba(255,77,106,0.04)">
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px">
          <span style="font-size:16px">🐛</span>
          <strong>${esc(b.user_name)}</strong>
          <span style="font-size:11px;color:var(--text2);margin-left:auto">${esc(b.ts)}</span>
        </div>
        <div style="font-size:13px;color:var(--text2);margin-bottom:10px;white-space:pre-wrap">${esc(b.description)}</div>
        ${b.screenshot_url?`<div style="margin-bottom:10px"><a href="${esc(b.screenshot_url)}" target="_blank" rel="noopener"><img src="${esc(b.screenshot_url)}" style="max-width:100%;max-height:260px;border-radius:var(--radius);border:1px solid var(--border)"></a></div>`:''}
        <button class="btn btn-sm btn-success" onclick="resolveBugReport('${b.id}')">✓ Mark resolved</button>
      </div>`;
    });
  }
  html+='</div>';
  if(closedReports.length){
    html+=`<div class="card"><div class="section-title">Resolved bug reports</div>
      <table><thead><tr><th>Reporter</th><th>Description</th><th>Resolved by</th><th>Time</th></tr></thead>
      <tbody>${closedReports.map(b=>`<tr>
        <td style="font-weight:500">${esc(b.user_name)}</td>
        <td style="font-size:12px;color:var(--text2);max-width:300px">${esc(b.description)}</td>
        <td style="font-size:12px;color:var(--text2)">${esc(b.resolved_by)||'—'}</td>
        <td style="font-size:12px;color:var(--text2)">${esc(b.ts)||''}</td>
      </tr>`).join('')}</tbody></table>
    </div>`;
  }
  return html;
}
function renderAdminClientErrors(){
  const errors=DB.clientErrors||[];
  let html=`<div class="card"><div class="section-title" style="display:flex;align-items:center;justify-content:space-between">
    Uncaught client-side errors ${errors.length?`<button class="btn btn-sm btn-danger" onclick="clearClientErrors()">Clear all</button>`:''}
  </div>
  <div class="ibox ibox-blue">Automatically captured whenever a student's browser hits an uncaught JavaScript error or an unhandled promise rejection — no bug report needed. Normal validation messages (toasts) never show up here.</div>`;
  if(!errors.length){
    html+='<div class="empty">No errors reported</div>';
  } else {
    errors.forEach(e=>{
      // A repeat of the same error is counted on one report server-side (see
      // sql/client_error_limits.sql), so a bug firing in a loop reads x300,
      // last seen just now -- instead of 300 cards burying everything else.
      const times=Number(e.repeat_count)||1;
      const repeat=times>1
        ?` <span class="badge b-red" style="font-size:10px">×${times.toLocaleString()}</span><span style="font-size:11px;color:var(--text2)">last ${esc(azWhen(e.last_seen_at,''))}</span>`:'';
      html+=`<div style="padding:12px;border:1px solid var(--red);border-radius:var(--radius);margin-bottom:10px;background:rgba(255,77,106,0.04)">
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px;flex-wrap:wrap">
          <span style="font-size:16px">⚠️</span>
          <strong style="font-family:var(--mono);font-size:13px">${esc(e.message)}</strong>${repeat}
          <span style="font-size:11px;color:var(--text2);margin-left:auto">${esc(azWhen(e.created_at,e.ts))}</span>
        </div>
        <div style="font-size:12px;color:var(--text2)">${e.user_name?esc(e.user_name)+' ('+esc(e.user_role||'unknown')+')':'Not signed in'}${e.url?' — '+esc(e.url):''}</div>
        ${e.stack?`<pre style="font-size:11px;color:var(--text2);white-space:pre-wrap;margin-top:8px;max-height:120px;overflow:auto">${esc(e.stack)}</pre>`:''}
      </div>`;
    });
  }
  html+='</div>';
  return html;
}
async function clearClientErrors(){
  if(!confirm('Clear all logged client errors?'))return;
  try{await sb.rpc('rpc_admin_clear_client_errors',{});}
  catch(e){return toast(rpcErrorMessage(e));}
  DB.clientErrors=[];
  toast('Error log cleared');render();
}

// ═══════════════════════════════════════════════
// DATA RETENTION (Privacy Policy §"How long we keep it")
// Chairman/President only -- see the data-retention migration.
// ═══════════════════════════════════════════════
async function refreshRetentionCandidates(){
  DB.retentionCandidates=await safeRpc('rpc_admin_list_retention_candidates')||[];
}
async function markDeparted(uid2){
  const u=getUser(uid2);if(!u)return;
  if(!confirm(u.name+' has left the program? This starts the 60-day window before their account becomes eligible for deletion under the Privacy Policy — it does not delete anything now.'))return;
  let r;
  try{r=await sb.rpc('rpc_admin_mark_departed',{p_target_id:uid2});}
  catch(e){return toast(rpcErrorMessage(e));}
  if(r&&r.departed_at)u.departed_at=r.departed_at;
  await refreshRetentionCandidates();
  toast(u.name+' marked as having left the program');render();
}
async function unmarkDeparted(uid2){
  const u=getUser(uid2);if(!u)return;
  try{await sb.rpc('rpc_admin_unmark_departed',{p_target_id:uid2});}
  catch(e){return toast(rpcErrorMessage(e));}
  u.departed_at=null;
  await refreshRetentionCandidates();
  toast(u.name+' is still enrolled');render();
}
function renderAdminRetention(){
  const rows=DB.retentionCandidates||[];
  let html=`<div class="ibox ibox-blue" style="margin-bottom:14px">Accounts show up here once they're actually eligible for deletion under the Privacy Policy — 60+ days after being marked as having left the program (see the Users tab), or 12+ months since their last login with no departure marked. Nothing is ever deleted automatically; review each one and click Delete when you're ready.</div>`;
  if(!rows.length){
    html+='<div class="card"><div class="empty">No accounts currently eligible for deletion</div></div>';
    return html;
  }
  html+=`<div class="card"><table><thead><tr><th>Name</th><th>Role</th><th>Reason</th><th>Since</th><th></th></tr></thead><tbody>
    ${rows.map(r=>`<tr>
      <td style="font-weight:500">${esc(r.name)}</td>
      <td>${esc(r.role)}</td>
      <td>${r.reason==='departed'?'Left the program':'Inactive 12+ months'}</td>
      <td style="font-size:12px;color:var(--text2)">${esc(daysAgo(r.reason==='departed'?r.departed_at:r.last_login_at))}</td>
      <td style="display:flex;gap:6px;justify-content:flex-end">
        ${r.reason==='departed'?`<button class="btn btn-sm" onclick="unmarkDeparted('${r.id}')">Not leaving after all</button>`:''}
        <button class="btn btn-sm btn-danger" onclick="${r.role==='company'?`removeCompany('${r.id}')`:`removeUser('${r.id}')`}">Delete now</button>
      </td>
    </tr>`).join('')}
  </tbody></table></div>`;
  return html;
}
function submitFlagForm(){
  const typeEl=document.getElementById('flag-type');
  const targetEl=document.getElementById('flag-target');
  const reason=document.getElementById('flag-reason')?.value;
  if(!targetEl?.value)return toast('Select a target');
  const [targetId,targetName,targetType]=targetEl.value.split('|');
  return flagAccount(targetId,targetName,targetType,reason); // returned for busy()
}
function updateFlagTargets(){
  const type=document.getElementById('flag-type')?.value;
  const sel=document.getElementById('flag-target');if(!sel)return;
  const students=DB.users.filter(u=>u.role==='student'&&u.status==='approved');
  const companies=DB.companies.filter(c=>c.status==='listed');
  sel.innerHTML='<option value="">— Select —</option>'
    +(type==='student'?students.map(s=>`<option value="${s.id}|${esc(s.name)}|student">${esc(s.name)}</option>`).join('')
    :companies.map(c=>`<option value="${c.owner_id}|${esc(c.name)}|company">${esc(c.name)} (${esc(c.ticker)})</option>`).join(''));
}
function resolveFlagForm(flagId,action){
  const note=document.getElementById('res-note-'+flagId)?.value;
  return resolveFlag(flagId,action,note); // returned for busy()
}
function renderAdminDashboard(){
  const students=DB.users.filter(u=>u.role==='student'&&u.status==='approved');
  const companies=DB.companies.filter(c=>c.status==='listed');
  const todayTrades=DB.trades.filter(t=>isTodayTs(t.ts));
  const totalMktCap=companies.filter(c=>!c.is_index_fund).reduce((s,c)=>s+c.price*c.shares,0);
  const openOrders=DB.limitOrders.filter(o=>o.status==='open').length;
  const halted=DB.halts.length;
  // Biggest mover
  const movers=companies.map(c=>({ticker:c.ticker,name:c.name,chg:priceChg(c)})).sort((a,b)=>Math.abs(b.chg)-Math.abs(a.chg));
  const bigMover=movers[0];
  // Most active stock
  const tradeCounts={};DB.trades.forEach(t=>{tradeCounts[t.ticker]=(tradeCounts[t.ticker]||0)+1;});
  const mostActive=Object.entries(tradeCounts).sort((a,b)=>b[1]-a[1])[0];
  // Top student
  const ranked=students.map(u=>({...u,_nw:nwMark(u)})).sort((a,b)=>b._nw-a._nw);
  return`<div class="grid4" style="margin-bottom:14px">
    <div class="mcard"><div class="mlabel">Students</div><div class="mval">${students.length}</div></div>
    <div class="mcard"><div class="mlabel">Listed stocks</div><div class="mval">${companies.length}</div></div>
    <div class="mcard"><div class="mlabel">Total market cap</div><div class="mval" style="font-size:16px;font-family:var(--mono)">${fmt(totalMktCap)}</div></div>
    <div class="mcard"><div class="mlabel">Session</div><div class="mval" style="font-size:16px;color:${DB.session.status==='open'?'var(--green)':DB.session.status==='paused'?'var(--amber)':'var(--red)'}">${DB.session.status}</div></div>
  </div>
  <div class="grid4" style="margin-bottom:14px">
    <div class="mcard"><div class="mlabel">Trades today</div><div class="mval">${todayTrades.length}</div></div>
    <div class="mcard"><div class="mlabel">Open orders</div><div class="mval">${openOrders}</div></div>
    <div class="mcard"><div class="mlabel">Halted stocks</div><div class="mval" style="color:${halted?'var(--red)':'var(--text)'}">${halted}</div></div>
    <div class="mcard"><div class="mlabel">Pending registrations</div><div class="mval" style="color:${DB.pending.length?'var(--amber)':'var(--text)'}">${DB.pending.length}</div></div>
  </div>
  <div class="grid4" style="margin-bottom:14px">
    <div class="mcard"><div class="mlabel">🚩 Open flags</div><div class="mval" style="color:${(DB.flags||[]).filter(f=>f.status==='open').length?'var(--red)':'var(--text)'}">${(DB.flags||[]).filter(f=>f.status==='open').length}</div></div>
    <div class="mcard"><div class="mlabel">Price adjustments</div><div class="mval">${(DB.priceAdjustments||[]).length}</div></div>
    <div class="mcard"><div class="mlabel">Active stop-loss orders</div><div class="mval">${(DB.stopLossOrders||[]).filter(o=>o.status==='active').length}</div></div>
    <div class="mcard"><div class="mlabel">Active limit orders</div><div class="mval">${DB.limitOrders.filter(o=>o.status==='open').length}</div></div>
  </div>
  <div class="grid3" style="margin-bottom:14px">
    <div class="mcard"><div class="mlabel">🏆 Leaderboard leader</div><div class="mval" style="font-size:15px;margin-top:4px">${esc(ranked[0]?.name||'—')}</div>${ranked[0]?`<div style="font-size:12px;color:var(--green);font-family:var(--mono);margin-top:2px">${fmt(ranked[0]._nw)}</div>`:''}
    </div>
    <div class="mcard"><div class="mlabel">📈 Biggest mover</div><div class="mval" style="font-size:15px;margin-top:4px">${bigMover?.ticker||'—'}</div>${bigMover?`<div style="font-size:12px;color:${bigMover.chg>=0?'var(--green)':'var(--red)'};font-family:var(--mono);margin-top:2px">${fmtChg(bigMover.chg)}</div>`:''}
    </div>
    <div class="mcard"><div class="mlabel">🔥 Most traded</div><div class="mval" style="font-size:15px;margin-top:4px">${mostActive?mostActive[0]:'—'}</div>${mostActive?`<div style="font-size:12px;color:var(--text2);margin-top:2px">${mostActive[1]} trades</div>`:''}
    </div>
  </div>
  <div class="card"><div class="section-title">Recent activity</div>
    ${DB.activity.slice(0,10).length?`<table><thead><tr><th>Time</th><th>Type</th><th>Description</th></tr></thead><tbody>
    ${DB.activity.slice(0,10).map(a=>`<tr><td style="color:var(--text2);white-space:nowrap">${esc(a.ts||'')}</td><td><span class="badge b-gray">${esc(a.type)}</span></td><td style="font-size:12px">${esc(a.description)}</td></tr>`).join('')}
    </tbody></table>`:'<div class="empty">No activity yet</div>'}
  </div>`;
}

function renderAdminFounderAllocs(){
  const pending=DB.founderAllocations.filter(a=>a.status==='pending');
  const reviewed=DB.founderAllocations.filter(a=>a.status!=='pending');
  return '<div class="card"><div class="section-title">Pending founder share allocations '
    +(pending.length?'<span class="badge b-amber" style="margin-left:4px">'+pending.length+'</span>':'')+'</div>'
    +(pending.length?pending.map(a=>{
      // What a grant actually costs has to be on the screen the decision is
      // made from. These shares come out of the float at no charge, and every
      // one of them can be sold straight back into the pool -- and the pool
      // pays out of the OWNER's cash. A request for "1,400 shares" reads as a
      // number; "1,400 shares — $42,000 at today's price, 70% of everything
      // issued" reads as a decision.
      const fa=getCo(a.ticker);
      const worth=fa&&fa.price>0?fa.price*a.shares:0;
      const pct=fa&&fa.shares>0?Math.round(a.shares/fa.shares*1000)/10:0;
      const cost=worth?' — <strong>'+fmt(worth)+'</strong> at today\'s price'
        +(pct?', '+pct+'% of every '+esc(a.ticker)+' share issued':'')
        +'. Granted free out of the float, and sellable back into the pool at the company\'s expense.':'';
      return '<div class="app-row"><div class="app-info">'
      +'<div class="app-name">'+esc(a.student_name)+' <span class="badge b-blue">student</span></div>'
      +'<div class="app-meta"><strong>'+a.shares.toLocaleString()+'</strong> shares of <span style="font-family:var(--mono)">'+a.ticker+'</span> ('+esc(a.company_name)+')'+(a.reason?' — '+esc(a.reason):'')+'</div>'
      +'<div class="app-meta">'+cost+'</div>'
      +'<div class="app-meta">'+a.ts+'</div>'
      +'</div><div class="btn-row">'
      +'<button class="btn btn-success btn-sm" onclick="busy(this,&quot;Working…&quot;,()=>reviewFounderAllocation(&quot;'+a.id+'&quot;,true))">Approve</button>'
      +'<button class="btn btn-danger btn-sm" onclick="busy(this,&quot;Working…&quot;,()=>reviewFounderAllocation(&quot;'+a.id+'&quot;,false))">Reject</button>'
      +'</div></div>';}).join('')
    :'<div class="empty">No pending founder share requests</div>')
    +'</div>'
    +(reviewed.length?'<div class="card"><div class="section-title">History</div>'
      +'<table><thead><tr><th>Student</th><th>Ticker</th><th>Shares</th><th>Reason</th><th>Status</th><th>Time</th></tr></thead><tbody>'
      +reviewed.map(a=>'<tr>'
        +'<td>'+esc(a.student_name)+'</td>'
        +'<td><span class="badge b-gray" style="font-family:var(--mono)">'+a.ticker+'</span></td>'
        +'<td>'+a.shares.toLocaleString()+'</td>'
        +'<td style="font-size:12px;color:var(--text2)">'+esc(a.reason||'—')+'</td>'
        +'<td><span class="badge '+(a.status==='approved'?'b-green':'b-red')+'">'+a.status+'</span></td>'
        +'<td style="font-size:12px;color:var(--text2)">'+a.ts+'</td>'
        +'</tr>').join('')
      +'</tbody></table></div>':'');
}


function renderAdminNews(){
  const items=DB.news;
  if(!items.length)return`<div class="card"><div class="empty">No company news posts yet.</div></div>`;
  return`<div class="card"><div class="section-title" style="display:flex;align-items:center;justify-content:space-between">All company news <span style="font-size:12px;font-weight:400;color:var(--text2)">${items.length} post${items.length!==1?'s':''}</span></div>
    ${items.map(n=>`<div class="news-item">
      <div class="news-headline">${esc(n.headline)}</div>
      ${n.body?`<div class="news-body">${esc(n.body||"")}</div>`:''}
      <div class="news-meta" style="justify-content:space-between">
        <div style="display:flex;align-items:center;gap:10px">
          <span class="news-ticker">${n.ticker}</span>
          <span>${esc(n.company_name)}</span>
          <span>${n.ts||''}</span>
        </div>
        ${(c=>c&&canModerateCompany(c))(getCo(n.ticker))?`<button class="btn btn-sm btn-danger" onclick="deleteNews('${n.id}')">Delete</button>`:''}
      </div>
    </div>`).join('')}
  </div>`;
}
function renderAdminListed(){
  return`<div class="card"><div class="section-title">Listed companies</div>
    <table><thead><tr><th>Company</th><th>Ticker</th><th class="r">Price</th><th>Change</th><th>Shares</th><th>Owner</th><th></th></tr></thead>
    <tbody>${[...DB.companies].sort((a,b)=>(b.is_index_fund?1:0)-(a.is_index_fund?1:0)).map(c=>{const owner=DB.users.find(u=>u.id===c.owner_id),chg=priceChg(c);return`<tr><td style="font-weight:500">${esc(c.name)}${getClassroomName(owner?.classroom_id)?` <span class="badge b-gray" style="font-size:10px">${esc(getClassroomName(owner?.classroom_id))}</span>`:''} ${c.status==='delisted'?'<span class="badge b-red" style="font-size:10px">delisted</span>':''}</td><td><span class="badge b-gray copy-ticker" style="font-family:var(--mono)" onclick="copyTicker('${esc(c.ticker)}')" title="Click to copy">${esc(c.ticker)}</span></td><td class="r" style="font-family:var(--mono)">${fmt(c.price)}</td><td class="r ${chg>=0?'price-up':'price-down'}">${fmtChg(chg)}</td><td>${sharesBar(c)}</td><td style="font-size:12px;color:var(--text2)">${esc(owner?owner.name:'—')}</td><td>${c.status==='delisted'?
    `<button class="btn btn-sm btn-primary" onclick="relistCompany('${c.ticker}')">Re-list</button>`:
    `<button class="btn btn-sm btn-danger" onclick="delistCompany('${c.ticker}')">Delist</button>`
  }</td></tr>`;}).join('')||`<tr><td colspan="7"><div class="empty">No listed companies</div></td></tr>`}
    </tbody></table></div>
  ${isChairman(cu())?`<div class="card"><div class="section-title">Price adjustment</div>
    <div class="ibox ibox-amber">Apply a percentage boost or drop to any stock. Notifies all holders. Use positive % to boost, negative % to drop (e.g. -10 = drop 10%).</div>
    <div class="row" style="align-items:flex-end">
      <div class="frow" style="flex:1"><label class="flabel">Stock</label>
        <select id="adj-ticker"><option value="">— Select —</option>${DB.companies.filter(c=>!c.is_index_fund).map(c=>`<option value="${esc(c.ticker)}">${esc(c.ticker)} — ${esc(c.name)} (${fmt(c.price)})</option>`).join('')}</select>
      </div>
      <div class="frow" style="flex:1"><label class="flabel">Adjustment %</label>
        <input type="number" id="adj-pct" placeholder="e.g. 15 or -10" step="0.1"></div>
      <div class="frow" style="flex:2"><label class="flabel">Reason (optional)</label>
        <input type="text" id="adj-reason" placeholder="e.g. Regulatory fine"></div>
      <div style="padding-bottom:12px"><button class="btn btn-primary" onclick="busy(this,&quot;Applying…&quot;,()=>adjStockForm())">Apply</button></div>
    </div>
    ${DB.priceAdjustments&&DB.priceAdjustments.length?`<hr class="divider"><div style="font-size:12px;font-weight:500;margin-bottom:8px">Recent adjustments</div>
    <table><thead><tr><th>Ticker</th><th>Change</th><th>Old price</th><th>New price</th><th>Reason</th><th>By</th><th>Time</th></tr></thead>
    <tbody>${DB.priceAdjustments.slice(0,10).map(a=>`<tr>
      <td><span class="badge b-gray" style="font-family:var(--mono)">${a.ticker}</span></td>
      <td class="${a.pct>=0?'price-up':'price-down'}" style="font-family:var(--mono)">${a.pct>=0?'+':''}${a.pct}%</td>
      <td style="font-family:var(--mono)">${fmt(a.old_price)}</td>
      <td style="font-family:var(--mono);font-weight:500">${fmt(a.new_price)}</td>
      <td style="font-size:12px;color:var(--text2)">${esc(a.reason||'—')}</td>
      <td style="font-size:12px;color:var(--text2)">${a.applied_by||'—'}</td>
      <td style="font-size:12px;color:var(--text2)">${a.ts||''}</td>
    </tr>`).join('')}</tbody></table>`:''}
  </div>`:''}`;
}

// ═══════════════════════════════════════════════
// RENDER: STUDENT ORDERS (limit orders)
// ═══════════════════════════════════════════════
function renderNotifications(){
  const notifs=myNotifications();
  const u=cu();
  const unread=notifs.filter(n=>!n.read).length;
  const typeIcon={dividend:'💰',news:'📰',vote:'🗳️',vote_closed:'🗳️',ipo:'🏢',session:'🟢',limit_fill:'⚡',after_hours:'⏰',halt:'⚠️',resume:'✅',invite:'🤝',founder_alloc:'🎁',price_adj:'📊',squeeze:'🔥',security:'🔑'};
  return `<div class="card"><div class="section-title" style="display:flex;align-items:center;justify-content:space-between">
    Notifications ${unread?`<span class="badge b-red">${unread} unread</span>`:''}
    ${notifs.length?`<button class="btn btn-sm" onclick="markAllRead()">Mark all read</button>`:''}
  </div>
  ${notifs.length?notifs.map(n=>{
    // Find pending invite that matches this notification
    // Only show buttons for actual pending invites (not accepted/declined/company confirmations)
    // The invite from THIS notification's company. Taking the first pending
    // one put Alpha's invite behind Beta's Accept button. With no ticker to
    // go on, only an unambiguous single pending invite gets buttons.
    const pendingInvite=n.type==='invite'&&n.message.includes('invited you')?(()=>{
      const mine=DB.companyMembers.filter(m=>m.student_id===u.id&&m.status==='pending');
      const owner=n.ticker?DB.companies.find(c=>c.ticker===n.ticker)?.owner_id:null;
      return owner?mine.find(m=>m.company_user_id===owner):(!n.ticker&&mine.length===1?mine[0]:null);
    })():null;
    return `<div style="display:flex;align-items:flex-start;gap:10px;padding:12px 0;border-bottom:1px solid var(--border);opacity:${n.read?'0.55':'1'}">
      <div style="font-size:18px;min-width:28px">${typeIcon[n.type]||'•'}</div>
      <div style="flex:1">
        <div style="font-size:13px${n.read?'':';font-weight:500'}">${esc(n.message)}</div>
        <div style="font-size:11px;color:var(--text3);margin-top:2px">${n.ts||''}</div>
        ${pendingInvite?`<div style="display:flex;gap:6px;margin-top:8px">
          <button class="btn btn-sm btn-success" onclick="respondToInvite(&quot;${pendingInvite.id}&quot;,true)">✓ Accept</button>
          <button class="btn btn-sm btn-danger" onclick="respondToInvite(&quot;${pendingInvite.id}&quot;,false)">✕ Decline</button>
        </div>`:''}
      </div>
      ${n.ticker&&n.ticker!==null?`<span class="badge b-gray" style="font-family:var(--mono);font-size:10px">${n.ticker}</span>`:''}
    </div>`;
  }).join(''):`<div class="empty">No notifications yet</div>`}
  </div>`;
}
function renderStudentOrders(){
  const u=cu();
  const myOrders=DB.limitOrders.filter(o=>o.user_id===u.id).reverse();
  const open=myOrders.filter(o=>o.status==='open');
  const afterHours=myOrders.filter(o=>o.status==='after_hours');
  const closed=myOrders.filter(o=>o.status!=='open'&&o.status!=='after_hours');
  const openBook=DB.limitOrders.filter(o=>o.status==='open'&&o.user_id===u.id);
  const bookByTicker={};
  openBook.forEach(o=>{if(!bookByTicker[o.ticker])bookByTicker[o.ticker]=[];bookByTicker[o.ticker].push(o);});
  const ahSection=afterHours.length?`<div class="card"><div class="section-title" style="display:flex;align-items:center;justify-content:space-between">After-hours orders <span class="badge b-amber">${afterHours.length} queued</span></div>
    <div class="ibox ibox-amber">These orders activate automatically when the next session opens.</div>
    <table><thead><tr><th>Ticker</th><th>Side</th><th>Qty</th><th>Limit price</th><th>Placed</th><th></th></tr></thead>
    <tbody>${afterHours.map(o=>`<tr><td><span class="badge b-gray" style="font-family:var(--mono)">${o.ticker}</span></td><td><span class="badge ${o.side==='buy'?'b-teal':'b-red'}">${o.side}</span></td><td>${o.qty}</td><td style="font-family:var(--mono);font-weight:500">${fmt(o.limit_price)}</td><td style="color:var(--text2)">${o.ts||'—'}</td><td><button class="btn btn-sm btn-danger" onclick="cancelLimitOrder('${o.id}')">Cancel</button></td></tr>`).join('')}</tbody></table></div>`:'';
  // Active stop-loss orders
  const myStopLoss=DB.stopLossOrders.filter(s=>s.user_id===u.id&&s.status==='active');
  const slSection=myStopLoss.length?`<div class="card"><div class="section-title" style="display:flex;align-items:center;justify-content:space-between">Stop-loss orders <span class="badge b-red">${myStopLoss.length} active</span></div>
    <div class="ibox ibox-purple">These orders automatically sell your shares if the price drops to the trigger price.</div>
    <table><thead><tr><th>Ticker</th><th>Trigger price</th><th>Shares</th><th>Current price</th><th>Gap</th><th></th></tr></thead>
    <tbody>${myStopLoss.map(s=>{const co=getCo(s.ticker);const gap=co?Math.round((co.price-s.trigger_price)/co.price*100*10)/10:0;return`<tr>
      <td><span class="badge b-gray copy-ticker" style="font-family:var(--mono)" onclick="copyTicker('${s.ticker}')">${s.ticker}</span></td>
      <td style="font-family:var(--mono);color:var(--red)">${fmt(s.trigger_price)}</td>
      <td>${s.shares}</td>
      <td style="font-family:var(--mono)">${co?fmt(co.price):'—'}</td>
      <td style="font-family:var(--mono);color:${gap<5?'var(--red)':gap<15?'var(--amber)':'var(--green)'}">${co?gap+'%':'—'}</td>
      <td><button class="btn btn-sm btn-danger" onclick="cancelStopLoss(&quot;${s.id}&quot;)">Cancel</button></td>
    </tr>`}).join('')}</tbody></table>
  </div>`:'';
  return slSection+ahSection+`<div class="card"><div class="section-title">Open limit orders</div>
    ${open.length?`<table><thead><tr><th>Ticker</th><th>Side</th><th>Qty</th><th>Limit price</th><th>Current price</th><th>Placed</th><th></th></tr></thead>
    <tbody>${open.map(o=>{const co=getCo(o.ticker);
      // An order can be resting at a price the band no longer allows -- the
      // band is measured from session_open_prices, which is re-recorded every
      // session, so a GTC order placed on Monday can be outside Tuesday's
      // band. After-hours orders reach the book without ever being measured
      // against a band at all, since placement returns before that check.
      //
      // Both server paths refuse to fill outside the band, which is right, but
      // from the student's side that is an order sitting there doing nothing
      // with no explanation. Same condition the server uses, including the
      // half that lets an already-out-of-band price move back toward the band.
      const b=co?bandLimits(o.ticker):null;
      const stuck=b&&co&&((o.limit_price>b.upper&&o.limit_price>co.price)
                        ||(o.limit_price<b.lower&&o.limit_price<co.price));
      return`<tr>
      <td><span class="badge b-gray" style="font-family:var(--mono)">${o.ticker}</span></td>
      <td><span class="badge ${o.side==='buy'?'b-teal':'b-red'}">${o.side}</span></td>
      <td>${o.qty}</td>
      <td style="font-family:var(--mono);font-weight:500">${fmt(o.limit_price)}${stuck?'<br><span class="badge b-amber" style="font-size:10px">outside today\u2019s band'+infoBubble('This price is outside the allowed range for today ('+fmt(b.lower)+' \u2013 '+fmt(b.upper)+', \u00b1'+b.pct+'% from the session open). It will not fill while that is true \u2014 cancel it and place a new one inside the range, or leave it in case the range moves.')+'</span>':''}</td>
      <td style="font-family:var(--mono)">${co?fmt(co.price):'—'}</td>
      <td style="color:var(--text2)">${o.ts||'—'}</td>
      <td><button class="btn btn-sm btn-danger" onclick="cancelLimitOrder('${o.id}')">Cancel</button></td>
    </tr>`;}).join('')}</tbody></table>`:'<div class="empty">No open limit orders</div>'}
  </div>
  ${closed.length?`<div class="card"><div class="section-title">Order history</div>
    <table><thead><tr><th>Ticker</th><th>Side</th><th>Qty</th><th>Limit</th><th>Fill price</th><th>Status</th><th>Placed</th></tr></thead>
    <tbody>${closed.map(o=>`<tr>
      <td><span class="badge b-gray" style="font-family:var(--mono)">${o.ticker}</span></td>
      <td><span class="badge ${o.side==='buy'?'b-teal':'b-red'}">${o.side}</span></td>
      <td>${o.qty}</td>
      <td style="font-family:var(--mono)">${fmt(o.limit_price)}</td>
      <td style="font-family:var(--mono)">${o.filled_price?fmt(o.filled_price):'—'}</td>
      <td><span class="badge ${o.status==='filled'?'b-green':'b-gray'}">${o.status}</span></td>
      <td style="color:var(--text2)">${o.ts||'—'}</td>
    </tr>`).join('')}</tbody></table></div>`:''}`;
}

// ═══════════════════════════════════════════════
// RENDER: TRADING HISTORY (per stock)
// ═══════════════════════════════════════════════
function renderExchangeStats(){
  const listed=groupByCompany(DB.companies.filter(c=>c.status==='listed'&&!isHiddenTestEntity(c.owner_id)));
  const students=DB.users.filter(u=>u.role==='student'&&u.status==='approved'&&!isHiddenTestEntity(u.id));
  const todayTrades=DB.trades.filter(t=>isTodayTs(t.ts)&&!isHiddenTestEntity(getCo(t.ticker)?.owner_id));
  const totalVol=todayTrades.reduce((s,t)=>s+t.price*t.qty,0);
  const totalMktCap=listed.filter(c=>!c.is_index_fund).reduce((s,c)=>s+c.price*c.shares,0);
  const movers=listed.map(c=>({ticker:c.ticker,name:c.name,chg:priceChg(c),price:c.price})).sort((a,b)=>Math.abs(b.chg)-Math.abs(a.chg));
  const gainers=[...movers].sort((a,b)=>b.chg-a.chg).filter(m=>m.chg>0);
  const losers=[...movers].sort((a,b)=>a.chg-b.chg).filter(m=>m.chg<0);
  const mostActive=[...listed].map(c=>({ticker:c.ticker,name:c.name,trades:todayTrades.filter(t=>t.ticker===c.ticker).length})).sort((a,b)=>b.trades-a.trades);
  const bigTrade=todayTrades.length?todayTrades.reduce((a,b)=>b.price*b.qty>a.price*a.qty?b:a):null;
  const ranked=students.map(u=>({name:u.name,nw:nwMark(u)})).sort(byNwThenName('nw'));
  const snapRanks=tieRanks(ranked.map(r=>r.nw));
  // Session recaps from minutes
  const recaps=(DB.minutes||[]).filter(m=>m.type==='official_notice'&&m.title.startsWith('Session recap'));
  return`<div class="grid4" style="margin-bottom:14px">
    <div class="mcard"><div class="mlabel">Total market cap</div><div class="mval" style="font-size:18px;font-family:var(--mono)">${fmt(totalMktCap)}</div></div>
    <div class="mcard"><div class="mlabel">Trades today</div><div class="mval" style="font-size:18px">${todayTrades.length}</div></div>
    <div class="mcard"><div class="mlabel">Volume today</div><div class="mval" style="font-size:18px;font-family:var(--mono)">${fmt(totalVol)}</div></div>
    <div class="mcard"><div class="mlabel">Listed stocks</div><div class="mval" style="font-size:18px">${listed.length}</div></div>
  </div>
  <div class="grid3" style="margin-bottom:14px">
    <div class="card" style="margin-bottom:0"><div class="section-title">📈 Top gainers</div>
      ${gainers.slice(0,3).map(m=>`<div style="display:flex;align-items:center;justify-content:space-between;padding:6px 0;border-bottom:1px solid var(--border)">
        <div><span class="badge b-gray copy-ticker" style="font-family:var(--mono)" onclick="copyTicker('${esc(m.ticker)}')">${esc(m.ticker)}</span> <span style="font-size:12px;color:var(--text2)">${esc(m.name)}</span></div>
        <span class="price-up" style="font-family:var(--mono)">+${m.chg.toFixed(1)}%</span>
      </div>`).join('')||'<div class="empty" style="padding:12px">No gainers yet</div>'}
    </div>
    <div class="card" style="margin-bottom:0"><div class="section-title">📉 Top losers</div>
      ${losers.slice(0,3).map(m=>`<div style="display:flex;align-items:center;justify-content:space-between;padding:6px 0;border-bottom:1px solid var(--border)">
        <div><span class="badge b-gray copy-ticker" style="font-family:var(--mono)" onclick="copyTicker('${esc(m.ticker)}')">${esc(m.ticker)}</span> <span style="font-size:12px;color:var(--text2)">${esc(m.name)}</span></div>
        <span class="price-down" style="font-family:var(--mono)">${m.chg.toFixed(1)}%</span>
      </div>`).join('')||'<div class="empty" style="padding:12px">No losers yet</div>'}
    </div>
    <div class="card" style="margin-bottom:0"><div class="section-title">🔥 Most active</div>
      ${mostActive.slice(0,3).map(m=>`<div style="display:flex;align-items:center;justify-content:space-between;padding:6px 0;border-bottom:1px solid var(--border)">
        <div><span class="badge b-gray copy-ticker" style="font-family:var(--mono)" onclick="copyTicker('${esc(m.ticker)}')">${esc(m.ticker)}</span> <span style="font-size:12px;color:var(--text2)">${esc(m.name)}</span></div>
        <span style="font-size:12px;color:var(--text2)">${m.trades} trades</span>
      </div>`).join('')||'<div class="empty" style="padding:12px">No trades yet today</div>'}
    </div>
  </div>
  <div class="grid2" style="margin-bottom:14px">
    <div class="card" style="margin-bottom:0"><div class="section-title">🏆 Leaderboard snapshot</div>
      ${ranked.slice(0,5).map((r,i)=>`<div class="lb-row" style="padding:8px 12px">
        <div class="lb-rank ${snapRanks[i]===1?'r-gold':snapRanks[i]===2?'r-silver':snapRanks[i]===3?'r-bronze':''}">#${snapRanks[i]}</div>
        <div class="lb-name" style="font-size:13px">${esc(r.name)}</div>
        <div class="lb-val" style="font-size:13px">${fmt(r.nw)}</div>
      </div>`).join('')||'<div class="empty" style="padding:12px">No students yet</div>'}
    </div>
    <div class="card" style="margin-bottom:0"><div class="section-title">💰 Biggest trade today</div>
      ${bigTrade?`<div style="padding:12px 0">
        <div style="font-size:22px;font-weight:500;font-family:var(--mono);margin-bottom:4px">${fmt(bigTrade.price*bigTrade.qty)}</div>
        <div style="font-size:13px;color:var(--text2)">${bigTrade.qty}×<span class="badge b-gray" style="font-family:var(--mono)">${bigTrade.ticker}</span> @ ${fmt(bigTrade.price)}</div>
        <div style="font-size:11px;color:var(--text3);margin-top:4px">${bigTrade.ts}</div>
      </div>`:'<div class="empty" style="padding:16px">No trades yet today</div>'}
    </div>
  </div>
  ${recaps.length?`<div class="card"><div class="section-title">📋 Session recaps</div>
    ${recaps.slice(0,3).map(r=>`<div style="padding:10px 0;border-bottom:1px solid var(--border)">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:4px">
        <strong style="font-size:13px">${esc(r.title)}</strong>
        <span style="font-size:11px;color:var(--text2)">${r.ts}</span>
      </div>
      <div style="font-size:12px;color:var(--text2);white-space:pre-line">${esc(r.body)}</div>
    </div>`).join('')}
  </div>`:''}`;
}
function exportStudentPDF(){
  const u=cu();if(!u)return;
  // DB.trades is newest-first already; reversing it made "last 50" the first 50.
  const myTrades=DB.trades.filter(t=>t.buyer_id===u.id||t.seller_id===u.id);
  const myHoldings=Object.entries(holdings(u)).map(([ticker,qty])=>{const co=getCo(ticker);return{ticker,qty,price:co?co.price:0,value:co?qty*co.price:0};}).filter(h=>h.qty>0);
  const myDivs=DB.dividends.filter(d=>(d.payouts||[]).some(p=>p.userId===u.id));
  const _nw=nw(u),_pv=pv(u),_spnl=sPnl(u),_divs=divRec(u);
  const win=window.open('','_blank');
  if(!win)return toast('Your browser blocked the report window — allow pop-ups for this site and try again');
  win.document.write(`<!DOCTYPE html><html><head><title>JEX Portfolio — ${esc(u.name)}</title>
  <style>body{font-family:system-ui,sans-serif;padding:32px;color:#1a2233;max-width:800px;margin:0 auto}
  h1{color:#f0a500;font-size:24px;margin-bottom:4px}
  h2{font-size:16px;margin:24px 0 8px;border-bottom:2px solid #f0a500;padding-bottom:4px}
  .grid{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-bottom:16px}
  .card{background:#f4f6fa;border-radius:8px;padding:12px}
  .label{font-size:11px;color:#4a5a72;margin-bottom:4px}
  .val{font-size:20px;font-weight:600}
  table{width:100%;border-collapse:collapse;font-size:13px;margin-bottom:16px}
  th{text-align:left;font-size:11px;color:#4a5a72;padding:6px 8px;border-bottom:2px solid #d1d9e6}
  td{padding:6px 8px;border-bottom:1px solid #eef1f7}
  .green{color:#0f6e56}.red{color:#cc2240}
  .mono{font-family:monospace}
  footer{margin-top:32px;font-size:11px;color:#8896a8;text-align:center}
  @media print{button{display:none}}</style></head><body>
  <h1>JEX — Portfolio Report</h1>
  <p style="color:#4a5a72;margin-bottom:24px">${esc(u.name)} &nbsp;|&nbsp; ${esc(u.email)} &nbsp;|&nbsp; Generated ${esc(fmtAZTime(new Date()))}</p>
  <h2>Summary</h2>
  <div class="grid">
    <div class="card"><div class="label">Cash</div><div class="val mono">${fmt(u.cash)}</div></div>
    <div class="card"><div class="label">Portfolio value</div><div class="val mono">${fmt(_pv)}</div></div>
    <div class="card"><div class="label">Short P&L</div><div class="val mono ${_spnl>=0?'green':'red'}">${fmt(_spnl)}</div></div>
    <div class="card"><div class="label">Net worth</div><div class="val mono">${fmt(_nw)}</div></div>
  </div>
  <div class="grid" style="grid-template-columns:repeat(3,1fr)">
    <div class="card"><div class="label">Dividends received</div><div class="val mono green">${fmt(_divs)}</div></div>
    <div class="card"><div class="label">Total trades</div><div class="val">${myTrades.length}</div></div>
    <div class="card"><div class="label">vs Starting cash</div><div class="val mono ${_nw-startFor(u)>=0?'green':'red'}">${_nw-startFor(u)>=0?'+':''}${fmt(_nw-startFor(u))}</div></div>
  </div>
  <h2>Holdings</h2>
  ${myHoldings.length?`<table><thead><tr><th>Ticker</th><th>Shares</th><th>Current price</th><th>Value</th></tr></thead><tbody>
  ${myHoldings.map(h=>`<tr><td class="mono">${h.ticker}</td><td>${h.qty}</td><td class="mono">${fmt(h.price)}</td><td class="mono">${fmt(h.value)}</td></tr>`).join('')}
  </tbody></table>`:'<p style="color:#8896a8">No current holdings</p>'}
  <h2>Recent trades (last 50)</h2>
  ${myTrades.length?`<table><thead><tr><th>Time</th><th>Ticker</th><th>Side</th><th>Qty</th><th>Price</th><th>Value</th></tr></thead><tbody>
  ${myTrades.slice(0,50).map(t=>`<tr><td>${t.ts}</td><td class="mono">${t.ticker}</td><td>${t.buyer_id===u.id?'bought':'sold'}</td><td>${t.qty}</td><td class="mono">${fmt(t.price)}</td><td class="mono">${fmt(t.qty*t.price)}</td></tr>`).join('')}
  </tbody></table>`:'<p style="color:#8896a8">No trades yet</p>'}
  <h2>Dividends received</h2>
  ${myDivs.length?`<table><thead><tr><th>Time</th><th>Company</th><th>Per share</th><th>Payout</th></tr></thead><tbody>
  ${myDivs.map(d=>{const p=(d.payouts||[]).find(x=>x.userId===u.id);return`<tr><td>${d.ts}</td><td>${esc(d.company_name)}</td><td class="mono">${fmt(d.per_share)}</td><td class="mono green">${p?fmt(p.payout):'—'}</td></tr>`;}).join('')}
  </tbody></table>`:'<p style="color:#8896a8">No dividends received</p>'}
  <footer>JEX — JTED Stock Exchange &nbsp;|&nbsp; This report was generated automatically</footer>
  <script>window.print();<\/script></body></html>`);
  win.document.close();
}
function renderNWChart(u){
  // Must go through nwSnapshots(): DB.nwHistory is loaded newest-first, so
  // an unsorted slice(-60) took the 60 OLDEST rows and plotted them
  // backwards in time, labelling a mid-history value as "Starting" and
  // hiding the most recent ~140 snapshots entirely.
  const history=nwSnapshots(u.id).slice(-60);
  if(history.length<2)return`<div class="card"><div class="empty">Not enough data yet. Net worth is recorded after each trade.<br><br>Make a few trades to start building your chart.</div></div>`;
  const current=nw(u);
  const first=history[0].nw;
  const change=Math.round((current-first)*100)/100;
  const pctChange=Math.round((change/first)*100*10)/10;
  return`<div class="card"><div class="section-title" style="display:flex;align-items:center;justify-content:space-between">
    Net worth over time
    <span class="${change>=0?'price-up':'price-down'}" style="font-size:13px">${change>=0?'+':''}${fmt(change)} (${pctChange>=0?'+':''}${pctChange}%)</span>
  </div>
  <div style="position:relative;height:220px"><canvas id="nw-chart"></canvas></div>
  <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:10px;margin-top:14px">
    <div class="mcard"><div class="mlabel">Starting</div><div class="mval" style="font-size:16px;font-family:var(--mono)">${fmt(first)}</div></div>
    <div class="mcard"><div class="mlabel">Current</div><div class="mval" style="font-size:16px;font-family:var(--mono);color:${current>=first?'var(--green)':'var(--red)'}">${fmt(current)}</div></div>
    <div class="mcard"><div class="mlabel">Peak</div><div class="mval" style="font-size:16px;font-family:var(--mono)">${fmt(Math.max(...history.map(h=>h.nw)))}</div></div>
  </div></div>`;
}
const TRADES_PER_PAGE=20;
function renderTradingHistory(){
  const u=cu();
  // Newest first, so page 1 is the trade you just made. DB.trades is already
  // in that order; the reverse() that used to be here turned page 1 into the
  // oldest trades of the term. It only looked right because your own trades
  // were being appended to the tail of a newest-first list, which put them
  // back at the front after the reverse -- two bugs cancelling, until you
  // reloaded and the server's correctly-ordered rows came back.
  const allMyTrades=DB.trades.filter(t=>t.buyer_id===u.id||t.seller_id===u.id);
  if(!allMyTrades.length)return`<div class="card"><div class="empty">No trades yet</div></div>`;
  const totalPages=Math.ceil(allMyTrades.length/TRADES_PER_PAGE)||1;
  if(UI.tradePage>=totalPages)UI.tradePage=totalPages-1;
  const pageTrades=allMyTrades.slice(UI.tradePage*TRADES_PER_PAGE,(UI.tradePage+1)*TRADES_PER_PAGE);
  const pagCtrl=totalPages>1?`<div style="display:flex;align-items:center;gap:8px;padding:10px 0 0;font-size:13px">
    <button class="btn btn-sm" onclick="UI.tradePage=Math.max(0,UI.tradePage-1);render()" ${UI.tradePage===0?'disabled':''}>← Prev</button>
    <span style="color:var(--text2);flex:1;text-align:center">Page ${UI.tradePage+1} of ${totalPages} · ${allMyTrades.length} total trades</span>
    <button class="btn btn-sm" onclick="UI.tradePage=Math.min(${totalPages-1},UI.tradePage+1);render()" ${UI.tradePage>=totalPages-1?'disabled':''}>Next →</button>
  </div>`:'';
  // Summary stats from ALL trades
  let totalBought=0,totalSpent=0,totalSold=0,totalReceived=0;
  allMyTrades.forEach(t=>{if(t.buyer_id===u.id){totalBought+=t.qty;totalSpent+=t.qty*t.price;}else{totalSold+=t.qty;totalReceived+=t.qty*t.price;}});
  return`<div class="card" style="margin-bottom:14px">
    <div class="grid4">
      <div class="mcard"><div class="mlabel">Total trades</div><div class="mval" style="font-size:18px">${allMyTrades.length}</div></div>
      <div class="mcard"><div class="mlabel">Shares bought</div><div class="mval" style="font-size:18px">${totalBought.toLocaleString()}</div></div>
      <div class="mcard"><div class="mlabel">Shares sold</div><div class="mval" style="font-size:18px">${totalSold.toLocaleString()}</div></div>
      <div class="mcard"><div class="mlabel">Net flow</div><div class="mval ${totalReceived-totalSpent>=0?'green':'red'}" style="font-size:16px;font-family:var(--mono)">${totalReceived-totalSpent>=0?'+':''}${fmt(totalReceived-totalSpent)}</div></div>
    </div>
  </div>
  <div class="card"><div class="section-title" style="display:flex;align-items:center;justify-content:space-between">
    Trade history <span style="font-size:12px;font-weight:400;color:var(--text2)">showing ${UI.tradePage*TRADES_PER_PAGE+1}–${Math.min((UI.tradePage+1)*TRADES_PER_PAGE,allMyTrades.length)} of ${allMyTrades.length}</span>
  </div>
  <table><thead><tr><th>Time</th><th>Ticker</th><th>Side</th><th>Qty</th><th>Price</th><th>Value</th><th>Type</th></tr></thead>
  <tbody>${pageTrades.map(t=>`<tr>
    <td style="color:var(--text2);white-space:nowrap">${t.ts}</td>
    <td><span class="badge b-gray copy-ticker" style="font-family:var(--mono)" onclick="copyTicker('${t.ticker}')" title="Click to copy">${t.ticker}</span></td>
    <td><span class="badge ${t.buyer_id===u.id?'b-teal':'b-red'}">${t.buyer_id===u.id?'bought':'sold'}</span></td>
    <td>${t.qty}</td>
    <td style="font-family:var(--mono)">${fmt(t.price)}</td>
    <td style="font-family:var(--mono)">${fmt(t.qty*t.price)}</td>
    <td><span class="badge b-gray">${t.type==='book_match'?'matched':t.type||'market'}</span></td>
  </tr>`).join('')}</tbody></table>
  ${pagCtrl}</div>`;
}

// ═══════════════════════════════════════════════
// RENDER: ACTIVITY LOG (Chairman only)
// ═══════════════════════════════════════════════
// ═══════════════════════════════════════════════
// SECRETARY FEATURES
// ═══════════════════════════════════════════════
function renderAdminOfficialNotices(){
  // postOfficialNotice() actually writes to jex_announcements (a styled
  // announcement), not jex_minutes -- this list used to filter jex_minutes
  // for type==='official_notice', which no writer ever set, so it always
  // rendered empty regardless of how many notices were posted.
  const notices=DB.announcements.filter(a=>a.title&&a.title.startsWith('📋 OFFICIAL NOTICE: '));
  const u=cu();
  return`<div class="card"><div class="section-title">Post an official notice</div>
    <div class="ibox ibox-blue">Official notices appear on the market page with a formal styling, distinct from regular announcements. Use for procedural communications like session schedules or deadlines.</div>
    <div class="frow"><label class="flabel">Notice title</label><input type="text" id="notice-title" placeholder="e.g. Notice of upcoming earnings deadline"></div>
    <div class="frow"><label class="flabel">Notice body</label><textarea id="notice-body" rows="5" placeholder="To all market participants:&#10;&#10;Please be advised that..."></textarea></div>
    <button class="btn btn-primary" onclick="busy(this,&quot;Posting…&quot;,()=>postOfficialNotice(get('notice-title')?.value,get('notice-body')?.value))">Post official notice</button>
  </div>
  ${notices.length?`<div class="card"><div class="section-title">Posted notices (${notices.length})</div>
    ${notices.map(a=>`<div style="padding:12px 0;border-bottom:1px solid var(--border)">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px">
        <div><span class="badge b-blue" style="margin-right:6px">Official notice</span><strong>${esc(a.title)}</strong></div>
        <div style="display:flex;align-items:center;gap:8px">
          <span style="font-size:11px;color:var(--text2)">${a.ts} — ${esc(a.author_name)}</span>
          <button class="btn btn-sm btn-danger" onclick="deleteAnnouncement('${a.id}')">Delete</button>
        </div>
      </div>
      <div style="font-size:13px;color:var(--text2);white-space:pre-line">${esc(a.body)}</div>
    </div>`).join('')}
  </div>`:''}`;
}
async function postMinutes(title,body){
  const u=cu();
  if(!title||title.trim().length<3)return toast('Enter a title');
  if(!body||body.trim().length<10)return toast('Enter meeting notes (at least 10 characters)');
  // Runs server-side (rpc_post_minutes), re-checking that the caller is
  // actually Secretary -- this had NO check at all before, client-side or
  // otherwise, and minutes show on the market page noticeboard to every user.
  let rec;
  try{rec=await sb.rpc('rpc_post_minutes',{p_title:title.trim(),p_body:body.trim()});}
  catch(e){return toast(rpcErrorMessage(e));}
  if(rec)DB.minutes.unshift(rec);   // see postSessionRecap: never store a null
  afterServerEvent();
  clearDraft('min-body');toast('Meeting minutes posted');render();
}
async function deleteMinutes(id){
  if(!confirm('Delete these minutes?'))return;
  // Runs server-side (rpc_admin_delete_minutes) -- this function had NO
  // check at all before, client-side or otherwise.
  try{await sb.rpc('rpc_admin_delete_minutes',{p_id:id});}
  catch(e){return toast(rpcErrorMessage(e));}
  DB.minutes=DB.minutes.filter(m=>m.id!==id);
  toast('Minutes deleted');render();
}
async function postOfficialNotice(title,body){
  // Official notice = styled announcement from Secretary
  if(!title||!body)return toast('Enter title and body');
  // Runs server-side (rpc_post_official_notice), re-checking that the
  // caller is actually Secretary -- this had NO check at all before,
  // client-side or otherwise, and it posts to the pinned top banner
  // every user sees on login.
  let rec;
  try{rec=await sb.rpc('rpc_post_official_notice',{p_title:title,p_body:body});}
  catch(e){return toast(rpcErrorMessage(e));}
  if(rec)upsertById(DB.announcements,rec,true);   // see postSessionRecap: never store a null
  clearDraft('notice-body');clearDraft('min-body');toast('Official notice posted');render();
}
function renderAdminMinutes(){
  const u=cu();
  return`<div class="card"><div class="section-title">Post meeting minutes</div>
    <div class="ibox ibox-blue">Minutes are visible to all students on the market page noticeboard.</div>
    <div class="frow"><label class="flabel">Title</label><input type="text" id="min-title" placeholder="e.g. Board meeting — March 21"></div>
    <div class="frow"><label class="flabel">Minutes</label><textarea id="min-body" rows="6" placeholder="Attendees: ...&#10;&#10;Agenda:&#10;1. ...&#10;&#10;Decisions made:&#10;..."></textarea></div>
    <div style="display:flex;gap:8px">
      <button class="btn btn-primary" onclick="busy(this,&quot;Posting…&quot;,()=>postMinutes(get('min-title')?.value,get('min-body')?.value))">Post minutes</button>
      <button class="btn" onclick="busy(this,&quot;Posting…&quot;,()=>postOfficialNotice(get('min-title')?.value,get('min-body')?.value))">Post as official notice</button>
    </div>
  </div>
  ${DB.minutes.length?`<div class="card"><div class="section-title">Posted minutes (${DB.minutes.length})</div>
    ${DB.minutes.map(m=>`<div style="padding:12px 0;border-bottom:1px solid var(--border)">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px">
        <strong>${esc(m.title)}</strong>
        <div style="display:flex;align-items:center;gap:8px">
          <span style="font-size:11px;color:var(--text2)">${m.ts} — ${esc(m.author_name)}</span>
          <button class="btn btn-sm btn-danger" onclick="deleteMinutes('${m.id}')">Delete</button>
        </div>
      </div>
      <div style="font-size:13px;color:var(--text2);white-space:pre-line">${esc(m.body)}</div>
    </div>`).join('')}
  </div>`:''}`;
}
function renderAdminShareholderRegistry(){
  const students=DB.users.filter(u=>u.role==='student'&&u.status==='approved');
  const listed=groupByCompany(DB.companies.filter(c=>c.status==='listed'));
  // Grouped order first, so a company's base stock and its classes are
  // adjacent columns -- this registry is read across, and a Class B sitting
  // six columns from its parent is the reason someone asks "wait, is that the
  // same company?". Any class with no listed row of its own still gets a
  // column, appended rather than dropped.
  const allTickers=[...new Set([...listed.map(c=>c.ticker),...DB.shareClasses.map(s=>s.ticker)])];
  return`<div class="card"><div class="section-title">Complete shareholder registry</div>
    <div class="ibox ibox-blue">All students, their holdings, and voting power across every listed company. Read-only.</div>
    <div style="overflow-x:auto"><table><thead><tr>
      <th>Student</th>
      ${allTickers.map(t=>`<th class="r">${esc(t)}</th>`).join('')}
      <th class="r">Total value</th><th class="r">Total votes</th>
    </tr></thead><tbody>
    ${students.map(u=>{
      const totalVal=allTickers.reduce((s,t)=>{const co=getCo(t);const q=(u.holdings&&u.holdings[t])||0;return s+(co?q*co.price:0);},0);
      const totalVotes=allTickers.reduce((s,t)=>{const meta=getClassMeta(t);const vps=meta?meta.votes_per_share:1;const q=(u.holdings&&u.holdings[t])||0;return s+q*vps;},0);
      const hasHoldings=allTickers.some(t=>(u.holdings&&u.holdings[t]||0)>0);
      if(!hasHoldings&&totalVal===0)return'';
      return`<tr>
        <td style="font-weight:500">${esc(u.name)}</td>
        ${allTickers.map(t=>`<td class="r" style="font-family:var(--mono)">${(u.holdings&&u.holdings[t])||0||'—'}</td>`).join('')}
        <td class="r" style="font-family:var(--mono);color:var(--green)">${fmt(totalVal)}</td>
        <td class="r" style="color:var(--amber)">${totalVotes||'—'}</td>
      </tr>`;
    }).join('')}
    </tbody></table></div>
  </div>`;
}
function renderAdminVoteOversight(){
  const open=DB.votes.filter(isVoteOpen);
  const closed=DB.votes.filter(v=>!isVoteOpen(v));
  function voteCard(v){
    const co=getCo(v.parent_ticker)||DB.companies.find(c=>c.ticker===v.parent_ticker);
    // Ballots carry choice 'A'/'B' and voting_power (see castVote); reading
    // option1/option2 and weight here showed every vote as 0 to 0.
    const r=getVoteResults(v.id);
    return`<div style="padding:12px;border:1px solid var(--border);border-radius:var(--radius);margin-bottom:8px">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px">
        <div><strong>${esc(v.question)}</strong> <span class="badge b-gray" style="font-family:var(--mono)">${v.parent_ticker}</span></div>
        <span class="badge ${isVoteOpen(v)?'b-green':'b-gray'}">${isVoteOpen(v)?'open':'closed'}</span>
      </div>
      <div style="font-size:12px;color:var(--text2);margin-bottom:8px">${esc(co?.name||v.parent_ticker)} · ${r.count} voters · ${v.ts}</div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;font-size:12px">
        <div style="background:var(--bg3);border-radius:4px;padding:6px 8px">${esc(v.option_a)}: <strong>${r.powerA}</strong> votes (${r.pctA}%)</div>
        <div style="background:var(--bg3);border-radius:4px;padding:6px 8px">${esc(v.option_b)}: <strong>${r.powerB}</strong> votes (${r.pctB}%)</div>
      </div>
    </div>`;
  }
  return`<div class="card"><div class="section-title">Open votes (${open.length})</div>
    ${open.length?open.map(voteCard).join(''):'<div class="empty">No open votes</div>'}
  </div>
  ${closed.length?`<div class="card"><div class="section-title">Closed votes (${closed.length})</div>
    ${closed.map(voteCard).join('')}
  </div>`:''}`;
}

// ═══════════════════════════════════════════════
// TREASURER FEATURES  
// ═══════════════════════════════════════════════
function renderTreasurerCashFlow(){
  // JXI buys are also 'exchange'-countered trades (minted, not sold by a
  // company) -- excluded here since this is specifically IPO/dilution
  // capital raised BY companies, not units minted for the index fund.
  const totalCapitalRaised=capitalRaisedFor(null);
  const totalDividendsPaid=DB.dividends.reduce((s,d)=>s+d.total,0);
  const totalBuybacks=DB.buybacks.reduce((s,b)=>s+b.total,0);
  const uniqueOwnerIds=[...new Set(DB.companies.filter(c=>c.status==='listed'&&!c.is_index_fund).map(c=>c.owner_id))];
  const totalCompanyCash=uniqueOwnerIds.reduce((s,oid)=>{const owner=getUser(oid);return s+(owner?owner.cash:0);},0);
  const totalStudentCash=DB.users.filter(u=>u.role==='student'&&u.status==='approved').reduce((s,u)=>s+u.cash,0);
  // Excludes JXI -- its "shares"/price don't represent real backing capital,
  // just outstanding fund units, and double-counting it against the very
  // companies it tracks would distort this stat.
  const totalMarketCap=DB.companies.filter(c=>c.status==='listed'&&!c.is_index_fund).reduce((s,c)=>s+c.price*c.shares,0);
  return`<div class="grid3" style="margin-bottom:14px">
    <div class="mcard"><div class="mlabel">💰 Total capital raised</div><div class="mval" style="font-family:var(--mono);color:var(--green)">${fmt(totalCapitalRaised)}</div><div style="font-size:11px;color:var(--text2);margin-top:4px">From IPO & dilution share sales</div></div>
    <div class="mcard"><div class="mlabel">💸 Total dividends paid</div><div class="mval" style="font-family:var(--mono);color:var(--red)">${fmt(totalDividendsPaid)}</div><div style="font-size:11px;color:var(--text2);margin-top:4px">Across ${DB.dividends.length} payments</div></div>
    <div class="mcard"><div class="mlabel">🔁 Total buybacks</div><div class="mval" style="font-family:var(--mono)">${fmt(totalBuybacks)}</div><div style="font-size:11px;color:var(--text2);margin-top:4px">Across ${DB.buybacks.length} buybacks</div></div>
  </div>
  <div class="grid3" style="margin-bottom:14px">
    <div class="mcard"><div class="mlabel">🏦 Total company cash</div><div class="mval" style="font-family:var(--mono)">${fmt(totalCompanyCash)}</div></div>
    <div class="mcard"><div class="mlabel">👤 Total student cash</div><div class="mval" style="font-family:var(--mono)">${fmt(totalStudentCash)}</div></div>
    <div class="mcard"><div class="mlabel">📈 Total market cap</div><div class="mval" style="font-family:var(--mono)">${fmt(totalMarketCap)}</div></div>
  </div>
  <div class="card"><div class="section-title">Exchange cash flows over time</div>
    <table><thead><tr><th>Time</th><th>Type</th><th>Company</th><th>Amount</th><th>Detail</th></tr></thead><tbody>
    ${[...DB.dividends.map(d=>({ts:d.ts,at:d.created_at||'',type:'Dividend',company:d.company_name,amount:-d.total,detail:fmt(d.per_share)+'/share to '+(d.payouts||[]).length+' holders'})),
       ...DB.buybacks.map(b=>({ts:b.ts,at:b.created_at||'',type:'Buyback',company:DB.companies.find(c=>c.ticker===b.ticker)?.name||b.ticker,amount:-b.total,detail:b.qty+' shares @ '+fmt(b.price)})),
    // Newest first by created_at: ts is a display string, and "Oct 9" sorted above "Oct 14".
    ].sort((a,b)=>a.at<b.at?1:a.at>b.at?-1:0).slice(0,50).map(r=>`<tr>
      <td style="color:var(--text2)">${r.ts}</td>
      <td><span class="badge b-gray">${r.type}</span></td>
      <td>${esc(r.company)}</td>
      <td class="r" style="font-family:var(--mono);color:var(--red)">${fmt(r.amount)}</td>
      <td style="font-size:12px;color:var(--text2)">${r.detail}</td>
    </tr>`).join('')}
    </tbody></table>
  </div>`;
}
function renderTreasurerDividendAudit(){
  return`<div class="card"><div class="section-title">Dividend audit — all payments</div>
    ${DB.dividends.length?`<table><thead><tr><th>Time</th><th>Company</th><th>Per share</th><th>Total paid</th><th>Recipients</th><th>Note</th></tr></thead><tbody>
    ${[...DB.dividends].reverse().map(d=>{
      const owner=DB.users.find(u=>u.id===DB.companies.find(c=>c.name===d.company_name)?.owner_id);
      return`<tr>
        <td style="color:var(--text2)">${d.ts}</td>
        <td style="font-weight:500">${esc(d.company_name)}</td>
        <td style="font-family:var(--mono)">${fmt(d.per_share)}</td>
        <td style="font-family:var(--mono);font-weight:500;color:var(--red)">${fmt(d.total)}</td>
        <td>${(d.payouts||[]).length} students</td>
        <td style="font-size:12px;color:var(--text2)">${esc(d.note)}</td>
      </tr>`;
    }).join('')}
    </tbody></table>`:'<div class="empty">No dividends paid yet</div>'}
  </div>`;
}
function renderTreasurerPriceLog(){
  return`<div class="card"><div class="section-title">Price adjustment log</div>
    <div class="ibox ibox-blue">All manual price adjustments made by administrators.</div>
    ${(DB.priceAdjustments||[]).length?`<table><thead><tr><th>Time</th><th>Ticker</th><th>Change</th><th>Old price</th><th>New price</th><th>Reason</th><th>By</th></tr></thead><tbody>
    ${DB.priceAdjustments.map(a=>`<tr>
      <td style="color:var(--text2)">${a.ts||''}</td>
      <td><span class="badge b-gray copy-ticker" style="font-family:var(--mono)" onclick="copyTicker('${a.ticker}')">${a.ticker}</span></td>
      <td class="${a.pct>=0?'price-up':'price-down'}" style="font-family:var(--mono)">${a.pct>=0?'+':''}${a.pct}%</td>
      <td style="font-family:var(--mono)">${fmt(a.old_price)}</td>
      <td style="font-family:var(--mono);font-weight:500">${fmt(a.new_price)}</td>
      <td style="font-size:12px;color:var(--text2)">${esc(a.reason||'—')}</td>
      <td style="font-size:12px;color:var(--text2)">${a.applied_by||'—'}</td>
    </tr>`).join('')}
    </tbody></table>`:'<div class="empty">No price adjustments yet</div>'}
  </div>`;
}
function renderTreasurerBudgetWarnings(){
  const threshold=DB.session.budget_warning_threshold||500;
  const divThreshold=DB.session.dividend_approval_threshold||1000;
  const seenOwners=new Set();
  const listed=DB.companies.filter(c=>c.status==='listed'&&!c.is_index_fund&&c.owner_id&&!seenOwners.has(c.owner_id)&&seenOwners.add(c.owner_id));
  const warnings=listed.map(co=>{const owner=getUser(co.owner_id);return{co,owner,cash:owner?owner.cash:0};}).filter(w=>w.cash<threshold).sort((a,b)=>a.cash-b.cash);
  const u=cu();
    const canEditThresholds=isChairman(u);
  const thresholdForm=canEditThresholds
    ?'<div class="grid2"><div class="frow"><label class="flabel">Low cash warning threshold ($)</label><div class="row" style="align-items:flex-end"><input type="number" id="bw-threshold" value="'+threshold+'" min="0" step="100" style="flex:1"><button class="btn btn-primary btn-sm" onclick="saveBudgetThreshold()">Save</button></div></div><div class="frow"><label class="flabel">Dividend approval required above ($)</label><div class="row" style="align-items:flex-end"><input type="number" id="div-threshold" value="'+divThreshold+'" min="0" step="100" style="flex:1"><button class="btn btn-primary btn-sm" onclick="saveDivThreshold()">Save</button></div></div></div>'
    :'<div class="ibox ibox-blue">Low cash warning: <strong>'+fmt(threshold)+'</strong> · Dividend approval above: <strong>'+fmt(divThreshold)+'</strong><br><span style="font-size:11px;color:var(--text3)">Thresholds set by Chairman / President in Admin → Session</span></div>';
  return`<div class="card"><div class="section-title">Budget warning settings</div>
    ${thresholdForm} </div>
  <div class="card"><div class="section-title">Low cash warnings ${warnings.length?`<span class="badge b-red">${warnings.length}</span>`:''}</div>
    ${warnings.length?`<div class="ibox ibox-amber">These companies have less than ${fmt(threshold)} in cash. Consider alerting the Chairman.</div>
    ${warnings.map(w=>`<div class="app-row">
      <div class="app-info">
        <div class="app-name">${esc(w.co.name)} <span class="badge b-gray" style="font-family:var(--mono)">${esc(w.co.ticker)}</span></div>
        <div class="app-meta">Cash: <strong style="color:var(--red);font-family:var(--mono)">${fmt(w.cash)}</strong> · Price: ${fmt(w.co.price)} · Market cap: ${fmt(w.co.price*w.co.shares)}</div>
      </div>
      <button class="btn btn-sm btn-warning" onclick="flagForm('${w.co.owner_id}','company')">🚩 Flag</button>
    </div>`).join('')}`:'<div class="empty" style="color:var(--green)">✓ All companies are above the warning threshold</div>'}
  </div>
  <div class="card"><div class="section-title">Pending dividend approvals ${DB.divApprovals.filter(d=>d.status==='pending').length?`<span class="badge b-amber">${DB.divApprovals.filter(d=>d.status==='pending').length}</span>`:''}</div>
    <div class="ibox ibox-blue">Dividends above ${fmt(divThreshold)} require Treasurer approval before they execute.</div>
    ${DB.divApprovals.filter(d=>d.status==='pending').length?DB.divApprovals.filter(d=>d.status==='pending').map(d=>`<div class="app-row">
      <div class="app-info">
        <div class="app-name">${esc(d.company_name)} <span class="badge b-gray" style="font-family:var(--mono)">${d.ticker}</span></div>
        <div class="app-meta">${fmt(d.per_share)}/share · Total: <strong style="font-family:var(--mono)">${fmt(d.total)}</strong> · Requested by ${esc(d.requested_by_name)} · ${d.ts}</div>
        ${d.note?`<div class="app-meta">${esc(d.note)}</div>`:''}
      </div>
      <div class="btn-row">
        <button class="btn btn-success btn-sm" onclick="busy(this,&quot;Working…&quot;,()=>reviewDivApproval('${d.id}',true))">Approve</button>
        <button class="btn btn-danger btn-sm" onclick="busy(this,&quot;Working…&quot;,()=>reviewDivApproval('${d.id}',false))">Reject</button>
      </div>
    </div>`).join(''):'<div class="empty">No pending dividend approvals</div>'}
  </div>`;
}

// Who WROTE an entry, as distinct from who it is about. Entries are written by
// whichever browser does or notices the thing, and the server now records that
// account from the login (logged_by) and hashes it into the chain. Shown only
// when it differs from the subject -- "Elijah withdrew $5,000" written by
// Kyle's browser says so; a student's own deposit does not repeat their name.
// Entries from before the server recorded it have no writer and show nothing.
// 'server' is the exchange itself (sql/server_events_batch1.sql): the function
// that did the thing wrote the entry, so there is no browser to name.
function activityWriterName(a){
  if(!a||!a.logged_by)return'';
  if(a.logged_by==='server')return'JEX';
  const w=getUser(a.logged_by);
  return w?w.name:a.logged_by;
}
function activityWriterNote(a){
  if(!a||!a.logged_by||a.logged_by===a.user_id||a.logged_by==='server')return'';
  return `<div style="font-size:11px;color:var(--text3);margin-top:2px">written by ${esc(activityWriterName(a))}</div>`;
}
function renderActivityLog(){
  const f=UI.activityFilter||{};
  const typeIcon={trade:'↔',ipo:'🏢',dividend:'💰',news:'📰',announcement:'📢',limit_fill:'⚡',balance_adj:'💵',session:'🕐',registration:'✓',limit_order:'📋',flag:'🚩',cofound:'👥',founder_alloc:'🎁',class_app:'📄',class_approved:'📄',class_convert:'🔁'};
  const typeBadge={trade:'b-gray',ipo:'b-green',dividend:'b-teal',news:'b-amber',announcement:'b-blue',limit_fill:'b-purple',balance_adj:'b-coral',session:'b-gray',registration:'b-blue',limit_order:'b-gray'};
  const types=[...new Set(DB.activity.map(a=>a.type))].sort();
  const filtered=DB.activity.filter(a=>{
    if(f.type&&a.type!==f.type)return false;
    if(f.ticker&&!(a.description||'').toLowerCase().includes(f.ticker.toLowerCase())&&(a.ticker||'').toLowerCase()!==f.ticker.toLowerCase())return false;
    if(f.user&&!(a.user_name||'').toLowerCase().includes(f.user.toLowerCase())&&!(a.description||'').toLowerCase().includes(f.user.toLowerCase()))return false;
    return true;
  });
  return`<div class="card"><div class="section-title" style="display:flex;align-items:center;justify-content:space-between">Activity log <div style="display:flex;align-items:center;gap:8px"><span style="font-size:12px;font-weight:400;color:var(--text2)">${filtered.length} of ${DB.activity.length} events</span><button class="btn btn-sm" onclick="exportTableCSV('activity')">📥 CSV</button></div></div>
    <div style="display:grid;grid-template-columns:1fr 1fr 1fr auto;gap:8px;margin-bottom:12px;align-items:end">
      <div><label class="flabel">Filter by type</label>
        <select value="${esc(f.type||'')}" onchange="UI.activityFilter=UI.activityFilter||{};UI.activityFilter.type=this.value;render()">
          <option value="" ${!f.type?'selected':''}>All types</option>
          ${types.map(t=>`<option value="${esc(t)}" ${f.type===t?'selected':''}>${esc(t)}</option>`).join('')}
        </select>
      </div>
      <div><label class="flabel">Filter by ticker</label>
        <input type="text" placeholder="e.g. BWV" value="${esc(f.ticker||'')}" oninput="UI.activityFilter=UI.activityFilter||{};UI.activityFilter.ticker=this.value;clearTimeout(window._actFilterTimer);window._actFilterTimer=setTimeout(render,300)">
      </div>
      <div><label class="flabel">Filter by user</label>
        <input type="text" placeholder="Name..." value="${esc(f.user||'')}" oninput="UI.activityFilter=UI.activityFilter||{};UI.activityFilter.user=this.value;clearTimeout(window._actFilterTimer);window._actFilterTimer=setTimeout(render,300)">
      </div>
      <div><button class="btn btn-sm" onclick="UI.activityFilter={type:'',ticker:'',user:''};render()">Clear filters</button></div>
    </div>
    ${filtered.length?`<table><thead><tr><th>Time</th><th>Type</th><th>Description</th><th>Amount</th><th title="Audit hash">🔒</th></tr></thead>
    <tbody>${filtered.slice(0,100).map(a=>`<tr>
      <td style="color:var(--text2);white-space:nowrap">${esc(a.ts||'')}</td>
      <td><span class="badge ${typeBadge[a.type]||'b-gray'}">${typeIcon[a.type]||''} ${esc(a.type)}</span></td>
      <td style="font-size:12px">${esc(a.description)}${activityWriterNote(a)}</td>
      <td style="font-family:var(--mono);font-size:12px">${a.amount!=null?(a.amount>=0?'+':'')+fmt(a.amount):''}</td>
      <td title="${esc(a.entry_hash||'no hash')}" style="font-size:9px;color:var(--text3);font-family:var(--mono)">${a.entry_hash?a.entry_hash.slice(-4):'—'}</td>
    </tr>`).join('')}</tbody></table>`:'<div class="empty">No matching activity</div>'}
  </div>`;
}

// ═══════════════════════════════════════════════
// RENDER: ADMIN ANNOUNCEMENTS TAB
// ═══════════════════════════════════════════════
function renderAdminAnnouncements(){
  return`<div class="card"><div class="section-title">Post an announcement</div>
    <div class="ibox ibox-blue">Announcements appear as a banner at the top of the exchange for all users. The most recent one is shown pinned.</div>
    <div class="frow"><label class="flabel">Title</label><input type="text" id="ann-title" placeholder="e.g. Trading closes at 2pm today" maxlength="100"></div>
    <div class="frow"><label class="flabel">Body (optional)</label><textarea id="ann-body" rows="2" placeholder="Additional detail..."></textarea></div>
    <div class="frow"><label class="flabel">Urgency level</label>
      <select id="ann-level">
        <option value="info">Info (blue)</option>
        <option value="warning">Warning (amber)</option>
        <option value="urgent">Urgent (red)</option>
      </select>
    </div>
    <button class="btn btn-primary" onclick="postAnnouncement(get('ann-title')?.value,get('ann-body')?.value,get('ann-level')?.value)">Post announcement</button>
  </div>
  ${DB.announcements.length?`<div class="card"><div class="section-title">All announcements</div>
    ${DB.announcements.map(a=>{
      const lvlColor=a.level==='urgent'?'b-red':a.level==='warning'?'b-amber':'b-blue';
      return`<div class="app-row"><div class="app-info">
        <div class="app-name">${esc(a.title)} <span class="badge ${lvlColor}">${a.level}</span></div>
        ${a.body?`<div class="app-meta">${esc(a.body||"")}</div>`:''}
        <div class="app-meta">${esc(a.author_name)||''} · ${a.ts||''}</div>
      </div><button class="btn btn-sm btn-danger" onclick="deleteAnnouncement('${a.id}')">Delete</button></div>`;
    }).join('')}</div>`:''}`;
}

// ═══════════════════════════════════════════════
// RENDER: PDF REPORT
// ═══════════════════════════════════════════════
function generatePDFReport(){
  // Hidden test accounts and their companies out, and only listed companies
  // under "Listed Companies" -- the same set as the Balances tab, its CSV and
  // the session recap. This report ranked test accounts among the students,
  // so its #1 and every rank below could disagree with the CSV beside it, and
  // it counted pending, rejected and delisted companies as listed.
  const listedCos=DB.companies.filter(c=>c.status==='listed'&&!isHiddenTestEntity(c.owner_id));
  const hiddenTicker=t=>isHiddenTestEntity(getCo(t)?.owner_id);
  const shownTrades=DB.trades.filter(t=>!hiddenTicker(t.ticker));
  const shownDivs=DB.dividends.filter(d=>!hiddenTicker(d.ticker));
  const shownNews=DB.news.filter(n=>!hiddenTicker(n.ticker));
  const students=DB.users.filter(u=>u.role==='student'&&u.status==='approved'&&!isHiddenTestEntity(u.id)).map(u=>({...u,_nw:nwMark(u),_divs:divRec(u)})).sort(byNwThenName('_nw'));
  const pdfRanks=tieRanks(students.map(u=>u._nw));
  const totalTrades=shownTrades.length;
  // The newest 200 FIRST, then put in time order for the page. Reversing
  // before slicing took the OLDEST 200 -- an instructor exporting this
  // mid-term got the first 200 trades of the year and nothing since.
  // DB.trades is newest-first (order=created_at.desc at boot, id.desc on the
  // poll), which is what makes the order of these two operations matter.
  const recentTrades=shownTrades.slice(0,200).reverse();
  const totalDivsPaid=shownDivs.reduce((s,d)=>s+d.total,0);
  const w=window.open('','_blank');
  if(!w)return toast('Your browser blocked the report window — allow pop-ups for this site and try again');
  w.document.write(`<!DOCTYPE html><html><head><title>JEX Exchange Report</title>
  <style>
    body{font-family:Arial,sans-serif;font-size:12px;color:#111;max-width:900px;margin:0 auto;padding:20px}
    h1{font-size:22px;margin-bottom:4px}h2{font-size:16px;margin:20px 0 8px;border-bottom:2px solid #f0a500;padding-bottom:4px;color:#0a0e1a}
    h3{font-size:13px;margin:14px 0 6px}
    table{width:100%;border-collapse:collapse;margin-bottom:16px;font-size:11px}
    th{background:#0a0e1a;color:white;padding:5px 8px;text-align:left;font-weight:600}
    td{padding:5px 8px;border-bottom:1px solid #e0e0e0}
    tr:nth-child(even)td{background:#f8f8f8}
    .meta{font-size:11px;color:#666;margin-bottom:20px}
    .stat-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-bottom:20px}
    .stat{background:#f5f5f5;border-radius:6px;padding:12px;text-align:center}
    .stat-num{font-size:20px;font-weight:bold;color:#0a0e1a}
    .stat-label{font-size:10px;color:#666;margin-top:2px}
    .up{color:#0F6E56}.dn{color:#c0392b}
    .badge{display:inline-block;padding:1px 6px;border-radius:3px;font-size:10px;font-weight:600}
    .badge-gold{background:#fff3cd;color:#856404}
    @media print{body{max-width:100%}}
  </style></head><body>
  <h1>JEX — JTED Stock Exchange</h1>
  <div class="meta">Report generated ${esc(fmtAZTime(new Date()))} · Arizona time</div>
  <div class="stat-grid">
    <div class="stat"><div class="stat-num">${students.length}</div><div class="stat-label">Students</div></div>
    <div class="stat"><div class="stat-num">${listedCos.length}</div><div class="stat-label">Listed companies</div></div>
    <div class="stat"><div class="stat-num">${totalTrades}</div><div class="stat-label">Total trades</div></div>
    <div class="stat"><div class="stat-num">$${totalDivsPaid.toFixed(0)}</div><div class="stat-label">Dividends paid</div></div>
  </div>
  <h2>Leaderboard</h2>
  <table><thead><tr><th>Rank</th><th>Student</th><th>Cash</th><th>Portfolio</th><th>Dividends</th><th>Net worth</th><th>vs Start</th></tr></thead><tbody>
  ${students.map((u,i)=>{const vs=u._nw-startFor(u);return`<tr><td>${pdfRanks[i]===1?'<span class="badge badge-gold">🥇 #1</span>':'#'+pdfRanks[i]}</td><td><strong>${esc(u.name)}</strong></td><td>$${u.cash.toFixed(2)}</td><td>$${pvMark(u).toFixed(2)}</td><td>$${u._divs.toFixed(2)}</td><td><strong class="${vs>=0?'up':'dn'}">$${u._nw.toFixed(2)}</strong></td><td class="${vs>=0?'up':'dn'}">${vs>=0?'+':''}$${vs.toFixed(2)}</td></tr>`;}).join('')}
  </tbody></table>
  <h2>Listed Companies</h2>
  <table><thead><tr><th>Company</th><th>Ticker</th><th>Price</th><th>Change</th><th>Shares</th><th>Avail.</th><th>Market cap</th></tr></thead><tbody>
  ${listedCos.map(c=>{const chg=priceChg(c);return`<tr><td><strong>${esc(c.name)}</strong></td><td>${esc(c.ticker)}</td><td>$${c.price.toFixed(2)}</td><td class="${chg>=0?'up':'dn'}">${chg>=0?'+':''}${chg.toFixed(2)}%</td><td>${c.shares.toLocaleString()}</td><td>${c.shares_avail.toLocaleString()}</td><td>$${(c.price*c.shares).toFixed(2)}</td></tr>`;}).join('')}
  </tbody></table>
  <h2>All Trades (${shownTrades.length})</h2>
  <table><thead><tr><th>Time</th><th>Ticker</th><th>Price</th><th>Qty</th><th>Type</th><th>Buyer</th><th>Seller</th></tr></thead><tbody>
  ${recentTrades.map(t=>`<tr><td>${t.ts}</td><td>${esc(t.ticker)}</td><td>$${t.price.toFixed(2)}</td><td>${t.qty}</td><td>${t.type||'market'}</td><td>${['exchange','short'].includes(t.buyer_id)?'JEX':esc(getUser(t.buyer_id)?.name||'?')}</td><td>${['exchange','cover'].includes(t.seller_id)?'JEX':esc(getUser(t.seller_id)?.name||'?')}</td></tr>`).join('')}
  ${shownTrades.length>200?`<tr><td colspan="7" style="text-align:center;color:#666">Showing the most recent 200 of ${shownTrades.length} trades</td></tr>`:''}
  </tbody></table>
  <h2>Dividends Paid (${shownDivs.length})</h2>
  <table><thead><tr><th>Time</th><th>Company</th><th>Per share</th><th>Total</th><th>Recipients</th><th>Note</th></tr></thead><tbody>
  ${shownDivs.map(d=>`<tr><td>${d.ts}</td><td>${esc(d.company_name)} (${d.ticker})</td><td>$${d.per_share.toFixed(2)}</td><td class="up">$${d.total.toFixed(2)}</td><td>${(d.payouts||[]).length}</td><td>${esc(d.note||'')}</td></tr>`).join('')}
  </tbody></table>
  <h2>Company News (${shownNews.length})</h2>
  <table><thead><tr><th>Time</th><th>Company</th><th>Headline</th><th>Body</th></tr></thead><tbody>
  ${shownNews.map(n=>`<tr><td>${n.ts}</td><td>${esc(n.company_name)} (${esc(n.ticker)})</td><td><strong>${esc(n.headline)}</strong></td><td>${esc(n.body||'—')}</td></tr>`).join('')}
  </tbody></table>
  <div style="margin-top:30px;text-align:center;color:#999;font-size:10px">JEX — JTED Stock Exchange · Generated ${esc(fmtAZTime(new Date()))}</div>
  </body></html>`);
  w.document.close();
  setTimeout(()=>w.print(),500);
}

// ═══════════════════════════════════════════════
// MAIN RENDER
// ═══════════════════════════════════════════════
function getPageContent(){
  const u=cu();
  // A page built around an account you do not have is not reachable by URL
  // either. An officer opening portfolio.html or mystock.html got a trading
  // screen for an account with no holdings and no company. Deliberately
  // narrow: shortcuts and the phone bar reach a few pages the top nav does
  // not list (Orders for a company, Leaderboard for an officer), and those
  // work fine.
  const allowed=t=>t==='portfolio'||t==='orders'?!isAdmin(u)
    :t==='mystock'?u.role==='company'
    :true; // admin is not here: renderAdmin says "Admin access required" itself
  if(u&&!allowed(UI.navTab))UI.navTab=isAdmin(u)?'admin':u.role==='company'?'mystock':'market';
  const t=UI.navTab;
  if(t==='market'){
    if(UI.companyPage)return renderCompanyPage(UI.companyPage);
    return`<div id="market-content">${renderMarket()}</div>`;
  }
  if(t==='news')return u.role==='company'?renderNewsPage():renderNewsFeed();
  if(t==='portfolio')return renderPortfolio();
  if(t==='leaderboard')return renderLeaderboard();
  if(t==='orders')return renderStudentOrders();
  if(t==='notifications')return renderNotifications();
  if(t==='exchange')return renderExchangeStats();
  if(t==='trades')return renderTrades(isAdmin(u));
  if(t==='mystock')return renderMyStock();
  if(t==='funds')return renderFundsPage();
  if(t==='admin')return renderAdmin();
  if(t==='settings')return renderSettings();
  return '';
}
function render(){
  // Before anything reads a price. An index row's stored price is a cache of a
  // derived value that only index trades refresh, so without this the card,
  // the market table and the portfolio can each quote a different number for
  // the same instrument.
  syncIndexRows();
  // Carry typed input across a repaint the user did not ask for.
  if(_bgRender)_formSnapshot=snapshotFormState();
  // Only background repaints, and only when explicitly enabled -- this used
  // to key off a setTimeout id that is never cleared after firing, so once
  // realtime had ticked ONCE it logged on every render from any source and
  // made routine repaints look like realtime storms.
  if(_bgRender&&window.JEX_RT_DEBUG)console.log('JEX Realtime: background render (navTab='+UI.navTab+')');
  destroyCharts();
  const app=document.getElementById('app');
  if(!UI.userId){
    // See _oauthReturnActive above -- keep the connecting splash up instead
    // of flashing the login screen while a just-completed Google sign-in is
    // still being resolved into a session.
    if(_oauthReturnActive){app.innerHTML=renderLoadingSplash();return;}
    app.innerHTML=renderLogin()+renderLegalFooter();return;
  }
  const u=cu();if(!u){UI.userId=null;app.innerHTML=renderLogin()+renderLegalFooter();return;}
  const _cu=cu();
  const _isMobileStudent=_cu&&(_cu.role==='student'||_cu.role==='company')&&window.innerWidth<=640;
  const _unread=myUnreadCount();
  const _bnav=_isMobileStudent?`<div class="mobile-bottom-nav">
    <a class="mbn-btn ${UI.navTab==='market'?'active':''}" href="${pageHref('market')}"><span class="mbn-icon">📈</span>Market</a>
    <a class="mbn-btn ${UI.navTab==='exchange'?'active':''}" href="${pageHref('exchange')}"><span class="mbn-icon">🏛</span>Exchange</a>
    <a class="mbn-btn ${UI.navTab==='portfolio'?'active':''}" href="${pageHref('portfolio')}"><span class="mbn-icon">💼</span>Portfolio</a>
    <a class="mbn-btn ${UI.navTab==='orders'?'active':''}" href="${pageHref('orders')}"><span class="mbn-icon">📋</span>Orders</a>
    <a class="mbn-btn ${UI.navTab==='notifications'?'active':''}" href="${pageHref('notifications')}"><span class="mbn-icon">🔔</span><span>${_unread?'<span style="color:var(--red)">'+_unread+'</span>':'Alerts'}</span></a>
  </div>`:'';
  app.innerHTML=`${renderTopbar()}${renderBanner()}${renderNav()}<div class="content${_isMobileStudent?' content-bnav':''}">${getPageContent()}${renderLegalFooter()}</div>${_bnav}${renderShortcutHelp()}`;
  if(DB.session.ends_at&&DB.session.status==='open'&&!sessionTimer)sessionTimer=setInterval(tickTimer,500);
  setTimeout(()=>{
    if(UI.navTab==='mystock'&&UI.companyTab==='stock'){
      const co=DB.companies.find(c=>c.owner_id===UI.userId);
      if(co){
        getCompanyTickers(co.ticker).forEach(ticker=>{
          const stock=getCo(ticker);
          if(stock){destroyChart('co-chart-'+ticker);buildChart('co-chart-'+ticker,stock);}
        });
      }
    }
    if(UI.navTab==='market'&&!UI.companyPage)buildJxiChart('jxi-chart');
    if(UI.navTab==='portfolio'&&UI.portfolioTab==='nwchart'){
      setTimeout(()=>{
        const u=cu();if(!u)return;
        const history=nwSnapshots(u.id).slice(-60); // same ordering fix as renderNWChart
        if(history.length<2)return;
        const canvas=document.getElementById('nw-chart');if(!canvas||!window.Chart)return;
        if(charts['nw-chart'])try{charts['nw-chart'].destroy();}catch(e){}
        const prices=history.map(h=>h.nw);
        const isUp=prices[prices.length-1]>=prices[0];
        charts['nw-chart']=new Chart(canvas,{type:'line',data:{labels:history.map(h=>h.ts||''),datasets:[{data:prices,borderColor:isUp?'#00c896':'#ff4d6a',borderWidth:2,pointRadius:2,pointBackgroundColor:isUp?'#00c896':'#ff4d6a',fill:true,backgroundColor:isUp?'rgba(0,200,150,0.08)':'rgba(255,77,106,0.08)',tension:0.3}]},
          options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{display:false},tooltip:{callbacks:{label:ctx=>fmt(ctx.parsed.y)}}},
            scales:{x:{grid:{color:'rgba(255,255,255,0.05)'},ticks:{color:'#4a5568',font:{size:10},maxTicksLimit:8,autoSkip:true}},y:{grid:{color:'rgba(255,255,255,0.05)'},ticks:{color:'#4a5568',font:{size:11},callback:v=>fmt(v)},beginAtZero:false}}}});
      },80);
    }
    if(UI.navTab==='market'&&UI.companyPage){
      const allT=getCompanyTickers(UI.companyPage);
      allT.forEach(t=>{const co=getCo(t);if(co){destroyChart('cp-chart-'+t);buildChart('cp-chart-'+t,co);}});
    }
  },60);
  // Order matters: put the user's in-flight typing back first, then let
  // restoreDrafts() fill only whatever is still genuinely empty.
  // Kept a moment longer for forms that are drawn after this, by a fetch
  // (the dividend form): their fields did not exist yet to be restored.
  _lastFormSnapshot=_formSnapshot;
  if(_formSnapshot){restoreFormState(_formSnapshot);_formSnapshot=null;}
  restoreDrafts();
  // The previews were just drawn for each box's DEFAULT quantity. Re-price
  // them for whatever the boxes hold now, typed values included.
  refreshQtyPreviews();
}
function setTab(t){UI.navTab=t;UI.panelTicker=null;destroyCharts();render();}
// ── Keyboard shortcuts: the list, and the card that shows it ──
//
// Kept as data rather than scattered through the handler so the help card and
// the handler cannot drift apart -- a shortcut that exists but is undocumented
// is nearly as useless as one that does not exist, and JEX already had four of
// those before this card.
//
// Nothing here trades. Every entry navigates, switches a panel, or focuses an
// input. tests/test_shortcuts.js enforces that against the handler itself: a
// keypress must never move money, because on a shared Chromebook that is a
// stray elbow away.
const SHORTCUTS=[
  {keys:'M',      what:'Market'},
  {keys:'E',      what:'Exchange'},
  {keys:'P',      what:'Portfolio'},
  {keys:'F',      what:'Funds'},
  {keys:'L',      what:'Leaderboard'},
  {keys:'O',      what:'Orders  (Overview, on a company page)'},
  {keys:'T',      what:'Trades'},
  {keys:'N',      what:'Notifications'},
  {keys:'/',      what:'Search the market'},
  {keys:'B',      what:'Buy panel  (on a company page)'},
  {keys:'S',      what:'Sell panel  (on a company page)'},
  {keys:'\u21E7S',    what:'Short panel  \u2014 Shift and S'},
  {keys:'C',      what:'Cover panel  (only when you have a short open)'},
  {keys:'1-9',    what:'Jump to a tab \u2014 works on Admin, your company, Portfolio and any company page'},
  {keys:'Esc',    what:'Close this card, or the open company'},
  {keys:'?',      what:'Show this list'}
];
function renderShortcutHelp(){
  if(!UI.showShortcuts)return'';
  return`<div onclick="UI.showShortcuts=false;render()"
      style="position:fixed;inset:0;background:rgba(0,0,0,.55);z-index:9000;display:flex;align-items:center;justify-content:center;padding:20px">
    <div onclick="event.stopPropagation()" class="card" style="max-width:420px;width:100%;max-height:80vh;overflow:auto">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:12px">
        <div class="section-title" style="margin:0">Keyboard shortcuts</div>
        <button class="btn btn-sm" onclick="UI.showShortcuts=false;render()">close</button>
      </div>
      <table><tbody>${SHORTCUTS.map(s=>`<tr>
        <td style="width:70px"><span class="badge b-gray" style="font-family:var(--mono)">${esc(s.keys)}</span></td>
        <td style="font-size:13px">${esc(s.what)}</td></tr>`).join('')}</tbody></table>
      <div class="ibox ibox-blue" style="margin-top:12px;font-size:12px">
        Shortcuts are ignored while you are typing in a box, so they never
        interrupt a quantity or a password. None of them place an order —
        buying and selling always needs the button.
        <br><br>
        The tab keys also refresh — press the one you are already on to pull
        the latest prices without leaving the page.
      </div>
    </div>
  </div>`;
}

// ═══════════════════════════════════════════════
// BOOT
// ═══════════════════════════════════════════════
function renderLoadingSplash(){
  return `<div style="display:flex;align-items:center;justify-content:center;height:100vh;flex-direction:column;gap:16px">
    <div style="font-family:var(--mono);font-size:28px;font-weight:700"><span style="color:var(--amber)">JEX</span></div>
    <div style="font-size:13px;color:var(--text2)">Connecting to exchange...</div>
    <div style="width:200px;height:3px;background:var(--bg3);border-radius:2px;overflow:hidden">
      <div style="height:100%;background:var(--blue);border-radius:2px;animation:progress 1.5s ease-in-out infinite"></div>
    </div>
  </div>`;
}
async function boot(){
  if(!isConfigured()){document.getElementById('app').innerHTML=renderConfig();return;}
  // Show loading splash immediately
  // Restore theme before rendering
  try{if(localStorage.getItem('jex-theme')==='light')document.body.classList.add('light-mode');}catch(e){}
  document.getElementById('app').innerHTML=renderLoadingSplash();
  // Set the routed page immediately, before any data loads -- otherwise every
  // render() inside loadAll() (Phase 1, then Phase 2) still targets the
  // 'market' default and briefly flashes the market page before flipping to
  // the real one once data arrives and this was applied too late. The
  // destination is unambiguous from the URL alone (window.__JEX_PAGE__, set
  // inline by each page's own shell before app.js loads), so it doesn't need
  // to wait on the user's role the way the root page's landing-tab redirect
  // below does.
  if(typeof window!=='undefined'&&window.__JEX_PAGE__&&PAGE_ROUTES.has(window.__JEX_PAGE__))UI.navTab=window.__JEX_PAGE__;
  try{
    // Restore session before loadAll so first render() in phase 1 shows correct nav
    const savedId=localStorage.getItem(SESSION_KEY);
    if(savedId){
      UI.userId=savedId; // will be validated after users load
    }
    // Each individual sb.* request already times out on its own (see
    // fetchWithTimeout, 20s), but loadAll() makes dozens of them across
    // several sequential batches -- if the underlying connection is bad
    // enough that several of those each hit their own timeout in turn, the
    // individually-reasonable 20s ceilings can still stack into a minute or
    // more with the user just staring at the "Connecting..." splash the
    // entire time (every render() call during this stretch shows the same
    // splash regardless of which phase is actually running -- see render()
    // -- so there's no way to tell it's making any progress at all). This
    // outer race guarantees SOME visible outcome -- success or the
    // Connection Failed screen's Retry button -- within a bounded total
    // time, however badly the underlying requests are behaving.
    await Promise.race([
      (async()=>{await loadAll();await checkGoogleSession();})(),
      new Promise((_,reject)=>setTimeout(()=>reject(new Error('Loading timed out — check your connection and try again')),30000)),
    ]);
    // Validate saved session after load
    if(UI.userId){
      const u=DB.users.find(u=>u.id===UI.userId);
      if(u){
        // Self email/notification_email is already merged in by loadAll()
        // itself (it knows UI.userId by the time it runs, since it's set
        // above before loadAll() is called) -- see rpc_get_own_contact_info.
        // Every routed page (including index.html, whose identity is
        // 'market') already had its destination fixed above, before
        // loadAll(), from the URL alone -- that always wins, market page
        // included: a chairman opening index.html directly lands on market,
        // not their admin dashboard. The role-based landing tab below is only
        // a fallback for the case where no page identity exists at all (e.g.
        // window.__JEX_PAGE__ missing/unrecognized).
        if(!(typeof window!=='undefined'&&window.__JEX_PAGE__&&PAGE_ROUTES.has(window.__JEX_PAGE__))){
          UI.navTab=isAdmin(u)?'admin':u?.role==='company'?'mystock':'market';
          if(isAdmin(u))UI.adminTab='dashboard';
        }
        // loadAll() already rendered twice (Phase 1, then Phase 2 once its
        // data arrived) against the navTab set before loadAll() -- fine in
        // the normal case, but a stale render's own delayed chart-drawing
        // setTimeout (buildJxiChart, etc.) re-checks UI.navTab when it fires
        // and silently no-ops once it no longer matches -- leaving a
        // permanently blank chart canvas sitting in DOM nobody redraws. One
        // more render() here with the final, settled navTab makes the DOM
        // match reality and gives every chart's own timer a stable navTab to
        // fire against.
        render();
        subscribeRealtime();
        // Deep link: index.html?ticker=ACME (the market page) opens straight
        // to that company's page -- the one concrete "share a link" capability
        // the multi-page conversion was for. Unknown/invalid tickers are
        // ignored quietly rather than erroring.
        if(UI.navTab==='market'&&typeof location!=='undefined'){
          const deepTicker=new URLSearchParams(location.search).get('ticker');
          if(deepTicker&&getCo(deepTicker.toUpperCase()))openCompanyPage(deepTicker.toUpperCase());
        }
      } else {
        UI.userId=null; // session invalid
      }
    }
    // Backstop: every path out of the auth block must leave SOMETHING on
    // screen. Only the signed-in branch above rendered -- a falsy UI.userId,
    // or a saved id with no matching user, fell out of boot() having painted
    // nothing since the splash, so the app hung on "Connecting to
    // exchange..." with a fully successful boot behind it. Rendering when
    // already signed in is a cheap no-op repaint; not rendering at all is
    // the bug.
    if(!UI.userId||!DB.users.find(x=>x.id===UI.userId)){
      console.log('JEX boot: no signed-in user resolved — showing login');
      render();
    }
  }catch(err){
    document.getElementById('app').innerHTML=`<div class="config-page"><div class="config-card"><div style="font-family:var(--mono);font-size:20px;font-weight:600;margin-bottom:12px;color:var(--red)">Connection failed</div><div class="ibox ibox-red" style="margin-bottom:16px">Could not connect to Supabase.<br><br><strong>Error:</strong> ${esc(err.message)}</div><div style="font-size:13px;color:var(--text2);margin-bottom:12px">Check that your Supabase URL and anon key are correct.</div><button class="btn btn-primary" onclick="boot()">Retry</button></div></div>`;
  }
}
boot();
