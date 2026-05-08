const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const path = require("path");

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || (process.env.NODE_ENV === "production" ? "0.0.0.0" : "127.0.0.1");
const ROOM_TTL_MS = 20 * 60 * 1000;
const CHOOSE_MS = 5000;
const PUBLIC_DIR = path.join(__dirname, "public");

const rooms = new Map();
const sockets = new Map();

const mimeTypes = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (url.pathname.startsWith("/api/health")) {
    sendJson(res, 200, { ok: true });
    return;
  }

  const requestedPath = decodeURIComponent(url.pathname);
  const safePath = path.normalize(requestedPath).replace(/^(\.\.[/\\])+/, "");
  let filePath = path.join(PUBLIC_DIR, safePath);

  if (requestedPath === "/" || !path.extname(filePath)) {
    filePath = path.join(PUBLIC_DIR, "index.html");
  }

  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }

    res.writeHead(200, {
      "Content-Type": mimeTypes[path.extname(filePath)] || "application/octet-stream",
      "Cache-Control": "no-store",
    });
    res.end(data);
  });
});

server.on("upgrade", (req, socket) => {
  if (req.headers.upgrade?.toLowerCase() !== "websocket") {
    socket.destroy();
    return;
  }

  const key = req.headers["sec-websocket-key"];
  if (!key) {
    socket.destroy();
    return;
  }

  const accept = crypto
    .createHash("sha1")
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest("base64");

  socket.write(
    [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
      "",
      "",
    ].join("\r\n")
  );

  const client = {
    id: crypto.randomUUID(),
    socket,
    roomCode: null,
    playerId: null,
    alive: true,
  };

  sockets.set(socket, client);
  send(client, "connected", { clientId: client.id });

  socket.on("data", (buffer) => handleSocketData(client, buffer));
  socket.on("close", () => handleDisconnect(client));
  socket.on("error", () => handleDisconnect(client));
});

function sendJson(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

function handleSocketData(client, buffer) {
  let payload;
  try {
    payload = decodeFrame(buffer);
  } catch {
    closeSocket(client.socket);
    return;
  }

  if (payload === null) return;

  let message;
  try {
    message = JSON.parse(payload);
  } catch {
    send(client, "error", { message: "That message was not understood." });
    return;
  }

  handleMessage(client, message);
}

function handleMessage(client, message) {
  switch (message.type) {
    case "createRoom":
      createRoom(client, message.playerName);
      break;
    case "joinRoom":
      joinRoom(client, message.code, message.playerName);
      break;
    case "choose":
      recordChoice(client, message.choice);
      break;
    case "rematch":
      requestRematch(client);
      break;
    case "reaction":
      sendReaction(client, message.emoji);
      break;
    case "leaveRoom":
      leaveCurrentRoom(client);
      send(client, "leftRoom");
      break;
    default:
      send(client, "error", { message: "Unknown action." });
  }
}

function createRoom(client, playerName) {
  leaveCurrentRoom(client);
  const code = generateCode();
  const room = makeRoom(code);
  rooms.set(code, room);
  addPlayer(room, client, cleanName(playerName) || "Player 1");
  broadcastRoom(room);
}

function joinRoom(client, rawCode, playerName) {
  leaveCurrentRoom(client);
  const code = String(rawCode || "").replace(/\D/g, "").slice(0, 6);
  const room = rooms.get(code);

  if (!room) {
    send(client, "joinFailed", { message: "Room not found or expired." });
    return;
  }

  if (room.players.length >= 2) {
    send(client, "joinFailed", { message: "This room is already full." });
    return;
  }

  addPlayer(room, client, cleanName(playerName) || `Player ${room.players.length + 1}`);
  startChoosing(room);
}

function addPlayer(room, client, name) {
  const player = {
    id: client.id,
    name,
    choice: null,
    connected: true,
    rematch: false,
    score: 0,
  };
  room.players.push(player);
  room.updatedAt = Date.now();
  client.roomCode = room.code;
  client.playerId = player.id;
}

function startChoosing(room) {
  clearRoomTimers(room);
  room.state = "CHOOSING";
  room.round += 1;
  room.result = null;
  room.deadline = Date.now() + CHOOSE_MS;
  room.players.forEach((player) => {
    player.choice = null;
    player.rematch = false;
  });
  room.updatedAt = Date.now();
  broadcastRoom(room);

  room.timer = setTimeout(() => reveal(room), CHOOSE_MS + 250);
}

function recordChoice(client, choice) {
  const room = getClientRoom(client);
  const player = getClientPlayer(room, client);
  const valid = ["stone", "paper", "scissors"].includes(choice);

  if (!room || !player || room.state !== "CHOOSING" || !valid) return;

  player.choice = choice;
  room.updatedAt = Date.now();
  broadcastRoom(room);

  if (room.players.length === 2 && room.players.every((p) => p.choice)) {
    reveal(room);
  }
}

function reveal(room) {
  if (!room || room.state !== "CHOOSING") return;

  clearRoomTimers(room);
  room.state = "REVEAL";
  room.players.forEach((player) => {
    if (!player.choice) player.choice = "timeout";
  });
  room.result = calculateResult(room.players);
  room.updatedAt = Date.now();
  broadcastRoom(room);

  room.timer = setTimeout(() => {
    room.state = "RESULT";
    const winner = room.players.find((player) => player.id === room.result.winnerId);
    if (winner) winner.score += 1;
    room.updatedAt = Date.now();
    broadcastRoom(room);
  }, 1400);
}

function requestRematch(client) {
  const room = getClientRoom(client);
  const player = getClientPlayer(room, client);
  if (!room || !player || !["RESULT", "REMATCH"].includes(room.state)) return;

  player.rematch = true;
  room.updatedAt = Date.now();

  if (room.players.length === 2) {
    startChoosing(room);
    return;
  }

  room.state = "REMATCH";
  broadcastRoom(room);
}

function sendReaction(client, emoji) {
  const room = getClientRoom(client);
  const player = getClientPlayer(room, client);
  const allowed = ["😂", "😎", "😭", "🔥"];

  if (!room || !player || !allowed.includes(emoji)) return;

  broadcast(room, "reaction", {
    emoji,
    playerId: player.id,
    playerName: player.name,
    at: Date.now(),
  });
}

function calculateResult(players) {
  const [a, b] = players;

  if (!a || !b) return { winnerId: null, reason: "Waiting for both players." };
  if (a.choice === "timeout" && b.choice === "timeout") return { winnerId: null, reason: "Both timed out." };
  if (a.choice === "timeout") return { winnerId: b.id, reason: `${a.name} timed out.` };
  if (b.choice === "timeout") return { winnerId: a.id, reason: `${b.name} timed out.` };
  if (a.choice === b.choice) return { winnerId: null, reason: "Draw round." };

  const winsAgainst = {
    stone: "scissors",
    paper: "stone",
    scissors: "paper",
  };

  const winner = winsAgainst[a.choice] === b.choice ? a : b;
  return {
    winnerId: winner.id,
    reason: `${labelChoice(winner.choice)} wins.`,
  };
}

function labelChoice(choice) {
  return {
    stone: "Stone",
    paper: "Paper",
    scissors: "Scissors",
    timeout: "No pick",
  }[choice] || "Unknown";
}

function makeRoom(code) {
  return {
    code,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    deadline: null,
    players: [],
    result: null,
    round: 0,
    state: "WAITING",
    timer: null,
  };
}

function generateCode() {
  let code = "";
  do {
    code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
  } while (rooms.has(code));
  return code;
}

function cleanName(name) {
  return String(name || "")
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, 18);
}

function broadcastRoom(room) {
  broadcast(room, "roomUpdate", serializeRoom(room));
}

function broadcast(room, type, data) {
  room.players.forEach((player) => {
    const client = findClientById(player.id);
    if (!client) return;
    send(client, type, {
      ...data,
      you: player.id,
    });
  });
}

function serializeRoom(room) {
  return {
    code: room.code,
    state: room.state,
    round: room.round,
    deadline: room.deadline,
    result: room.result,
    players: room.players.map((player) => ({
      id: player.id,
      name: player.name,
      connected: player.connected,
      choice: shouldRevealChoice(room) ? player.choice : player.choice ? "locked" : null,
      rematch: player.rematch,
      score: player.score,
    })),
  };
}

function shouldRevealChoice(room) {
  return ["REVEAL", "RESULT", "REMATCH"].includes(room.state);
}

function findClientById(id) {
  for (const client of sockets.values()) {
    if (client.id === id) return client;
  }
  return null;
}

function getClientRoom(client) {
  if (!client?.roomCode) return null;
  return rooms.get(client.roomCode) || null;
}

function getClientPlayer(room, client) {
  if (!room || !client) return null;
  return room.players.find((player) => player.id === client.playerId) || null;
}

function leaveCurrentRoom(client) {
  const room = getClientRoom(client);
  if (!room) return;

  room.players = room.players.filter((player) => player.id !== client.playerId);
  room.updatedAt = Date.now();
  clearRoomTimers(room);

  if (room.players.length === 0) {
    rooms.delete(room.code);
  } else {
    room.state = "WAITING";
    room.result = null;
    room.deadline = null;
    room.players.forEach((player) => {
      player.choice = null;
      player.rematch = false;
    });
    broadcastRoom(room);
  }

  client.roomCode = null;
  client.playerId = null;
}

function handleDisconnect(client) {
  if (!sockets.has(client.socket)) return;
  leaveCurrentRoom(client);
  sockets.delete(client.socket);
}

function clearRoomTimers(room) {
  if (room?.timer) {
    clearTimeout(room.timer);
    room.timer = null;
  }
}

function send(client, type, data = {}) {
  if (!client?.socket || client.socket.destroyed) return;
  client.socket.write(encodeFrame(JSON.stringify({ type, ...data })));
}

function decodeFrame(buffer) {
  const firstByte = buffer[0];
  const opcode = firstByte & 0x0f;
  if (opcode === 0x8) return null;
  if (opcode !== 0x1) throw new Error("Unsupported frame");

  const secondByte = buffer[1];
  const masked = Boolean(secondByte & 0x80);
  let length = secondByte & 0x7f;
  let offset = 2;

  if (length === 126) {
    length = buffer.readUInt16BE(offset);
    offset += 2;
  } else if (length === 127) {
    length = Number(buffer.readBigUInt64BE(offset));
    offset += 8;
  }

  let mask;
  if (masked) {
    mask = buffer.subarray(offset, offset + 4);
    offset += 4;
  }

  const payload = buffer.subarray(offset, offset + length);
  if (!masked) return payload.toString("utf8");

  const unmasked = Buffer.alloc(length);
  for (let i = 0; i < length; i += 1) {
    unmasked[i] = payload[i] ^ mask[i % 4];
  }
  return unmasked.toString("utf8");
}

function encodeFrame(payload) {
  const data = Buffer.from(payload);
  const length = data.length;
  let header;

  if (length < 126) {
    header = Buffer.from([0x81, length]);
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }

  return Buffer.concat([header, data]);
}

function closeSocket(socket) {
  if (!socket.destroyed) socket.destroy();
}

setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms.entries()) {
    if (now - room.updatedAt > ROOM_TTL_MS) {
      broadcast(room, "roomExpired", { message: "Room expired after inactivity." });
      clearRoomTimers(room);
      rooms.delete(code);
    }
  }
}, 60 * 1000).unref();

server.listen(PORT, HOST, () => {
  console.log(`Stone Paper Scissors is running at http://${HOST}:${PORT}`);
});
