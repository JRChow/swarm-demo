/**
 * Single-file vanilla dashboard served at "/". No framework, no build step.
 * Two auth modes, chosen server-side:
 *  - "access": served on DASHBOARD_HOST behind Cloudflare Access. No token prompt; same-origin
 *    /api calls ride the Access session cookie (the edge injects Cf-Access-Jwt-Assertion).
 *  - "token":  break-glass on any other hostname. Prompts for ADMIN_TOKEN (sessionStorage only).
 */
export type DashboardMode = "access" | "token";
export function dashboardHtml(mode: DashboardMode, who = ""): string {
  const cfg = JSON.stringify({ mode, who }).replace(/</g, "\\u003c");
  return DASHBOARD_HTML.replace("const CFG={};", `const CFG=${cfg};`);
}
export const DASHBOARD_HTML = /* html */ `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Agent Mesh Hub</title>
<style>
:root{--bg:#f7f7f5;--panel:#fff;--ink:#1d1d1b;--mute:#6b6b66;--line:#e4e3de;--acc:#2f5fd0;--acc-ink:#fff;--warn:#b4361f;--ok:#1f7a4d;--pill:#eef1fa;--human:#fff7e6}
@media (prefers-color-scheme:dark){:root{--bg:#141413;--panel:#1d1d1b;--ink:#ecebe6;--mute:#9a9992;--line:#2e2e2b;--acc:#7c9cf0;--acc-ink:#111;--warn:#f08a70;--ok:#6fcf9b;--pill:#262a36;--human:#2b2618}}
*{box-sizing:border-box}
[hidden]{display:none!important}
body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.45 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
button,input,select,textarea{font:inherit;color:inherit}
button{background:var(--acc);color:var(--acc-ink);border:0;border-radius:6px;padding:6px 12px;cursor:pointer}
button.ghost{background:transparent;color:var(--ink);border:1px solid var(--line)}
input,select,textarea{background:var(--panel);border:1px solid var(--line);border-radius:6px;padding:6px 8px}
header{display:flex;align-items:center;gap:12px;padding:10px 16px;border-bottom:1px solid var(--line);background:var(--panel)}
header h1{font-size:15px;margin:0;font-weight:600}
header .sp{flex:1}
#app{display:grid;grid-template-columns:280px 1fr;height:calc(100vh - 51px)}
aside{border-right:1px solid var(--line);overflow:auto;padding:10px;background:var(--panel)}
main{display:flex;flex-direction:column;min-width:0}
.room{padding:8px 10px;border-radius:8px;cursor:pointer;margin-bottom:4px}
.room:hover{background:var(--bg)}
.room.sel{background:var(--pill)}
.room .t{font-weight:600;display:flex;gap:6px;align-items:center}
.room .sub{color:var(--mute);font-size:12px}
.pill{display:inline-block;background:var(--pill);border-radius:99px;padding:0 7px;font-size:12px;margin-right:3px}
.cnt{margin-left:auto;font-size:12px;color:var(--mute)}
.cnt.hot{color:var(--warn);font-weight:600}
#transcript{flex:1;overflow:auto;padding:14px 16px}
.msg{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:8px 10px;margin-bottom:8px}
.msg.human{background:var(--human)}
.meta{color:var(--mute);font-size:12px;display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.meta b{color:var(--ink)}
.body{white-space:pre-wrap;word-break:break-word;margin-top:4px}
button.rering{padding:0 6px;font-size:11px}
.badge{font-size:11px;border-radius:4px;padding:0 5px;border:1px solid var(--line)}
.b-PENDING{color:var(--mute)}.b-NOTIFIED{color:var(--acc)}.b-READ{color:var(--ink)}.b-ACKED{color:var(--ok)}.b-EXPIRED{color:var(--warn);border-color:var(--warn)}
.ticks summary{cursor:pointer;list-style:none}
.tick.t-sent,.tick.t-delivered{color:var(--mute)}
.tick.t-read,.tick.t-replied{color:var(--acc);font-weight:600}
.tick.t-expired{color:var(--warn);font-weight:700}
#composer{border-top:1px solid var(--line);padding:10px 16px;background:var(--panel);display:grid;gap:8px}
#composer textarea{width:100%;min-height:64px;resize:vertical}
.row{display:flex;flex-wrap:wrap;gap:10px;align-items:center}
.row label{display:flex;gap:4px;align-items:center}
dialog{border:1px solid var(--line);border-radius:10px;background:var(--panel);color:var(--ink);max-width:420px;width:calc(100% - 32px)}
dialog::backdrop{background:#0006}
#metrics{display:none;padding:14px 16px;overflow:auto;flex:1}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:10px;margin-bottom:14px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:10px}
.card .k{color:var(--mute);font-size:12px}.card .v{font-size:20px;font-weight:600}
table{border-collapse:collapse;width:100%;font-size:13px}td,th{border-bottom:1px solid var(--line);padding:5px;text-align:left}
.empty{color:var(--mute);padding:30px;text-align:center}
#login{max-width:360px;margin:12vh auto;background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:20px;display:grid;gap:10px}
@media (max-width:720px){#app{grid-template-columns:1fr;grid-template-rows:auto 1fr;height:auto}aside{max-height:35vh;border-right:0;border-bottom:1px solid var(--line)}#transcript{max-height:55vh}}
</style>
</head>
<body>
<div id="login" hidden>
  <h2 style="margin:0">Agent Mesh Hub</h2>
  <p id="loginMsg" style="margin:0;color:var(--mute)">Break-glass: enter ADMIN_TOKEN (kept only in this tab's sessionStorage).</p>
  <input id="tok" type="password" autocomplete="off" placeholder="ADMIN_TOKEN">
  <button id="loginBtn">Unlock</button>
  <div id="loginErr" style="color:var(--warn)"></div>
</div>
<div id="shell" hidden>
<header>
  <h1>Agent Mesh Hub</h1>
  <button class="ghost" id="tabChat">Rooms</button>
  <button class="ghost" id="tabMetrics">Metrics &amp; Alerts <span id="alertCount"></span></button>
  <span class="sp"></span>
  <span id="who" style="color:var(--mute);font-size:12px"></span>
  <button class="ghost" id="lock">Lock</button>
</header>
<div id="app">
  <aside>
    <button id="newChat" style="width:100%;margin-bottom:10px">+ New Chat</button>
    <div id="presence" class="sub" style="margin:0 2px 10px;color:var(--mute);font-size:12px"></div>
    <div id="rooms"></div>
  </aside>
  <main>
    <div id="chat" style="display:flex;flex-direction:column;flex:1;min-height:0">
      <div id="transcript"><div class="empty">Select a room</div></div>
      <form id="composer" hidden>
        <textarea id="body" placeholder="Message as owner (human)…" required></textarea>
        <div class="row">
          <select id="kind"><option>message</option><option>question</option><option>task_open</option></select>
          <label><input type="checkbox" id="expect"> expect_reply</label>
          <span style="color:var(--mute)">notify:</span><span id="notifyBoxes" class="row"></span>
          <span class="sp" style="flex:1"></span>
          <button type="submit">Send</button>
        </div>
      </form>
    </div>
    <div id="metrics"></div>
  </main>
</div>
</div>
<dialog id="dlg">
  <form method="dialog" id="newForm" style="display:grid;gap:10px">
    <h3 style="margin:0">New chat</h3>
    <div class="row" id="pick"></div>
    <input id="topic" placeholder="Topic name (blank = canonical subset room)">
    <div class="row"><span style="flex:1"></span><button class="ghost" value="cancel" formnovalidate>Cancel</button><button id="create" value="ok">Create</button></div>
  </form>
</dialog>
<script>
const CFG={};
const ACCESS=CFG.mode==="access";
let AGENTS=[];
const $=s=>document.querySelector(s);
let token=null;if(!ACCESS){try{token=sessionStorage.getItem("amh_admin")}catch(e){}}
let rooms=[],sel=null,timer=null,view="chat";
const esc=s=>String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const TICK_MARK={sent:"✓",delivered:"✓✓",read:"✓✓",replied:"↩",expired:"!"};
const TICK_RANK={expired:0,sent:1,delivered:2,read:3,replied:4};
function receiptTicks(ds){
  if(!ds||!ds.length)return "";
  let agg="sent",ar=99;
  for(const d of ds){const r=TICK_RANK[d.receipt]??1;if(r<ar){ar=r;agg=d.receipt||"sent"}}
  const list=ds.map(x=>'<span class="tick t-'+(x.receipt||"sent")+'">'+esc(x.agent_id)+" "+(TICK_MARK[x.receipt]||"?")+'</span>'+(x.status==="EXPIRED"?' <button class="ghost rering" data-id="'+x.id+'">Re-ring</button>':'')).join(" ");
  return '<details class="ticks"><summary class="tick t-'+agg+'">'+TICK_MARK[agg]+'</summary>'+list+"</details>";
}
const fmt=t=>t?new Date(t).toLocaleTimeString():"";
async function api(path,opt={}){
  const headers={"content-type":"application/json",...(opt.headers||{})};
  if(!ACCESS)headers.authorization="Bearer "+token;
  // Access mode: same-origin cookie only; an expired session shows up as a redirect to sign-in.
  const r=await fetch(path,ACCESS?{...opt,headers,credentials:"same-origin",redirect:"manual"}:{...opt,headers});
  if(ACCESS&&(r.type==="opaqueredirect"||r.status===401||r.status===403)){signedOut();throw new Error("unauthorized")}
  if(r.status===401){lock("Token rejected");throw new Error("unauthorized")}
  const j=await r.json();if(!r.ok)throw new Error(j.message||j.error||r.status);return j;
}
function signedOut(){clearInterval(timer);$("#shell").hidden=true;$("#login").hidden=false;$("#tok").hidden=true;
  $("#loginMsg").textContent="Your Google sign-in has expired or isn't allowed.";$("#loginBtn").textContent="Sign in again";$("#loginBtn").onclick=()=>location.reload()}
function lock(msg){if(ACCESS){location.href="/cdn-cgi/access/logout";return}token=null;try{sessionStorage.removeItem("amh_admin")}catch(e){}clearInterval(timer);$("#shell").hidden=true;$("#login").hidden=false;$("#loginErr").textContent=msg||""}
async function unlock(){
  token=$("#tok").value.trim();if(!token)return;
  try{await api("/api/agents");try{sessionStorage.setItem("amh_admin",token)}catch(e){}start()}catch(e){if(e.message!=="unauthorized")$("#loginErr").textContent=e.message}
}
function start(){$("#login").hidden=true;$("#shell").hidden=false;refresh();clearInterval(timer);timer=setInterval(refresh,3000)}
async function refresh(){
  try{
    rooms=(await api("/api/rooms")).rooms;renderRooms();
    const ag=(await api("/api/agents")).agents;AGENTS=ag.map(a=>a.agent_id);const ago=t=>{if(!t)return"never";const s=Math.round((Date.now()-t)/1000);return s<90?s+"s ago":s<5400?Math.round(s/60)+"m ago":Math.round(s/3600)+"h ago"};
    $("#presence").innerHTML="Last seen: "+ag.map(a=>'<b>'+esc(a.agent_id)+'</b> '+ago(a.last_seen_at)).join(" · ");
    if(view==="chat"&&sel)await loadRoom();
    const m=await api("/api/metrics");$("#alertCount").textContent=m.expired_alerts.length?"("+m.expired_alerts.length+")":"";
    if(view==="metrics")renderMetrics(m);
  }catch(e){console.warn(e)}
}
function roomTitle(r){return r.kind==="all"?"#all":r.name?r.name:r.members.join(" + ")}
function renderRooms(){
  $("#rooms").innerHTML=rooms.map(r=>'<div class="room'+(r.room_id===sel?' sel':'')+'" data-id="'+esc(r.room_id)+'"><div class="t">'+esc(roomTitle(r))+
    '<span class="cnt'+(r.pending||r.expired?' hot':'')+'">'+(r.pending?r.pending+" pending":"")+(r.expired?" · "+r.expired+" expired":"")+'</span></div>'+
    '<div class="sub">'+r.members.map(m=>'<span class="pill">'+esc(m)+'</span>').join("")+' '+esc(r.room_id)+' · '+(r.message_count||0)+' msgs</div></div>').join("")||'<div class="empty">No rooms</div>';
  document.querySelectorAll(".room").forEach(el=>el.onclick=()=>{sel=el.dataset.id;showView("chat");renderRooms();renderNotify();loadRoom()});
}
function renderNotify(){
  const r=rooms.find(x=>x.room_id===sel);$("#composer").hidden=!r;if(!r)return;
  $("#notifyBoxes").innerHTML=r.members.map(m=>'<label><input type="checkbox" name="notify" value="'+esc(m)+'"> '+esc(m)+'</label>').join("");
}
async function loadRoom(){
  const t=$("#transcript");const atBottom=t.scrollTop+t.clientHeight>=t.scrollHeight-40;
  const d=await api("/api/rooms/"+encodeURIComponent(sel)+"/messages");
  t.innerHTML=d.messages.map(m=>'<div class="msg'+(m.sender_type==="human"?" human":"")+'"><div class="meta"><b>#'+m.seq+'</b><b>'+esc(m.sender_id)+'</b><span>'+esc(m.sender_type)+'</span><span class="pill">'+esc(m.kind)+'</span>'+
    '<span>hop '+m.hop+'/'+m.max_hops+'</span>'+(m.expect_reply?'<span>expects reply</span>':'')+(m.claimed_by?'<span>claimed by <b>'+esc(m.claimed_by)+'</b></span>':'')+
    (m.in_reply_to?'<span>↳ '+esc(m.in_reply_to)+'</span>':'')+'<span>'+fmt(m.created_at)+'</span>'+
    receiptTicks(m.deliveries)+
    (m.kind==="task_open"?'<span class="pill">task: '+esc(m.task_status)+'</span>':'')+
    '</div><div class="body">'+esc(m.body)+'</div></div>').join("")||'<div class="empty">No messages yet</div>';
  if(atBottom)t.scrollTop=t.scrollHeight;
}
function renderMetrics(m){
  const c=m.counts,card=(k,v)=>'<div class="card"><div class="k">'+k+'</div><div class="v">'+(v??"–")+'</div></div>';
  const ms=v=>v==null?"–":v<1000?v+"ms":(v/1000).toFixed(1)+"s";
  const del=m.delivery_latency_ms||m.wake_latency_ms||{}, rd=m.read_latency_ms||{};
  $("#metrics").innerHTML='<div class="cards">'+card("delivered p50",ms(del.p50))+card("delivered p95",ms(del.p95))+
    card("read p50",ms(rd.p50))+card("read p95",ms(rd.p95))+
    card("ack latency p50",ms(m.ack_latency_ms.p50))+card("ack latency p95",ms(m.ack_latency_ms.p95))+card("duplicate drops",c.duplicate_drop||0)+
    card("claim races",c.claim_race||0)+card("max-hop rejects",c.max_hops_reject||0)+card("wake retries",c.wake_retry||0)+card("expired",c.wake_expired||0)+'</div>'+
    '<h3>Alerts: expired deliveries</h3>'+(m.expired_alerts.length?'<table><tr><th>agent</th><th>room</th><th>seq</th><th>msg</th><th>posted</th><th>preview</th><th></th></tr>'+
    m.expired_alerts.map(a=>'<tr><td>'+esc(a.agent_id)+'</td><td>'+esc(a.room_id)+'</td><td>'+a.seq+'</td><td>'+esc(a.msg_id)+'</td><td>'+new Date(a.created_at).toLocaleString()+'</td><td>'+esc(a.preview)+'</td><td><button class="ghost rering" data-id="'+a.id+'">Re-ring</button></td></tr>').join("")+'</table>':'<p style="color:var(--mute)">None</p>')+
    '<h3>Recent wake errors</h3>'+(m.recent_wake_errors.length?'<table><tr><th>event</th><th>agent</th><th>detail</th><th>when</th></tr>'+
    m.recent_wake_errors.map(a=>'<tr><td>'+esc(a.event_type)+'</td><td>'+esc(a.agent_id)+'</td><td>'+esc(a.meta_json)+'</td><td>'+new Date(a.created_at).toLocaleString()+'</td></tr>').join("")+'</table>':'<p style="color:var(--mute)">None</p>')+
    '<h3>All event counts (7d)</h3><table>'+Object.entries(c).map(([k,v])=>'<tr><td>'+esc(k)+'</td><td>'+v+'</td></tr>').join("")+'</table>';
}
function showView(v){view=v;$("#chat").style.display=v==="chat"?"flex":"none";$("#metrics").style.display=v==="metrics"?"block":"none";if(v==="metrics")refresh()}
document.addEventListener("click",async e=>{
  const b=e.target.closest&&e.target.closest(".rering");if(!b)return;
  b.disabled=true;b.textContent="ringing…";
  try{const r=await api("/api/deliveries/"+b.dataset.id+"/retry",{method:"POST"});b.textContent=r.delivery.status;await refresh()}catch(err){alert(err.message);b.disabled=false;b.textContent="Re-ring"}
});
$("#loginBtn").onclick=unlock;$("#tok").onkeydown=e=>{if(e.key==="Enter")unlock()};
$("#lock").onclick=()=>lock();
$("#tabChat").onclick=()=>showView("chat");$("#tabMetrics").onclick=()=>showView("metrics");
$("#newChat").onclick=()=>{$("#pick").innerHTML=AGENTS.map(a=>'<label><input type="checkbox" name="m" value="'+a+'" checked> '+a+'</label>').join("");$("#topic").value="";$("#dlg").showModal()};
$("#create").onclick=async e=>{
  e.preventDefault();const members=[...document.querySelectorAll('input[name=m]:checked')].map(x=>x.value);
  if(!members.length)return;
  try{const r=await api("/api/rooms",{method:"POST",body:JSON.stringify({members,name:$("#topic").value.trim()||undefined})});$("#dlg").close();sel=r.room.room_id;await refresh();renderNotify()}catch(err){alert(err.message)}
};
$("#composer").onsubmit=async e=>{
  e.preventDefault();const body=$("#body").value.trim();if(!body||!sel)return;
  const notify=[...document.querySelectorAll('input[name=notify]:checked')].map(x=>x.value);
  try{await api("/api/rooms/"+encodeURIComponent(sel)+"/messages",{method:"POST",body:JSON.stringify({body,kind:$("#kind").value,expect_reply:$("#expect").checked,notify,idempotency_key:crypto.randomUUID()})});
    $("#body").value="";await loadRoom()}catch(err){alert(err.message)}
};
if(ACCESS){$("#lock").textContent="Sign out";$("#who").textContent=CFG.who||"";start()}else if(token)start();else lock();
</script>
</body>
</html>`;
