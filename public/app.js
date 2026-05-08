const app = document.querySelector("#app");
const streakPill = document.querySelector("#streakPill");
const toastArea = document.querySelector("#toastArea");

const choiceMeta = {
  stone: { label: "Stone", emoji: "🪨" },
  paper: { label: "Paper", emoji: "📄" },
  scissors: { label: "Scissors", emoji: "✂️" },
  timeout: { label: "No pick", emoji: "⏱️" },
  locked: { label: "Locked", emoji: "✅" },
};

let socket;
let room = null;
let you = null;
let latestReaction = null;
let timerInterval = null;
let selectedChoice = null;
let lastResultKey = null;

const state = {
  playerName: localStorage.getItem("rps:name") || "",
  streak: Number(localStorage.getItem("rps:streak") || "0"),
};

updateStreak();
boot();

function boot() {
  const pathCode = window.location.pathname.replace(/\D/g, "").slice(0, 6);
  if (pathCode.length === 6) {
    renderJoin(pathCode);
  } else {
    renderLanding();
  }
}

function connect() {
  if (socket && socket.readyState <= 1) return;
  const protocol = window.location.protocol === "https:" ? "wss" : "ws";
  socket = new WebSocket(`${protocol}://${window.location.host}`);

  socket.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    handleServerMessage(message);
  });

  socket.addEventListener("close", () => {
    showToast("Connection lost. Refresh to jump back in.");
  });
}

function send(type, payload = {}) {
  connect();
  const message = JSON.stringify({ type, ...payload });
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(message);
    return;
  }
  socket.addEventListener("open", () => socket.send(message), { once: true });
}

function handleServerMessage(message) {
  if (message.type === "roomUpdate") {
    room = message;
    you = message.you;
    renderRoom();
  }

  if (message.type === "joinFailed" || message.type === "error" || message.type === "roomExpired") {
    showToast(message.message);
    if (message.type === "roomExpired") renderLanding();
  }

  if (message.type === "reaction") {
    latestReaction = message;
    showToast(`${message.playerName}: ${message.emoji}`);
  }

  if (message.type === "leftRoom") {
    renderLanding();
  }
}

function renderLanding(options = {}) {
  clearTimer();
  if (room && !options.silent) send("leaveRoom");
  room = null;
  you = null;
  selectedChoice = null;
  history.replaceState({}, "", "/");
  app.innerHTML = document.querySelector("#landingTemplate").innerHTML;
  const nameInput = app.querySelector("#playerName");
  nameInput.value = state.playerName;

  app.querySelector('[data-action="create"]').addEventListener("click", () => {
    saveName(nameInput.value);
    send("createRoom", { playerName: state.playerName });
  });

  app.querySelector('[data-action="showJoin"]').addEventListener("click", () => renderJoin());
}

function renderJoin(prefill = "") {
  clearTimer();
  app.innerHTML = document.querySelector("#joinTemplate").innerHTML;
  const nameInput = app.querySelector("#joinName");
  const codeInput = app.querySelector("#roomCode");
  nameInput.value = state.playerName;
  codeInput.value = prefill;
  codeInput.focus();

  app.querySelector('[data-action="home"]').addEventListener("click", renderLanding);
  app.querySelector('[data-action="join"]').addEventListener("click", () => {
    saveName(nameInput.value);
    send("joinRoom", { code: codeInput.value, playerName: state.playerName });
  });

  codeInput.addEventListener("input", () => {
    codeInput.value = codeInput.value.replace(/\D/g, "").slice(0, 6);
  });
}

function renderRoom() {
  if (!room) return;
  if (room.code) history.replaceState({}, "", `/${room.code}`);

  if (room.state === "WAITING") renderLobby();
  if (room.state === "CHOOSING") renderGame();
  if (room.state === "REVEAL") renderReveal();
  if (room.state === "RESULT" || room.state === "REMATCH") renderResult();
}

function renderLobby() {
  clearTimer();
  app.innerHTML = `
    <div class="panel">
      <h2>Room Ready</h2>
      <p class="status-copy">Waiting for your opponent. Send the code or invite link and the match starts as soon as they join.</p>
      <div class="lobby-code">
        <div>
          <div class="eyebrow">Room Code</div>
          <input class="room-code" id="roomCodeDisplay" value="${room.code}" readonly inputmode="numeric" aria-label="Room code" />
        </div>
        <button class="secondary-action" data-action="copy">Copy</button>
      </div>
      ${playersMarkup()}
      <div class="action-grid">
        <button class="primary-action" data-action="invite">Invite</button>
        <button class="mini-action" data-action="home">Leave</button>
      </div>
    </div>
  `;
  app.querySelector('[data-action="copy"]').addEventListener("click", copyRoomCode);
  app.querySelector("#roomCodeDisplay").addEventListener("click", (event) => event.currentTarget.select());
  app.querySelector('[data-action="invite"]').addEventListener("click", () => shareInvite());
  app.querySelector('[data-action="home"]').addEventListener("click", renderLanding);
}

function renderGame() {
  const me = getMe();
  selectedChoice = me?.choice === "locked" ? selectedChoice : me?.choice;
  app.innerHTML = `
    <div class="panel">
      <div class="round-meta">
        <div>
          <p class="eyebrow">Round ${room.round}</p>
          <h2>Pick your throw</h2>
        </div>
        <div class="timer" id="timer">5</div>
      </div>
      <div class="throw-ready ${me?.choice === "locked" ? "locked" : ""}" aria-hidden="true">
        <span class="ready-hand">✊</span>
        <span class="ready-burst">1</span>
        <span class="ready-burst">2</span>
        <span class="ready-burst">3</span>
      </div>
      ${playersMarkup()}
      <div class="choice-grid">
        ${["stone", "paper", "scissors"].map((choice) => choiceButton(choice, me?.choice)).join("")}
      </div>
    </div>
  `;

  app.querySelectorAll("[data-choice]").forEach((button) => {
    button.addEventListener("click", () => {
      selectedChoice = button.dataset.choice;
      send("choose", { choice: selectedChoice });
      renderGame();
    });
  });

  startTimer();
}

function renderReveal() {
  clearTimer();
  const me = getMe();
  const opponent = getOpponent();
  app.innerHTML = `
    <div class="panel pulse">
      <p class="eyebrow">Reveal</p>
      <h2>Hands open...</h2>
      <div class="versus">
        ${choiceCard("You", me?.choice)}
        <div class="vs-dot">VS</div>
        ${choiceCard(opponent?.name || "Opponent", opponent?.choice)}
      </div>
    </div>
  `;
}

function renderResult() {
  clearTimer();
  const me = getMe();
  const opponent = getOpponent();
  const winner = room.players.find((player) => player.id === room.result?.winnerId);
  const didWin = winner?.id === you;
  const didDraw = !winner;
  const resultKey = `${room.code}:${room.round}:${room.result?.winnerId || "draw"}`;

  if (lastResultKey !== resultKey) {
    lastResultKey = resultKey;
    if (didWin) state.streak += 1;
    if (!didWin && !didDraw) state.streak = 0;
    localStorage.setItem("rps:streak", String(state.streak));
    updateStreak();
  }

  const title = didDraw ? "Draw 🤝" : didWin ? "You Win 🏆" : "You Lose 😢";
  const meRequestedRematch = Boolean(me?.rematch);
  const opponentRequestedRematch = Boolean(opponent?.rematch);
  const waitingForOpponent = room.state === "REMATCH" && meRequestedRematch && !opponentRequestedRematch;
  const rematchLabel = waitingForOpponent ? "Starting..." : opponentRequestedRematch ? "Join Rematch" : "Rematch";
  const rematchStatus = waitingForOpponent
    ? "Starting a fresh round."
    : opponentRequestedRematch
      ? `${opponent.name} started a rematch.`
      : "";

  app.innerHTML = `
    <div class="panel">
      <p class="eyebrow">${room.result?.reason || "Round complete"}</p>
      <h2 class="result-title">${title}</h2>
      <div class="versus">
        ${choiceCard("You", me?.choice)}
        <div class="vs-dot">VS</div>
        ${choiceCard(opponent?.name || "Opponent", opponent?.choice)}
      </div>
      <div class="score-pill">Score ${scoreText()}</div>
      ${rematchStatus ? `<p class="status-copy compact">${escapeHtml(rematchStatus)}</p>` : ""}
      <div class="share-row" style="margin-top: 16px;">
        <button class="primary-action" data-action="rematch" ${waitingForOpponent ? "disabled" : ""}>${rematchLabel}</button>
        <button class="secondary-action" data-action="challenge">Challenge</button>
      </div>
      ${didWin ? `<button class="mini-action hot full result-share" data-action="share">Share Victory</button>` : ""}
      <div class="reaction-row">
        ${["😂", "😎", "😭", "🔥"].map((emoji) => `<button class="reaction-button" data-reaction="${emoji}">${emoji}</button>`).join("")}
      </div>
    </div>
  `;

  app.querySelector('[data-action="rematch"]').addEventListener("click", () => send("rematch"));
  app.querySelector('[data-action="challenge"]').addEventListener("click", startNewChallenge);
  app.querySelector('[data-action="share"]')?.addEventListener("click", () => shareVictory(winner, opponent));
  app.querySelectorAll("[data-reaction]").forEach((button) => {
    button.addEventListener("click", () => send("reaction", { emoji: button.dataset.reaction }));
  });
}

function playersMarkup() {
  const players = [...room.players];
  while (players.length < 2) players.push({ name: "Waiting...", score: 0, connected: false });
  return `
    <div class="players">
      ${players
        .map((player) => {
          const isYou = player.id === you;
          const picked = player.choice ? "Ready" : player.connected ? "Connected" : "Invite sent";
          return `
            <div class="player-line">
              <strong>${escapeHtml(player.name)}${isYou ? " (You)" : ""}</strong>
              <span>${picked}</span>
            </div>
          `;
        })
        .join("")}
    </div>
  `;
}

function choiceButton(choice, current) {
  const meta = choiceMeta[choice];
  const isSelected = current === "locked" && selectedChoice === choice;
  const locked = current === "locked";
  return `
    <button class="choice-button ${isSelected ? "selected" : ""}" data-choice="${choice}" ${locked ? "disabled" : ""}>
      <strong>${meta.label}</strong>
      <span>${meta.emoji}</span>
    </button>
  `;
}

function choiceCard(label, choice) {
  const meta = choiceMeta[choice] || { label: "Thinking", emoji: "…" };
  return `
    <div class="choice-card">
      <p class="eyebrow">${escapeHtml(label)}</p>
      <span class="emoji">${meta.emoji}</span>
      <strong>${meta.label}</strong>
    </div>
  `;
}

function startTimer() {
  clearTimer();
  const timer = app.querySelector("#timer");
  const tick = () => {
    const seconds = Math.max(0, Math.ceil((room.deadline - Date.now()) / 1000));
    if (timer) timer.textContent = seconds;
  };
  tick();
  timerInterval = setInterval(tick, 180);
}

function clearTimer() {
  if (timerInterval) clearInterval(timerInterval);
  timerInterval = null;
}

function shareInvite() {
  const text = `Play Stone Paper Scissors with me: ${window.location.origin}/${room.code}`;
  shareOrCopy({ text, title: "Stone Paper Scissors" });
}

function shareVictory(winner, opponent) {
  const winnerName = winner?.name || "Someone";
  const otherName = opponent?.name || "a friend";
  const text = `🏆 ${winnerName} beat ${otherName} in Stone Paper Scissors.\n\nThink you can beat me?\n${window.location.origin}/${room.code}`;
  shareOrCopy({ text, title: "Stone Paper Scissors Challenge" });
}

function copyRoomCode() {
  const codeInput = app.querySelector("#roomCodeDisplay");
  if (!codeInput) return;

  codeInput.focus();
  codeInput.select();
  codeInput.setSelectionRange(0, codeInput.value.length);

  copySelectedInputText(codeInput, "Code copied");
}

function startNewChallenge() {
  selectedChoice = null;
  lastResultKey = null;
  showToast("Creating a fresh room...");
  send("createRoom", { playerName: state.playerName || getMe()?.name || "Player" });
}

function shareOrCopy(data) {
  if (navigator.share) {
    navigator.share(data).catch(() => copyText(data.text));
  } else {
    copyText(data.text);
  }
}

function copyText(text, successMessage = "Copied") {
  const value = String(text || "");

  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(value).then(
      () => showToast(successMessage),
      () => copyTextFallback(value)
    );
    return;
  }

  copyTextFallback(value);
}

function copySelectedInputText(input, successMessage = "Copied") {
  const value = input.value;

  try {
    const copied = document.execCommand("copy");
    if (copied) {
      showToast(successMessage);
      navigator.clipboard?.writeText(value).catch(() => {});
      return;
    }
  } catch {
    // Fall through to the async clipboard path below.
  }

  copyText(value, successMessage);
}

function copyTextFallback(text) {
  const input = document.createElement("textarea");
  input.value = text;
  input.setAttribute("readonly", "");
  input.style.position = "fixed";
  input.style.left = "16px";
  input.style.top = "16px";
  input.style.width = "1px";
  input.style.height = "1px";
  input.style.opacity = "0.01";
  document.body.appendChild(input);
  input.focus();
  input.select();
  input.setSelectionRange(0, input.value.length);

  try {
    const copied = document.execCommand("copy");
    showToast(copied ? "Copied" : text);
  } catch {
    showToast(text);
  } finally {
    input.remove();
  }
}

function saveName(name) {
  state.playerName = name.trim().slice(0, 18) || "Player";
  localStorage.setItem("rps:name", state.playerName);
}

function updateStreak() {
  streakPill.textContent = `🔥 ${state.streak}`;
  streakPill.title = `${state.streak} win streak`;
}

function getMe() {
  return room?.players.find((player) => player.id === you);
}

function getOpponent() {
  return room?.players.find((player) => player.id !== you);
}

function scoreText() {
  return room.players.map((player) => `${player.name} ${player.score}`).join(" - ");
}

function showToast(message) {
  const toast = document.createElement("div");
  toast.className = "toast";
  toast.textContent = message;
  toastArea.appendChild(toast);
  setTimeout(() => toast.remove(), 2500);
}

function escapeHtml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}
