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
// Blockade rooms and rules
const blockRooms=new Map();
const bEdge=(a,b)=>a<b?a+':'+b:b+':'+a;
const bId=(x,y)=>y*10+x;
const bXY=n=>[n%10,Math.floor(n/10)];
function bWallEdges({x,y,o}) {
  return o==='h'?[bEdge(bId(x,y),bId(x,y+1)),bEdge(bId(x+1,y),bId(x+1,y+1))]:
    [bEdge(bId(x,y),bId(x+1,y)),bEdge(bId(x,y+1),bId(x+1,y+1))];
}
function bBlocks(walls) {return new Set(walls.flatMap(bWallEdges))}
function bNeighbors(n,blocks) {
  const [x,y]=bXY(n),out=[];
  for(const [a,b] of [[x+1,y],[x-1,y],[x,y+1],[x,y-1]])
    if(a>=0&&a<10&&b>=0&&b<10&&!blocks.has(bEdge(n,bId(a,b))))out.push(bId(a,b));
  return out;
}
function bReach(start,goal,blocks) {
  const q=[start],seen=new Set(q);
  for(let i=0;i<q.length;i++){
    if(bXY(q[i])[1]===goal)return true;
    for(const n of bNeighbors(q[i],blocks))if(!seen.has(n)){seen.add(n);q.push(n)}
  }
  return false;
}
function bMoves(r) {
  const blocks=bBlocks(r.walls),at=r.players[r.turn],other=r.players[1-r.turn],out=[];
  for(const n of bNeighbors(at,blocks)){
    if(n!==other){out.push(n);continue}
    const [x,y]=bXY(at),[a,b]=bXY(other),tx=a+(a-x),ty=b+(b-y);
    if(tx>=0&&tx<10&&ty>=0&&ty<10&&!blocks.has(bEdge(other,bId(tx,ty))))out.push(bId(tx,ty));
  }
  return out;
}
function bValidWall(r,w) {
  if(!w||!Number.isInteger(w.x)||!Number.isInteger(w.y)||w.x<0||w.x>8||w.y<0||w.y>8||!['h','v'].includes(w.o))return false;
  const e=new Set(bWallEdges(w));
  if(r.walls.some(v=>v.x===w.x&&v.y===w.y&&v.o!==w.o||bWallEdges(v).some(k=>e.has(k))))return false;
  const blocks=bBlocks([...r.walls,w]);
  return bReach(r.players[0],9,blocks)&&bReach(r.players[1],0,blocks);
}
function bView(r,seat) {
  return {code:r.code,seat,revision:r.revision,status:r.winner!==null?'finished':r.members.length===2?'playing':'waiting',
    players:r.players,walls:r.walls,turn:r.turn,winner:r.winner,moves:bMoves(r)};
}
async function blockadeApi(req,res,action) {
  try{
    const d=await read(req),now=Date.now();
    if(action==='create'){
      if(blockRooms.size>=1000)throw new Error('Máy chủ đã đầy.');
      let code;do{code=crypto.randomBytes(3).toString('hex').toUpperCase()}while(blockRooms.has(code));
      const t=token(),r={code,members:[t],players:[4,95],walls:[],turn:0,winner:null,revision:0,updated:now};
      blockRooms.set(code,r);return send(res,200,{token:t,state:bView(r,0)});
    }
    const r=blockRooms.get(String(d.code||'').toUpperCase());
    if(!r||now-r.updated>TTL)throw new Error('Phòng không tồn tại hoặc đã hết hạn.');
    if(action==='join'){
      if(r.members.length!==1)throw new Error('Phòng đã đủ hai người.');
      const t=token();r.members.push(t);r.revision++;r.updated=now;
      return send(res,200,{token:t,state:bView(r,1)});
    }
    const seat=r.members.indexOf(d.token);
    if(seat<0)throw new Error('Phiên chơi không hợp lệ.');
    if(action==='state'){r.updated=now;return send(res,200,{state:bView(r,seat)})}
    if(action==='leave'){blockRooms.delete(r.code);return send(res,200,{ok:true})}
    if(action==='rematch'){
      if(seat!==0||r.members.length!==2)throw new Error('Chỉ chủ phòng có thể mở ván mới khi đủ người.');
      r.players=[4,95];r.walls=[];r.turn=0;r.winner=null;
    }else{
      if(r.members.length!==2||r.winner!==null||r.turn!==seat)throw new Error('Chưa đến lượt bạn.');
      if(action==='move'){
        if(!Number.isInteger(d.cell)||!bMoves(r).includes(d.cell))throw new Error('Nước đi không hợp lệ.');
        r.players[seat]=d.cell;
        if(bXY(d.cell)[1]===(seat===0?9:0))r.winner=seat;
      }else if(action==='wall'){
        if(!bValidWall(r,d.wall))throw new Error('Vị trí thanh chắn không hợp lệ.');
        r.walls.push({x:d.wall.x,y:d.wall.y,o:d.wall.o});
      }else throw new Error('Thao tác không hợp lệ.');
      if(r.winner===null)r.turn=1-seat;
    }
    r.revision++;r.updated=now;return send(res,200,{state:bView(r,seat)});
  }catch(e){send(res,400,{error:e.message||'Lỗi máy chủ.'})}
}
const server=http.createServer((req,res)=>{
  const url=new URL(req.url,'http://localhost');
  const block=url.pathname.match(/^\/api\/blockade\/(create|join|state|move|wall|rematch|leave)$/);
  if(req.method==='POST' && block)return void blockadeApi(req,res,block[1]);
  const match=url.pathname.match(/^\/api\/(create|join|state|guess|set-secret|rematch|leave)$/);
  if(req.method==='POST' && match) return void api(req,res,match[1]);
  if(req.method==='GET' && (url.pathname==='/' || url.pathname==='/game-doan-so.html')) {
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-cache'});
    return fs.createReadStream(path.join(__dirname,'game-doan-so.html')).pipe(res);
  }
  res.writeHead(404);res.end('Not found');
});
setInterval(()=>{for(const map of [rooms,blockRooms])for(const [code,r] of map)if(Date.now()-r.updated>TTL)map.delete(code)},60000).unref();
if(require.main===module) {
  const port=Number(process.env.PORT||3000);
  server.listen(port,'0.0.0.0',()=>console.log('Game server: http://localhost:'+server.address().port));
}
module.exports={server,score};
