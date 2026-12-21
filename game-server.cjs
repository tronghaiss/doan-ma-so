const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const rooms = new Map();
const TTL = 60 * 60 * 1000;
const token = () => crypto.randomBytes(24).toString('hex');
function configOf(c) {
  if (!c || !Number.isInteger(c.size) || c.size < 3 || c.size > 6 ||
      !Number.isInteger(c.low) || !Number.isInteger(c.high) ||
      c.low < 0 || c.high > 9999 || c.high < c.low ||
      typeof c.repeat !== 'boolean' || (!c.repeat && c.high-c.low+1 < c.size))
    throw new Error('Cài đặt không hợp lệ.');
  return {size:c.size, low:c.low, high:c.high, repeat:c.repeat};
}
function validSequence(g,c) {
  return Array.isArray(g) && g.length===c.size &&
    g.every(n=>Number.isInteger(n) && n>=c.low && n<=c.high) &&
    (c.repeat || new Set(g).size===g.length);
}
function score(secret, guess) {
  const colors = guess.map((n,i)=>n===secret[i]?'green':'red');
  const rest = new Map();
  secret.forEach((n,i)=>{if(colors[i]!=='green') rest.set(n,(rest.get(n)||0)+1)});
  guess.forEach((n,i)=>{if(colors[i]!=='green' && rest.get(n)>0) {colors[i]='yellow';rest.set(n,rest.get(n)-1)}});
  return colors;
}
function view(r,p) {
  const other=r.players.find(x=>x!==p);
  const status=r.winner?'finished':r.players.length<2?'waiting':
    r.players.every(x=>x.secret)?'playing':'setting';
  return {code:r.code,config:r.config,role:p.role,revision:r.revision,status,
    winner:r.winner,turn:status==='playing'?r.turn:undefined,players:r.players.map(x=>({role:x.role,turns:x.history.length,ready:!!x.secret})),
    history:p.history,opponentHistory:other?other.history:[],ownSecret:p.secret||undefined,
    targetSecret:r.winner?other?.secret:undefined};
}
function send(res,status,obj) {
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
  res.end(JSON.stringify(obj));
}
async function read(req) {
  let body='';
  for await(const chunk of req) {
    body+=chunk;
    if(body.length>8192) throw new Error('Yêu cầu quá lớn.');
  }
  return JSON.parse(body || '{}');
}
async function api(req,res,action) {
  try {
    const data=await read(req);
    const now=Date.now();
    if(action==='create') {
      if(rooms.size>=1000) throw new Error('Máy chủ đã đầy.');
      const config=configOf(data.config);
      let code;
      do {code=crypto.randomBytes(3).toString('hex').toUpperCase()} while(rooms.has(code));
      const p={token:token(),role:'host',history:[],secret:null};
      const r={code,config,players:[p],winner:null,turn: "host",revision:0,updated:now};
      rooms.set(code,r);
      return send(res,200,{token:p.token,state:view(r,p)});
    }
    const r=rooms.get(String(data.code||'').toUpperCase());
    if(!r || now-r.updated>TTL) throw new Error('Phòng không tồn tại hoặc đã hết hạn.');
    if(action==='join') {
      if(r.players.length>=2) throw new Error('Phòng đã đủ hai người.');
      const p={token:token(),role:'guest',history:[],secret:null};
      r.players.push(p);r.revision++;r.updated=now;
      return send(res,200,{token:p.token,state:view(r,p)});
    }
    const p=r.players.find(x=>x.token===data.token);
    if(!p) throw new Error('Phiên chơi không hợp lệ.');
    if(action==='state') {r.updated=now;return send(res,200,{state:view(r,p)})}
    if(action==='leave') {rooms.delete(r.code);return send(res,200,{ok:true})}
    if(action==='rematch') {
      if(p.role!=='host') throw new Error('Chỉ chủ phòng được mở ván mới.');
      if(r.players.length!==2) throw new Error('Cần đủ hai người.');
      r.winner=null;r.turn="host";r.players.forEach(x=>{x.history=[];x.secret=null});
      r.revision++;r.updated=now;
      return send(res,200,{state:view(r,p)});
    }
    if(action==='set-secret') {
      if(r.winner || p.secret) throw new Error('Mã đã được khóa.');
      if(!validSequence(data.secret,r.config)) throw new Error('Mã bí mật không hợp lệ.');
      p.secret=data.secret.slice();r.revision++;r.updated=now;
      return send(res,200,{state:view(r,p)});
    }
    if(action==='guess') {
      if(r.players.length!==2 || r.winner || !r.players.every(x=>x.secret))
        throw new Error('Cần hai người đặt mã và ván đang diễn ra.');
      if(r.turn!==p.role) throw new Error('Chưa đến lượt bạn.');
      const g=data.guess;
      if(!validSequence(g,r.config)) throw new Error('Dãy số không hợp lệ.');
      const other=r.players.find(x=>x!==p);
      const colors=score(other.secret,g);
      p.history.unshift({guess:g,colors});
      if(colors.every(x=>x==='green')) r.winner=p.role;
      else r.turn=other.role;
      r.revision++;r.updated=now;
      return send(res,200,{state:view(r,p)});
    }
    throw new Error('Thao tác không hợp lệ.');
  } catch(e) {send(res,400,{error:e.message||'Lỗi máy chủ.'})}
}
const server=http.createServer((req,res)=>{
  const url=new URL(req.url,'http://localhost');
  const match=url.pathname.match(/^\/api\/(create|join|state|guess|set-secret|rematch|leave)$/);
  if(req.method==='POST' && match) return void api(req,res,match[1]);
  if(req.method==='GET' && (url.pathname==='/' || url.pathname==='/game-doan-so.html')) {
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-cache'});
    return fs.createReadStream(path.join(__dirname,'game-doan-so.html')).pipe(res);
  }
  res.writeHead(404);res.end('Not found');
});
setInterval(()=>{for(const [code,r] of rooms) if(Date.now()-r.updated>TTL) rooms.delete(code)},60000).unref();
if(require.main===module) {
  const port=Number(process.env.PORT||3000);
  server.listen(port,'0.0.0.0',()=>console.log('Game server: http://localhost:'+server.address().port));
}
module.exports={server,score};
