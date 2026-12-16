const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])
const css = 'body{margin:0;font-family:system-ui,sans-serif;background:#181433;color:#f5f1ff}input,button{padding:9px 11px;border-radius:8px;border:1px solid #4a3f8f;background:#171233;color:#fff;font-size:15px}button{background:#ffd66e;color:#3a2b00;font-weight:700;cursor:pointer;border:0}'

// Login page shown in the client's WebView. Accounts are created in the admin console, never here.
export const loginPage = error => `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>登录 梨のSky</title>
<style>${css}main{background:#241d4d;border-radius:16px;padding:26px;width:min(92vw,340px);margin:10vh auto;text-align:center}img{width:96px;height:96px;border-radius:20px}input{width:100%;box-sizing:border-box;margin:7px 0}button{width:100%;margin-top:12px;padding:12px}.e{background:#5b2140;border-radius:8px;padding:9px;font-size:14px}</style>
<main><img src=/account/auth/sky_logo.png><h2>登录 梨のSky</h2>${error ? `<div class=e>${esc(error)}</div>` : ''}
<form method=post action=/account/auth/sky_signin><input name=username placeholder=账号 autocapitalize=off required><input name=password type=password placeholder=密码 required><button>登录</button></form>
<p style="font-size:12px;color:#9c8fd6">还没有账号吗？那你无法在这里登录。只有被梨选中的好朋友才可以来玩哦！</p></main>`

export const adminPage = `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>Sky 控制台</title>
<style>${css}main{max-width:760px;margin:0 auto;padding:16px}table{width:100%;border-collapse:collapse}td{padding:6px;border-bottom:1px solid #342a66}.on{color:#7dff9a}h3{margin-top:28px}</style>
<main><h2>Sky 私服控制台</h2><h3>用户</h3><table id=users></table>
<p><input id=n placeholder=用户名> <input id=p placeholder="密码(≥8位)"> <button onclick="act('POST','user',{name:n.value,password:p.value})">创建用户</button></p>
<h3>好友关系</h3><table id=fr></table>
<p><select id=a></select> ↔ <select id=b></select> <button onclick="act('POST','friend',{a:a.value,b:b.value})">加为好友</button></p>
<script>
const api=(m,p,b)=>fetch('/admin/api/'+p,{method:m,headers:{'content-type':'application/json'},body:b&&JSON.stringify(b)}).then(r=>r.json())
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))
async function act(m,p,b){const r=await api(m,p,b);if(r.error)alert(r.error);load()}
async function load(){const s=await api('GET','state'),nm=Object.fromEntries(s.users.map(u=>[u.id,u.name]))
users.innerHTML=s.users.map(u=>'<tr><td>'+esc(u.name)+(u.online?' <span class=on>●在线</span>':'')+'<td><button onclick="pw(\\''+u.id+'\\')">改密码</button> <button onclick="del(\\''+u.id+'\\')">删除</button>').join('')
fr.innerHTML=s.friends.map(f=>'<tr><td>'+esc(nm[f[0]]||'')+' ↔ '+esc(nm[f[1]]||'')+'<td><button onclick="act(\\'DELETE\\',\\'friend\\',{a:\\''+f[0]+'\\',b:\\''+f[1]+'\\'})">解除</button>').join('')
a.innerHTML=b.innerHTML=s.users.map(u=>'<option value='+u.id+'>'+esc(u.name)+'</option>').join('')}
function pw(id){const p=prompt('新密码(≥8位)');if(p)act('POST','password',{id,password:p})}
function del(id){if(confirm('删除该用户及其好友关系？'))act('DELETE','user',{id})}
load()
</script>`
