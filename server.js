const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const Database = require("better-sqlite3");
const crypto = require("crypto");

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const DB_PATH = process.env.DB_PATH || "uno-arena.sqlite";
const db = new Database(DB_PATH);

const PORT = process.env.PORT || 3000;
const COLORS = ["red", "blue", "green", "yellow"];

db.pragma("journal_mode = WAL");
db.exec(`
CREATE TABLE IF NOT EXISTS players (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  wins INTEGER DEFAULT 0,
  games INTEGER DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS rooms (
  code TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  status TEXT DEFAULT 'waiting',
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
`);

const saveRoom = db.prepare(`
INSERT INTO rooms(code,state,status,updated_at)
VALUES(?,?,?,CURRENT_TIMESTAMP)
ON CONFLICT(code) DO UPDATE SET
state=excluded.state,
status=excluded.status,
updated_at=CURRENT_TIMESTAMP
`);

const loadRoom = db.prepare("SELECT state FROM rooms WHERE code=?");
const updatePlayer = db.prepare(`
INSERT INTO players(id,name) VALUES(?,?)
ON CONFLICT(id) DO UPDATE SET name=excluded.name
`);
const updateStats = db.prepare(`
UPDATE players SET games=games+1 WHERE id=?
`);
const updateWin = db.prepare(`
UPDATE players SET wins=wins+1 WHERE id=?
`);

const rooms = new Map();
const queue = [];
const sockets = new Map();

function makeCode() {
  let code;
  do {
    code = crypto.randomBytes(3).toString("hex").toUpperCase();
  } while (rooms.has(code) || loadRoom.get(code));
  return code;
}

function makeDeck() {
  const deck = [];

  for (const color of COLORS) {
    deck.push({ color, value: "0" });

    for (let n = 1; n <= 9; n++) {
      deck.push({ color, value: String(n) });
      deck.push({ color, value: String(n) });
    }

    for (const value of ["skip", "reverse", "+2"]) {
      deck.push({ color, value });
      deck.push({ color, value });
    }
  }

  for (let i = 0; i < 4; i++) {
    deck.push({ color: "wild", value: "wild" });
    deck.push({ color: "wild", value: "+4" });
  }

  return shuffle(deck);
}

function shuffle(deck) {
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

function createRoom() {
  const code = makeCode();
  const room = {
    code,
    players: [],
    deck: [],
    discard: [],
    turn: 0,
    direction: 1,
    activeColor: null,
    started: false,
    winner: null,
    message: "Waiting for players.",
    lastAction: null
  };
  rooms.set(code, room);
  persist(room);
  return room;
}

function persist(room) {
  saveRoom.run(
    room.code,
    JSON.stringify(room),
    room.started ? (room.winner ? "finished" : "playing") : "waiting"
  );
}

function restoreRoom(code) {
  if (rooms.has(code)) return rooms.get(code);

  const row = loadRoom.get(code);
  if (!row) return null;

  try {
    const room = JSON.parse(row.state);
    rooms.set(code, room);
    return room;
  } catch {
    return null;
  }
}

function playerById(room, id) {
  return room.players.find(p => p.id === id);
}

function addPlayer(room, id, name) {
  let player = playerById(room, id);

  if (player) {
    player.name = name;
    player.connected = true;
    return player;
  }

  if (room.started) throw Error("This game has already started.");
  if (room.players.length >= 4) throw Error("This room is full.");

  player = {
    id,
    name,
    hand: [],
    connected: true,
    calledUno: false
  };

  room.players.push(player);
  return player;
}

function drawCard(room) {
  if (!room.deck.length) {
    if (room.discard.length <= 1) return null;

    const top = room.discard.pop();
    room.deck = shuffle(room.discard.splice(0));
    room.discard = [top];
  }

  return room.deck.pop() || null;
}

function nextTurn(room, steps = 1) {
  const count = room.players.length;
  room.turn = (room.turn + room.direction * steps + count * 10) % count;
}

function startGame(room) {
  if (room.players.length < 2) throw Error("At least two players are required.");
  if (room.started) throw Error("Game already started.");

  room.deck = makeDeck();
  room.discard = [];
  room.turn = 0;
  room.direction = 1;
  room.activeColor = null;
  room.winner = null;

  for (const player of room.players) {
    player.hand = [];
    player.calledUno = false;
    for (let i = 0; i < 7; i++) player.hand.push(drawCard(room));
  }

  let first = drawCard(room);
  while (first && first.color === "wild") {
    room.deck.unshift(first);
    first = drawCard(room);
  }

  room.discard.push(first);
  room.activeColor = first.color;
  room.started = true;
  room.message = "The game is on!";

  if (first.value === "skip" || first.value === "+2") nextTurn(room);
}

function canPlay(card, top, activeColor) {
  return card.color === "wild" ||
    card.color === activeColor ||
    card.value === top.value;
}

function publicState(room, viewerId) {
  return {
    code: room.code,
    started: room.started,
    turn: room.turn,
    direction: room.direction,
    activeColor: room.activeColor,
    topCard: room.discard.at(-1) || null,
    winner: room.winner,
    message: room.message,
    players: room.players.map(p => ({
      id: p.id,
      name: p.name,
      connected: p.connected,
      cards: p.hand.length,
      hand: p.id === viewerId ? p.hand : undefined
    }))
  };
}

function sendState(room) {
  for (const player of room.players) {
    const socketId = sockets.get(player.id);
    const socket = socketId && io.sockets.sockets.get(socketId);

    if (socket) {
      socket.emit("state", publicState(room, player.id));
    }
  }
}

function announce(room, message) {
  room.message = message;
  persist(room);
  sendState(room);
}

function removeFromQueue(id) {
  const index = queue.findIndex(p => p.id === id);
  if (index !== -1) queue.splice(index, 1);
}

function finishGame(room, winner) {
  room.winner = winner.name;
  room.message = `${winner.name} wins the game!`;

  for (const p of room.players) {
    updateStats.run(p.id);
  }

  updateWin.run(winner.id);
  persist(room);
  sendState(room);
}

function playCard(room, player, index, chosenColor) {
  if (!room.started || room.winner) throw Error("The game is not active.");
  if (room.players[room.turn].id !== player.id) throw Error("It is not your turn.");

  const card = player.hand[index];
  const top = room.discard.at(-1);

  if (!card) throw Error("That card is not in your hand.");
  if (!canPlay(card, top, room.activeColor)) throw Error("That card cannot be played.");

  if (card.color === "wild" && !COLORS.includes(chosenColor)) {
    throw Error("Choose a color for your Wild card.");
  }

  player.hand.splice(index, 1);
  room.discard.push(card);
  room.activeColor = card.color === "wild" ? chosenColor : card.color;
  player.calledUno = false;

  if (player.hand.length === 0) {
    finishGame(room, player);
    return;
  }

  let steps = 1;

  if (card.value === "reverse") {
    room.direction *= -1;
    if (room.players.length === 2) steps = 2;
  }

  if (card.value === "skip") steps = 2;

  if (card.value === "+2" || card.value === "+4") {
    const targetIndex =
      (room.turn + room.direction + room.players.length) % room.players.length;
    const target = room.players[targetIndex];
    const amount = card.value === "+2" ? 2 : 4;

    for (let i = 0; i < amount; i++) {
      const drawn = drawCard(room);
      if (drawn) target.hand.push(drawn);
    }
    steps = 2;
  }

  nextTurn(room, steps);
  announce(room, `${player.name} played ${card.value}.`);
}

function handleAction(socket, data) {
  const room = rooms.get(socket.data.room);
  if (!room) return;

  const player = playerById(room, socket.data.playerId);
  if (!player) return;

  try {
    switch (data.type) {
      case "start":
        if (room.players[0].id !== player.id) throw Error("Only the room host can start.");
        startGame(room);
        announce(room, "Game started. Good luck!");
        break;

      case "play":
        playCard(room, player, Number(data.index), data.color);
        break;

      case "draw": {
        if (!room.started || room.winner) throw Error("No active game.");
        if (room.players[room.turn].id !== player.id) throw Error("It is not your turn.");

        const card = drawCard(room);
        if (card) player.hand.push(card);

        nextTurn(room);
        announce(room, `${player.name} drew a card.`);
        break;
      }

      case "uno":
        if (player.hand.length !== 1) throw Error("You can only call UNO with one card.");
        player.calledUno = true;
        announce(room, `${player.name} called UNO!`);
        break;

      case "catch": {
        const target = playerById(room, data.playerId);
        if (!target || target.id === player.id || target.hand.length !== 1 ||
            target.calledUno) throw Error("That player cannot be caught.");

        for (let i = 0; i < 2; i++) {
          const card = drawCard(room);
          if (card) target.hand.push(card);
        }
        target.calledUno = false;
        announce(room, `${player.name} caught ${target.name}! Two-card penalty.`);
        break;
      }

      default:
        throw Error("Unknown game action.");
    }
  } catch (error) {
    socket.emit("gameError", error.message);
  }
}

function connectPlayer(socket, room, player) {
  socket.data.room = room.code;
  socket.data.playerId = player.id;
  sockets.set(player.id, socket.id);
  socket.join(room.code);

  socket.on("gameAction", data => handleAction(socket, data));

  socket.on("disconnect", () => {
    const current = playerById(room, player.id);
    if (current) {
      current.connected = false;
      sockets.delete(player.id);
      announce(room, `${current.name} disconnected. They can reconnect using the same player ID.`);
    }
  });

  sendState(room);
}

io.on("connection", socket => {
  socket.on("createRoom", data => {
    try {
      const id = String(data.playerId || crypto.randomUUID());
      const name = String(data.name || "Player").trim().slice(0, 18) || "Player";
      updatePlayer.run(id, name);

      const room = createRoom();
      const player = addPlayer(room, id, name);
      persist(room);
      socket.emit("joined", { room: room.code, playerId: id });
      connectPlayer(socket, room, player);
    } catch (error) {
      socket.emit("gameError", error.message);
    }
  });

  socket.on("joinRoom", data => {
    try {
      const id = String(data.playerId || crypto.randomUUID());
      const name = String(data.name || "Player").trim().slice(0, 18) || "Player";
      const code = String(data.code || "").toUpperCase();
      const room = restoreRoom(code);

      if (!room) throw Error("Room not found.");
      updatePlayer.run(id, name);

      const player = addPlayer(room, id, name);
      persist(room);
      socket.emit("joined", { room: room.code, playerId: id });
      connectPlayer(socket, room, player);
    } catch (error) {
      socket.emit("gameError", error.message);
    }
  });

  socket.on("quickMatch", data => {
    try {
      const id = String(data.playerId || crypto.randomUUID());
      const name = String(data.name || "Player").trim().slice(0, 18) || "Player";
      updatePlayer.run(id, name);
      removeFromQueue(id);

      let room = null;
      while (queue.length && !room) {
        const waiting = queue.shift();
        const candidate = restoreRoom(waiting.room);
        if (candidate && !candidate.started && candidate.players.length < 4) room = candidate;
      }

      if (!room) {
        room = createRoom();
        queue.push({ id, room: room.code });
      }

      const player = addPlayer(room, id, name);
      persist(room);
      socket.emit("joined", { room: room.code, playerId: id });
      connectPlayer(socket, room, player);
    } catch (error) {
      socket.emit("gameError", error.message);
    }
  });

  socket.on("reconnectRoom", data => {
    try {
      const room = restoreRoom(String(data.code || "").toUpperCase());
      if (!room) throw Error("Room not found.");

      const player = playerById(room, String(data.playerId || ""));
      if (!player) throw Error("Player not found in this room.");

      player.connected = true;
      persist(room);
      socket.emit("joined", { room: room.code, playerId: player.id });
      connectPlayer(socket, room, player);
    } catch (error) {
      socket.emit("gameError", error.message);
    }
  });
});

// Lightweight leaderboard endpoint
app.get("/api/leaderboard", (req, res) => {
  const rows = db.prepare(`
    SELECT name,wins,games,
    CASE WHEN games>0 THEN ROUND(wins*100.0/games,1) ELSE 0 END AS winRate
    FROM players ORDER BY wins DESC,games ASC LIMIT 20
  `).all();
  res.json(rows);
});

app.get("/health", (req, res) => res.json({ status: "online" }));

app.get("/", (req, res) => res.send(PAGE));

const PAGE = String.raw`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<meta name="theme-color" content="#080b18">
<title>UNO ARENA</title>
<style>
@import url('https://fonts.googleapis.com/css2?family=Orbitron:wght@600;800;900&family=Inter:wght@400;600;700;800;900&display=swap');
*{box-sizing:border-box}
body{margin:0;min-height:100vh;background:radial-gradient(ellipse at 50% -20%,#263b70,#10172c 45%,#070a14 85%);color:white;font-family:Inter,Arial,sans-serif}
button,input{font:inherit}button{cursor:pointer}
#app{max-width:1100px;margin:auto;padding:15px}
header{display:flex;justify-content:space-between;align-items:center;padding:12px 4px 20px}
.logo{font:900 25px Orbitron;letter-spacing:2px;text-shadow:0 0 20px #ff375e}
.logo span{color:#ff405c}.status{color:#a4b8da;font-size:11px;letter-spacing:2px}
.pill{background:#111a30;border:1px solid #344363;padding:9px 13px;border-radius:30px;font-size:11px;color:#b9c9e8}
.screen{display:none}.screen.active{display:block}
.hero{text-align:center;padding:30px 10px 22px}
.hero h1{font:900 clamp(40px,9vw,75px) Orbitron;margin:8px 0;letter-spacing:-3px}
.hero h1 span{color:#ff405c;text-shadow:0 0 30px #ff174c}
.hero p{color:#a9b8d2;max-width:520px;margin:12px auto;line-height:1.6;font-size:14px}
.panel{background:linear-gradient(145deg,#192541f2,#0c1222f5);border:1px solid #344566;border-radius:22px;padding:22px;box-shadow:0 20px 70px #0007}
.lobby{max-width:480px;margin:10px auto}
label{font-size:11px;color:#9fb0d0;letter-spacing:1.5px}
input{width:100%;padding:15px;border-radius:12px;border:1px solid #344566;background:#090f20;color:white;margin:8px 0 14px;outline:none}
input:focus{border-color:#42e8ff}
.actions{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.btn{border:0;border-radius:12px;padding:15px 17px;font-weight:900;letter-spacing:1px;color:#07101d;background:linear-gradient(110deg,#4ceaff,#68a9ff);box-shadow:0 8px 25px #42dfff30}
.btn.secondary{background:#202d49;color:#dce9ff;border:1px solid #3b5076;box-shadow:none}
.btn.red{background:linear-gradient(110deg,#ff375d,#ff794e);color:white}
.btn.gold{background:linear-gradient(110deg,#ffe17b,#ffae45);color:#241500}
.wide{grid-column:1/-1}.note{color:#7184a8;font-size:11px;text-align:center;line-height:1.6;margin-top:15px}
.gameTop{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:14px}
.roomCode{font:800 14px Orbitron;color:#42e8ff;letter-spacing:2px}
.table{position:relative;min-height:420px;border:2px solid #34577a;border-radius:48% / 34%;background:radial-gradient(ellipse,#1d765f,#105344 55%,#082d34);box-shadow:0 0 0 8px #101b30,0 0 0 10px #38516d,0 25px 80px #0009,inset 0 0 65px #031c23;display:flex;align-items:center;justify-content:center;margin:22px 0;padding:20px;overflow:hidden}
.table:before{content:"";position:absolute;inset:14px;border:1px solid #b5fff02a;border-radius:48% / 34%}
.players{position:absolute;inset:0;pointer-events:none}
.player{position:absolute;display:flex;align-items:center;gap:7px;background:#0b1727e8;border:1px solid #9bb9d65c;border-radius:13px;padding:7px 9px;min-width:100px;box-shadow:0 6px 18px #0005}
.player.you{border-color:#4ceaff;box-shadow:0 0 18px #42e8ff55}
.player.active{outline:2px solid #ffd45c;box-shadow:0 0 22px #ffd45c66}
.avatar{width:29px;height:29px;border-radius:50%;display:grid;place-items:center;background:linear-gradient(135deg,#416b9b,#172a48)}
.pname{font-size:10px;font-weight:900;max-width:76px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.count{font-size:9px;color:#9db2d0;margin-top:3px}
.p0{bottom:9px;left:50%;transform:translateX(-50%)}
.p1{top:10px;left:50%;transform:translateX(-50%)}
.p2{right:3px;top:50%;transform:translateY(-50%)}
.p3{left:3px;top:50%;transform:translateY(-50%)}
.pile{z-index:2;display:flex;gap:15px;align-items:center}
.card{width:clamp(67px,13vw,94px);height:clamp(102px,19vw,140px);border:3px solid white;border-radius:13px;display:flex;align-items:center;justify-content:center;position:relative;flex-shrink:0;font:900 30px Orbitron;text-shadow:2px 3px #0004;box-shadow:0 9px 18px #0007;user-select:none}
.card:before{content:"";position:absolute;inset:7px;border:2px solid #ffffffb5;border-radius:50% / 35%;transform:rotate(-30deg)}
.card:after{content:attr(data-corner);position:absolute;top:6px;left:8px;font:900 11px Inter}
.red{background:linear-gradient(145deg,#ff6573,#c90031)}
.blue{background:linear-gradient(145deg,#4aaeff,#073bba)}
.green{background:linear-gradient(145deg,#64e58d,#087c48)}
.yellow{background:linear-gradient(145deg,#ffe86d,#e89b00);color:#332500;text-shadow:none}
.wild{background:conic-gradient(#ff425c 0 25%,#ffe45c 0 50%,#3ee38b 0 75%,#459dff 0);color:white}
.back{background:repeating-linear-gradient(45deg,#17284b,#17284b 7px,#233d68 7px,#233d68 14px);font-size:22px}
.hand{display:flex;justify-content:center;align-items:flex-end;gap:5px;overflow-x:auto;padding:18px 8px 8px;min-height:160px}
.hand .card{width:clamp(56px,9vw,78px);height:clamp(87px,14vw,116px);font-size:24px;margin-left:-4px;cursor:pointer;transition:.16s}
.hand .card:first-child{margin-left:0}
.hand .card:hover,.hand .card.playable{transform:translateY(-13px);outline:2px solid #ffd45c;box-shadow:0 0 20px #ffd45c66}
.controls{display:flex;justify-content:center;gap:9px;flex-wrap:wrap;margin:12px}
.controls .btn{min-width:110px}
.message{text-align:center;color:#c7d6ef;min-height:24px;font-weight:700;margin:8px 0}
.leaders{margin-top:22px}.leaders h3{font:800 13px Orbitron;letter-spacing:2px;color:#ffd45c;margin:0 0 10px}
.leaders div{display:flex;justify-content:space-between;padding:8px 0;border-bottom:1px solid #2a3c5c;font-size:13px;color:#b9c9e8}
.modal{position:fixed;inset:0;background:#000a;display:none;align-items:center;justify-content:center;z-index:50}
.modal.open{display:flex}.modal .panel{width:min(360px,92vw);text-align:center}
.colors{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:14px}
.colorBtn{height:54px;border:0;border-radius:12px;font-weight:900;color:white}
@media (max-width:700px){.table{min-height:340px;border-radius:40% / 28%}.p2,.p3{display:none}.hand{min-height:140px}}
</style>
</head>
<body>
<div id="app">
<header>
  <div class="logo">UNO <span>ARENA</span></div>
  <div class="status" id="conn">CONNECTING</div>
</header>

<div id="lobby" class="screen active">
  <div class="hero">
    <h1>UNO <span>ARENA</span></h1>
    <p>Real-time multiplayer UNO. Create a private room or jump into quick match. Call UNO or get caught.</p>
  </div>
  <div class="panel lobby">
    <label>YOUR NAME</label>
    <input id="name" maxlength="18" placeholder="Enter a name" value="">
    <div class="actions">
      <button class="btn" id="create">CREATE ROOM</button>
      <button class="btn secondary" id="quick">QUICK MATCH</button>
      <input id="code" placeholder="ROOM CODE" style="grid-column:1/-1;text-transform:uppercase">
      <button class="btn gold wide" id="join">JOIN ROOM</button>
    </div>
    <p class="note">Share the room code with friends. Works on phone and desktop. Reconnects if you refresh.</p>
  </div>
  <div class="panel leaders" style="max-width:480px;margin:18px auto 0">
    <h3>LEADERBOARD</h3>
    <div id="leaders">Loading…</div>
  </div>
</div>

<div id="game" class="screen">
  <div class="gameTop">
    <div class="roomCode" id="roomCode">ROOM —</div>
    <div class="pill" id="turnBadge">WAITING</div>
    <button class="btn secondary" id="leave" style="padding:8px 12px">LEAVE</button>
  </div>
  <div class="message" id="roomMessage">Waiting for players…</div>
  <div class="table">
    <div class="players" id="players"></div>
    <div class="pile">
      <div class="card back">UNO</div>
      <div id="discard"></div>
    </div>
  </div>
  <div class="hand" id="hand"></div>
  <div class="controls">
    <button class="btn gold" id="start">START GAME</button>
    <button class="btn" id="draw">DRAW</button>
    <button class="btn red" id="uno">UNO!</button>
  </div>
</div>
</div>

<div class="modal" id="colorModal">
  <div class="panel">
    <h3 style="margin:0 0 6px;font:800 18px Orbitron">CHOOSE COLOR</h3>
    <p style="color:#9fb0d0;margin:0">Wild card — pick the next color</p>
    <div class="colors">
      <button class="colorBtn red" data-color="red">RED</button>
      <button class="colorBtn blue" data-color="blue">BLUE</button>
      <button class="colorBtn green" data-color="green">GREEN</button>
      <button class="colorBtn yellow" data-color="yellow" style="color:#241500">YELLOW</button>
    </div>
  </div>
</div>

<script src="/socket.io/socket.io.js"></script>
<script>
const $ = id => document.getElementById(id);
const socket = io({transports:["websocket","polling"]});
let playerId = localStorage.getItem("unoArenaId") || crypto.randomUUID();
localStorage.setItem("unoArenaId", playerId);
let state = null, pendingWild = null;

socket.on("connect", () => {$("conn").textContent = "ONLINE"});
socket.on("disconnect", () => {$("conn").textContent = "OFFLINE"});
socket.on("joined", d => {
  localStorage.setItem("unoArenaRoom", d.room);
  playerId = d.playerId;
  localStorage.setItem("unoArenaId", playerId);
  $("roomCode").textContent = "ROOM " + d.room;
  screen("game");
});
socket.on("state", s => {state = s; render()});
socket.on("gameError", msg => say(msg));

function screen(name){
  document.querySelectorAll(".screen").forEach(el => el.classList.toggle("active", el.id === name));
}
function say(msg){$("roomMessage").textContent = msg}
function safe(s){return String(s||"").replace(/[<>&]/g,c=>({"<":"&lt;",">":"&gt;","&":"&amp;"}[c]))}
function label(c){
  if(!c)return "";
  if(c.value==="skip")return "⊘";
  if(c.value==="reverse")return "⇄";
  if(c.value==="+2")return "+2";
  if(c.value==="+4")return "+4";
  if(c.value==="wild")return "W";
  return c.value;
}
function action(type, extra={}){socket.emit("gameAction",{type,...extra})}

$("create").onclick=()=>socket.emit("createRoom",{name:$("name").value,playerId});
$("join").onclick=()=>socket.emit("joinRoom",{name:$("name").value,code:$("code").value,playerId});
$("quick").onclick=()=>socket.emit("quickMatch",{name:$("name").value,playerId});
$("leave").onclick=()=>{localStorage.removeItem("unoArenaRoom");state=null;screen("lobby");localStorage.removeItem("unoArenaRoom")};
$("start").onclick=()=>action("start");
$("draw").onclick=()=>action("draw");
$("uno").onclick=()=>action("uno");

document.querySelectorAll(".colorBtn").forEach(b=>b.onclick=()=>{
 $("colorModal").classList.remove("open");
 action("play",{index:pendingWild,color:b.dataset.color});
 pendingWild=null;
});

function render(){
 if(!state)return;
 const me=state.players.find(p=>p.id===playerId);
 const myHand=me?.hand||[];
 const active=state.players[state.turn];
 $("turnBadge").textContent=state.winner?"GAME OVER":active?.id===playerId?"YOUR TURN":"IN PLAY";
 $("players").innerHTML=state.players.map((p,i)=>{
  let pos=state.players.length===2?(i===0?0:1):i;
  return '<div class="player p'+pos+' '+(p.id===playerId?"you ":"")+(i===state.turn&&state.started?"active":"")+'"><div class="avatar">'+(p.id===playerId?"⚡":"🎮")+'</div><div><div class="pname">'+safe(p.name)+'</div><div class="count">'+p.cards+' CARDS · '+(p.connected?"ONLINE":"OFFLINE")+'</div></div></div>';
 }).join("");
 const top=state.topCard;
 $("discard").innerHTML=top?'<div class="card '+top.color+'" data-corner="'+label(top)+'">'+label(top)+'</div>':"";
 $("hand").innerHTML=myHand.map((c,i)=>{
  const playable=state.started&&active?.id===playerId&&(c.color==="wild"||c.color===state.activeColor||c.value===top?.value);
  return '<div class="card '+c.color+' '+(playable?"playable":"")+'" data-index="'+i+'" data-corner="'+label(c)+'">'+label(c)+'</div>';
 }).join("");
 $("hand").querySelectorAll(".card").forEach(el=>el.onclick=()=>{
  const i=Number(el.dataset.index),card=myHand[i];
  if(!card)return;
  if(card.color==="wild"){pendingWild=i;$("colorModal").classList.add("open")}
  else action("play",{index:i});
 });
 $("start").hidden=state.started||state.players[0]?.id!==playerId;
 $("draw").disabled=!state.started||active?.id!==playerId||!!state.winner;
 $("uno").disabled=!state.started||myHand.length!==1||!!state.winner;
 if(state.winner)say(state.winner+" WINS THE ARENA!");
 else if(!state.started)say(state.players.length<2?"Waiting for another player to join...":"Ready. Host can start the game.");
 else say(active?.id===playerId?"Your turn. Play a matching card or draw.":"Waiting for "+(active?.name||"player")+"...");
 $("roomMessage").textContent=state.message||"";
}
async function loadLeaders(){
 try{
  const rows=await fetch("/api/leaderboard").then(r=>r.json());
  $("leaders").innerHTML=rows.length?rows.map((p,i)=>'<div><span>'+(i+1)+'. '+safe(p.name)+'</span><span>'+p.wins+' WINS · '+p.winRate+'%</span></div>').join(""):"No champions yet. Be the first.";
 }catch{$("leaders").textContent="Leaderboard unavailable."}
}
loadLeaders();

const previousRoom=localStorage.getItem("unoArenaRoom");
if(previousRoom){
 socket.on("connect",()=>{
  socket.emit("reconnectRoom",{code:previousRoom,playerId});
 });
}
</script>
</body>
</html>`;

server.listen(PORT, () => {
  console.log("UNO ARENA running on port " + PORT);
});
