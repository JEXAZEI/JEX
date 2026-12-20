// Email change waits for Supabase (sql/email_sync_on_confirm.sql).
//
// Sign-in uses jex_users.email. changeEmailSupa used to write the new address
// there at once, while Supabase -- with "Confirm email" on -- kept the old one
// until a link was clicked, so the student could not sign in at all in
// between. Now a trigger on auth.users copies the address once Supabase has
// really switched, and the browser no longer writes it.
const fs=require('fs'),path=require('path');
const src=fs.readFileSync(path.join(__dirname,'..','app.js'),'utf8');
let fails=0;
const check=(l,c,e)=>{if(c)console.log('PASS: '+l);else{fails++;console.log('FAIL: '+l+(e?' -- '+e:''));}};

function grabFn(name){
  const m=new RegExp('^(?:async )?function '+name+'\\(','m').exec(src);
  if(!m)throw new Error('not found: '+name);
  let i=src.indexOf('{',m.index),d=0;
  for(;i<src.length;i++){ if(src[i]==='{')d++; else if(src[i]==='}'){d--;if(!d)return src.slice(m.index,i+1);} }
  throw new Error('unterminated: '+name);
}

let toasts=[],calls=[],authCalls=0,mode={};
const ME={id:'u1',email:'old@x.com'};
global.window={location:{origin:'https://jex',pathname:'/'}};
global.toast=m=>{toasts.push(String(m));};
global.render=()=>{};
global.norm=s=>(s||'').trim().toLowerCase();
global.rpcErrorMessage=e=>String(e&&e.message||e);
global.cu=()=>ME;
global.UI={userId:'u1',pendingEmail:null};
global.DB={users:[ME]};
global.supaAuth={auth:{updateUser:async({email})=>{authCalls++;
  return {data:{user:{email:mode.immediate?email:'old@x.com',new_email:mode.immediate?null:email}},error:null};}}};
global.sb={rpc:async(fn,p)=>{calls.push(fn);
  if(fn==='rpc_email_available'){
    if(mode.oldServer)throw new Error('PGRST202 Could not find the function public.rpc_email_available');
    return !mode.taken;
  }
  return {email:p&&p.p_new_email};
}};
global.safeRpc=async(fn)=>fn==='rpc_get_own_contact_info'?{email:mode.serverEmail,notification_email:null}:null;
eval(grabFn('changeEmailSupa'));
eval(grabFn('refreshOwnEmail'));

const reset=m=>{mode=m;toasts=[];calls=[];authCalls=0;ME.email='old@x.com';UI.pendingEmail=null;};

(async()=>{
  reset({taken:true});
  await changeEmailSupa('u1','Taken@x.com');
  check('a taken address is refused before Supabase is asked', authCalls===0, String(authCalls));
  check('...and says why', /already in use/.test(toasts.join()), JSON.stringify(toasts));

  reset({immediate:true});
  await changeEmailSupa('u1','new@x.com');
  check('confirmation off: the new email shows at once', ME.email==='new@x.com', ME.email);
  check('...without the browser writing jex_users itself', !calls.includes('rpc_change_email_supa'), JSON.stringify(calls));

  reset({});
  await changeEmailSupa('u1','new@x.com');
  check('confirmation on: the sign-in email is NOT changed yet', ME.email==='old@x.com', ME.email);
  check('...the browser does not write jex_users', !calls.includes('rpc_change_email_supa'), JSON.stringify(calls));
  check('...the address is shown as waiting', UI.pendingEmail==='new@x.com', String(UI.pendingEmail));
  check('...and the student is told to keep using the old one',
        /confirmation link/.test(toasts[0]||'') && /old@x\.com/.test(toasts[0]||''), JSON.stringify(toasts));

  mode.serverEmail='new@x.com';
  await refreshOwnEmail();
  check('after the click, the confirmed address appears', ME.email==='new@x.com', ME.email);
  check('...and the waiting note goes away', UI.pendingEmail===null, String(UI.pendingEmail));

  reset({oldServer:true});
  await changeEmailSupa('u1','new@x.com');
  check('a server without the migration keeps the old path', calls.includes('rpc_change_email_supa') && ME.email==='new@x.com', JSON.stringify(calls));

  reset({});
  await changeEmailSupa('u1','OLD@x.com');
  check('the current address is not "changed" to itself', authCalls===0, String(authCalls));

  check('USER_UPDATED refreshes the address', /event==='USER_UPDATED'\|\|/.test(src) && /\)\)\)refreshOwnEmail\(\)/.test(src));
  // Round six: a link confirmed in another tab, or in the mail app, must not
  // leave the "waiting for you to confirm" note up in this one.
  check('a confirmation in another tab refreshes a waiting address', /UI\.pendingEmail&&\(event==='SIGNED_IN'\|\|event==='TOKEN_REFRESHED'\)/.test(src));
  check('coming back to the tab refreshes a waiting address', /visibilityState==='visible'\)\{[^}]*if\(UI\.pendingEmail\)refreshOwnEmail\(\)/.test(src));
  check('the email placeholder is escaped', !/placeholder="\$\{u\.email\}"/.test(src));
  check('signing out forgets a waiting address', /UI\.userId=null;UI\.pendingEmail=null;/.test(src));

  const sql=fs.readFileSync(path.join(__dirname,'..','sql','email_sync_on_confirm.sql'),'utf8');
  check('the trigger never raises', /exception when others then/.test(sql));
  check('the early write is closed', /revoke execute on function public\.rpc_change_email_supa/.test(sql));

  console.log(fails?('\n'+fails+' FAILURE(S)'):('\nAll email sync checks passed.'));
  process.exit(fails?1:0);
})();
