// server.js
// 돼지 용사전 - 멀티플레이 서버
// - 방(room)당 최대 인원 제한, 자동 매칭
// - 클라이언트가 보낸 위치(x,z)와 방향(rotY), hp를 같은 방 사람들에게 실시간 broadcast
// - 몬스터/전투/골드는 이 서버가 직접 계산하지 않음 (각자 클라이언트에서 계산) - 서버는 중계만 함
// - PvP(플레이어끼리 전투)와 "몬스터가 자신을 마지막으로 때린 플레이어를 공격"하는 것도
//   같은 방식(때린 쪽 -> 서버 -> 맞는 쪽 클라이언트가 직접 hp를 깎음)으로 중계함

const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

const MAX_PLAYERS_PER_ROOM = 8;

// rooms: { roomId: { players: { socketId: {classKey,name,x,z,rotY,hp,maxHp} },
//                     monsters: { socketId: [ {id,x,z,rotY,hp,maxHp,level,speciesIdx,isBoss,fieldIndex} ] } } }
const rooms = {};

function findOrCreateRoom() {
  for (const id in rooms) {
    if (Object.keys(rooms[id].players).length < MAX_PLAYERS_PER_ROOM) return id;
  }
  const id = 'room-' + Math.random().toString(36).slice(2, 8);
  rooms[id] = { players: {}, monsters: {} };
  return id;
}

io.on('connection', (socket) => {
  let roomId = null;

  // 클라이언트가 캐릭터를 고르고 게임을 시작한 시점에 접속 요청을 보냄
  socket.on('mpJoin', (data) => {
    roomId = findOrCreateRoom();
    socket.join(roomId);
    socket.data.roomId = roomId;

    const room = rooms[roomId];
    room.players[socket.id] = {
      classKey: data.classKey,
      name: (data.name || '').toString().slice(0, 10),
      x: data.x || 0,
      z: data.z || 0,
      rotY: data.rotY || 0,
      hp: data.hp || 0,
      maxHp: data.maxHp || 0
    };

    console.log(`[접속] ${socket.id} -> ${roomId} (현재 ${Object.keys(room.players).length}명)`);

    // 나에게: 지금 방에 있는 다른 사람들 전체 목록 + 각자 스폰해둔 몬스터 스냅샷
    socket.emit('mpInit', { roomId, players: room.players, monsters: room.monsters });

    // 같은 방 사람들에게: 내가 들어왔다고 알림
    socket.to(roomId).emit('mpPlayerJoined', { id: socket.id, ...room.players[socket.id] });
  });

  socket.on('mpMove', (pos) => {
    if (!roomId || !rooms[roomId] || !rooms[roomId].players[socket.id]) return;
    const p = rooms[roomId].players[socket.id];
    p.x = pos.x; p.z = pos.z; p.rotY = pos.rotY;
    if (pos.hp != null) p.hp = pos.hp;
    if (pos.maxHp != null) p.maxHp = pos.maxHp;
    socket.to(roomId).emit('mpPlayerMoved', { id: socket.id, x: pos.x, z: pos.z, rotY: pos.rotY, hp: p.hp, maxHp: p.maxHp });
  });

  // 각자 자기가 스폰한 몬스터들의 가벼운 상태를 보내면 같은 방 사람들에게 그대로 중계
  // (각자 자기 몬스터를 계속 따로 잡는 방식은 유지하고, 서로의 몬스터도 보이게만 함)
  socket.on('mpMonsterState', (data) => {
    if (!roomId || !rooms[roomId]) return;
    rooms[roomId].monsters[socket.id] = data.monsters || [];
    socket.to(roomId).emit('mpMonsterState', { ownerId: socket.id, monsters: rooms[roomId].monsters[socket.id] });
  });

  // 어떤 플레이어가 "다른 플레이어가 스폰한 몬스터"를 때렸을 때 온다.
  // 서버는 hp를 직접 계산하지 않고, 그 몬스터의 진짜 주인(ownerId) 클라이언트에게 그대로 전달만 한다.
  // 주인 클라이언트가 실제로 hp를 깎고 죽었는지 판정한 뒤, 평소처럼 mpMonsterState로 결과를 다시 방에 뿌린다.
  socket.on('mpMonsterHit', (data) => {
    if (!roomId || !rooms[roomId] || !data || !data.ownerId || !data.netId) return;
    if (!rooms[roomId].players[data.ownerId]) return; // 몬스터 주인이 이미 나간 경우
    io.to(data.ownerId).emit('mpMonsterHitRequest', {
      attackerId: socket.id,
      netId: data.netId,
      dmg: data.dmg,
      crit: !!data.crit
    });
  });

  // 어떤 플레이어가 "다른 플레이어"를 직접 공격했을 때(PvP) 온다.
  // 서버는 hp를 직접 계산하지 않고, 맞은 당사자 클라이언트에게 그대로 전달만 한다.
  // 맞은 클라이언트가 자기 hp를 깎고 사망 판정까지 처리한 뒤, 평소처럼 mpMove로 갱신된 hp를 다시 뿌린다.
  socket.on('mpPvpHit', (data) => {
    if (!roomId || !rooms[roomId] || !data || !data.targetId) return;
    if (!rooms[roomId].players[data.targetId]) return; // 대상이 이미 나간 경우
    io.to(data.targetId).emit('mpPvpHitRequest', {
      attackerId: socket.id,
      dmg: data.dmg,
      crit: !!data.crit
    });
  });

  // 어떤 플레이어가 스폰한 몬스터가 "그 몬스터를 마지막으로 때린 다른 플레이어"를 쫓아가 공격했을 때 온다.
  // (몬스터는 owner 클라이언트에서만 시뮬레이션되므로, 실제 피해를 입는 쪽 클라이언트에게 서버가 중계해준다.)
  socket.on('mpMonsterAttackPlayer', (data) => {
    if (!roomId || !rooms[roomId] || !data || !data.targetId) return;
    if (!rooms[roomId].players[data.targetId]) return;
    io.to(data.targetId).emit('mpMonsterAttackPlayerRequest', { dmg: data.dmg });
  });

  socket.on('disconnect', () => {
    if (!roomId || !rooms[roomId]) return;
    delete rooms[roomId].players[socket.id];
    delete rooms[roomId].monsters[socket.id];
    socket.to(roomId).emit('mpPlayerLeft', { id: socket.id });
    console.log(`[퇴장] ${socket.id} <- ${roomId}`);
    if (Object.keys(rooms[roomId].players).length === 0) delete rooms[roomId];
  });
});

// index.html이 public 폴더가 아니라 프로젝트 최상위에 있으므로, 여기서 정적 파일을 서빙한다.
app.use(express.static(__dirname));
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`서버 실행 중: http://localhost:${PORT}`);
});