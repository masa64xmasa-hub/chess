const path = require("path");
const crypto = require("crypto");
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  }
});

const PORT = process.env.PORT || 3000;

// public/index.html にチェス画面を配置して配信
app.use(express.static(path.join(__dirname, "public")));

app.get("/healthz", (_req, res) => {
  res.status(200).json({ ok: true });
});

// メモリ上のルーム管理（Render再起動・スリープ復帰で消える点に注意）
const rooms = new Map();

function generateRoomCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 6; i++) {
    code += chars[crypto.randomInt(chars.length)];
  }
  return rooms.has(code) ? generateRoomCode() : code;
}

function getRoomSnapshot(room) {
  return {
    code: room.code,
    players: {
      w: room.players.w ? room.players.w.id : null,
      b: room.players.b ? room.players.b.id : null
    },
    gameState: room.gameState
  };
}

io.on("connection", (socket) => {
  // ルーム作成（作成者が白/先手）
  socket.on("create_room", (initialState, callback) => {
    const code = generateRoomCode();
    const room = {
      code,
      players: {
        w: { id: socket.id, connected: true },
        b: null
      },
      gameState: initialState || null,
      rematchVotes: new Set(),
      createdAt: Date.now()
    };

    rooms.set(code, room);
    socket.join(code);
    socket.data.roomCode = code;
    socket.data.color = "w";

    if (typeof callback === "function") {
      callback({ ok: true, code, color: "w", state: room.gameState });
    }
  });

  // ルーム参加（参加者が黒/後手）
  socket.on("join_room", (rawCode, callback) => {
    const code = String(rawCode || "").trim().toUpperCase();
    const room = rooms.get(code);

    if (!room) {
      if (typeof callback === "function") {
        callback({ ok: false, error: "ルームが見つかりません。" });
      }
      return;
    }

    if (room.players.b && room.players.b.id !== socket.id) {
      if (typeof callback === "function") {
        callback({ ok: false, error: "このルームは満員です。" });
      }
      return;
    }

    room.players.b = { id: socket.id, connected: true };
    socket.join(code);
    socket.data.roomCode = code;
    socket.data.color = "b";

    io.to(code).emit("player_joined", {
      code,
      players: { w: true, b: true },
      state: room.gameState
    });

    if (typeof callback === "function") {
      callback({ ok: true, code, color: "b", state: room.gameState });
    }
  });

  // 着手・盤面状態の同期
  socket.on("move_piece", (payload) => {
    const code = socket.data.roomCode;
    const color = socket.data.color;
    if (!code || !color) return;

    const room = rooms.get(code);
    if (!room) return;

    // 自分の手番か簡易チェック（state.turn がある場合）
    if (payload && payload.state && payload.state.turn && payload.state.turn === color) {
      return;
    }

    room.gameState = payload.state;
    room.rematchVotes.clear();

    socket.to(code).emit("opponent_move", {
      move: payload.move || null,
      state: room.gameState,
      by: color
    });
  });

  // 降参
  socket.on("resign", () => {
    const code = socket.data.roomCode;
    const color = socket.data.color;
    if (!code || !color) return;

    const room = rooms.get(code);
    if (!room) return;

    const winner = color === "w" ? "b" : "w";
    io.to(code).emit("game_over", {
      reason: "resign",
      loser: color,
      winner
    });
  });

  // 再戦リクエスト（双方同意でリセット）
  socket.on("request_rematch", (resetState) => {
    const code = socket.data.roomCode;
    const color = socket.data.color;
    if (!code || !color) return;

    const room = rooms.get(code);
    if (!room) return;

    room.rematchVotes.add(color);
    socket.to(code).emit("rematch_requested", { by: color });

    if (room.rematchVotes.has("w") && room.rematchVotes.has("b")) {
      room.rematchVotes.clear();
      room.gameState = resetState || null;
      io.to(code).emit("rematch_start", { state: room.gameState });
    }
  });

  // 退出・切断
  const handleLeave = () => {
    const code = socket.data.roomCode;
    const color = socket.data.color;
    if (!code) return;

    const room = rooms.get(code);
    if (!room) return;

    socket.leave(code);
    if (color && room.players[color] && room.players[color].id === socket.id) {
      room.players[color] = null;
    }

    socket.to(code).emit("opponent_left", { color });

    if (!room.players.w && !room.players.b) {
      rooms.delete(code);
    }
  };

  socket.on("leave_room", handleLeave);
  socket.on("disconnect", handleLeave);
});

server.listen(PORT, () => {
  console.log(`Chess server running on port ${PORT}`);
});
