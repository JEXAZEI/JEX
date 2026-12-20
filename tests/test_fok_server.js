// Fill-or-kill settled by the server (sql/fok_all_or_nothing.sql).
//
// The browser used to do FOK itself: place the order as an ordinary open
// order, match it one pair at a time (each match committed on its own), then
// cancel what was left. 30 shares of buyers and a FOK sell of 50 sold 30 and
// cancelled 20 -- a partial fill. With the migration, rpc_place_limit_order
// settles a FOK in one transaction and answers 'killed' (nothing saved,
// nothing traded) or 'filled' (with every fill it made).
//
// These checks cover the browser half: it must reflect the server's answer,
// never run its own loop or cancel on top of it, and still work against a
// server that has not had the migration (no status in the answer).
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

let toasts=[],settled=0,matchesApplied=[],poolApplied=[],answer=null;
global.document={getElementById:id=>id==='limit-order-type-sell'?{value:'fok'}:null};
global.toast=m=>{toasts.push(String(m));};
global.render=()=>{};
global.fmt=n=>'$'+Number(n).toFixed(2);
global.checkRateLimit=()=>true;
global.holdings=u=>u.holdings||{};
global.getCo=t=>({ticker:t,is_index_fund:false,price:9,shares:1000,shares_avail:500});
global.afterServerEvent=()=>{};
global.settleLimitOrder=async()=>{settled++;return 0;};
global.applyLimitMatchResult=m=>{matchesApplied.push(m);};
global.applyLimitPoolFillResult=(id,p)=>{poolApplied.push({id,p});};
global.rpcErrorMessage=e=>String(e&&e.message||e);
const USER={id:'u1',cash:0,holdings:{ACME:100}};
global.cu=()=>USER;
global.sb={rpc:async()=>answer};
var _stateEpoch=0;eval(grabFn('upsertById'));
eval(grabFn('wholeQty'));
eval(grabFn('placeLimitOrder'));

const reset=a=>{answer=a;toasts=[];settled=0;matchesApplied=[];poolApplied=[];global.DB={limitOrders:[],session:{}};};

(async()=>{
  // ── killed: nothing traded ──
  reset({status:'killed',reason:'not_enough_liquidity',qty:50,available:30});
  await placeLimitOrder('ACME','sell','50','10');
  check('a killed FOK runs no matching loop of its own', settled===0, String(settled));
  check('...leaves nothing on the local book', DB.limitOrders.length===0, JSON.stringify(DB.limitOrders));
  check('...and says how much was available and that nothing traded',
        toasts.length===1 && /only 30 of 50/.test(toasts[0]) && /nothing was traded/.test(toasts[0]),
        JSON.stringify(toasts));

  // ── filled from the book, in two pieces ──
  const order={id:'f1',ticker:'ACME',side:'sell',qty:50,limit_price:10,status:'filled',order_type:'fok'};
  reset({status:'filled',order,matches:[{fill_qty:20,ask_order_id:'f1'},{fill_qty:30,ask_order_id:'f1'}],pool:null});
  await placeLimitOrder('ACME','sell','50','10');
  check('a filled FOK applies every fill the server made', matchesApplied.length===2, String(matchesApplied.length));
  check('...runs no loop of its own', settled===0, String(settled));
  check('...records the order as filled, whole',
        DB.limitOrders.length===1 && DB.limitOrders[0].status==='filled' && DB.limitOrders[0].qty===50,
        JSON.stringify(DB.limitOrders));
  check('...and says so once', toasts.length===1 && /fully filled/.test(toasts[0]), JSON.stringify(toasts));

  // ── filled partly from the pool ──
  reset({status:'filled',order,matches:[{fill_qty:30,ask_order_id:'f1'}],pool:{filled:true,ticker:'ACME'}});
  await placeLimitOrder('ACME','sell','50','10');
  check('a pool remainder is applied against this order',
        poolApplied.length===1 && poolApplied[0].id==='f1', JSON.stringify(poolApplied));

  // ── a server without the migration ──
  reset({order:{id:'o1',ticker:'ACME',side:'sell',qty:50,status:'open'},status:'open'});
  await placeLimitOrder('ACME','sell','50','10');
  check('an old server still gets the old settle-and-cancel path', settled===1, String(settled));

  // ── server half is in the repo ──
  const sql=fs.readFileSync(path.join(__dirname,'..','sql','fok_all_or_nothing.sql'),'utf8');
  check('the migration rolls back a short fill', /raise exception 'jex_fok_short'/.test(sql) && /exception when raise_exception/.test(sql));
  check('the migration refuses FOK outside the session', /only work while the market is open/.test(sql));
  check('the helper is not callable by students', /revoke all on function public\.jex_fok_place/.test(sql));

  console.log(fails?('\n'+fails+' FAILURE(S)'):('\nAll server fill-or-kill checks passed.'));
  process.exit(fails?1:0);
})();
